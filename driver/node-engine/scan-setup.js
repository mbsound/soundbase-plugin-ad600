// What the engine sends to open a session and arm a scan, and in what form.
//
// The device is given the same sequence of command blocks Wireless Workbench
// gives it (scan-setup-data.js), with these differences, each of which the
// Python engine this is ported from makes too:
//
//   - the scan configuration block has the range, the resolution, the
//     measurement bandwidth and the antennas of this scan written into it;
//   - the read of the scan id (0x0107010f) is taken out of the sequence, and
//     sent later, on its own, as the claim on the scan;
//   - the two "prepare a frequency list" writes (0x0109002a) are not sent;
//   - for a scan that reaches outside 470–1000 MHz, the subscriptions to scan
//     data are widened to take in the end that does (the Python engine's
//     launcher does this for it);
//   - the blocks that configure and start the scan are held back until the
//     device says it is ready for them;
//   - nothing after the scan start is sent. That tail is the rest of Wireless
//     Workbench's frequency-list transfer, and includes two writes to the
//     device's FTP service switch (0x01010201).
//
// Pure: bytes in, bytes out.

import { ADDR_NUMERIC, ADDR_STRING, DMP, pduDecode, walkPdus } from './acn.js';
import { SCAN_SETUP_HEX } from './scan-setup-data.js';

export const SCAN_SETUP = SCAN_SETUP_HEX.map((hex) => Buffer.from(hex, 'hex'));

const ascii = (text) => Buffer.from(text, 'latin1');
const SCAN_ID_READ = Buffer.from('0107010f', 'hex');
const LIST_EXPORT = Buffer.from('0109002a', 'hex');
const START = Buffer.from('7009020201070103', 'hex');

// A scan setting sits in the configuration block as its name, "/SCAN=0", and
// then its value with nothing in between.
function overwrite(block, name, value) {
  const marker = ascii(`${name}/SCAN=0`);
  const at = block.indexOf(marker);
  if (at < 0) return block;
  const out = Buffer.from(block);
  value.copy(out, at + marker.length);
  return out;
}
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};

/**
 * The scan configuration block for one scan. A setting that is absent or zero
 * is left as Wireless Workbench has it: 470–1000 MHz, 900 kHz delivered
 * resolution, 25 kHz measurement bandwidth, all six antennas.
 */
export function configureScan(
  block,
  { compression, startKhz, stopKhz, bandwidthKhz, curveMask } = {}
) {
  let out = block;
  if (compression)
    out = overwrite(out, 'REAL_TIME_COMPRESSION', u32(compression));
  if (startKhz) out = overwrite(out, 'SCAN_START_FREQ', u32(startKhz));
  if (stopKhz) out = overwrite(out, 'SCAN_STOP_FREQ', u32(stopKhz));
  if (bandwidthKhz)
    out = overwrite(out, 'SCAN_RESOLUTION_BW', u32(bandwidthKhz));
  if (curveMask) out = overwrite(out, 'CURVE_SELECT', u32(curveMask));
  return out;
}

// Replace `from` with `to` wherever it occurs in the property names of a
// block, and correct the two lengths each name is counted in: the two bytes
// before the name (which count themselves) and the PDU's own.
function rename(block, from, to) {
  const grow = to.length - from.length;
  const parts = [];
  let i = 0;
  while (i < block.length) {
    const r = pduDecode(block, i);
    if (!r) {
      parts.push(block.subarray(i));
      break;
    }
    const pdu = block.subarray(i, r.end);
    const pieces = [];
    let count = 0;
    let at0 = 0;
    for (;;) {
      const at = pdu.indexOf(from, at0);
      if (at < 0) break;
      pieces.push(pdu.subarray(at0, at), to);
      at0 = at + from.length;
      count += 1;
    }
    if (!count) {
      parts.push(pdu);
    } else {
      pieces.push(pdu.subarray(at0));
      const body = Buffer.concat(pieces);
      // the name's own length field follows this PDU's vector and address type
      const field =
        r.start - i + (r.flags & 0x4 ? 1 : 0) + (r.flags & 0x2 ? 1 : 0);
      const nameLength = pdu.readUInt16BE(field) + count * grow;
      body[0] = (pdu[0] & 0xf0) | (body.length >> 8);
      body[1] = body.length & 0xff;
      body.writeUInt16BE(nameLength & 0xffff, field);
      parts.push(body);
    }
    i = r.end;
  }
  return Buffer.concat(parts);
}

/**
 * Every "/SCAN=0" in a block rewritten for scan slot `id`: a two-digit id
 * makes the names a byte longer.
 */
