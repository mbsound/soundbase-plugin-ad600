// One scan session with an AD600, from the advert to the clean goodbye.
//
// A port of the session in engine/ad600_console.py as the plugin has always
// run it: the same packets in the same order, gated on the same answers, with
// the same waits. The Python has a couple of hundred switches for other ways
// of doing each step, left from finding the one that works; this has the one
// that works, and where a line below looks arbitrary — a trailer that differs
// on the first packet, a counter rounded up — it is because the Python does
// it and the Python is what was seen working on hardware.
//
// The order of events:
//
//   1. advertise ourselves over SLP, three times, and wait three seconds
//   2. JOIN the device's session; it accepts and joins ours back
//   3. derive the key, declare the DMP protocol; the device accepts it
//   4. read and subscribe to the antenna bias switches
//   5. the opening: 39 blocks of reads and subscriptions, one at a time, each
//      waiting for its answers (or a timeout)
//   6. wait 4.5 s for the device's scan engine to settle
//   7. the claim: subscribe to 0x01090201, read the scan id 0x0107010f. An
//      answer means the scan is ours; a refusal means someone else has it
//   8. wait for the device to say it is ready (event 0x01070137), or 12 s
//   9. the arm: scan configuration, the six curve subscriptions, the start
//  10. scan data arrives as events, until told to stop
//  11. release the scan slot, leave the session
//
// Every reliable packet from the device is acknowledged as it arrives, and an
// acknowledgement goes out every 1.4 s regardless.

import dgram from 'node:dgram';
import { randomBytes } from 'node:crypto';
import {
  ADDR_NUMERIC,
  DMP,
  DMP_NAMES,
  PROTO_DMP,
  PROTO_SDT,
  SDT,
  TRAILER,
  aesCtrAt,
  authTag,
  buildJoin,
  buildJoinAccept,
  buildWrapper,
  clientBlock,
  dmpPdu,
  findCtrPos,
  mgmt,
  parseRfScanData,
  parseWrapper,
  pduDecode,
  pduEncode,
  rootParse,
  rootWrap,
  sessionKey,
  stringEvent,
  validDmpHead,
} from './acn.js';
import { forScanId, planSetup, subscriptionsOf } from './scan-setup.js';

const SLP_GROUP = '239.255.254.253';
const SLP_PORT = 8427;

const SCAN_ID = 0x0107010f;
const SCAN_READY = 0x01070137;
const RELEASE_SCAN_ID = 0x0107010e;
const LIST_CREATED = 0x01090201;
const BIAS = 0x01070470;
const START_PREFIX = Buffer.from('7009020201070103', 'hex');
const LEAVE_TAIL = Buffer.from('b2b000010001207a06', 'hex');

const REFUSALS = {
  1: 'NONSPECIFIC',
  2: 'ILLEGAL_PARAMS',
  3: 'LOW_RESOURCES',
  4: 'ALREADY_MEMBER',
  5: 'BAD_ADDR',
  6: 'NO_RECIPROCAL',
  7: 'CHANNEL_EXPIRED',
  8: 'LOST_SEQUENCE',
};

export const DEFAULT_TIMINGS = {
  /** the engine's clock: how often it looks at its timers and its commands */
  tickMs: 4,
  /** between the three adverts, and after the last before joining */
  slpGapMs: 120,
  slpSettleMs: 3_000,
  slpRepeatMs: 4_000,
  /** an acknowledgement at least this often */
  keepaliveMs: 1_400,
  /** how long a block's answers are waited for before moving on anyway */
  subscribeMs: 2_000,
  readMs: 1_000,
  /** after a block that draws no answer */
  settleMs: 150,
  /** after the opening, before the claim */
  primeMs: 4_500,
  claimMs: 12_000,
  readyMs: 12_000,
  /** between the two goodbyes */
  leaveGapMs: 50,
};

const hex = (n, width) => n.toString(16).padStart(width, '0');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const u16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n & 0xffff);
  return b;
};
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};

/**
 * The advert a controller announces itself with: an SLP attribute reply
 * naming our component id and where our session listens. It is the one
 * Wireless Workbench sends, name and all, which is why the AD600 lists the
 * session as Workbench's.
 */
export function slpAdvert(cidBytes, address, port) {
  const c = cidBytes.toString('hex').toUpperCase();
  const cid = `${c.slice(0, 8)}-${c.slice(8, 12)}-${c.slice(12, 16)}-${c.slice(16, 20)}-${c.slice(20)}`;
  const attrs = Buffer.from(
    `(cid=${cid}),(acn-fctn=WWB6),(acn-uacn=WWB 6X),(acn-services=esta.dmp),` +
      `(csl-esta.dmp=esta.sdt/${address}:${port};esta.dmp/cd:CCDA8E0A-E139-11DF-8C7A-0015C5F3F612),` +
      `(device-description=$:tftp://${address}/$.ddl),` +
      '(csl-esta.dmp.values=version:1_interfaceId:1_extVersion:1)',
    'latin1'
  );
  const after = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x22, 0x3d, 0x00, 0x02]),
    Buffer.from('en', 'latin1'),
    Buffer.from([0x00, 0x00]),
    u16(attrs.length),
    attrs,
    Buffer.from([0x00]),
  ]);
  const length = 2 + 3 + after.length;
  return {
    cid,
    packet: Buffer.concat([
      Buffer.from([
        0x02,
        0x07,
        (length >> 16) & 0xff,
        (length >> 8) & 0xff,
        length & 0xff,
      ]),
      after,
    ]),
  };
}

