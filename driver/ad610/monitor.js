// An access point, AD610 or AXT610, on the SoundBase contract: one card for it, showing its ShowLink
// channel, mode and power, how many portables it carries and which, its power source and
// network lock, with the ShowLink, network and unit settings writable from the settings dialog.
// State is read on a timer and updated at once by what the unit pushes; the portables come
// from the unit's own adverts, which name every pack and transmitter it proxies.

import { HttpError } from '@soundbase/plugin-shell';
import { Ad610Device } from './device.js';
import { PREFERRED_OPEN, PortablePreferences, preferenceText } from './portables.js';
import { DEFAULT_DEVICE_PORT } from '../slp.js';
import {
  AD610_BY_ID,
  AD610_GROUPS,
  CHANNEL_MAX,
  CHANNEL_MIN,
  MAX_PORTABLES,
  NETWORK_STAGED_IDS,
  hasProp,
  liveIdsFor,
  modelOf,
  parseChannels,
  preferredIdValue,
  valueDescriptor,
  valueError,
} from './properties.js';

/** Per card (channel 1): what the access point shows about itself and its portables. */
export const AD610_KEY = 'x.shure-ad600.ad610';
/** The access point as a whole, where its settings are read: every property by id. */
export const AD610_UNIT_KEY = 'x.shure-ad600.ad610Unit';
export const APPLY_NETWORK = Object.freeze({ ready: 'Ready', go: 'Apply network settings', cancel: 'Cancel' });
export const REBOOT = Object.freeze({ ready: 'Ready', go: 'Reboot the access point' });
/** newer AD610 firmware: every portable off ShowLink, or one portable off, by its row */
export const FORCE_ALL = Object.freeze({ ready: 'Ready', go: 'Force all portables off', others: 'Force all but those preferring this access point off' });
export const FORCE_OFF = Object.freeze({ ready: 'Ready', go: 'Force off' });
const forceId = (i) => `forcePortable${i}`;
/** the portable in a row prefers this access point (its ID, in Priority mode), and what it prefers now */
const preferId = (i) => `preferPortable${i}`;
const preferenceId = (i) => `preference${i}`;
const PREFERENCES_MS = 60_000;
/** portables listed on the card; the count shows the rest */
export const ROSTER_ROWS = 8;
/** the ShowLink channels, one switch each in the dialog */
const CHANNELS = Array.from({ length: CHANNEL_MAX - CHANNEL_MIN + 1 }, (_, i) => CHANNEL_MIN + i);
const channelId = (n) => `channel${n}`;
const CHANNEL_IDS = new Map(CHANNELS.map((n) => [channelId(n), n]));
const portableId = (i) => `portable${i}`;
const countFrom = (n) => Array.from({ length: MAX_PORTABLES - n + 1 }, (_, i) => n + i);
const FIND_MS = 6_000;
const FIND_WITH_CID_MS = 1_500;
const ROSTER_MS = 2_000;
const noop = () => {};

/**
 * The properties a host can set, as PropertyControl descriptors, and the read-only ones the
 * dialog shows; a property the model does not carry is left out. Every setting of the unit is
 * device-scoped, on the Device tab; the channel tab carries only the portables, one read-only
 * row per connected pack or transmitter, above any section so they are the first thing seen.
 * The channel mask is offered as one switch per channel, since the contract has no multi-choice
 * control.
 */
