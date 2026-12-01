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
  BANDWIDTHS_KHZ,
  DEFAULT_BANDWIDTH_KHZ,
  DeviceState,
} from './driver/device-state.js';
import {
  DEFAULT_DEVICE_PORT,
  SlpBrowser,
  StaticDiscovery,
  localInterfaceFor,
} from './driver/slp.js';

// The product this adapter announces its devices as. It MUST be a
// `deviceTypeId` declared in soundbase-plugin.json — the shell warns and the
// host ignores a device naming a product the manifest never declared.
// `npm run rename` keeps them in step; a test asserts they agree.
export const PRODUCT = 'plugin:shure-ad600/ad600';

/** how long open() waits for a unit that has not advertised yet */
const FIND_MS = 6_000;
const FIND_WITH_CID_MS = 1_500;
/** how long a band may take to fill in before it is worth saying why */
const FILLING_NOTICE_MS = 8_000;
// How long SoundBase should expect between traces before it decides the device
// has stalled. This is not a measured sweep time. It is here because a session
// takes 20–30 s on real hardware to produce its first trace, and a wide scan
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
const BANDWIDTH = 'measurementBandwidth';

/**
 * The knobs SoundBase draws beside RBW and point count. An antenna tick box is
 * part of the scan itself; a bias switch is a setting of the device, which is
 * why it starts at "leave as set": a project opened on another AD600 must not
 * switch 12 V on to an antenna that was never meant to have it.
 */
const CONTROLS = [
  {
    id: BANDWIDTH,
    type: 'dropdown',
    label: 'Measurement bandwidth',
    default: DEFAULT_BANDWIDTH_KHZ,
    choices: [
      { id: 25, label: '25 kHz' },
      { id: 200, label: '200 kHz (experimental)' },
    ],
    help:
      'The width of the filter the AD600 measures through at each 25 kHz ' +
      'step. This is not the RBW setting above, which sets how far apart ' +
      'the points of the trace are. 25 kHz is what this plugin has always ' +
      'used. 200 kHz is a setting the AD600 lists that has not been tried ' +
      'with this plugin: if the trace looks wrong or does not arrive, go ' +
      'back to 25 kHz. A change restarts the scan, which takes about half ' +
      'a minute.',
  },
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
function conditionsOf(state, { curves, bandwidthKhz }) {
  const out = [];
  if (state.bandwidthsKhz && !state.bandwidthsKhz.includes(bandwidthKhz)) {
    out.push({
      id: 'bandwidth-not-offered',
      severity: 'warning',
      message:
        `This AD600 does not list a ${bandwidthKhz} kHz measurement bandwidth ` +
        `(it lists ${state.bandwidthsKhz.join(' and ')} kHz), so the trace may ` +
        'not be what was asked for. Set Measurement bandwidth back to 25 kHz.',
    });
  }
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
export async function discoverDevices() {
  const service = discovery();
  service.touch();
  return service.devices().map((unit) => ({
    // Stable across restarts, because it is the address and nothing else. It
    // goes into URLs and into the user's saved project.
    id: `net:${unit.host}`,
    name: `${unit.name} (${unit.host})`,
    product: PRODUCT,
    transport: { kind: 'network', host: unit.host, port: unit.port },
  }));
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
   * there; without it the point count asked for picks the nearest resolution,
   * and without either the device's default applies. The start and stop stay
   * as they were when absent.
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
      pointCount: isNum(cfg.pointCount) ? cfg.pointCount : undefined,
      stepHz: isNum(cfg.stepHz) ? cfg.stepHz : undefined,
      bandwidthKhz: this.controls[BANDWIDTH],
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
    if (BANDWIDTH in controls) {
      const wanted = Number(controls[BANDWIDTH]);
      this.controls[BANDWIDTH] = BANDWIDTHS_KHZ.includes(wanted)
        ? wanted
        : DEFAULT_BANDWIDTH_KHZ;
    }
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
