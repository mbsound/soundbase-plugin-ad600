// Shure AD600 Axient Digital Spectrum Manager, as a SoundBase spectrum
// analyzer.
//
// This file is the contract-facing half: discovery, capabilities, clamping a
// requested configuration to what the device can do, and handing completed
// sweeps to the shell. Everything that touches the device is in driver/:
//
//   driver/slp.js              finding AD600s (SLP multicast adverts)
//   driver/scan-plan.js        what can be asked for, and what comes back
//   driver/ad600-scanner.js    keeping a scan session alive
//   driver/engine-process.js   the scan engine, as a child process
//   driver/sweep-assembler.js  scan tiles -> sweeps
//   driver/device-state.js     what the device reports about itself meanwhile
//
// Three things about this device shape everything below:
//
//   - It scans for ONE controller. Wireless Workbench and this plugin cannot
//     both have it, and a session that is dropped rather than closed keeps the
//     slot until the device is power-cycled.
//   - Its scan settings are latched when a scan is armed. Changing the range
//     or the resolution means a new session, and a session takes 20–30
//     seconds to produce its first data. Which antennas are scanned is one
//     of those settings.
//   - It is only spoken to while it is scanning. The antenna bias switches
//     and the faults it reports are therefore set and read in the scan
//     session, and not before a sweep is started.

import {
  MAX_FREQUENCY_HZ,
  MIN_FREQUENCY_HZ,
  RESOLUTIONS_HZ,
  geometryOf,
  planScan,
} from './driver/scan-plan.js';
import { SweepAssembler } from './driver/sweep-assembler.js';
import { Ad600Scanner } from './driver/ad600-scanner.js';
import { resolveEngine } from './driver/engine-process.js';
import {
  ADDRESS,
  ANTENNAS,
  ANTENNA_MODE,
  DeviceState,
} from './driver/device-state.js';
import {
  DEFAULT_DEVICE_PORT,
  SlpBrowser,
  StaticDiscovery,
  localInterfaceFor,
  parseAttrRplies,
  gatewayFromAttributes,
  portableFromAttributes,
} from './driver/slp.js';
import { Ad610MonitoringAdapter } from './driver/ad610/monitor.js';
import { FakeAd610, fakePortableProps } from './driver/fake-ad610.js';

// The product this adapter announces its devices as. It MUST be a
// `deviceTypeId` declared in soundbase-plugin.json — the shell warns and the
// host ignores a device naming a product the manifest never declared.
// `npm run rename` keeps them in step; a test asserts they agree.
export const PRODUCT = 'plugin:shure-ad600/ad600';
/** The ShowLink access points, one monitored card per unit: the AD610 and the AXT610. */
export const PRODUCT_AD610 = 'plugin:shure-ad600/ad610';
export const PRODUCT_AXT610 = 'plugin:shure-ad600/axt610';
const ACCESS_POINT_PRODUCTS = Object.freeze({ AD610: PRODUCT_AD610, AXT610: PRODUCT_AXT610 });
const accessPointProduct = (model) => ACCESS_POINT_PRODUCTS[model] ?? PRODUCT_AD610;
const isAccessPoint = (product) => Object.values(ACCESS_POINT_PRODUCTS).includes(product);

// ---------------------------------------------------------------------------
// the simulated access points: an AD610 and an AXT610 on loopback, with portables, for trying the
// cards with no hardware. On when the plugin setting `simulate` is, or SB_AD600_SIMULATE=1.
// ---------------------------------------------------------------------------

export const SIM_AD610_ID = 'sim:ad610';
export const SIM_AXT610_ID = 'sim:axt610';
/**
 * The host keeps one device per address across every plugin, so each simulated unit is listed at a
 * loopback address of its own that no other plugin's simulated unit uses. A label only: a simulated
 * unit is always reached on 127.0.0.1.
 */