export function ad610Properties(model = 'AD610', lacking = new Set()) {
  const unit = (id, extra = {}) => {
    const prop = AD610_BY_ID.get(id);
    if (!hasProp(prop, model) || lacking.has(id)) return null;
    return {
      id: prop.id,
      scope: 'device',
      access: prop.write ? 'readWrite' : 'readOnly',
      stateBinding: { key: AD610_UNIT_KEY, path: [prop.id] },
      value: valueDescriptor(prop),
      label: prop.label,
      ...(prop.group ? { group: prop.group } : {}),
      ...extra,
    };
  };
  // the force-off commands came with the preferred host id: a firmware without that has none of them
  const force = hasProp(AD610_BY_ID.get('forceLeave'), model) && !lacking.has('preferredHostId');
  return [
    { id: 'channelName', scope: 'device', access: 'readWrite', stateBinding: { key: AD610_UNIT_KEY, path: ['channelName'] }, value: { type: 'string', maxLength: 8 }, label: 'Name' },
    unit('name', { stateBinding: { key: 'deviceName' } }),
    unit('showLinkPower'),
    unit('channelMode'),
    unit('manualChannel', { visibleWhen: { property: 'channelMode', in: ['Manual'] } }),
    unit('currentChannel', { group: 'showlink' }),
    // the channels the automatic choice may use: one switch each, writing the unit's mask
    ...CHANNELS.map((n) => ({ id: channelId(n), scope: 'device', access: 'readWrite', stateBinding: { key: AD610_UNIT_KEY, path: [channelId(n)] }, value: { type: 'boolean' }, label: `Channel ${n}`, group: 'channels' })),
    // every portable on the access point, on the channel tab: read-only rows shown while the count reaches them
    { id: 'portableCount', scope: 'channel', access: 'readOnly', stateBinding: { key: AD610_KEY, path: ['portableCount'] }, value: { type: 'number', min: 0, max: MAX_PORTABLES, step: 1 }, label: 'Connected Portables' },
    // the capacity beside the count fills the dialog's second column, so each portable sits beside its own Force off
    { id: 'portableCapacity', scope: 'channel', access: 'readOnly', stateBinding: { key: AD610_KEY, path: ['portableCapacity'] }, value: { type: 'number', min: 0, max: 255, step: 1 }, label: 'Portable Capacity' },
    ...countFrom(1).flatMap((i) => {
      const row = (id, access, value, label) => ({ id, scope: 'channel', access, stateBinding: { key: AD610_KEY, path: [id] }, value, label, visibleWhen: { property: 'portableCount', in: countFrom(i) } });
      return [
        row(portableId(i), 'readOnly', { type: 'string', maxLength: 64 }, `Portable ${i}`),
        // newer AD610 firmware, two rows a portable: whether it prefers this access point, and what it
        // prefers now; and the portable taken off ShowLink
        ...(force ? [
          row(preferId(i), 'readWrite', { type: 'boolean' }, `Portable ${i} Prefers This Access Point`),
          row(forceId(i), 'readWrite', { type: 'enum', options: Object.values(FORCE_OFF) }, `Force Portable ${i} Off`),
          row(preferenceId(i), 'readOnly', { type: 'string', maxLength: 32 }, `Portable ${i} Preferred Access Point`),
        ] : []),
      ];
    }),
    // every pack and transmitter on the old id re-pairs: say so in the label
    unit('networkId', { label: 'ShowLink network ID (portables re-pair)' }),
    // the portables using ShowLink lose their connection briefly to apply a change: the host confirms first
    unit('preferredHostId', { label: `Preferred Access Point ID ${'(several access points may share one ID)'.replaceAll(' ', '\u00a0')}`, value: preferredIdValue(), effects: ['communicationRestart'] }),
    ...(force ? [{ id: 'forceAllLeave', scope: 'device', access: 'readWrite', stateBinding: { key: AD610_UNIT_KEY, path: ['forceAllLeave'] }, value: { type: 'enum', options: Object.values(FORCE_ALL) }, label: 'Force All Portables Off', group: 'showlink' }] : []),
    unit('currentIp', { group: 'network' }),
    unit('currentSubnet', { group: 'network' }),
    unit('currentGateway', { group: 'network' }),
    unit('ipMode'),
    unit('staticIp', { visibleWhen: { property: 'ipMode', in: ['Static'] } }),
    unit('staticSubnet', { visibleWhen: { property: 'ipMode', in: ['Static'] } }),
    unit('staticGateway', { visibleWhen: { property: 'ipMode', in: ['Static'] } }),
    { id: 'applyNetwork', scope: 'device', access: 'readWrite', stateBinding: { key: AD610_UNIT_KEY, path: ['applyNetwork'] }, value: { type: 'enum', options: Object.values(APPLY_NETWORK) }, label: 'Network settings', group: 'network' },
    { id: 'reboot', scope: 'device', access: 'readWrite', stateBinding: { key: AD610_UNIT_KEY, path: ['reboot'] }, value: { type: 'enum', options: Object.values(REBOOT) }, label: 'Reboot', group: 'unit' },
    { id: 'identify', scope: 'device', access: 'readWrite', stateBinding: { key: AD610_UNIT_KEY, path: ['identify'] }, value: { type: 'boolean' }, label: 'Identify', role: 'identify' },
  ].filter(Boolean);
}

