// A pretend AD600 that speaks the session protocol, for testing scan engines.
//
// fake-engine.js stands in for the engine, so the plugin can be tested with
// no engine at all. This stands in for the device, so an engine can be: it
// listens on a loopback UDP port, takes a join, agrees a key, answers reads
// and subscriptions, grants or refuses the scan, and streams scan events once
// the scan is started. It also keeps everything the controller sent it,
// decrypted, which is what lets a session be compared with a recorded one:
// given the same device, the engine should send the same things in the same
// order.
//
// It is a test double, not a model of an AD600.
//
// Options:
//
//   owner       false: the scan belongs to someone else, and the claim on it
//               is refused
//   aligned     true (default): each encrypted block starts on a 16-byte
//               boundary of the stream, at the position it states. false: the
//               stream is continuous and the stated position is rounded up,
//               as a controller sends
//   passMs      time between passes of scan data
//   tilePoints  points per scan event

import dgram from 'node:dgram';
import { randomBytes } from 'node:crypto';
import {
  ADDR_NUMERIC,
  ADDR_STRING,
  DMP,
  PROTO_DMP,
  PROTO_SDT,
  SDT,
  aesCtrAt,
  authTag,
  buildJoin,
  buildJoinAccept,
  buildWrapper,
  clientBlock,
  dmpPdu,
  mgmt,
  parseWrapper,
  pduDecode,
  rootParse,
  sessionKey,
  walkPdus,
} from './node-engine/acn.js';

const SCAN_ID = 0x0107010f;
const SCAN_READY = 0x01070137;
const START = 0x01070103;
const BIAS = 0x01070470;

const u16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n & 0xffff);
  return b;
};

// what a read of a property returns; anything not here reads as one zero byte
const VALUES = new Map([
  [0x01000012, Buffer.from('FOH AD600')],
  [0x01000004, Buffer.from([0, 1, 0, 3, 0, 2, 0, 0])],
  [0x01000024, Buffer.from([41])],
  [0x01070221, Buffer.from(';200;25')],
  ...[0, 1, 2, 3, 4, 5].flatMap((port) => [
    [BIAS + port, Buffer.from([1])],
    [0x010704d0 + port, Buffer.from([2])],
    [0x01070440 + port, Buffer.from('470000-1000000')],
  ]),
]);

/** A level for one point of one curve: the same every time it is asked for. */
export const fakeLevelTenths = (curve, index) =>
  -1000 - curve * 10 + ((index * 37 + curve * 11) % 400);