const SIM_AD610_HOST = '127.0.6.1';
const SIM_AXT610_HOST = '127.0.6.2';
const SIM_HOST = '127.0.0.1';
let simulators = null; // { ad610: FakeAd610, axt610: FakeAd610 }
let simulatorStarting = null;
const simulateWanted = (pluginConfig) => pluginConfig?.simulate === true || process.env.SB_AD600_SIMULATE === '1';
const isSimulatedDevice = (device) => String(device?.id ?? '').startsWith('sim:') || device?.config?.simulated === true;

async function ensureSimulators() {
  if (simulators) return simulators;
  simulatorStarting ??= (async () => {
    // a Device ID is at most eight characters
    const ad610 = new FakeAd610({ name: 'SIM 610' });
    const axt610 = new FakeAd610({ model: 'AXT610', name: 'SIM X610', cid: 'ax6100010000011dda000000eddccccc'.replace('x', 'a') });
    await ad610.listen();
    await axt610.listen();
    // the AD610's portables are devices of their own, so their preference can be read and set
    const pack = new FakeAd610({ name: 'ADXR G57', cid: 'ff2c0001000011dda000000eddcccccc', props: fakePortableProps('ADXR', 'ADXR G57') });
    const handheld = new FakeAd610({ name: 'Lead HH', cid: 'ff2c0002000011dda000000eddcccccc', props: fakePortableProps('ADX2', 'Lead HH') });
    await pack.listen();
    await handheld.listen();
    ad610.addPortable({ fctn: 'ADXR', uacn: 'ADXR G57', cid: pack.id, port: pack.controlPort });
    ad610.addPortable({ fctn: 'ADX2', uacn: 'Lead HH', cid: handheld.id, port: handheld.controlPort });
    axt610.addPortable({ fctn: 'AXT200 G1', uacn: 'Lead', cid: 'ff2c0003000011dda000000eddcccccc' });
    axt610.addPortable({ fctn: 'AXT100 G1', uacn: 'AXT100 G1', cid: 'ff2c0004000011dda000000eddcccccc' });
    simulators = { ad610, axt610, pack, handheld };
    simulatorStarting = null;
    log('info', `simulated AD610 listening on ${SIM_HOST}:${ad610.controlPort}, AXT610 on ${SIM_HOST}:${axt610.controlPort}`);
  })();
  await simulatorStarting;
  return simulators;
}

/** The running simulated units, `{ ad610, axt610 }`, or null until simulation is on (tests). */
export const getSimulators = () => simulators;

/** Stops the simulated units (tests). */
export async function stopSimulators() {
  const fakes = simulators;
  simulators = null;
  if (fakes) await Promise.all(Object.values(fakes).map((f) => f.close()));
}

/** What a simulated unit's advert would tell the browse: itself, and its portables. */
function simulatedDiscovery(fake) {
  const records = () => parseAttrRplies(fake.advert());
  return {
    findGateway: async () => gatewayFromAttributes(records()[0], SIM_HOST),
    portablesOf: () => records().slice(1).map((r) => portableFromAttributes(r, SIM_HOST)).filter(Boolean),
    hold: () => () => {},
  };
}
// a session on loopback, for tests: no advert, short waits
const FAST_SESSION = { advertGapMs: 20, connectTimeoutMs: 3000, sendGapMs: 2 };

/** how long open() waits for a unit that has not advertised yet */
const FIND_MS = 6_000;
const FIND_WITH_CID_MS = 1_500;
/** how long a band may take to fill in before it is worth saying why */
const FILLING_NOTICE_MS = 8_000;
// How long SoundBase should expect between traces before it decides the device
// has stalled. This is not a measured sweep time. It is here because a session
// takes 20–30 s to produce its first trace, and a wide scan
// at a fine resolution longer still, while a host told nothing calls anything
// slower than 20 s a stall.
const EXPECTED_TRACE_INTERVAL_MS = 10_000;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// every stdout line after the handshake is a line in the plugin's log
const log = (level, message) =>
  process.stdout.write(`[${new Date().toISOString()}] [${level}] ${message}\n`);