/** A portable as the card words it: its model and the name its advert carries. */
export const portableText = (p) => (p.name && p.name !== p.model ? `${p.model} · ${p.name}` : p.model);

export class Ad610MonitoringAdapter {
  /**
   * @param {object} device the host's device record
   * @param {object} options
   * @param {string|null} options.host the access point's address
   * @param {string|null} options.cid its component id, when the project holds one
   * @param {string} [options.model='AD610'] which access point the product says it is; the unit's own answer wins
   * @param {Error|null} [options.hostError]
   * @param {object} options.discovery the SLP browser: the unit's advert and its portables
   * @param {object} [options.timings] session timings (tests)
   * @param {boolean} [options.advert=true] advertise this controller before joining
   * @param {string|null} [options.localIp]
   */
  constructor(device, { host, cid = null, model = 'AD610', hostError = null, discovery, timings, advert = true, localIp = null, pollIntervalMs = 5000, log = noop }) {
    this.device = device;
    this.host = host;
    this.cid = cid;
    this.model = modelOf(model) ?? 'AD610';
    this.hostError = hostError;
    this.discovery = discovery;
    this.timings = timings;
    this.advert = advert;
    this.localIp = localIp;
    this.pollIntervalMs = pollIntervalMs;
    this.log = log;
    this.unit = null;
    this.identity = null;
    this.state = {};
    this.staged = {};
    this.roster = [];
    this.rosterCids = [];
    this.rosterRecords = [];
    // the portables' own preference, read over short sessions of their own
    this.preferences = new PortablePreferences({ session: { localIp, advert, timings }, ttlMs: PREFERENCES_MS, log: (level, message) => this.log(level, message) });
    this.flashing = false;
    this.rebooting = false;
    this.release = null;
    this.pollTimer = null;
    this.rosterTimer = null;
    this.polling = null;
    this.lastWarnings = '';
    this.ready = false;
    this.openError = null;
    this.closed = false;
    this.onState = null;
    this.onWarnings = null;
    this.onFatal = null;
  }