export const forScanId = (block, id) =>
  id ? rename(block, ascii('SCAN=0'), ascii(`SCAN=${id}`)) : block;

// index 0 is 174 MHz, 25 kHz an index: the device's own frequency plan
const BASE_KHZ = 174_000;
const IDX_KHZ = 25;
/** what Wireless Workbench's own set-up subscribes to: 470–1000 MHz */
export const PROVEN_DATA = { lo: 11840, hi: 33040 };

/**
 * The frequency indexes to subscribe to scan data for: the band the set-up
 * asks for as it stands, stretched to whichever end of the scan lies outside
 * it. The same rule as `scanDataRange` in ../scan-plan.js and the Python
 * engine's launcher.
 */
export function scanDataRange({ startKhz, stopKhz } = {}) {
  let { lo, hi } = PROVEN_DATA;
  if (startKhz) lo = Math.min(lo, Math.round((startKhz - BASE_KHZ) / IDX_KHZ));
  if (stopKhz) hi = Math.max(hi, Math.round((stopKhz - BASE_KHZ) / IDX_KHZ));
  return { lo: Math.max(lo, 0), hi };
}

/** A block with its scan-data subscriptions made for other indexes. */
export function forScanData(block, { lo, hi }) {
  if (lo === PROVEN_DATA.lo && hi === PROVEN_DATA.hi) return block;
  return rename(
    block,
    ascii(`FREQ_IDX=${PROVEN_DATA.lo}-${PROVEN_DATA.hi}`),
    ascii(`FREQ_IDX=${lo}-${hi}`)
  );
}

/** How many PDUs a block holds, and the vector of the first. */
export function shapeOf(block) {
  let count = 0;
  let i = 0;
  let vector = null;
  while (i + 1 < block.length) {
    const flags = block[i] & 0xf0;
    if (flags !== 0x70 && flags !== 0x10) break;
    const length = ((block[i] & 0x0f) << 8) | block[i + 1];
    if (length < 2 || i + length > block.length) break;
    if (flags === 0x70 && vector === null)
      vector = i + 2 < block.length ? block[i + 2] : null;
    count += 1;
    i += length;
  }
  return { count, vector };
}

/** Is this one of the blocks that configure and start the scan? */
export const isArmBlock = (block) =>
  block.includes(ascii('RF_SCAN:SCAN_')) ||
  block.includes(ascii('RF_SCAN_DATA:RSSI')) ||
  (block.length >= 9 && block.subarray(0, 8).equals(START));

const STATUS_KEYS = [
  'CURRENT_SWEEP_STATUS',
  'CURRENT_SWEEP_ID',
  'CURRENT_STATUS',
];

/** What a block subscribes to: property addresses, and the scan's named ones. */
export function subscriptionsOf(block) {
  const out = [];
  for (const { vector, addrType, data } of walkPdus(block)) {
    if (vector !== DMP.SUBSCRIBE) continue;
    if (addrType === ADDR_STRING) {
      const name = data.toString('latin1');
      const key =
        STATUS_KEYS.find((k) => name.includes(k)) ??
        (name.includes('RF_SCAN_DATA:RSSI') ? 'RF_SCAN_DATA:RSSI' : null);
      if (key) out.push(key);
    } else if (addrType === ADDR_NUMERIC && data.length >= 4) {
      out.push(data.readUInt32BE(0));
    }
  }
  return out;
}

/**
 * A step of the set-up: a block, how many answers it should draw, and which
 * kind of wait follows it. A subscribe is answered by an accept per property
 * and a read by a reply per property; a write is answered by nothing.
 */
function step(block) {
  const { count, vector } = shapeOf(block);
  if (vector === DMP.SUBSCRIBE) return { block, expected: count, kind: 'sub' };
  if (vector === DMP.GET) return { block, expected: count, kind: 'get' };
  return { block, expected: 0, kind: 'set' };
}

/**
 * The set-up for one scan, split into the part that opens the session
 * (`opening`) and the part that configures and starts the scan (`arm`), which
 * is held until the device is ready.
 *
 * @param {object} scan what configureScan takes
 */
export function planSetup(scan) {
  const data = scanDataRange(scan);
  const steps = [];
  for (const original of SCAN_SETUP) {
    const block = forScanData(configureScan(original, scan), data);
    if (block.includes(SCAN_ID_READ) || block.includes(LIST_EXPORT)) continue;
    steps.push(step(block));
  }
  const firstArm = steps.findIndex((s) => isArmBlock(s.block));
  if (firstArm < 0) return { opening: steps, arm: [] };
  return {
    opening: steps.slice(0, firstArm),
    arm: steps.slice(firstArm).filter((s) => isArmBlock(s.block)),
  };
}