// What the user is told when the scan cannot run. Written for an RF
// coordinator an hour before doors: what is wrong, and what to do about it.
const TROUBLE = {
  'not-owner': {
    id: 'scan-held',
    severity: 'critical',
    message:
      "Another controller holds this AD600's scan, usually Wireless Workbench. " +
      'Quit Wireless Workbench on every computer on this network, then stop this ' +
      'scan and start it again. If it is still refused, power-cycle the AD600: ' +
      'the scan resumes by itself once the AD600 has restarted.',
  },
  'join-refused': {
    id: 'session-refused',
    severity: 'critical',
    message:
      'The AD600 refused the connection, which usually means an earlier session ' +
      'was not closed cleanly. Power-cycle the AD600; the scan resumes by itself ' +
      'once it has restarted.',
  },
  'no-scan': {
    id: 'scan-not-starting',
    severity: 'critical',
    message:
      'The AD600 accepted the connection but did not start scanning. Quit Wireless ' +
      'Workbench on every computer on this network, then power-cycle the AD600. ' +
      'The scan resumes by itself once the AD600 has restarted.',
  },
  reconnecting: {
    id: 'scan-interrupted',
    severity: 'warning',
    message:
      'The AD600 stopped sending scan data and the scan is being restarted. ' +
      'The trace is not updating until it resumes.',
  },
};
const FILLING = {
  id: 'scan-filling',
  severity: 'info',
  message:
    'The AD600 is still sending the first pass of this range, so there is no ' +
    'trace yet. A wide range at a fine RBW arrives in pieces and can take a ' +
    'minute to fill; a narrower range or a coarser RBW is quicker.',
};

// ---------------------------------------------------------------------------
// controls
// ---------------------------------------------------------------------------

const antennaId = (letter) => `antenna${letter}`;
const biasId = (letter) => `bias${letter}`;
const BIAS = ['keep', 'on', 'off'];

/**
 * The knobs SoundBase draws beside RBW and point count. An antenna tick box is
 * part of the scan itself; a bias switch is a setting of the device, which is
 * why it starts at "leave as set": a project opened on another AD600 must not
 * switch 12 V on to an antenna that was never meant to have it.
 */
const CONTROLS = [
  ...ANTENNAS.map((letter) => ({
    id: antennaId(letter),
    type: 'checkbox',
    label: `Antenna ${letter}`,
    default: true,
    help:
      `Scan antenna port ${letter}. The trace is the strongest level seen by ` +
      'the antennas that are ticked, and each of them is also there as a ' +
      'curve of its own. Scanning fewer antennas refreshes the trace faster. ' +
      'A change restarts the scan, which takes about half a minute.',
  })),
  ...ANTENNAS.map((letter) => ({
    id: biasId(letter),
    type: 'dropdown',
    label: `Antenna ${letter} bias`,
    default: 'keep',
    choices: [
      { id: 'keep', label: 'Leave as set' },
      { id: 'on', label: 'On (12 V DC)' },
      { id: 'off', label: 'Off' },
    ],
    help:
      `The 12 V DC supply on antenna port ${letter}, for an active antenna or ` +
      'an in-line amplifier. "Leave as set" does not touch the AD600. On and ' +
      'Off are applied once the scan is running.',
  })),
];

const defaultControls = () =>
  Object.fromEntries(CONTROLS.map((field) => [field.id, field.default]));

const listOf = (letters) =>
  letters.length < 2
    ? letters.join('')
    : `${letters.slice(0, -1).join(', ')} and ${letters[letters.length - 1]}`;