export async function startFakeDevice({
  owner = true,
  aligned = true,
  passMs = 30,
  tilePoints = 300,
} = {}) {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));

  const cid = Buffer.from('ad600001000011dda000000eddcccccc', 'hex');
  const chan = 0x0001;
  const values = new Map(VALUES);
  /** everything the controller sent, in order, decrypted */
  const received = [];
  const waiters = [];

  let peer = null;
  let peerCid = null;
  let peerChan = null;
  let key = null;
  let totalSeq = chan + 1;
  let relSeq = chan;
  let firstRel = null;
  // the controller's counters as last seen, 32-bit; a packet from before them is from the past
  let peerTotal = null;
  let peerRel = null;
  let stale = 0;
  let rxPos = 0;
  const txNonce = randomBytes(8);
  let txPos = 0;
  let scan = {
    startKhz: 470_000,
    stopKhz: 1_000_000,
    compression: 36,
    mask: 0x7e,
  };
  let stream = null;
  let badTags = 0;

  const note = (entry) => {
    received.push(entry);
    for (const waiter of [...waiters]) {
      if (!waiter.test(received)) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  };
  const send = (packet) => {
    if (peer) socket.send(packet, peer.port, peer.address, () => {});
  };
  const sendReliable = (blocks) => {
    const total = totalSeq;
    totalSeq = (totalSeq + 1) >>> 0;
    relSeq = (relSeq + 1) >>> 0;
    firstRel ??= relSeq;
    send(buildWrapper(cid, chan, total, relSeq, firstRel, blocks, true));
  };
  const sendDmp = (pdu) => {
    if (aligned) txPos = Math.ceil(txPos / 16) * 16;
    const pos = txPos;
    const ct = aesCtrAt(key, txNonce, pos, pdu);
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor((pos + 15) / 16)));
    txPos += pdu.length;
    const block = Buffer.concat([
      Buffer.from([0x01, 0x01]),
      u16(16 + pdu.length),
      txNonce,
      counter,
      ct,
    ]);
    sendReliable([
      clientBlock(1, PROTO_DMP, 0, Buffer.concat([block, authTag(key, block)])),
    ]);
  };

  // several answers in one block: the first PDU carries the vector and the
  // address type, the rest inherit them
  const batch = (vector, items) => {
    const parts = items.map(({ addr, value = Buffer.alloc(0) }, i) => {
      const body = Buffer.alloc(4 + value.length);
      body.writeUInt32BE(addr, 0);
      value.copy(body, 4);
      if (i === 0) return dmpPdu(vector, addr, value);
      const length = 2 + body.length;
      return Buffer.concat([
        Buffer.from([0x10 | (length >> 8), length & 0xff]),
        body,
      ]);
    });
    return Buffer.concat(parts);
  };
  const named = (vector, name, value = Buffer.alloc(0)) => {
    const body = Buffer.concat([
      Buffer.from([vector, ADDR_STRING]),
      u16(name.length),
      name,
      value,
    ]);
    const length = 2 + body.length;
    return Buffer.concat([
      Buffer.from([0x70 | (length >> 8), length & 0xff]),
      body,
    ]);
  };

  function scanEvent(curve, lo, hi, levels) {
    const name = Buffer.from(
      `RF_SCAN_DATA:RSSI/SCAN=0/CURVE_IDX=${curve}/FREQ_IDX=${lo}-${hi};${scan.compression}`
    );
    const data = Buffer.alloc(5 + levels.length * 2);
    data[4] = 2;
    levels.forEach((level, i) => data.writeInt16BE(level, 5 + i * 2));
    return named(DMP.EVENT, name, data);
  }

  function startStreaming() {
    if (stream) return;
    const lo = Math.round((scan.startKhz - 174_000) / 25);
    const hi = Math.round((scan.stopKhz - 174_000) / 25);
    const points = Math.floor((hi - lo) / scan.compression);
    const curves = [1, 2, 3, 4, 5, 6].filter((c) => scan.mask & (1 << c));
    stream = setInterval(() => {
      for (const curve of curves) {
        for (let first = 0; first < points - 1; first += tilePoints) {
          const last = Math.min(first + tilePoints, points - 1);
          const levels = [];
          for (let k = first; k <= last; k += 1)
            levels.push(fakeLevelTenths(curve, k));
          sendDmp(
            scanEvent(
              curve,
              lo + first * scan.compression,
              lo + last * scan.compression,
              levels
            )
          );
        }
      }
    }, passMs);
  }

  // a scan setting in the configuration block: its name, then four bytes
  function readSetting(name, text, data) {
    const at = text.indexOf(`${name}/SCAN=0`);
    if (at < 0) return null;
    return data.readUInt32BE(at + name.length + 7);
  }

  function onDmp(plaintext) {
    const pdus = walkPdus(plaintext);
    const numeric = pdus.filter(
      (p) => p.addrType === ADDR_NUMERIC && p.data.length >= 4
    );
    const addrOf = (p) => p.data.readUInt32BE(0);
    const [first] = pdus;
    if (!first) return;

    if (first.vector === DMP.GET) {
      const claim = numeric.find((p) => addrOf(p) === SCAN_ID);
      if (claim && !owner) {
        // the read is refused
        sendDmp(dmpPdu(DMP.GET_FAIL, SCAN_ID));
        return;
      }
      sendDmp(
        batch(
          DMP.GET_REPLY,
          numeric.map((p) => ({
            addr: addrOf(p),
            value: values.get(addrOf(p)) ?? Buffer.from([0]),
          }))
        )
      );
      if (claim) sendDmp(dmpPdu(DMP.EVENT, SCAN_READY, Buffer.from([0x0e])));
    } else if (first.vector === DMP.SUBSCRIBE) {
      if (numeric.length)
        sendDmp(
          batch(
            DMP.SUB_ACCEPT,
            numeric.map((p) => ({ addr: addrOf(p) }))
          )
        );
      for (const p of pdus.filter((q) => q.addrType === ADDR_STRING))
        sendDmp(
          named(DMP.SUB_ACCEPT, p.data.subarray(2, 2 + p.data.readUInt16BE(0)))
        );
    } else if (first.vector === DMP.SET) {
      for (const p of pdus) {
        if (p.addrType === ADDR_STRING) {
          const text = p.data.toString('latin1');
          const take = (name, field) => {
            const value = readSetting(name, text, p.data);
            if (value !== null) scan[field] = value;
          };
          take('SCAN_START_FREQ', 'startKhz');
          take('SCAN_STOP_FREQ', 'stopKhz');
          take('REAL_TIME_COMPRESSION', 'compression');
          take('CURVE_SELECT', 'mask');
          continue;
        }
        if (p.data.length < 4) continue;
        const addr = addrOf(p);
        const value = p.data.subarray(4);
        if (addr === START) startStreaming();
        else if (addr >= BIAS && addr <= BIAS + 5 && value.length === 1) {
          values.set(addr, Buffer.from(value));
          sendDmp(dmpPdu(DMP.EVENT, addr, value));
        }
      }
    }
  }

  function onWrapper(vector, vdata) {
    const wrapper = parseWrapper(vdata);
    if (!wrapper) return;
    const reliable = vector === SDT.RELIABLE;
    // The counters are 32-bit and only ever go up. A wrapper whose total sequence is not newer
    // than the last one, or a reliable one whose sequence is not newer, is from the past and is
    // dropped: what the AD600 does when a controller wraps its counters at 16 bits.
    const newer = (a, b) => ((a - b) >>> 0) - 1 < 0x7fffffff;
    if (peerTotal !== null && !newer(wrapper.total, peerTotal)) {
      stale += 1;
      return;
    }
    peerTotal = wrapper.total;
    if (reliable) {
      if (peerRel !== null && !newer(wrapper.rel, peerRel)) {
        stale += 1;
        return;
      }
      peerRel = wrapper.rel;
    }
    const entry = {
      reliable,
      rel: (wrapper.rel - peerChan) >>> 0,
      oldest: (wrapper.oldest - peerChan) >>> 0,
      trailer: vdata.subarray(14, 20).toString('hex'),
      blocks: [],
    };
    for (const { proto, payload } of wrapper.blocks) {
      if (proto === PROTO_DMP && key && payload[0] === 0x01) {
        const length = payload.readUInt16BE(2);
        const core = payload.subarray(0, 4 + length);
        const ct = payload.subarray(20, 4 + length);
        if (
          !authTag(key, core).equals(payload.subarray(4 + length, 8 + length))
        )
          badTags += 1;
        const plaintext = aesCtrAt(key, payload.subarray(4, 12), rxPos, ct);
        entry.blocks.push({
          dmp: plaintext.toString('hex'),
          counter:
            Number(payload.readBigUInt64BE(12)) - Math.floor((rxPos + 15) / 16),
        });
        rxPos += ct.length;
        onDmp(plaintext);
      } else {
        entry.blocks.push({ sdt: payload.toString('hex') });
        // the controller declares DMP: declare it back, and accept its own
        if (payload.subarray(0, 3).equals(Buffer.from([0x70, 0x07, 0x09])))
          sendReliable([
            clientBlock(1, PROTO_SDT, peerChan, mgmt.declare()),
            clientBlock(1, PROTO_SDT, peerChan, mgmt.accept()),
          ]);
      }
    }
    // acknowledgements come at times of the engine's choosing: not compared
    if (reliable) note(entry);
    else note({ reliable: false });
  }

  socket.on('message', (data, from) => {
    const root = rootParse(data);
    if (!root) return;
    let off = 0;
    while (off < root.sdt.length) {
      const r = pduDecode(root.sdt, off);
      if (!r) break;
      off = r.end;
      const vector = root.sdt[r.start];
      const vdata = root.sdt.subarray(r.start + 1, r.end);
      if (vector === SDT.JOIN) {
        peer = from;
        peerCid = Buffer.from(root.cid);
        peerChan = vdata.readUInt16BE(18);
        // the channel is the controller's choice; everything else is fixed
        note({
          join: vdata
            .subarray(16)
            .toString('hex')
            .replaceAll(u16(peerChan).toString('hex'), '<chan>'),
        });
        send(
          buildJoinAccept(
            cid,
            peerCid,
            peerChan,
            vdata.readUInt32BE(26),
            chan
          )
        );
        send(buildJoin(cid, peerCid, chan));
      } else if (vector === SDT.JOIN_ACCEPT) {
        key = sessionKey(peerCid, cid, peerChan, chan);
        note({ joinAccept: true });
      } else if (vector === SDT.RELIABLE || vector === SDT.UNRELIABLE) {
        onWrapper(vector, vdata);
      } else {
        note({ sdt: vector, data: vdata.subarray(16).toString('hex') });
      }
    }
  });

  return {
    host: '127.0.0.1',
    port: socket.address().port,
    cid: cid.toString('hex'),
    received,
    /** packets dropped as being from the past, and the controller's newest total sequence */
    get stale() {
      return stale;
    },
    get peerTotal() {
      return peerTotal;
    },
    /** what the controller sent reliably: the part two engines must agree on */
    get transcript() {
      return received.filter((entry) => entry.reliable !== false);
    },
    get badTags() {
      return badTags;
    },
    get scan() {
      return { ...scan };
    },
    /** resolves when `test(received)` first holds */
    until(test, timeoutMs = 20_000) {
      if (test(received)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const waiter = { test, resolve };
        waiters.push(waiter);
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error('the pretend AD600 never saw what was waited for'));
        }, timeoutMs);
        timer.unref?.();
        waiter.resolve = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    },
    close() {
      clearInterval(stream);
      return new Promise((resolve) => socket.close(resolve));
    },
  };
}
