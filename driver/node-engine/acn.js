// ACN (ANSI E1.17) packet building and parsing, and the session cryptography,
// for the Node scan engine.
//
// A port of the pure functions in engine/ad600_native.py, which were validated
// against a real AD600 by their authors. Everything here is checked against
// the Python byte for byte (__tests__/node-engine.test.js, from vectors the
// Python produced), so the two files should only ever change together.
//
// Layers, outermost first:
//
//   root      preamble + one PDU: vector 1 (SDT), the sender's component id
//   SDT       join / join-accept / leave, and the wrappers that carry data
//   wrapper   channel, sequence numbers, then client blocks
//   client    member id, protocol, association, payload; protocol 1 is SDT
//             management, protocol 0x102 is DMP
//   DMP       encrypted: [01 01][len][8-byte nonce][8-byte block counter]
//             [ciphertext][4-byte tag], the plaintext being DMP PDUs
//
// No I/O and no clock.

import { createCipheriv, createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// session key
// ---------------------------------------------------------------------------

const sha256 = (data) => createHash('sha256').update(data).digest();

const TRI = [
  [0, 0],
  [1, 0],
  [1, 1],
  [2, 0],
  [2, 1],
  [2, 2],
  [3, 0],
  [3, 1],
  [3, 2],
  [3, 3],
];
const CROSS = [
  [0, 3],
  [4, 7],
  [8, 11],
  [12, 15],
  [2, 1],
  [6, 5],
  [10, 9],
  [14, 13],
];

/**
 * The key-derivation function: SHA-256, a data-dependent number of rounds of
 * permutation and rotation, SHA-256 again.
 */
export function skUtil(blob) {
  const h = sha256(blob);
  let state = Buffer.from(h);
  const v = (h[30] << 8) | h[31];
  const rounds = ((v ^ 2) % 7) + 10;
  for (let i = 1; i <= rounds; i += 1) {
    const P = Buffer.from(state.subarray(0, 16));
    const Q = Buffer.from(state.subarray(16, 32));
    const p = [0, 1, 2, 3].map((t) => (i + t) & 3);
    for (const half of [P, Q]) {
      for (const [row, col] of TRI) {
        const a = 4 * row + col;
        const b = 4 * p[col] + p[row];
        const kept = half[a];
        half[a] = half[b];
        half[b] = kept;
      }
    }
    for (const [pi, qi] of CROSS) {
      const kept = P[pi];
      P[pi] = Q[qi];
      Q[qi] = kept;
    }
    P.copy(state, 0);
    Q.copy(state, 16);
    const next = Buffer.alloc(32);
    for (let k = 0; k < 32; k += 1) next[k] = state[k] ^ state[(k + i) % 32];
    state = next;
  }
  return sha256(state);
}

/** The key of a session: both component ids and both channel numbers. */
export const sessionKey = (ourCid, deviceCid, ourChan, deviceChan) => {
  const chans = Buffer.alloc(4);
  chans.writeUInt16LE(ourChan, 0);
  chans.writeUInt16LE(deviceChan, 2);
  return skUtil(Buffer.concat([ourCid, deviceCid, chans])).subarray(0, 16);
};

// ---------------------------------------------------------------------------
// AES-128-CTR over one continuous stream per direction
// ---------------------------------------------------------------------------

/**
 * Encrypt or decrypt `data` as the bytes from position `pos` of a continuous
 * AES-128-CTR stream: a fixed 8-byte nonce, then a 64-bit block counter.
 */
export function aesCtrAt(key, nonce8, pos, data) {
  const iv = Buffer.alloc(16);
  nonce8.copy(iv, 0, 0, 8);
  iv.writeBigUInt64BE(BigInt(Math.floor(pos / 16)) & 0xffffffffffffffffn, 8);
  const cipher = createCipheriv('aes-128-ctr', key, iv);
  const skip = pos % 16;
  if (skip) cipher.update(Buffer.alloc(skip));
  return cipher.update(data);
}

// ---------------------------------------------------------------------------
// PDUs
// ---------------------------------------------------------------------------

/**
 * The PDU starting at `i`: its flags nibble, where its contents start and
 * where it ends, or null when there is not a whole one there.
 */
export function pduDecode(b, i) {
  if (i + 2 > b.length) return null;
  const flags = b[i] >> 4;
  let length;
  let start;
  if (flags & 0x8) {
    if (i + 3 > b.length) return null;
    length = ((b[i] & 0x0f) << 16) | (b[i + 1] << 8) | b[i + 2];
    start = i + 3;
  } else {
    length = ((b[i] & 0x0f) << 8) | b[i + 1];
    start = i + 2;
  }
  if (length < start - i || i + length > b.length) return null;
  return { flags, start, end: i + length };
}

/** One PDU with a one-byte vector and a 12-bit length. */
export function pduEncode(vector, data = Buffer.alloc(0)) {
  const total = 3 + data.length;
  if (total > 0x0fff) throw new Error('PDU too long for a 12-bit length');
  return Buffer.concat([
    Buffer.from([0x70 | (total >> 8), total & 0xff, vector]),
    data,
  ]);
}

const u16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n & 0xffff);
  return b;
};
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};