// What the AD600 reports about itself, as what a user should know about it.
function conditionsOf(state, { curves, startKhz, stopKhz }) {
  const out = [];
  if (state.overTemperature) {
    out.push({
      id: 'over-temperature',
      severity: 'critical',
      message:
        'The AD600 reports that it is too hot. Check its ventilation and the ' +
        'temperature of the rack; its readings may not be dependable until it cools.',
    });
  }
  if (state.rfOverload) {
    out.push({
      id: 'rf-overload',
      severity: 'warning',
      message:
        'The AD600 reports an RF overload: a signal at one of its antenna ' +
        'inputs is too strong, and levels across the trace may be wrong ' +
        'while it lasts. Move the transmitter away from the antenna, or add ' +
        'attenuation.',
    });
  }
  const faulted = ANTENNAS.filter((_, i) => state.biasFault[i]);
  if (faulted.length) {
    out.push({
      id: 'antenna-bias-fault',
      severity: 'warning',
      message:
        `The AD600 reports a fault on the DC bias supply of antenna ${listOf(faulted)}, ` +
        'usually a shorted cable or an antenna drawing too much current. ' +
        'An active antenna on that port is not powered. Check the cable and ' +
        'the antenna.',
    });
  }
  const outside = curves
    .filter(
      (curve) => state.antennaCovers(curve - 1, startKhz, stopKhz) === false
    )
    .map((curve) => ANTENNAS[curve - 1]);
  if (outside.length) {
    const mhz = (khz) => String(khz / 1000);
    out.push({
      id: 'antenna-range',
      severity: 'warning',
      message:
        `This scan, ${mhz(startKhz)}–${mhz(stopKhz)} MHz, reaches outside the ` +
        `frequency range antenna ${listOf(outside)} ` +
        `${outside.length > 1 ? 'are' : 'is'} set for on the AD600 ` +
        `(${state.range[ANTENNAS.indexOf(outside[0])].replace(/(\d+)/g, (khz) => mhz(Number(khz)))} MHz). ` +
        'The AD600 may show nothing there. Set the antenna range on the ' +
        'AD600 to cover what you want to scan.',
    });
  }
  const disabled = curves
    .filter((curve) => state.mode[curve - 1] === ANTENNA_MODE.disabled)
    .map((curve) => ANTENNAS[curve - 1]);
  if (disabled.length) {
    out.push({
      id: 'antenna-disabled',
      severity: 'info',
      message:
        `Antenna ${listOf(disabled)} ${disabled.length > 1 ? 'are' : 'is'} ` +
        "set to Disabled in the AD600's own antenna settings. If " +
        `${disabled.length > 1 ? 'their curves are' : 'its curve is'} missing ` +
        'or flat, enable the antenna on the AD600 or untick it here.',
    });
  }
  if (state.serviceFans) {
    out.push({
      id: 'service-fans',
      severity: 'info',
      message:
        'The AD600 reports that its fans need servicing. The scan is not ' +
        'affected, but the unit may overheat.',
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// discovery
// ---------------------------------------------------------------------------

let discoveryService = null;

function discovery() {
  if (discoveryService) return discoveryService;
  if (process.env.SB_AD600_MOCK === '1') {
    // no network at all: one pretend unit, served by driver/fake-engine.js
    discoveryService = new StaticDiscovery([
      {
        host: '127.0.0.1',
        port: DEFAULT_DEVICE_PORT,
        cid: 'ad600000000011dda000000eddcccccc',
        model: 'AD600',
        name: 'AD600 (mock)',
      },
    ]);
  } else {
    // a fake device on this machine advertises to a port of its own
    const loopbackPort = Number(process.env.SB_AD600_SLP_PORT);
    discoveryService = loopbackPort
      ? new SlpBrowser({ port: loopbackPort, multicast: false, log })
      : new SlpBrowser({ log });
  }
  return discoveryService;
}

/**
 * AD600s advertising on the networks this computer is attached to.
 *
 * Called once a second while SoundBase is enumerating and never otherwise.
 * Each call keeps the listener alive a little longer and returns what it has
 * heard; the listener shuts itself down when the calls stop, so an idle plugin
 * does no network I/O.
 */
export async function discoverDevices(pluginConfig = {}) {
  const simulated = [];
  if (simulateWanted(pluginConfig)) {
    const { ad610, axt610 } = await ensureSimulators();
    simulated.push(
      { id: SIM_AD610_ID, name: 'AD610 (simulated)', product: PRODUCT_AD610, transport: { kind: 'simulated', host: SIM_AD610_HOST, port: ad610.controlPort }, config: { host: SIM_AD610_HOST, simulated: true } },
      { id: SIM_AXT610_ID, name: 'AXT610 (simulated)', product: PRODUCT_AXT610, transport: { kind: 'simulated', host: SIM_AXT610_HOST, port: axt610.controlPort }, config: { host: SIM_AXT610_HOST, simulated: true } }
    );
  }
  const service = discovery();
  service.touch();
  const analyzers = service.devices().map((unit) => ({
    // Stable across restarts, because it is the address and nothing else. It
    // goes into URLs and into the user's saved project.
    id: `net:${unit.host}`,
    name: `${unit.name} (${unit.host})`,
    product: PRODUCT,
    transport: { kind: 'network', host: unit.host, port: unit.port },
  }));
  // the access points heard: the same id scheme, since an AD600 and an access point never share an address
  const gateways = (service.gatewayList?.() ?? []).map((unit) => ({
    id: `net:${unit.host}`,
    name: `${unit.name} (${unit.host})`,
    product: accessPointProduct(unit.model),
    transport: { kind: 'network', host: unit.host, port: unit.port },
  }));
  return simulated.concat(analyzers, gateways);
}

// ---------------------------------------------------------------------------
// SpectrumAnalyzer
// ---------------------------------------------------------------------------

/**
 * `device.config` holds the manifest's `deviceConfigFields`, filled in from the
 * SoundBase project. The id fallback covers a device this plugin discovered
 * itself, whose id already is the address.
 */
function addressOf(device) {
  const config = device.config ?? {};
  const host =
    (typeof config.host === 'string' && config.host.trim()) ||
    /^net:(.+)$/.exec(device.id ?? '')?.[1];
  if (!host) {
    throw new Error(
      `device ${device.id} has no address: set "IP address" in its configuration`
    );
  }
  const cid = String(config.cid ?? '')
    .replace(/[^0-9a-f]/gi, '')
    .toLowerCase();
  return { host, cid: cid.length === 32 ? cid : null };
}

class Ad600Adapter {
  constructor(device, pluginConfig = {}) {
    this.device = device;
    this.pluginConfig = pluginConfig;
    this.scanner = null;
    this.request = {};
    this.controls = defaultControls();
    this.plan = planScan(this.request);
    // what the device has said about itself in this session, and the bias
    // switches already asked for in it
    this.state = new DeviceState();
    this.biasAsked = ANTENNAS.map(() => null);
    this.described = false;
    // the trace geometry the shell was last told, when the device turned out
    // to be sending something other than the plan predicted
    this.observed = null;
    this.sweeping = false;
    this.onTrace = null;
    this.trouble = null;
    this.filling = false;
    this.strideLogged = false;
    this.assembler = new SweepAssembler({
      onSweep: (sweep) => this.#onSweep(sweep),
    });
    // assigned by the shell
    this.onFatal = null;
    this.onWarnings = null;
    this.onEffectiveConfig = null;
  }

  /**
   * Find the unit and work out how a session with it would be set up. No
   * session is opened here: the AD600 scans for whoever holds its one slot, so
   * the slot is claimed when a sweep is started and given back when it stops.
   */
  async open() {
    const { host, cid } = addressOf(this.device);
    const engine = await resolveEngine(this.pluginConfig);

    // The component id and port come from the unit's own advert. A configured
    // component id is the fallback for a network where adverts do not arrive.
    const service = discovery();
    const unit = await service.find(host, cid ? FIND_WITH_CID_MS : FIND_MS);
    if (!unit && !cid) {
      throw new Error(
        `No AD600 is advertising at ${host}. Check that it is powered on and ` +
          'on the same network (subnet) as this computer.'
      );
    }
    const local = await localInterfaceFor(host);

    const scanner = new Ad600Scanner({
      engine,
      device: {
        host,
        port: unit?.port ?? DEFAULT_DEVICE_PORT,
        cid: unit?.cid ?? cid,
      },
      local,
      discovery: service,
      log: (level, message) => log(level, `[${this.device.id}] ${message}`),
    });
    scanner.onFrame = (curve, lo, hi, amps) =>
      this.#onFrame(curve, lo, hi, amps);
    scanner.onStatus = (status) => this.#onStatus(status);
    scanner.onProperty = (addr, bytes, length) =>
      this.#onProperty(addr, bytes, length);
    scanner.onFatal = (failure) => this.#onScannerFatal(host, failure);
    this.scanner = scanner;

    return {
      capabilities: {
        minFrequencyHz: MIN_FREQUENCY_HZ,
        maxFrequencyHz: MAX_FREQUENCY_HZ,
        // one setting gives both: the device delivers a point every
        // `resolution`, each the peak of what it measured across that width
        rbwHz: [...RESOLUTIONS_HZ],
        minStepHz: RESOLUTIONS_HZ[0],
        maxStepHz: RESOLUTIONS_HZ[RESOLUTIONS_HZ.length - 1],
        // the points follow from the range and the resolution: SoundBase
        // offers no point-count control for this device
        autoPointCount: true,
        controls: CONTROLS.map((field) => ({ ...field })),
      },
      identity: {
        manufacturer: 'Shure',
        model: unit?.model ?? 'AD600',
        ...(unit?.name ? { name: unit.name } : {}),
      },
    };
  }

  /**
   * Clamp what was asked for to what the device will do, and say what that is.
   *
   * The AD600 has a range and a resolution and nothing else, and the point
   * count follows from those two. `cfg.rbwHz` sets the resolution when it is
   * there; without it the resolution follows the range (scan-plan.js). A
   * point count or a step size in the request is not read: the device has no
   * such settings, the capabilities say so (`autoPointCount`), and a count
   * picked by hand is the setting most often picked wrong. The echo reports
   * the count the scan really has. The start and stop stay as they were when
   * absent.
   *
   * `cfg.controls` carries the antenna tick boxes and the bias switches, and
   * only the ones that changed: the rest stay as they were. Unticking every
   * antenna scans all six, since a scan of none is not a scan.
   *
   * A change to the range, the resolution or the antennas takes effect a few
   * seconds later, in a new session. Sweeps of the old configuration stop
   * being reported as soon as this returns. A bias switch is applied in the
   * running session, or when the next one starts.
   */
  async applyConfig(cfg = {}) {
    this.#mergeControls(cfg.controls);
    this.request = {
      startHz: isNum(cfg.startHz) ? cfg.startHz : this.request.startHz,
      stopHz: isNum(cfg.stopHz) ? cfg.stopHz : this.request.stopHz,
      rbwHz: isNum(cfg.rbwHz) ? cfg.rbwHz : undefined,
      curves: ANTENNAS.map((_, i) => i + 1).filter(
        (curve) => this.controls[antennaId(ANTENNAS[curve - 1])]
      ),
    };
    const plan = planScan(this.request);
    if (plan.key !== this.plan.key) {
      this.plan = plan;
      this.observed = null;
      this.assembler.reset(plan);
      this.scanner?.retune(plan);
      this.#reportWarnings();
    }
    this.#applyBias();
    return this.#effective();
  }

  // Merged by id; anything that is not one of a control's values is its
  // default, which is also what an explicit null asks for.
  #mergeControls(controls) {
    if (!controls || typeof controls !== 'object') return;
    for (const letter of ANTENNAS) {
      if (antennaId(letter) in controls)
        this.controls[antennaId(letter)] =
          controls[antennaId(letter)] !== false;
      if (biasId(letter) in controls) {
        const wanted = controls[biasId(letter)];
        this.controls[biasId(letter)] = BIAS.includes(wanted) ? wanted : 'keep';
      }
    }
    if (!ANTENNAS.some((letter) => this.controls[antennaId(letter)]))
      for (const letter of ANTENNAS) this.controls[antennaId(letter)] = true;
  }

  // Ask for each bias switch that is not where it was asked to be: once per
  // session and setting, so a switch the device refuses, or one somebody
  // changes at the front panel afterwards, is not fought over.
  #applyBias() {
    if (!this.sweeping || !this.scanner) return;
    ANTENNAS.forEach((letter, i) => {
      const wanted = this.controls[biasId(letter)];
      if (wanted === 'keep' || this.biasAsked[i] === wanted) return;
      const on = wanted === 'on';
      if (this.state.bias[i] === on) {
        this.biasAsked[i] = wanted;
        return;
      }
      if (!this.scanner.write(ADDRESS.antennaBias + i, [on ? 1 : 0])) return;
      this.biasAsked[i] = wanted;
      log(
        'info',
        `[${this.device.id}] switching antenna ${letter} bias ${wanted}`
      );
    });
  }

  #onProperty(addr, bytes, length) {
    const i = addr - ADDRESS.antennaBias;
    // the first report of a switch is in the session's opening summary
    const known = this.state.bias[i] ?? null;
    const changed = this.state.update(addr, bytes, length);
    if (changed === 'bias' && known !== null) {
      log(
        'info',
        `[${this.device.id}] antenna ${ANTENNAS[i]} bias is ` +
          (this.state.bias[i] ? 'on' : 'off')
      );
    }
    if (changed === 'condition') this.#reportWarnings();
  }

  #effective() {
    const geometry = this.observed ?? this.plan;
    const effective = {
      startHz: geometry.startHz,
      stopHz: geometry.stopHz,
      pointCount: geometry.pointCount,
    };
    effective.controls = { ...this.controls };
    effective.resolved = { sweepTimeMs: EXPECTED_TRACE_INTERVAL_MS };
    // an RBW nobody asked for is the analyzer's choice, reported as resolved
    if (isNum(this.request.rbwHz)) effective.rbwHz = geometry.stepHz;
    else effective.resolved.rbwHz = geometry.stepHz;
    return effective;
  }

  async startSweep(onTrace) {
    if (this.sweeping) return;
    this.sweeping = true;
    this.onTrace = onTrace;
    this.assembler.reset(this.plan);
    this.scanner.start(this.plan);
  }

  async stopSweep() {
    if (!this.sweeping) return;
    this.sweeping = false;
    this.onTrace = null;
    await this.scanner?.stop();
  }

  /** Release the scan. Called on removal, teardown, and after a fatal. */
  async close() {
    try {
      this.sweeping = false;
      this.onTrace = null;
      await this.scanner?.stop();
    } catch {
      // close must not throw
    }
    this.scanner = null;
  }

  #onFrame(curve, lo, hi, amps) {
    if (!this.sweeping) return;
    this.assembler.feed(curve, lo, hi, amps);
    if (this.assembler.foreignStride && !this.strideLogged) {
      this.strideLogged = true;
      log(
        'warn',
        `[${this.device.id}] the AD600 is sending points ` +
          `${this.assembler.foreignStride * 25} kHz apart, not the ` +
          `${this.plan.compression * 25} kHz it was asked for`
      );
    }
    // no trace until every antenna has the whole band; say so if that is slow
    const filling =
      !this.assembler.covered &&
      Date.now() - this.assembler.firstFrameAt > FILLING_NOTICE_MS;
    if (filling !== this.filling) {
      this.filling = filling;
      this.#reportWarnings();
    }
  }

  #onSweep({ grid, amplitudesDbm, series }) {
    if (!this.sweeping || !this.onTrace) return;
    // The plan predicts the grid; the data is the truth. If the device sends
    // something else, say so before the trace is labelled with the wrong axis.
    const told = this.observed ?? this.plan;
    const sent = geometryOf(grid);
    if (
      sent.startHz !== told.startHz ||
      sent.stopHz !== told.stopHz ||
      sent.pointCount !== told.pointCount
    ) {
      log(
        'warn',
        `[${this.device.id}] the AD600 is scanning ${sent.startHz}–${sent.stopHz} Hz ` +
          `in ${sent.pointCount} points, not the ${told.startHz}–${told.stopHz} Hz ` +
          `in ${told.pointCount} that was expected; reporting what it sends`
      );
      this.observed = sent;
      this.onEffectiveConfig?.(this.#effective());
    }
    this.onTrace(amplitudesDbm, series);
  }

  #onStatus({ state, reason }) {
    // a new session starts from an empty picture
    if (state === 'starting') {
      this.assembler.reset(this.plan);
      this.strideLogged = false;
      this.state.reset();
      this.biasAsked.fill(null);
      this.described = false;
    }
    // what the device reported belongs to a scan that is running
    if (state === 'stopped') this.state.reset();
    if (state === 'streaming') {
      if (!this.described) {
        this.described = true;
        const details = this.state.describe();
        if (details) log('info', `[${this.device.id}] AD600: ${details}`);
      }
      this.#applyBias();
    }
    if (state === 'blocked') this.trouble = TROUBLE[reason] ?? null;
    else if (state === 'reconnecting') this.trouble = TROUBLE.reconnecting;
    else if (state === 'streaming' || state === 'stopped') this.trouble = null;
    if (state !== 'streaming') this.filling = false;
    this.#reportWarnings();
  }

  // the complete current set, every time
  #reportWarnings() {
    this.onWarnings?.(
      [
        this.trouble,
        this.filling ? FILLING : null,
        ...conditionsOf(this.state, this.plan),
      ].filter(Boolean)
    );
  }

  #onScannerFatal(host, { kind, detail }) {
    this.sweeping = false;
    this.onTrace = null;
    this.onFatal?.(
      new Error(
        kind === 'unreachable'
          ? `The AD600 at ${host} did not answer. Check that it is powered on ` +
              'and connected to the same network as this computer.'
          : `The AD600 scan engine stopped unexpectedly${detail ? `: ${detail}` : '.'}`
      )
    );
  }
}