export class ScanSession {
  /**
   * @param {{
   *   cid: Buffer, deviceCid: Buffer,
   *   device: { host: string, port: number },
   *   local: { address: string, port: number },
   *   scan: { compression?: number, startKhz?: number, stopKhz?: number, bandwidthKhz?: number, curveMask?: number },
   *   runForMs: number,
   *   channel?: number,
   *   advertise?: boolean,
   *   timings?: Partial<typeof DEFAULT_TIMINGS>,
   *   print?: (line: string) => void,
   *   emit?: (line: string) => void,
   *   readCommands?: () => string[],
   * }} options
   *   `print` takes the lines meant for a person and a log; `emit` takes the
   *   ones meant for the driver (`FRAME`, `CONNECTED`, `BIAS`).
   */
  constructor({
    cid,
    deviceCid,
    device,
    local,
    scan,
    runForMs,
    channel,
    advertise = true,
    timings,
    print = () => {},
    emit = () => {},
    readCommands = () => [],
  }) {
    this.cid = cid;
    this.deviceCid = deviceCid;
    this.device = device;
    this.local = local;
    this.scan = scan;
    this.runForMs = runForMs;
    this.advertise = advertise;
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
    this.print = print;
    this.emit = emit;
    this.readCommands = readCommands;

    // a high channel number, as Wireless Workbench picks
    this.ourChan = channel || 0x8000 | (randomBytes(1)[0] << 4);
    this.deviceChan = null;
    this.totalSeq = (this.ourChan + 1) & 0xffff;
    this.relSeq = this.ourChan & 0xffff;
    this.firstRelSeq = null;
    this.firstRel = true;
    this.unacked = new Map();
    this.unreliableCount = 0;

    this.key = null;
    this.txNonce = randomBytes(8);
    this.txPos = 0;
    this.rxPos = 0;
    this.rxSeen = new Map();

    this.acceptedUs = false;
    this.sentAccept = false;
    this.joined = false;
    this.protoOk = false;
    this.recipAssocSent = false;
    this.deviceRel = 0;
    this.connected = false;
    this.pending = [];

    this.bigPackets = 0;
    this.scanEvents = 0;
    this.decoded = 0;
    this.undecodable = 0;
    this.accepts = 0;
    this.replies = 0;

    // the set-up, one step at a time
    this.setup = null;
    this.steps = null;
    this.stepIndex = 0;
    this.waiting = false;
    this.target = 0;
    this.notBefore = 0;
    this.deadline = 0;
    this.acceptsAtSend = 0;
    this.passes = 0;
    this.accepted = new Set();

    // the claim on the scan
    this.phase = 'opening';
    this.phaseUntil = 0;
    this.scanOwned = false;
    this.scanId = null;
    this.scanReady = false;
    this.claimRefused = false;
    this.armed = false;

    this.socket = null;
    this.sending = 0;
    this.onIdle = null;
    this.slpSocket = null;
    this.slpPacket = null;
    this.lastSlp = 0;
    this.lastKeepalive = 0;
    this.t0 = 0;
    this.quit = false;
    this.tornDown = false;
    this.timer = null;
    /** resolves when the session is over and the sockets are closed */
    this.finished = new Promise((resolve) => (this.resolveFinished = resolve));
  }

