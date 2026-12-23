// The ShowLink access points' property map: every address the plugin reads or writes, with its
// encoding, range or labels, and whether it is a setting. The AD610 and the AXT610 share it; a
// property the AXT610 does not carry names the models that do. An access point has no channels
// of its own; everything here is addressed plainly.

/** The access points this map describes. */
export const ACCESS_POINT_MODELS = Object.freeze(['AD610', 'AXT610']);
export const AD610_NAME_MAX = 8;
/** ShowLink runs on the 2.4 GHz channels 11 to 26. */
export const CHANNEL_MIN = 11;
export const CHANNEL_MAX = 26;
export const MAX_PORTABLES = 24;

const enumOf = (values, extra = {}) => ({ type: 'enum', values, ...extra });
const bool = Object.freeze({ type: 'bool' });
const num = (type, min, max, step = 1, extra = {}) => ({ type, min, max, step, ...extra });

/**
 * Every property.
 *   write    a setting the plugin offers for editing (`staged`: held until Apply)
 *   action   a write-only object: writing 1 does something, there is nothing to read back
 *   group    the dialog section of a setting
 *   models   the access points that carry it; left out, every one does
 *   newer    newer firmware only: read once at connect, and left out of everything when refused
 *   payload  an action's SET payload: 'none' (empty), 'cid' (a 16-byte component id); else one byte
 */
export const AD610_PROPS = Object.freeze([
  // --- the unit
  { id: 'model', label: 'Model', addr: 0x01000000, type: 'string' },
  { id: 'serial', label: 'Serial', addr: 0x01000002, type: 'string' },
  { id: 'name', label: 'Device ID', addr: 0x01000012, type: 'string', max: AD610_NAME_MAX, write: true, group: 'unit' },
  { id: 'reboot', label: 'Reboot', addr: 0x01000020, type: 'action' },
  { id: 'flash', label: 'Identify', addr: 0x01000021, type: 'action' },
  { id: 'stopFlash', label: 'Stop identify', addr: 0x01000027, type: 'action' },
  { id: 'uptime', label: 'Up', addr: 0x0100002b, type: 'string' },
  // --- the network port
  { id: 'mac', label: 'MAC', addr: 0x01010100, type: 'mac' },
  { id: 'ipMode', label: 'IP mode', addr: 0x01010101, ...enumOf({ 0: 'DHCP', 1: 'Static' }), write: true, staged: true, group: 'network' },
  { id: 'currentIp', label: 'IP address', addr: 0x01010102, type: 'ip4' },
  { id: 'currentSubnet', label: 'Subnet mask', addr: 0x01010103, type: 'ip4' },
  { id: 'currentGateway', label: 'Gateway', addr: 0x01010104, type: 'ip4' },
  { id: 'staticIp', label: 'Static IP address', addr: 0x01010105, type: 'ip4', write: true, staged: true, group: 'network' },
  { id: 'staticSubnet', label: 'Static subnet mask', addr: 0x01010106, type: 'ip4', write: true, staged: true, group: 'network', mask: true },
  { id: 'staticGateway', label: 'Static gateway', addr: 0x01010107, type: 'ip4', write: true, staged: true, group: 'network', gateway: true },
  // --- ShowLink
  { id: 'channelMask', label: 'Available channels', addr: 0x01020103, type: 'channels', write: true, group: 'showlink' },
  { id: 'channelMode', label: 'Channel selection', addr: 0x01020108, ...enumOf({ 0: 'Manual', 1: 'Automatic' }), write: true, group: 'showlink' },
  { id: 'currentChannel', label: 'Current channel', addr: 0x01020109, ...num('u8', CHANNEL_MIN, CHANNEL_MAX) },
  { id: 'manualChannel', label: 'Manual channel', addr: 0x0102010a, ...num('u8', CHANNEL_MIN, CHANNEL_MAX), write: true, group: 'showlink' },
  { id: 'showLinkPower', label: 'ShowLink power', addr: 0x0102010d, ...enumOf({ 0: 'Normal', 2: 'High' }), write: true, group: 'showlink' },
  { id: 'associated', label: 'Connected portables', addr: 0x01021000, ...num('u8', 0, 255) },
  { id: 'maxAssociated', label: 'Portable capacity', addr: 0x01021003, ...num('u8', 0, 255) },
  // every pack and transmitter on this network id re-pairs when it changes
  { id: 'networkId', label: 'ShowLink network ID', addr: 0x01021025, type: 'hex16', write: true, group: 'showlink', models: ['AD610'] },
  // newer AD610 firmware: the host id portables may prefer, and commands that take portables off ShowLink
  // the access point's own ID, which its portables may prefer: Open (255 on the wire) or 0 to 254
  { id: 'preferredHostId', label: 'Preferred Access Point ID', addr: 0x01021040, ...num('u8', 0, 255), write: true, group: 'showlink', models: ['AD610'], newer: true },
  { id: 'forceLeave', label: 'Force Portable Off', addr: 0x01021051, type: 'action', payload: 'cid', models: ['AD610'], newer: true },
  { id: 'forceAllLeave', label: 'Force All Portables Off', addr: 0x01021052, type: 'action', payload: 'none', models: ['AD610'], newer: true },
  { id: 'unsupportedDevice', label: 'Unsupported device', addr: 0x01021030, ...bool, models: ['AD610'] },
  { id: 'acnStatus', label: 'Control network', addr: 0x01030000, ...enumOf({ 0: 'No other ACN device on the network', 1: 'Other ACN devices discovered' }) },
  { id: 'proxied', label: 'Proxied devices', addr: 0x01030300, ...num('u16', 0, 65535), models: ['AD610'] },
  { id: 'powerSource', label: 'Power', addr: 0x010f0001, ...enumOf({ 2: 'External DC', 4: 'PoE' }) },
  { id: 'networkLock', label: 'Network lock', addr: 0x01200011, ...bool },
]);