  async open() {
    try {
      return await this.openUnit();
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async openUnit() {
    if (this.hostError) throw this.hostError;
    // the component id and port come from the unit's own advert; a configured id is the fallback
    const heard = await this.discovery.findGateway(this.host, this.cid ? FIND_WITH_CID_MS : FIND_MS);
    if (!heard && !this.cid) {
      throw new Error(`No ${this.model} is advertising at ${this.host}. Check that it is powered on and on the same network (subnet) as this computer.`);
    }
    const unit = new Ad610Device({
      host: this.host,
      port: heard?.port ?? DEFAULT_DEVICE_PORT,
      cid: heard?.cid ?? this.cid,
      model: modelOf(heard?.model) ?? this.model,
      localIp: this.localIp,
      advert: this.advert,
      timings: this.timings,
      log: (level, message) => this.log(level, message),
    });
    unit.on('prop', ({ id, value }) => this.applyChange(id, value));
    unit.on('lost', (err) => this.fatal(new Error(this.rebooting ? `the access point at ${this.host} is restarting; discovery will find it again` : `the session with the ${this.model} at ${this.host} dropped (${err?.message ?? err})`)));
    this.unit = unit;
    this.identity = await unit.connect();
    // the unit's own model word decides which properties it has
    this.model = unit.model;
    if (this.openError) throw this.openError;
    if (this.closed) throw new Error('closed while connecting');
    this.onState?.('connection', { connected: true, since: new Date().toISOString() });
    await this.refresh({ initial: true });
    if (this.openError) throw this.openError;
    if (this.closed || !unit.connected) throw new Error('the access point disconnected during the first read');
    await unit.subscribe(liveIdsFor(this.model)).catch((err) => this.log('warn', `subscribe: ${err.message}`));
    // keep the browse listening: the portables come from the unit's adverts
    this.release = this.discovery.hold?.() ?? null;
    if (unit.lacking.size) this.log('info', `${this.host}: this firmware lacks ${[...unit.lacking].join(', ')}; those rows are left out`);
    // the portables' preferences, read now within a short budget so the first dialog shows them
    if (this.#force()) await this.#readPreferences({ budgetMs: 3000 });
    this.ready = true;
    this.pollTimer = setInterval(() => this.refresh().catch(noop), this.pollIntervalMs);
    this.pollTimer.unref?.();
    this.rosterTimer = setInterval(() => this.#roster(), ROSTER_MS);
    this.rosterTimer.unref?.();
    return {
      channelCount: 1,
      properties: ad610Properties(this.model, unit.lacking),
      propertyGroups: AD610_GROUPS.map((g) => ({ ...g })),
      identity: { model: this.identity.model ?? this.model, serial: this.identity.serial ?? undefined, firmware: null },
    };
  }

  async close() {
    this.closed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.rosterTimer) clearInterval(this.rosterTimer);
    this.pollTimer = null;
    this.rosterTimer = null;
    this.release?.();
    this.release = null;
    const unit = this.unit;
    this.unit = null;
    if (unit) await unit.close();
  }

  fatal(err) {
    if (this.closed) return;
    if (!this.ready) {
      this.openError = err;
      return;
    }
    this.log('error', err.message);
    this.onFatal?.(err);
  }

  /** Re-reads the unit (everything at first, then what moves) and reports what changed. */
  async refresh({ initial = false } = {}) {
    if (this.polling) return this.polling;
    if (!this.unit?.connected) return null;
    this.polling = (async () => {
      const read = initial ? await this.unit.readAll() : await this.unit.readIds(liveIdsFor(this.model));
      if (this.closed) return;
      if (read.unanswered === read.asked) {
        this.fatal(new Error(`the ${this.model} at ${this.host} stopped answering`));
        return;
      }
      for (const [k, v] of Object.entries(read.values)) if (v !== null) this.state[k] = v;
      this.#roster({ emit: false });
      this.emitAll();
      this.#warn(read);
      if (initial) this.log('info', `${this.state.name ?? this.host}: ${read.asked - read.unanswered}/${read.asked} properties read`);
    })().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  /** The portables the access point currently advertises. */
  #roster({ emit = true } = {}) {
    if (this.closed) return;
    const list = this.discovery.portablesOf?.(this.host) ?? [];
    const text = list.map(portableText);
    this.rosterCids = list.map((p) => p.cid);
    this.rosterRecords = list;
    const changed = JSON.stringify(text) !== JSON.stringify(this.roster);
    this.roster = text;
    if (changed && emit) this.emitAll();
    // a portable arriving, or a reading gone stale: read again in the background
    if (this.#force() && this.ready) this.#readPreferences().catch(noop);
  }

  /** Reads the preference of every portable whose reading is stale, and shows what changed. */
  async #readPreferences({ budgetMs = 4000 } = {}) {
    const before = JSON.stringify([...this.preferences.known]);
    await this.preferences.refresh(this.rosterRecords, { budgetMs }).catch(noop);
    if (!this.closed && JSON.stringify([...this.preferences.known]) !== before) this.emitAll();
  }

  /** Whether the force-off commands exist: an AD610 whose firmware holds the preferred host id. */
  #force() {
    return hasProp(AD610_BY_ID.get('forceLeave'), this.model) && !this.unit?.lacking.has('preferredHostId');
  }

  #requireForce(propertyId) {
    if (!this.#force()) throw new HttpError(400, 'unknown_property', `No setting ${propertyId} on this ${this.model}`);
  }

  /** The channel mask the unit holds, as bits, from the text the state carries; null until read. */
  #mask() {
    try {
      return typeof this.state.channelMask === 'string' ? parseChannels(this.state.channelMask) : null;
    } catch {
      return null;
    }
  }

  /** A change the unit pushed. */
  applyChange(id, value) {
    if (this.closed) return;
    this.state[id] = value;
    this.emitAll();
  }

  #warn(read) {
    const warnings = [];
    if (read.unanswered > 0) {
      warnings.push({
        id: 'unanswered-reads',
        severity: read.unanswered > read.asked / 4 ? 'warning' : 'info',
        message: `${read.unanswered} of ${read.asked} property reads went unanswered on the last refresh. The network between this computer and the access point is dropping packets; values shown may be stale.`,
      });
    }
    if (this.state.unsupportedDevice === true) {
      warnings.push({ id: 'unsupported-device', severity: 'warning', message: 'A portable on this access point is one it does not support. Check the firmware of the packs and transmitters on it.' });
    }
    if (this.rebooting) warnings.push({ id: 'rebooting', severity: 'info', message: 'The access point is restarting. This session will drop, and discovery finds the unit again when it is back.' });
    const key = JSON.stringify(warnings);
    if (key !== this.lastWarnings) {
      this.lastWarnings = key;
      this.onWarnings?.(warnings);
    }
  }