const ROOT_PREAMBLE = Buffer.concat([
  Buffer.from([0x00, 0x10, 0x00, 0x00]),
  Buffer.from('ASC-E1.17\0\0\0', 'latin1'),
]);

export function rootWrap(srcCid, sdtPdu) {
  const inner = Buffer.concat([u32(1), srcCid, sdtPdu]);
  const total = 2 + inner.length;
  return Buffer.concat([
    ROOT_PREAMBLE,
    Buffer.from([0x70 | (total >> 8), total & 0xff]),
    inner,
  ]);
}

/** A datagram's sender and SDT contents, or null when it is not ACN. */
export function rootParse(packet) {
  if (
    packet.length < 18 ||
    packet.subarray(4, 13).toString('latin1') !== 'ASC-E1.17'
  )
    return null;
  const r = pduDecode(packet, 16);
  if (!r) return null;
  return {
    cid: packet.subarray(r.start + 4, r.start + 20),
    sdt: packet.subarray(r.start + 20, r.end),
  };
}

// ---------------------------------------------------------------------------
// SDT
// ---------------------------------------------------------------------------

export const SDT = {
  RELIABLE: 1,
  UNRELIABLE: 2,
  JOIN: 4,
  JOIN_REFUSE: 5,
  JOIN_ACCEPT: 6,
  LEAVING: 7,
  NAK: 8,
};
export const PROTO_SDT = 1;
export const PROTO_DMP = 0x102;

const JOIN_PARAMS = Buffer.from([
  0x00, 0x05, 0x00, 0x00, 0x02, 0x00, 0x32, 0x00, 0x14, 0xff,
]);

/** A join: the reliable sequence starts at the channel number. */
export function buildJoin(srcCid, memberCid, chan, mid = 1) {
  const seq = u32(chan & 0xffff);
  return rootWrap(
    srcCid,
    pduEncode(
      SDT.JOIN,
      Buffer.concat([
        memberCid,
        u16(mid),
        u16(chan),
        Buffer.alloc(2),
        seq,
        seq,
        JOIN_PARAMS,
      ])
    )
  );
}

export function buildJoinAccept(
  srcCid,
  leaderCid,
  leaderChan,
  relSeq,
  recipChan,
  mid = 1
) {
  return rootWrap(
    srcCid,
    pduEncode(
      SDT.JOIN_ACCEPT,
      Buffer.concat([
        leaderCid,
        u16(leaderChan),
        u16(mid),
        Buffer.alloc(2),
        u16(relSeq),
        u16(recipChan),
      ])
    )
  );
}

export function clientBlock(mid, proto, assoc, payload) {
  const body = Buffer.concat([u16(mid), u32(proto), u16(assoc), payload]);
  const total = 2 + body.length;
  return Buffer.concat([
    Buffer.from([0x70 | (total >> 8), total & 0xff]),
    body,
  ]);
}