export const AD610_BY_ID = new Map(AD610_PROPS.map((p) => [p.id, p]));
export const AD610_BY_ADDR = new Map(AD610_PROPS.map((p) => [p.addr, p]));

/** The model word of what a unit reports as its model, or of a product: 'AD610', 'AXT610', or null. */
export function modelOf(text) {
  const word = /\b(AXT610|AD610)\b/i.exec(String(text ?? ''))?.[1];
  return word ? word.toUpperCase() : null;
}
/** Whether `model` carries `prop`. */
export const hasProp = (prop, model) => !prop.models || prop.models.includes(model);
/** The properties of one model. */
export const propsFor = (model) => AD610_PROPS.filter((p) => hasProp(p, model));
/** Everything a model can be read for, in one pass. */
export const readIdsFor = (model) => propsFor(model).filter((p) => p.type !== 'action').map((p) => p.id);
/** What moves on its own: pushed by the access point once subscribed, and re-read every refresh. */
const LIVE_IDS = Object.freeze(['currentChannel', 'associated', 'proxied', 'powerSource', 'networkLock', 'unsupportedDevice', 'acnStatus', 'currentIp', 'currentSubnet', 'currentGateway', 'uptime']);
export const liveIdsFor = (model) => LIVE_IDS.filter((id) => hasProp(AD610_BY_ID.get(id), model));
/**
 * The preferred access point ID as the dialog offers it: Open (any; 255 on the wire) first, then
 * the IDs 0 to 254. A command still carries the number.
 */
export const PREFERRED_ID_OPEN = 255;
export const preferredIdValue = () => ({ type: 'enum', options: [PREFERRED_ID_OPEN, ...Array.from({ length: PREFERRED_ID_OPEN }, (_, i) => i)], labels: { [PREFERRED_ID_OPEN]: 'Open' } });
/** The newer firmware's readable properties: probed once at connect, per model. */
export const AD610_NEWER_IDS = Object.freeze(AD610_PROPS.filter((p) => p.newer && p.type !== 'action').map((p) => p.id));
export const AD610_READ_IDS = Object.freeze(readIdsFor('AD610'));
export const AD610_LIVE_IDS = Object.freeze(liveIdsFor('AD610'));
/** The network settings, held until Apply: the static fields first, the mode last. */
export const NETWORK_STAGED_IDS = Object.freeze(['staticIp', 'staticSubnet', 'staticGateway', 'ipMode']);

/** The settings dialog's sections, in order; every one starts folded. */
export const AD610_GROUPS = Object.freeze([
  { id: 'showlink', label: 'ShowLink', collapsed: true },
  { id: 'channels', label: 'Available Channels', collapsed: true },
  { id: 'network', label: 'Network', collapsed: true },
  { id: 'unit', label: 'Unit', collapsed: true },
]);