  /** Every key, from the cache; the shell drops the ones that did not change. */
  emitAll() {
    const emit = (key, value) => this.onState?.(key, value);
    const s = this.state;
    const name = s.name ?? this.identity?.name ?? this.model;
    emit('deviceName', name);
    emit('channelName', { channels: { 1: name } });
    const card = {
      channel: s.currentChannel == null ? undefined : String(s.currentChannel),
      channelMode: s.channelMode,
      showLinkPower: s.showLinkPower,
      connected: s.associated == null ? undefined : `${s.associated} / ${s.maxAssociated ?? MAX_PORTABLES}`,
      powerSource: s.powerSource,
      networkLock: s.networkLock,
      unsupportedDevice: s.unsupportedDevice,
      networkId: s.networkId,
      portables: this.roster.length,
    };
    for (let i = 0; i < ROSTER_ROWS; i += 1) {
      card[`row${i + 1}`] = this.roster[i];
      card[`show${i + 1}`] = i < this.roster.length;
    }
    card.portableCount = this.roster.length;
    card.portableCapacity = s.maxAssociated ?? MAX_PORTABLES;
    const force = this.#force();
    this.roster.forEach((text, i) => {
      card[portableId(i + 1)] = text;
      if (!force) return;
      card[forceId(i + 1)] = FORCE_OFF.ready;
      const pref = this.preferences.get(this.rosterCids[i]);
      card[preferId(i + 1)] = Boolean(pref && !pref.lacking && pref.preferredId === s.preferredHostId && pref.accessMode === 'Priority');
      card[preferenceId(i + 1)] = preferenceText(pref);
    });
    for (const k of Object.keys(card)) if (card[k] === null || card[k] === undefined) delete card[k];
    emit(AD610_KEY, { channels: { 1: card } });
    const unit = { ...s, channelName: name, applyNetwork: APPLY_NETWORK.ready, reboot: REBOOT.ready, ...(force ? { forceAllLeave: FORCE_ALL.ready } : {}), identify: this.flashing, networkPending: Object.keys(this.staged).length > 0 };
    const mask = this.#mask();
    if (mask !== null) for (const n of CHANNELS) unit[channelId(n)] = Boolean(mask & (1 << n));

    // a staged network setting shows what will be sent, until it is applied or cancelled
    for (const [id, value] of Object.entries(this.staged)) unit[id] = value;
    for (const k of Object.keys(unit)) if (unit[k] === null || unit[k] === undefined) delete unit[k];
    emit(AD610_UNIT_KEY, unit);
  }