export function createSpectrumAnalyzerAdapter(device, pluginConfig) {
  return new Ad600Adapter(device, pluginConfig);
}

/**
 * An access point (AD610 or AXT610), as a monitored device. Its component id and port come from
 * its own advert at open; a configured component id is the fallback for a network where adverts
 * do not arrive. `SB_AD600_FAST_SESSION=1` runs the session with test timings on loopback.
 */
export function createMonitoringAdapter(device, pluginConfig = {}) {
  if (!isAccessPoint(device?.product)) {
    throw new Error(`${device?.product ?? 'this product'} is not a monitored device of this plugin; the AD600 is a spectrum analyzer`);
  }
  const model = device.product === PRODUCT_AXT610 ? 'AXT610' : 'AD610';
  if (isSimulatedDevice(device)) {
    // a simulated unit is always reached on loopback, whatever address it is listed at
    const fakeOf = () => ensureSimulators().then((s) => (model === 'AXT610' ? s.axt610 : s.ad610));
    const lazy = {
      findGateway: (...args) => fakeOf().then((f) => simulatedDiscovery(f).findGateway(...args)),
      portablesOf: () => (simulators ? simulatedDiscovery(model === 'AXT610' ? simulators.axt610 : simulators.ad610).portablesOf() : []),
      hold: () => () => {},
    };
    return new Ad610MonitoringAdapter(device, {
      host: SIM_HOST,
      cid: null,
      model,
      discovery: lazy,
      timings: FAST_SESSION,
      advert: false,
      localIp: SIM_HOST,
      log: (level, message) => log(level, `[${device?.id ?? 'ad610'}] ${message}`),
    });
  }
  let host = null;
  let cid = null;
  let hostError = null;
  try {
    ({ host, cid } = addressOf(device));
  } catch (err) {
    hostError = err;
  }
  const fast = process.env.SB_AD600_FAST_SESSION === '1';
  void pluginConfig;
  return new Ad610MonitoringAdapter(device, {
    host,
    cid,
    hostError,
    model,
    discovery: discovery(),
    timings: fast ? FAST_SESSION : undefined,
    advert: !fast,
    localIp: fast ? '127.0.0.1' : null,
    log: (level, message) => log(level, `[${device?.id ?? 'ad610'}] ${message}`),
  });
}