const SIZES = Object.freeze({ u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4 });
const isCode = (prop, code) => Object.hasOwn(prop.values, code) && !prop.readOnlyCodes?.includes(Number(code));
export const enumOptions = (prop) => Object.keys(prop.values).filter((c) => isCode(prop, c)).map((c) => prop.values[c]);

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const ipBytes = (text) => {
  const m = IPV4.exec(String(text ?? '').trim());
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.every((n) => n >= 0 && n <= 255) ? Buffer.from(octets) : null;
};

/** `"11-15, 20, 25"` of a channel bit mask, bit n for channel n. */
export function formatChannels(mask) {
  const ranges = [];
  for (let start = CHANNEL_MIN; start <= CHANNEL_MAX; start += 1) {
    if (!(mask & (1 << start))) continue;
    let end = start;
    while (end < CHANNEL_MAX && mask & (1 << (end + 1))) end += 1;
    ranges.push(start === end ? String(start) : `${start}-${end}`);
    start = end;
  }
  return ranges.join(', ');
}

/** The bit mask of `"11-15, 20, 25"`; throws RangeError for anything but channels 11 to 26. */
export function parseChannels(text) {
  let mask = 0;
  for (const part of String(text).split(',')) {
    const range = /^(\d{1,2})(?:\s*-\s*(\d{1,2}))?$/.exec(part.trim());
    if (!range) throw new RangeError('channels 11 to 26, for example 11-15, 20, 25');
    const lo = Number(range[1]);
    const hi = Number(range[2] ?? range[1]);
    if (lo < CHANNEL_MIN || hi > CHANNEL_MAX || lo > hi) throw new RangeError('channels 11 to 26, for example 11-15, 20, 25');
    for (let n = lo; n <= hi; n += 1) mask |= 1 << n;
  }
  if (!mask) throw new RangeError('at least one channel from 11 to 26');
  return mask >>> 0;
}