export const TRAILER = {
  PLAIN: Buffer.from([0xff, 0xff, 0xff, 0xff, 0x00, 0x00]),
  FIRST: Buffer.from([0xff, 0xff, 0x00, 0x00, 0x00, 0x00]),
  /** "acknowledge my reliable stream" */
  ACK_REQUEST: Buffer.from([0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
};

export function buildWrapper(
  srcCid,
  chan,
  total,
  rel,
  oldest,
  blocks,
  reliable = true,
  trailer = TRAILER.PLAIN
) {
  return rootWrap(
    srcCid,
    pduEncode(
      reliable ? SDT.RELIABLE : SDT.UNRELIABLE,
      Buffer.concat([
        u16(chan),
        u32(total),
        u32(rel),
        u32(oldest),
        trailer,
        ...blocks,
      ])
    )
  );
}

/** A wrapper's header and its client blocks as `{ proto, payload }`. */
export function parseWrapper(vdata) {
  if (vdata.length < 20) return null;
  const blocks = [];
  const body = vdata.subarray(20);
  let j = 0;
  while (j < body.length) {
    const r = pduDecode(body, j);
    if (!r) break;
    const inner = body.subarray(r.start, r.end);
    let q = r.flags & 0x4 ? 2 : 0;
    const proto =
      r.flags & 0x2 && inner.length >= q + 6 ? inner.readUInt32BE(q) : null;
    q += r.flags & 0x2 ? 6 : 0;
    blocks.push({ proto, payload: inner.subarray(q) });
    j = r.end;
  }
  return {
    chan: vdata.readUInt16BE(0),
    total: vdata.readUInt32BE(2),
    rel: vdata.readUInt32BE(6),
    oldest: vdata.readUInt32BE(10),
    blocks,
  };
}

/** SDT management PDUs, carried in protocol-1 client blocks. */
export const mgmt = {
  ack: (seq) => pduEncode(0x0e, u32(seq)),
  declare: () => pduEncode(0x09, u32(PROTO_DMP)),
  accept: () => pduEncode(0x0a, u32(PROTO_DMP)),
  disconnect: () => pduEncode(0x0c, u32(PROTO_DMP)),
  leaving: () => pduEncode(0x07),
};

// ---------------------------------------------------------------------------
// the authentication tag
// ---------------------------------------------------------------------------

// prettier-ignore
const FTABLE = Buffer.from([
  0xa3,0xd7,0x09,0x83,0xf8,0x48,0xf6,0xf4,0xb3,0x21,0x15,0x78,0x99,0xb1,0xaf,0xf9,
  0xe7,0x2d,0x4d,0x8a,0xce,0x4c,0xca,0x2e,0x52,0x95,0xd9,0x1e,0x4e,0x38,0x44,0x28,
  0x0a,0xdf,0x02,0xa0,0x17,0xf1,0x60,0x68,0x12,0xb7,0x7a,0xc3,0xe9,0xfa,0x3d,0x53,
  0x96,0x84,0x6b,0xba,0xf2,0x63,0x9a,0x19,0x7c,0xae,0xe5,0xf5,0xf7,0x16,0x6a,0xa2,
  0x39,0xb6,0x7b,0x0f,0xc1,0x93,0x81,0x1b,0xee,0xb4,0x1a,0xea,0xd0,0x91,0x2f,0xb8,
  0x55,0xb9,0xda,0x85,0x3f,0x41,0xbf,0xe0,0x5a,0x58,0x80,0x5f,0x66,0x0b,0xd8,0x90,
  0x35,0xd5,0xc0,0xa7,0x33,0x06,0x65,0x69,0x45,0x00,0x94,0x56,0x6d,0x98,0x9b,0x76,
  0x97,0xfc,0xb2,0xc2,0xb0,0xfe,0xdb,0x20,0xe1,0xeb,0xd6,0xe4,0xdd,0x47,0x4a,0x1d,
  0x42,0xed,0x9e,0x6e,0x49,0x3c,0xcd,0x43,0x27,0xd2,0x07,0xd4,0xde,0xc7,0x67,0x18,
  0x89,0xcb,0x30,0x1f,0x8d,0xc6,0x8f,0xaa,0xc8,0x74,0xdc,0xc9,0x5d,0x5c,0x31,0xa4,
  0x70,0x88,0x61,0x2c,0x9f,0x0d,0x2b,0x87,0x50,0x82,0x54,0x64,0x26,0x7d,0x03,0x40,
  0x34,0x4b,0x1c,0x73,0xd1,0xc4,0xfd,0x3b,0xcc,0xfb,0x7f,0xab,0xe6,0x3e,0x5b,0xa5,
  0xad,0x04,0x23,0x9c,0x14,0x51,0x22,0xf0,0x29,0x79,0x71,0x7e,0xff,0x8c,0x0e,0xe2,
  0x0c,0xef,0xbc,0x72,0x75,0x6f,0x37,0xa1,0xec,0xd3,0x8e,0x62,0x8b,0x86,0x10,0xe8,
  0x08,0x77,0x11,0xbe,0x92,0x4f,0x24,0xc5,0x32,0x36,0x9d,0xcf,0xf3,0xa6,0xbb,0xac,
  0x5e,0x6c,0xa9,0x13,0x57,0x25,0xb5,0xe3,0xbd,0xa8,0x3a,0x01,0x05,0x59,0x2a,0x46,
]);

function g(key10, k, w) {
  const g1 = (w >> 8) & 0xff;
  const g2 = w & 0xff;
  const g3 = FTABLE[g2 ^ key10[(4 * k) % 10]] ^ g1;
  const g4 = FTABLE[g3 ^ key10[(4 * k + 1) % 10]] ^ g2;
  const g5 = FTABLE[g4 ^ key10[(4 * k + 2) % 10]] ^ g3;
  const g6 = FTABLE[g5 ^ key10[(4 * k + 3) % 10]] ^ g4;
  return ((g5 << 8) | g6) & 0xffff;
}

/** SKIP32 in twelve rounds, encrypting. */
export function skip32(key10, block32) {
  let k = 0;
  let wl = (block32 >>> 16) & 0xffff;
  let wr = block32 & 0xffff;
  for (let round = 0; round < 6; round += 1) {
    wr = (wr ^ g(key10, k, wl) ^ k) & 0xffff;
    k += 1;
    wl = (wl ^ g(key10, k, wr) ^ k) & 0xffff;
    k += 1;
  }
  return ((wr << 16) | wl) >>> 0;
}

// CRC-32 as zlib computes it. Written out because zlib.crc32 is not in every
// Node this plugin may be run under.
const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(data) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1)
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The four bytes that follow an encrypted block: SKIP32 of its CRC-32. */
export const authTag = (key, message) =>
  u32(skip32(key.subarray(0, 10), crc32(message)));

// ---------------------------------------------------------------------------
// DMP
// ---------------------------------------------------------------------------

export const DMP = {
  GET: 1,
  SET: 2,
  GET_REPLY: 3,
  EVENT: 4,
  SUBSCRIBE: 7,
  GET_FAIL: 9,
  SET_FAIL: 10,
  SUB_ACCEPT: 12,
  SUB_REJECT: 13,
};
export const DMP_NAMES = {
  1: 'GET',
  2: 'SET',
  3: 'GET_REPLY',
  4: 'EVENT',
  7: 'SUBSCRIBE',
  9: 'GET_FAIL',
  10: 'SET_FAIL',
  12: 'SUB_ACCEPT',
  13: 'SUB_REJECT',
};
/** address type: one absolute four-byte address */
export const ADDR_NUMERIC = 0x02;
/** address type: a property named by a string */
export const ADDR_STRING = 0x07;

const DMP_VECTORS = new Set([1, 2, 3, 4, 5, 6, 7, 9, 10, 12, 13]);

/** One DMP PDU addressed by number. */
export function dmpPdu(vector, addr, value = Buffer.alloc(0)) {
  const body = Buffer.concat([
    Buffer.from([vector, ADDR_NUMERIC]),
    u32(addr),
    Buffer.from(value),
  ]);
  let total = 2 + body.length;
  if (total <= 0x0fff)
    return Buffer.concat([
      Buffer.from([0x70 | (total >> 8), total & 0xff]),
      body,
    ]);
  total = 3 + body.length;
  return Buffer.concat([
    Buffer.from([0xf0 | (total >> 16), (total >> 8) & 0xff, total & 0xff]),
    body,
  ]);
}

/**
 * Does `pt` start with a well-formed DMP PDU? This is how a decryption at a
 * guessed stream position is told from noise. A continuation PDU (no vector
 * of its own, as the device sends for large scan events) only counts when the
 * caller already trusts the position, and only if it holds scan data.
 */
export function validDmpHead(
  pt,
  exactLength = null,
  allowContinuation = false
) {
  if (!pt.length) return false;
  const nibble = pt[0] >> 4;
  if (allowContinuation && [0x1, 0x3, 0x5, 0x9, 0xb, 0xd].includes(nibble)) {
    const r = pduDecode(pt, 0);
    if (!r) return false;
    if (exactLength !== null && r.end > exactLength) return false;
    return !(r.flags & 0x4) && pt.includes('RF_SCAN', 0, 'latin1');
  }
  if (nibble !== 0x7 && nibble !== 0xf) return false;
  const r = pduDecode(pt, 0);
  if (!r) return false;
  if (r.end < r.start + 2) return false;
  if (exactLength !== null && r.end > exactLength) return false;
  const vector = pt[r.start];
  if (!DMP_VECTORS.has(vector)) return false;
  const addrType = pt[r.start + 1];
  if (
    addrType !== ADDR_NUMERIC &&
    addrType !== ADDR_STRING &&
    ![9, 10, 13].includes(vector)
  )
    return false;
  return true;
}

/**
 * Where in the continuous stream `ct` decrypts to a DMP PDU, searching from
 * `hint` itself, then 64 bytes back and 2048 forward of it.
 */
export function findCtrPos(key, nonce8, ct, hint, back = 64, forward = 2048) {
  const lo = Math.max(0, hint - back);
  const hi = hint + forward;
  // the keystream for every candidate position, generated once
  const stream = aesCtrAt(key, nonce8, lo, Buffer.alloc(hi - lo + ct.length));
  const at = (pos) => {
    const pt = Buffer.alloc(ct.length);
    const off = pos - lo;
    for (let i = 0; i < ct.length; i += 1) pt[i] = ct[i] ^ stream[off + i];
    return pt;
  };
  const first = at(hint);
  if (validDmpHead(first, ct.length)) return { pos: hint, plaintext: first };
  for (let pos = lo; pos < hi; pos += 1) {
    if (pos === hint) continue;
    // the first byte decides most candidates without decrypting the rest
    const head = (ct[0] ^ stream[pos - lo]) >> 4;
    if (head !== 0x7 && head !== 0xf) continue;
    const pt = at(pos);
    if (validDmpHead(pt, ct.length)) return { pos, plaintext: pt };
  }
  return null;
}

/**
 * Every DMP PDU in a block as `{ vector, addrType, data, flags }`. A PDU
 * without a vector or an address type of its own inherits the previous one's.
 */
export function walkPdus(block) {
  const out = [];
  let i = 0;
  let vector = null;
  let addrType = null;
  while (i < block.length) {
    const r = pduDecode(block, i);
    if (!r) break;
    let j = r.start;
    if (r.flags & 0x4) {
      vector = block[j];
      j += 1;
    }
    if (r.flags & 0x2) {
      addrType = block[j];
      j += 1;
    }
    out.push({
      vector,
      addrType,
      data: block.subarray(j, r.end),
      flags: r.flags,
    });
    i = r.end;
  }
  return out;
}

const RF_SCAN =
  /&?RF_SCAN_DATA:RSSI\/SCAN=\d+\/CURVE_IDX=(\d+)\/FREQ_IDX=(\d+)-(\d+)(?:;(\d+))?/;

/**
 * A scan event: which curve, which frequency indexes, and the levels as the
 * device sent them (int16 big-endian, tenths of a dBm). Null for anything
 * else.
 *
 *   [PDU length][04 EVENT][07][2-byte key length][key][5 bytes][levels…]
 */
export function parseRfScanData(dec) {
  if (dec.length < 7) return null;
  const keyLength = dec.readUInt16BE(4);
  const m = RF_SCAN.exec(dec.subarray(6, 6 + keyLength + 2).toString('latin1'));
  if (!m) return null;
  const levels = dec.subarray(6 + keyLength + 5);
  return {
    curve: Number(m[1]),
    lo: Number(m[2]),
    hi: Number(m[3]),
    // whole samples only
    raw: levels.subarray(0, levels.length & ~1),
  };
}

/** For an event on a string-named property: its name and its value. */
export function stringEvent(dec) {
  if (dec.length < 6 || dec[2] !== DMP.EVENT || dec[3] !== ADDR_STRING)
    return null;
  const keyLength = dec[5];
  if (6 + keyLength > dec.length) return null;
  return {
    key: dec.subarray(6, 6 + keyLength).toString('latin1'),
    value: dec.subarray(6 + keyLength),
  };
}