  async setProperty({ propertyId, value }) {
    const unit = this.unit;
    if (!unit?.connected) throw new HttpError(503, 'device_unavailable', `no live session with the ${this.model} at ${this.host}`);
    const bad = (expected) => new HttpError(400, 'bad_value', `${propertyId} expects ${expected}`);
    const id = propertyId === 'channelName' ? 'name' : propertyId;
    if (id === 'identify') {
      if (typeof value !== 'boolean') throw bad('true or false');
      await unit.pulse(value ? 'flash' : 'stopFlash');
      this.flashing = value;
      this.emitAll();
      return;
    }
    if (id === 'reboot') {
      if (value === REBOOT.ready) return;
      if (value !== REBOOT.go) throw bad(Object.values(REBOOT).join(', '));
      this.rebooting = true;
      this.#warn({ asked: 1, unanswered: 0 });
      this.log('warn', `${this.host}: rebooting the access point; every portable on it loses ShowLink until it is back`);
      await unit.pulse('reboot', { tolerateSilence: true });
      // the unit is going away: say so now rather than after its reads time out
      this.fatal(new Error(`the access point at ${this.host} is restarting; discovery will find it again`));
      return;
    }
    if (id === 'applyNetwork') {
      if (value === APPLY_NETWORK.ready) return;
      if (value === APPLY_NETWORK.cancel) {
        this.staged = {};
        this.emitAll();
        return;
      }
      if (value !== APPLY_NETWORK.go) throw bad(Object.values(APPLY_NETWORK).join(', '));
      if (!Object.keys(this.staged).length) throw new HttpError(400, 'bad_value', 'change a network setting first');
      // the static fields first, the mode last: a unit switched to Static takes the address it holds
      for (const staged of NETWORK_STAGED_IDS) {
        if (!(staged in this.staged)) continue;
        const result = await unit.write(staged, this.staged[staged]);
        if (result.value !== null) this.state[staged] = result.value;
        if (result.refused !== undefined || !result.ok) {
          this.log('warn', `${staged}: the access point did not take ${JSON.stringify(this.staged[staged])}${result.refused !== undefined ? ` (SET_FAIL ${result.refused})` : ''}; the remaining network changes were not sent`);
          break;
        }
      }
      this.staged = {};
      this.log('info', `${this.host}: network settings applied; if the access point moved to another address this session drops and discovery finds it again`);
      if (unit.connected) await this.refresh().catch(noop);
      this.emitAll();
      return;
    }
    if (id === 'forceAllLeave') {
      if (value === FORCE_ALL.ready) return;
      if (value !== FORCE_ALL.go && value !== FORCE_ALL.others) throw bad(Object.values(FORCE_ALL).join(', '));
      this.#requireForce(id);
      if (value === FORCE_ALL.go) {
        this.log('warn', `${this.host}: every portable is being forced off ShowLink`);
        await unit.pulse('forceAllLeave');
        this.emitAll();
        return;
      }
      // all but those preferring this access point: one by one, by what each portable was read to prefer.
      // A portable whose preference could not be read is left on, and said so
      const hostId = this.state.preferredHostId;
      if (!Number.isInteger(hostId) || hostId === PREFERRED_OPEN) throw new HttpError(400, 'bad_value', "set this access point's Preferred Access Point ID first; it is Open");
      await this.preferences.refresh(this.rosterRecords, { budgetMs: 4000 }).catch(noop);
      const kept = [];
      const unread = [];
      const forced = [];
      for (const [i, portable] of this.rosterRecords.entries()) {
        const pref = this.preferences.get(portable.cid);
        if (!pref || (pref.preferredId == null && !pref.lacking)) unread.push(this.roster[i]);
        else if (!pref.lacking && pref.preferredId === hostId) kept.push(this.roster[i]);
        else forced.push(portable);
      }
      this.log('warn', `${this.host}: forcing ${forced.length} portable(s) off ShowLink; keeping ${kept.length} preferring ID ${hostId}${unread.length ? `; left on, preference unread: ${unread.join(', ')}` : ''}`);
      for (const portable of forced) await unit.pulse('forceLeave', { payload: Buffer.from(portable.cid, 'hex') });
      this.emitAll();
      return;
    }
    const prefer = /^preferPortable(\d+)$/.exec(id);
    if (prefer) {
      if (typeof value !== 'boolean') throw bad('true or false');
      this.#requireForce(id);
      const row = Number(prefer[1]);
      const portable = this.rosterRecords[row - 1];
      if (!portable) throw new HttpError(400, 'bad_value', `no portable in row ${row}`);
      const hostId = this.state.preferredHostId;
      if (value && (!Number.isInteger(hostId) || hostId === PREFERRED_OPEN)) throw new HttpError(400, 'bad_value', "set this access point's Preferred Access Point ID first; it is Open");
      if (this.preferences.get(portable.cid)?.lacking) throw new HttpError(400, 'unknown_property', `${this.roster[row - 1]} has no preferred access point on its firmware`);
      this.log('warn', `${this.host}: ${this.roster[row - 1]} is told to ${value ? `prefer this access point (ID ${hostId}, Priority)` : 'prefer no access point (Open)'}; it reconnects to ShowLink to apply it`);
      const { refused } = await this.preferences.write(portable, value ? { preferredId: hostId, accessMode: 0 } : { preferredId: PREFERRED_OPEN });
      if (refused !== undefined) this.log('warn', `${propertyId}: ${this.roster[row - 1]} refused the preference (SET_FAIL ${refused})`);
      this.emitAll();
      return;
    }
    const force = /^forcePortable(\d+)$/.exec(id);
    if (force) {
      if (value === FORCE_OFF.ready) return;
      if (value !== FORCE_OFF.go) throw bad(Object.values(FORCE_OFF).join(', '));
      this.#requireForce(id);
      const row = Number(force[1]);
      const cid = this.rosterCids[row - 1];
      if (!cid) throw new HttpError(400, 'bad_value', `no portable in row ${row}`);
      this.log('warn', `${this.host}: ${this.roster[row - 1]} is being forced off ShowLink`);
      await unit.pulse('forceLeave', { payload: Buffer.from(cid, 'hex') });
      this.emitAll();
      return;
    }
    if (CHANNEL_IDS.has(id)) {
      if (typeof value !== 'boolean') throw bad('true or false');
      const mask = this.#mask();
      if (mask === null) throw new HttpError(503, 'device_unavailable', 'the available channels have not been read yet');
      const next = value ? mask | (1 << CHANNEL_IDS.get(id)) : mask & ~(1 << CHANNEL_IDS.get(id));
      if (!next) throw bad('at least one channel left on');
      const result = await unit.write('channelMask', next >>> 0);
      if (result.value !== null) this.state.channelMask = result.value;
      if (result.refused !== undefined || !result.ok) this.log('warn', `${propertyId}: the access point did not take the channel change; it reads ${JSON.stringify(result.value)}`);
      this.emitAll();
      return;
    }
    const prop = AD610_BY_ID.get(id);
    if (!prop?.write || !hasProp(prop, this.model) || unit.lacking.has(id)) throw new HttpError(400, 'unknown_property', `No setting ${propertyId} on this ${this.model}`);
    const reason = valueError(prop, value);
    if (reason) throw bad(reason);
    if (prop.staged) {
      // held until Apply: nothing is sent to the unit yet
      this.staged[id] = value;
      this.emitAll();
      return;
    }
    if (id === 'networkId') this.log('warn', `${this.host}: changing the ShowLink network ID; every pack and transmitter on the old one re-pairs`);
    if (id === 'preferredHostId') this.log('warn', `${this.host}: changing the preferred access point ID; the portables on ShowLink lose their connection briefly to apply it`);
    const result = await unit.write(id, value);
    if (result.value !== null) this.state[id] = result.value;
    if (result.refused !== undefined) this.log('warn', `${propertyId}: the access point refused ${JSON.stringify(value)} (SET_FAIL ${result.refused})`);
    else if (result.value === null) this.log('warn', `${propertyId}: no read-back from the access point; state unconfirmed`);
    else if (!result.ok) this.log('warn', `${propertyId}: the access point did not take ${JSON.stringify(value)}; it reads ${JSON.stringify(result.value)}`);
    // the unit is the truth: report what it holds, whether or not that is what was asked
    this.emitAll();
  }
}