/** The value the access point holds, from its bytes; null when the bytes say nothing usable. */
export function decodeValue(prop, bytes) {
  if (!bytes) return null;
  switch (prop.type) {
    case 'enum':
      return bytes.length === 1 ? (prop.values[bytes[0]] ?? null) : null;
    case 'bool':
      return bytes.length === 1 ? bytes[0] !== 0 : null;
    case 'string': {
      if (bytes.length < 2 || bytes.readUInt16BE(0) !== bytes.length) return null;
      const body = bytes.subarray(2);
      for (const b of body) if (b < 0x20 || b > 0x7e) return null;
      return body.toString('ascii');
    }
    case 'hex16':
      return bytes.length === 2 ? [...bytes.toString('hex').toUpperCase()].join('.') : null;
    case 'ip4':
      return bytes.length === 4 ? [...bytes].join('.') : null;
    case 'mac':
      return bytes.length === 6 ? [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(':') : null;
    case 'channels':
      return bytes.length === 4 ? formatChannels(bytes.readUInt32BE(0)) : null;
    case 'action':
      return null;
    default: {
      const size = SIZES[prop.type];
      if (!size || bytes.length !== size) return null;
      const n = prop.type[0] === 'i' ? bytes.readIntBE(0, size) : bytes.readUIntBE(0, size);
      if (n < prop.min || n > prop.max) return null;
      return n;
    }
  }
}

/** The bytes for a value, whether or not the property is a setting (the fake seeds with this). */
export function encodeRaw(prop, value) {
  switch (prop.type) {
    case 'enum': {
      const byLabel = Object.keys(prop.values).find((c) => prop.values[c] === value && isCode(prop, c));
      const code = byLabel ?? (Number.isInteger(value) && Object.hasOwn(prop.values, value) ? value : null);
      if (code === null) throw new RangeError(`one of ${enumOptions(prop).join(', ')}`);
      return Buffer.of(Number(code));
    }
    case 'bool':
      if (typeof value !== 'boolean') throw new RangeError('true or false');
      return Buffer.of(value ? 1 : 0);
    case 'string': {
      if (typeof value !== 'string' || !/^[ -~]*$/.test(value) || value.length > prop.max || !value.trim())
        throw new RangeError(`1 to ${prop.max} printable ASCII characters`);
      const body = Buffer.from(value, 'ascii');
      const out = Buffer.alloc(2 + body.length);
      out.writeUInt16BE(out.length, 0);
      body.copy(out, 2);
      return out;
    }
    case 'hex16': {
      const hex = String(value).replaceAll('.', '').toUpperCase();
      if (!/^[0-9A-F]{4}$/.test(hex)) throw new RangeError('four hexadecimal digits, for example F.F.F.F');
      return Buffer.from(hex, 'hex');
    }
    case 'ip4': {
      const bytes = ipBytes(value);
      if (!bytes) throw new RangeError('an IPv4 address, for example 192.168.1.20');
      const n = bytes.readUInt32BE(0);
      // only a setting is held to what a network takes; a reading is whatever the unit says
      if (!prop.write) return bytes;
      if (prop.mask) {
        const inverse = ~n >>> 0;
        if (n === 0 || (inverse & (inverse + 1)) !== 0) throw new RangeError('a subnet mask, for example 255.255.255.0');
      } else if (prop.gateway) {
        if (n !== 0 && (bytes[0] === 0 || bytes[0] === 127 || bytes[0] >= 224)) throw new RangeError('a gateway address on the network, or 0.0.0.0 for none');
      } else if (bytes[0] === 0 || bytes[0] === 127 || bytes[0] >= 224) throw new RangeError('a host address, not a loopback, multicast or zero address');
      return bytes;
    }
    case 'mac':
      throw new RangeError('the MAC address is fixed');
    case 'channels': {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(typeof value === 'number' ? value >>> 0 : parseChannels(value), 0);
      return b;
    }
    case 'action':
      return Buffer.of(1);
    default: {
      const size = SIZES[prop.type];
      const n = Number(value);
      if (!size || !Number.isInteger(n) || n < prop.min || n > prop.max || (n - prop.min) % prop.step !== 0)
        throw new RangeError(`a whole number from ${prop.min} to ${prop.max}`);
      const b = Buffer.alloc(size);
      if (prop.type[0] === 'i') b.writeIntBE(n, 0, size);
      else b.writeUIntBE(n, 0, size);
      return b;
    }
  }
}

/** The bytes for a setting's new value, or a RangeError naming what the setting takes. */
export function encodeValue(prop, value) {
  if (!prop?.write) throw new RangeError(`${prop?.id ?? 'this'} is not a setting of the access point`);
  return encodeRaw(prop, value);
}

/** Why `value` is not acceptable for `prop`, or null when it is. */
export function valueError(prop, value) {
  try {
    encodeValue(prop, value);
    return null;
  } catch (err) {
    return err.message;
  }
}

/** The PropertyControl value descriptor of a setting. */
export function valueDescriptor(prop) {
  switch (prop.type) {
    case 'enum':
      return { type: 'enum', options: enumOptions(prop) };
    case 'bool':
      return { type: 'boolean' };
    case 'string':
      return { type: 'string', maxLength: prop.max };
    case 'hex16':
      return { type: 'string', maxLength: 7 };
    case 'ip4':
      return { type: 'string', maxLength: 15, ...(prop.mask ? { format: 'subnetMask' } : { format: 'ipv4' }) };
    case 'channels':
      return { type: 'string', maxLength: 48 };
    default:
      return { type: 'number', min: prop.min, max: prop.max, step: prop.step };
  }
}

/**
 * A plausible access point, as a property store for the fake: `{ id: value }` overrides take the
 * ids above. `model` picks which properties exist: an AXT610 store has none of the AD610-only ones.
 */
export function ad610Defaults(overrides = {}) {
  const model = modelOf(overrides.model) ?? 'AD610';
  const values = {
    model, serial: `${model}000001`, name: model, uptime: '3 days 02:11:40',
    ipMode: 0, currentIp: '192.0.2.9', currentSubnet: '255.255.255.0', currentGateway: '192.0.2.1',
    staticIp: '192.168.1.20', staticSubnet: '255.255.255.0', staticGateway: '0.0.0.0',
    channelMask: 0x07fff800, channelMode: 1, currentChannel: 25, manualChannel: 25, showLinkPower: 0,
    associated: 0, maxAssociated: MAX_PORTABLES, networkId: 'FFFF', preferredHostId: 255, unsupportedDevice: false, acnStatus: 1, proxied: 0, powerSource: 4, networkLock: false,
    ...overrides,
  };
  const store = new Map();
  for (const prop of propsFor(model)) {
    if (!(prop.id in values)) continue;
    if (prop.type === 'mac') {
      store.set(prop.addr, Buffer.from(String(values[prop.id]).replaceAll(':', ''), 'hex'));
      continue;
    }
    store.set(prop.addr, encodeRaw(prop, values[prop.id]));
  }
  if (!('mac' in values)) store.set(AD610_BY_ID.get('mac').addr, Buffer.from('000edd0a0b0c', 'hex'));
  return store;
}