  #since(now = Date.now()) {
    return ((now - this.t0) / 1000).toFixed(2).padStart(6);
  }

  #say(text, now) {
    this.print(`  ${this.#since(now)}s  ${text}`);
  }

  /** Ask the session to end: it releases the scan and leaves. */
  stop() {
    this.quit = true;
  }

  // -------------------------------------------------------------------------
  // sockets
  // -------------------------------------------------------------------------

  #send(packet) {
    this.sending += 1;
    this.socket.send(packet, this.device.port, this.device.host, () => {
      this.sending -= 1;
      if (this.sending === 0) this.onIdle?.();
    });
  }

  // resolves once every datagram handed to the socket has left it
  #flushed() {
    if (this.sending === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.onIdle = () => {
        this.onIdle = null;
        resolve();
      };
    });
  }

  async #advertise() {
    if (!this.advertise) {
      this.print('→ SLP advert SKIPPED (AD600_NO_SLP=1)');
      return;
    }
    const { cid, packet } = slpAdvert(
      this.cid,
      this.local.address,
      this.local.port
    );
    this.slpPacket = packet;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', (err) =>
      this.print(`   SLP socket warn: ${err.message}`)
    );
    await new Promise((resolve) => {
      socket.once('error', resolve);
      socket.bind(SLP_PORT, resolve);
    });
    for (const [what, set] of [
      ['ttl', () => socket.setMulticastTTL(4)],
      ['egress-iface', () => socket.setMulticastInterface(this.local.address)],
      ['mcast-join', () => socket.addMembership(SLP_GROUP, this.local.address)],
    ]) {
      try {
        set();
      } catch (err) {
        this.print(`   SLP ${what} warn: ${err.message}`);
      }
    }
    this.slpSocket = socket;
    for (let i = 0; i < 3; i += 1) {
      this.#sendSlp();
      await sleep(this.timings.slpGapMs);
    }
    this.lastSlp = Date.now();
    this.print(
      `→ SLP advert sent (cid=${cid}  esta.sdt/${this.local.address}:${this.local.port}, ` +
        `${this.slpPacket.length}B) — waiting 3 s before JOIN (WWB gap)`
    );
    await sleep(this.timings.slpSettleMs);
  }

  #sendSlp() {
    try {
      this.slpSocket.send(this.slpPacket, SLP_PORT, SLP_GROUP, () => {});
    } catch {
      // an advert that does not go out is not worth the session
    }
  }

  // -------------------------------------------------------------------------
  // sending
  // -------------------------------------------------------------------------

  #sendReliable(blocks) {
    const total = this.totalSeq;
    this.totalSeq = (this.totalSeq + 1) & 0xffff;
    this.relSeq = (this.relSeq + 1) & 0xffff;
    this.firstRelSeq ??= this.relSeq;
    const trailer = this.firstRel ? TRAILER.FIRST : TRAILER.PLAIN;
    this.firstRel = false;
    this.unacked.set(this.relSeq, blocks);
    this.#send(
      buildWrapper(
        this.cid,
        this.ourChan,
        total,
        this.relSeq,
        this.firstRelSeq,
        blocks,
        true,
        trailer
      )
    );
  }

  #sendUnreliable(blocks) {
    const total = this.totalSeq;
    this.totalSeq = (this.totalSeq + 1) & 0xffff;
    this.unreliableCount += 1;
    // once scan data is flowing, every third asks the device to acknowledge us
    const trailer =
      this.bigPackets > 0 && this.unreliableCount % 3 === 0
        ? TRAILER.ACK_REQUEST
        : TRAILER.PLAIN;
    this.#send(
      buildWrapper(
        this.cid,
        this.ourChan,
        total,
        this.relSeq,
        this.relSeq,
        blocks,
        false,
        trailer
      )
    );
  }

  #ackDevice() {
    this.#sendUnreliable([
      clientBlock(1, PROTO_SDT, this.deviceChan || 0, mgmt.ack(this.deviceRel)),
    ]);
  }

  #sendDmp(pdu) {
    const pos = this.txPos;
    const ct = aesCtrAt(this.key, this.txNonce, pos, pdu);
    // the counter the block states is rounded up, where the keystream it was
    // made from is rounded down: as the Python sends it
    const iv = Buffer.concat([this.txNonce, u64(Math.floor((pos + 15) / 16))]);
    this.txPos += pdu.length;
    const block = Buffer.concat([
      Buffer.from([0x01, 0x01]),
      u16(16 + pdu.length),
      iv,
      ct,
    ]);
    this.#sendReliable([
      clientBlock(
        1,
        PROTO_DMP,
        0,
        Buffer.concat([block, authTag(this.key, block)])
      ),
    ]);
  }

  /** One block of DMP PDUs, sent now or as soon as the device will take DMP. */
  #sendBlock(block, queued = false) {
    let out = block;
    if (this.scanId) {
      if (out.includes('RF_SCAN', 0, 'latin1'))
        out = forScanId(out, this.scanId);
      else if (out.length >= 9 && out.subarray(0, 8).equals(START_PREFIX)) {
        out = Buffer.from(out);
        out[8] = this.scanId & 0xff;
      }
    }
    if (!this.protoOk) {
      this.pending.push(out);
      this.#say(
        `QUEUED (DMP not enabled yet) ${out.length}B: ${out.subarray(0, 16).toString('hex')}`
      );
      return;
    }
    this.#sendDmp(out);
    this.#say(
      `-> ${queued ? '(queued) ' : ''}TX reliable DMP  rel-seq=0x${hex(this.relSeq, 4)}  ` +
        `${out.length}B: ${out.subarray(0, 24).toString('hex')}`
    );
  }

  // -------------------------------------------------------------------------
  // receiving
  // -------------------------------------------------------------------------

  #onPacket(data, from) {
    if (from.address !== this.device.host) return;
    const now = Date.now();
    if (data.length > 200) {
      this.bigPackets += 1;
      if (this.bigPackets <= 3 || this.bigPackets % 50 === 0)
        this.print(
          `  ★★★ ${this.#since(now)}s BIG PACKET #${this.bigPackets} len=${data.length} — STREAM DATA`
        );
    }
    // one malformed packet must not end the session
    try {
      const root = rootParse(data);
      if (!root) return;
      let off = 0;
      while (off < root.sdt.length) {
        const r = pduDecode(root.sdt, off);
        if (!r) break;
        off = r.end;
        this.#onSdt(
          root.sdt[r.start],
          root.sdt.subarray(r.start + 1, r.end),
          now
        );
      }
      if (this.acceptedUs && this.sentAccept && this.deviceChan && !this.joined)
        this.#completeJoin();
    } catch (err) {
      this.print(
        `  [packet decode/dispatch error: ${err?.message ?? err} len=${data.length}]`
      );
    }
    this.#drive(Date.now());
  }

  #onSdt(vector, vdata, now) {
    if (vector === SDT.JOIN_ACCEPT) {
      this.acceptedUs = true;
      this.deviceChan = vdata.readUInt16BE(vdata.length - 2);
      this.print(
        `← JOIN_ACCEPT  dev chan=0x${hex(this.deviceChan, 4).toUpperCase()}`
      );
    } else if (vector === SDT.JOIN) {
      // the device joining our session in return
      this.deviceChan = vdata.readUInt16BE(18);
      const relSeq = vdata.readUInt32BE(26) & 0xffff;
      this.deviceRel = relSeq;
      if (!this.sentAccept) {
        this.#send(
          buildJoinAccept(
            this.cid,
            this.deviceCid,
            this.deviceChan,
            relSeq,
            this.ourChan
          )
        );
        this.sentAccept = true;
        this.print(
          `→ JOIN_ACCEPT sent (dev chan 0x${hex(this.deviceChan, 4).toUpperCase()}, ` +
            `dev_rel=0x${hex(relSeq, 4).toUpperCase()})`
        );
      }
    } else if (vector === SDT.RELIABLE || vector === SDT.UNRELIABLE) {
      const wrapper = parseWrapper(vdata);
      if (!wrapper) return;
      if (vector === SDT.RELIABLE) {
        this.deviceRel = wrapper.rel & 0xffff;
        this.#onManagement(wrapper.blocks);
        this.#ackDevice();
        this.lastKeepalive = now;
      } else {
        this.#onManagement(wrapper.blocks);
      }
      for (const { proto, payload } of wrapper.blocks) {
        if (proto === PROTO_DMP && this.key && payload[0] === 0x01) {
          const dec = this.#decrypt(payload);
          if (dec) this.#onDmp(dec);
        }
      }
    } else if (vector === SDT.NAK) {
      const missed = vdata.length >= 24 ? vdata.readUInt16BE(22) : null;
      this.print(`← NAK missed=0x${hex(missed ?? 0, 4)}`);
      if (missed === null) return;
      const again = [...this.unacked.keys()]
        .filter((seq) => ((seq - missed) & 0xffff) < 0x8000)
        .sort((a, b) => ((a - missed) & 0xffff) - ((b - missed) & 0xffff));
      for (const seq of again) {
        const total = this.totalSeq;
        this.totalSeq = (this.totalSeq + 1) & 0xffff;
        this.#send(
          buildWrapper(
            this.cid,
            this.ourChan,
            total,
            seq,
            this.firstRelSeq ?? seq,
            this.unacked.get(seq),
            true
          )
        );
      }
      if (again.length)
        this.print(
          `   → retransmitted ${again.length} reliable wrapper(s) from 0x${hex(missed, 4)}`
        );
    } else if (vector === SDT.LEAVING) {
      this.print(`← LEAVING ${vdata.toString('hex').slice(0, 32)}`);
    } else if (vector === SDT.JOIN_REFUSE) {
      const reason = vdata.length > 16 ? vdata[vdata.length - 1] : null;
      const leader = vdata.subarray(0, 16).toString('hex');
      this.print(
        `← JOIN_REFUSE full=${vdata.toString('hex')}  leaderCID=${leader}` +
          `(${leader === this.cid.toString('hex') ? 'OURS' : 'NOT-OURS'})  ` +
          `reason=${reason}(${reason === null ? 'n/a' : (REFUSALS[reason] ?? '?')})`
      );
      this.print(
        `   [IDENTITY IN USE] our WWB_CID=${this.cid.toString('hex')}  ` +
          `DEV_CID=${this.deviceCid.toString('hex')}  DEV=${this.device.host}:${this.device.port}`
      );
    }
  }

  // acknowledgements of what we sent, and the two halves of agreeing on DMP
  #onManagement(blocks) {
    for (const { payload } of blocks) {
      if (payload[0] === 0x70 && payload.length >= 7 && payload[2] === 0x0e)
        this.#onAck(payload.readUInt16BE(payload.length - 2));
      const forDmp =
        payload.length >= 7 && payload.readUInt32BE(3) === PROTO_DMP;
      if (
        payload[0] === 0x70 &&
        payload[1] === 0x07 &&
        payload[2] === 0x09 &&
        forDmp &&
        !this.recipAssocSent
      ) {
        this.recipAssocSent = true;
        this.#sendReliable([
          clientBlock(1, PROTO_SDT, this.deviceChan || 0, mgmt.accept()),
        ]);
        this.print(
          `  ${this.#since()}s → reciprocal ASSOC0a (assoc=0x${hex(this.deviceChan || 0, 4).toUpperCase()}) — FULL association up`
        );
      }
      if (
        payload[0] === 0x70 &&
        payload[1] === 0x07 &&
        payload[2] === 0x0a &&
        forDmp &&
        !this.protoOk
      ) {
        this.protoOk = true;
        this.print(
          `  ${this.#since()}s → device ASSOC0a — our declare accepted, DMP send enabled`
        );
      }
    }
  }

  #onAck(ackSeq) {
    for (const seq of [...this.unacked.keys()])
      if (((seq - ackSeq) & 0xffff) === 0 || ((ackSeq - seq) & 0xffff) < 0x8000)
        this.unacked.delete(seq);
  }

  #completeJoin() {
    this.joined = true;
    this.key = sessionKey(
      this.cid,
      this.deviceCid,
      this.ourChan,
      this.deviceChan
    );
    this.print(
      `*** JOINED — us=0x${hex(this.ourChan, 4).toUpperCase()} ` +
        `dev=0x${hex(this.deviceChan, 4).toUpperCase()}  key=${this.key.toString('hex')} ***`
    );
    this.#ackDevice();
    this.lastKeepalive = Date.now();
    this.#sendReliable([clientBlock(1, PROTO_SDT, 0, mgmt.declare())]);
    this.print(
      `→ EARLY mgmt-ack(dev_rel=0x${hex(this.deviceRel, 4).toUpperCase()}) + proto-0x102 declaration sent`
    );
  }

  /**
   * Decrypt one DMP block from the device. Its stream is continuous, so the
   * position is the running total of what has arrived; when a block has been
   * lost or come out of order that is wrong, and the position the block
   * states for itself is tried, then a search either side of it.
   */
  #decrypt(payload) {
    const length = payload.readUInt16BE(2);
    const nonce = payload.subarray(4, 12);
    const ct = payload.subarray(20, 4 + length);
    if (!ct.length) return null;
    const allow = (pt) => validDmpHead(pt, ct.length, true);
    const seenKey = ct.toString('latin1');
    let dec;
    if (this.rxSeen.has(seenKey)) {
      // a retransmission: where it was the first time
      dec = aesCtrAt(this.key, nonce, this.rxSeen.get(seenKey), ct);
    } else {
      let pos = this.rxPos;
      dec = aesCtrAt(this.key, nonce, pos, ct);
      if (!validDmpHead(dec, ct.length)) {
        const stated = Number(payload.readBigUInt64BE(12) * 16n);
        const atStated = aesCtrAt(this.key, nonce, stated, ct);
        if (allow(atStated)) {
          pos = stated;
          dec = atStated;
        } else {
          let found = findCtrPos(this.key, nonce, ct, stated);
          if (!found && stated !== this.rxPos)
            found = findCtrPos(this.key, nonce, ct, this.rxPos);
          if (found) {
            pos = found.pos;
            dec = found.plaintext;
          }
        }
      }
      if (allow(dec)) {
        this.rxSeen.set(seenKey, pos);
        // a retransmission follows its original closely or not at all
        if (this.rxSeen.size > 1024)
          this.rxSeen.delete(this.rxSeen.keys().next().value);
        this.rxPos = Math.max(this.rxPos, pos + ct.length);
      }
    }
    if (allow(dec) || dec[0] === 0x70) {
      this.decoded += 1;
      return dec;
    }
    this.undecodable += 1;
    return null;
  }

  #onDmp(dec) {
    // every answer in the block counts, including the ones that inherit their
    // vector from the PDU before: the set-up waits on these counts
    let i = 0;
    let current = null;
    while (i + 1 < dec.length) {
      const flags = dec[i] & 0xf0;
      if (flags !== 0x70 && flags !== 0x10) break;
      const length = ((dec[i] & 0x0f) << 8) | dec[i + 1];
      if (length < 2 || i + length > dec.length) break;
      if (flags === 0x70) current = i + 2 < dec.length ? dec[i + 2] : null;
      if (current === DMP.SUB_ACCEPT) this.accepts += 1;
      if ([3, 9, 10, 12, 13].includes(current)) this.replies += 1;
      i += length;
    }

    const vector = dec.length > 2 ? dec[2] : 0;
    if (vector === DMP.EVENT) {
      const scan = parseRfScanData(dec);
      if (scan) {
        this.scanEvents += 1;
        if (this.scanEvents === 1)
          this.print(
            `\n${'='.repeat(68)}\n  SCAN LANDED — device is streaming RF_SCAN_DATA\n${'='.repeat(68)}\n`
          );
        this.#say(
          `RF_SCAN_DATA curve=${scan.curve}  ${(174 + scan.lo * 0.025).toFixed(3)}-` +
            `${(174 + scan.hi * 0.025).toFixed(3)} MHz  ${scan.raw.length >> 1} bins`
        );
        this.emit(
          `FRAME ${scan.curve} ${scan.lo} ${scan.hi} ${scan.raw.toString('base64')}`
        );
        return;
      }
      const named = stringEvent(dec);
      if (named) {
        const value = named.value.toString('hex');
        if (named.key.includes('CURRENT_SWEEP_STATUS')) {
          this.#say(`★★ SWEEP-STATE EVENT CURRENT_SWEEP_STATUS=${value}`);
          return;
        }
        if (named.key.includes('CURRENT_SWEEP_ID')) {
          this.#say(`★★ SWEEP-ID EVENT=${value}`);
          return;
        }
        if (named.key.includes('CURRENT_STATUS')) {
          this.#say(`★★ SWEEP-STATE EVENT CURRENT_STATUS=${value}`);
          return;
        }
      }
    }

    // every numerically addressed value in the block
    let dispatched = false;
    let vec = null;
    let addrType = null;
    i = 0;
    while (i + 1 < dec.length) {
      const flags = dec[i] & 0xf0;
      if (flags !== 0x70 && flags !== 0x10) break;
      const length = ((dec[i] & 0x0f) << 8) | dec[i + 1];
      if (length < 2 || i + length > dec.length) break;
      if (flags === 0x70) {
        if (length >= 4 && i + 4 <= dec.length) {
          vec = dec[i + 2];
          addrType = dec[i + 3];
          if (length >= 8) {
            // a string-addressed PDU is read as if it were numeric, as the
            // Python does: nothing below acts on an address it does not know
            this.#onValue(
              vec,
              dec.readUInt32BE(i + 4),
              dec.subarray(i + 8, i + length)
            );
            dispatched = true;
          }
        }
      } else if (
        addrType === ADDR_NUMERIC &&
        length >= 6 &&
        i + 6 <= dec.length
      ) {
        this.#onValue(
          vec,
          dec.readUInt32BE(i + 2),
          dec.subarray(i + 6, i + length)
        );
        dispatched = true;
      }
      i += length;
    }
    if (!dispatched)
      this.#say(
        `DMP ${(DMP_NAMES[vector] ?? `vec${vector}`).padEnd(11)} raw=${dec.subarray(0, 16).toString('hex')}`
      );
  }

  #onValue(vector, addr, value) {
    this.#say(
      `DMP ${(DMP_NAMES[vector] ?? `vec${vector ?? 0}`).padEnd(11)} addr=0x${hex(addr, 8)}  ` +
        // more of a value than the Python prints (16 bytes), so that a list
        // of antenna ranges can be read whole
        `val[${value.length}]=${value.subarray(0, 64).toString('hex')}`
    );

    if (
      (vector === DMP.GET_REPLY || vector === DMP.EVENT) &&
      addr >= BIAS &&
      addr <= BIAS + 5 &&
      value.length === 1 &&
      value[0] <= 1
    )
      this.emit(`BIAS ${String.fromCharCode(65 + addr - BIAS)} ${value[0]}`);

    if (vector === DMP.GET_REPLY && addr === SCAN_ID) {
      this.scanOwned = true;
      let id = 0;
      for (const byte of value) id = id * 256 + byte;
      this.scanId = id > 15 ? 0 : id;
      this.#say(
        `★★ SCAN-OWNERSHIP 0x0107010f REPLIED val=${value.toString('hex')} ` +
          `(scan-id=${this.scanId}) — we own the slot`
      );
      this.#readBias();
    }
    if (vector === DMP.GET_FAIL && addr === SCAN_ID) {
      this.claimRefused = true;
      this.#say('⚠️  SCAN-OWNERSHIP 0x0107010f GET_FAIL — NOT owner (GFAIL)');
    }
    if (vector === DMP.EVENT && addr === SCAN_READY) {
      this.scanReady = true;
      this.#say(
        `★★★ SCAN-READY EVENT 0x01070137=${value.toString('hex') || '∅'} — owner milestone (arm gate open)`
      );
    }
  }

  #readBias() {
    for (let port = 0; port < 6; port += 1) {
      this.#sendBlock(dmpPdu(DMP.GET, BIAS + port));
      this.#sendBlock(dmpPdu(DMP.SUBSCRIBE, BIAS + port));
    }
  }

  // -------------------------------------------------------------------------
  // the sequence
  // -------------------------------------------------------------------------

  // run on every tick and after every packet
  #drive(now) {
    if (this.protoOk && !this.connected) {
      this.connected = true;
      this.#say(
        '★ CONNECTED TO AD600 (DMP READY) — Querying Bias for Ports A-F',
        now
      );
      this.emit('CONNECTED');
      this.#readBias();
    }
    if (this.protoOk && this.pending.length) {
      const queued = this.pending;
      this.pending = [];
      for (const block of queued) this.#sendBlock(block, true);
    }
    if (this.steps) this.#driveSteps(now);
    this.#driveClaim(now);
    for (const line of this.readCommands()) {
      if (this.quit) break;
      try {
        this.#command(line, now);
      } catch (err) {
        this.print(
          `  [command error on ${JSON.stringify(line)}: ${err?.message ?? err}]`
        );
      }
    }
  }

  #begin(steps) {
    this.steps = steps;
    this.stepIndex = 0;
    this.waiting = false;
  }

  #sendStep(now) {
    const { block, expected, kind } = this.steps[this.stepIndex];
    this.acceptsAtSend = this.accepts;
    this.#sendBlock(block);
    if (expected > 0) {
      this.target = this.replies + expected;
      this.notBefore = now;
      this.deadline =
        now + (kind === 'sub' ? this.timings.subscribeMs : this.timings.readMs);
    } else {
      this.target = this.replies;
      this.notBefore = now + this.timings.settleMs;
      this.deadline = now + this.timings.settleMs;
    }
    this.waiting = true;
  }

  #driveSteps(now) {
    if (!this.protoOk) return;
    if (this.waiting) {
      const ready = this.replies >= this.target && now >= this.notBefore;
      if (!ready && now < this.deadline) return;
      this.#say(
        `<- batch #${this.stepIndex + 1}-${this.stepIndex + 1} gate cleared ` +
          `(${ready ? 'replies-in' : 'TIMEOUT(fallback)'})  ` +
          `app_replies=${this.replies}/${this.target}  accepts=${this.accepts}`,
        now
      );
      const step = this.steps[this.stepIndex];
      if (
        ready &&
        step.kind === 'sub' &&
        this.accepts - this.acceptsAtSend >= 1
      )
        for (const id of subscriptionsOf(step.block)) this.accepted.add(id);
      this.waiting = false;
      this.stepIndex += 1;
    }
    if (this.stepIndex >= this.steps.length) {
      this.passes += 1;
      this.#say(
        `✓ LOCKSTEP COMPLETE (pass ${this.passes}) — ${this.stepIndex} wrappers, ` +
          `${this.accepts} accepts, ${this.replies} app-replies`,
        now
      );
      const count = (lo, hi) =>
        [...this.accepted].filter(
          (a) => typeof a === 'number' && a >= lo && a < hi
        ).length;
      const mark = (key) => (this.accepted.has(key) ? '✓' : '·');
      this.#say(
        `── ACCEPTED-BRANCHES pass=${this.passes} ── 0x0107=${count(0x01070000, 0x01080000)}  ` +
          `0x0109=${count(0x01090000, 0x010a0000)}  SWEEP_STATUS=${mark('CURRENT_SWEEP_STATUS')}  ` +
          `SWEEP_ID=${mark('CURRENT_SWEEP_ID')}  STATUS=${mark('CURRENT_STATUS')}`,
        now
      );
      this.steps = null;
      return;
    }
    this.#sendStep(now);
  }

  #driveClaim(now) {
    if (!this.protoOk || this.phase === 'aborted' || this.armed) return;
    if (this.phase === 'opening') {
      if (this.steps === null && this.passes >= 1) {
        this.phaseUntil = now + this.timings.primeMs;
        this.phase = 'settle';
        this.#say(
          `OWNER-CLAIM: clean-grant fan-out complete → PRIMING SETTLE ` +
            `${(this.timings.primeMs / 1000).toFixed(1)}s (device finishing scan-engine init) ` +
            'before the LATE ownership claim (WWB t≈3.4)',
          now
        );
      }
      return;
    }
    if (this.phase === 'settle') {
      if (now < this.phaseUntil) return;
      this.#say(
        'OWNER-CLAIM: sending LATE isolated claim — SUB 0x01090201 then ' +
          'GET 0x0107010f (ownership claim); reply decides OWNER vs NOT-OWNER',
        now
      );
      this.#sendBlock(dmpPdu(DMP.SUBSCRIBE, LIST_CREATED));
      this.#sendBlock(dmpPdu(DMP.GET, SCAN_ID));
      this.phaseUntil = now + this.timings.claimMs;
      this.phase = 'claimed';
      return;
    }
    if (this.phase === 'claimed') {
      if (this.scanOwned || this.scanReady) {
        const byEvent = this.scanReady;
        if (this.scanReady && !this.scanOwned) {
          this.scanOwned = true;
          this.scanId = 0;
        }
        this.#say(
          `★★★ OWNERSHIP CLAIMED (slot ${this.scanId || 0}) — ` +
            `${byEvent ? 'EVENT 0x01070137 pushed' : 'GET 0x0107010f ANSWERED'}; arming sweep`,
          now
        );
        this.phaseUntil = now + this.timings.readyMs;
        this.phase = 'owned';
      } else if (this.claimRefused || now >= this.phaseUntil) {
        this.#say(
          `⚠️  NOT OWNER (0x0107010f ${
            this.claimRefused
              ? 'GFAIL'
              : `silent ${(this.timings.claimMs / 1000).toFixed(1)}s timeout`
          }) — need boot-first / WWB off; ABORTING arm to avoid poisoning`,
          now
        );
        this.phase = 'aborted';
        this.quit = true;
      }
      return;
    }
    if (this.phase === 'owned') {
      if (!this.scanReady && now < this.phaseUntil) return;
      this.#say(
        this.scanReady
          ? '✪✪ SCAN-READY gate open — ARM firing'
          : '✪✪ SCAN-READY deadline reached — force ARM firing',
        now
      );
      this.phase = 'armed';
      this.armed = true;
      this.#begin(this.setup.arm);
      this.#say(
        `✪✪ ARM-ON-STATUS firing RF_SCAN arm at /SCAN=0 (${this.setup.arm.length} wrappers: ` +
          'config SETs → RSSI leaves → bare START 0x01070103=00, START LAST) — ' +
          'expect RSSI accepts then firehose',
        now
      );
      this.#sendStep(now);
    }
  }

  #command(line, now) {
    const [verb, ...args] = line.split(/\s+/);
    switch (verb.toLowerCase()) {
      case 'genfeed':
      case 'lockfeed': {
        this.setup = planSetup(this.scan);
        this.#begin(this.setup.opening);
        this.#say(
          `ARM-ON-STATUS SPLIT: persist ${this.setup.opening.length} fan-out wrappers; ` +
            `hold ${this.setup.arm.length} arm wrappers (config SETs → RSSI leaves → ` +
            'bare START) until the scan is ours',
          now
        );
        this.#say(
          `LOCKSTEP LOADED ${this.setup.opening.length} wrappers from BUILTIN`,
          now
        );
        break;
      }
      case 'set':
        this.#sendBlock(
          dmpPdu(
            DMP.SET,
            parseInt(args[0], 16),
            Buffer.from(args[1] ?? '', 'hex')
          )
        );
        break;
      case 'get':
        this.#sendBlock(dmpPdu(DMP.GET, parseInt(args[0], 16)));
        break;
      case 'sub':
        this.#sendBlock(dmpPdu(DMP.SUBSCRIBE, parseInt(args[0], 16)));
        break;
      case 'raw':
        this.#sendBlock(Buffer.from(args[0] ?? '', 'hex'));
        break;
      case 'quit':
        this.#say('QUIT — clean disconnect + exit', now);
        this.quit = true;
        break;
      default:
        this.print(
          `  [unknown command: ${JSON.stringify(line)}]  (genfeed|set|get|sub|raw|quit)`
        );
    }
  }

  // -------------------------------------------------------------------------
  // the whole session
  // -------------------------------------------------------------------------

  async run() {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = socket;
    socket.on('error', (err) => {
      this.print(`socket error: ${err.message}`);
      this.quit = true;
    });
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(this.local.port, () => {
        socket.off('error', reject);
        resolve();
      });
    });
    this.print(
      `our CID=${this.cid.toString('hex')}  our chan=0x${hex(this.ourChan, 4).toUpperCase()}  ` +
        `src port=${socket.address().port}  dev=${this.device.host}:${this.device.port}`
    );

    await this.#advertise();
    socket.on('message', (data, from) => this.#onPacket(data, from));
    this.#send(buildJoin(this.cid, this.deviceCid, this.ourChan));
    this.print(
      `→ JOIN sent (leader chan 0x${hex(this.ourChan, 4).toUpperCase()}, ` +
        `reliable seq-base=0x${hex(this.ourChan, 4).toUpperCase()} → ` +
        `first reliable=0x${hex((this.ourChan + 1) & 0xffff, 4).toUpperCase()})`
    );
    this.t0 = Date.now();

    await new Promise((resolve) => {
      this.timer = setInterval(() => {
        const now = Date.now();
        if (this.quit || now - this.t0 >= this.runForMs) {
          clearInterval(this.timer);
          resolve();
          return;
        }
        if (this.slpSocket && now - this.lastSlp > this.timings.slpRepeatMs) {
          this.#sendSlp();
          this.lastSlp = now;
        }
        if (
          this.joined &&
          now - this.lastKeepalive > this.timings.keepaliveMs
        ) {
          this.#ackDevice();
          this.lastKeepalive = now;
        }
        this.#drive(now);
      }, this.timings.tickMs);
    });
    await this.#teardown();
  }

  async #teardown() {
    if (this.tornDown) return;
    this.tornDown = true;
    try {
      // the scan slot first: it is a lease of its own, and one left behind
      // keeps the next controller out until the device is power-cycled
      if (this.protoOk && this.deviceChan) {
        for (let slot = 0; slot < 16; slot += 1)
          this.#sendBlock(dmpPdu(DMP.SET, RELEASE_SCAN_ID, [slot]));
        this.print(
          '→ RELEASE_SCAN_ID bookend sent (slots 0..15 freed) — slot-0 free for next launch'
        );
      }
      if (this.joined && this.deviceChan) {
        for (let i = 0; i < 2; i += 1) {
          this.#sendReliable([clientBlock(1, PROTO_SDT, 0, mgmt.disconnect())]);
          this.#sendReliable([clientBlock(1, PROTO_SDT, 0, mgmt.leaving())]);
          await sleep(this.timings.leaveGapMs);
        }
        const leave = rootWrap(
          this.cid,
          pduEncode(8, Buffer.concat([this.deviceCid, LEAVE_TAIL]))
        );
        this.#send(leave);
        this.#send(leave);
        this.print('→ clean disconnect sent (disassoc + LEAVING + root-leave)');
      }
    } catch (err) {
      this.print(`disconnect error: ${err?.message ?? err}`);
    }
    // the goodbyes have to leave before the socket goes
    await this.#flushed();
    for (const socket of [this.socket, this.slpSocket]) {
      try {
        socket?.close();
      } catch {
        // already closed
      }
    }
    this.print(
      `done — decoded ${this.decoded} DMP blocks; ${this.undecodable} undecryptable; ` +
        `${this.bigPackets} big pkts; ${this.scanEvents} RF_SCAN_DATA events`
    );
    this.resolveFinished();
  }
}
