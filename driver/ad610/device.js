// One access point, AD610 or AXT610: a held-open ACN session, typed reads and writes with read-back,
// and the property changes the unit pushes. A write is a committed SET: the unit answers it
// (an EVENT echo, or a SET_FAIL), and what it then holds is read back regardless.

import { EventEmitter } from 'node:events';
import { DMP, dmpBatch, dmpPdu } from '../acn/pdu.js';
import { AcnSession } from '../acn/session.js';
import { localInterfaceFor } from '../acn/netutil.js';
import { AD610_BY_ADDR, AD610_BY_ID, AD610_NEWER_IDS, decodeValue, encodeValue, hasProp, modelOf, readIdsFor } from './properties.js';

const REQUEST_TIMEOUT_MS = 3000;
const BATCH = 8;
const noop = () => {};

/** A GET the unit answered with GET_FAIL: it has no value there. */
export class ReadRefused extends Error {
  constructor(addr, reason) {
    super(`the unit has no value at 0x${addr.toString(16)} (reason ${reason})`);
    this.addr = addr;
    this.reason = reason;
  }
}

/** A SET the unit answered with SET_FAIL. */
export class WriteRefused extends Error {
  constructor(addr, reason) {
    super(`the unit refused the write to 0x${addr.toString(16)} (reason ${reason})`);
    this.addr = addr;
    this.reason = reason;
  }
}

export class Ad610Device extends EventEmitter {
  /**
   * @param {{
   *   host: string, port: number, cid: string, model?: string, localIp?: string|null, advert?: boolean,
   *   timings?: object, requestTimeoutMs?: number, log?: (level: string, message: string) => void,
   * }} options `model` ('AD610' or 'AXT610') is what the advert said; the unit's own answer replaces it at connect
   */
  constructor({ host, port, cid, model = 'AD610', localIp = null, advert = true, timings, requestTimeoutMs = REQUEST_TIMEOUT_MS, log = noop }) {
    super();
    this.host = host;
    this.port = port;
    this.cid = String(cid).replace(/[^0-9a-f]/gi, '').toLowerCase();
    if (this.cid.length !== 32) throw new Error('an access point needs its 32-digit component id, from its own advert');
    this.model = modelOf(model) ?? 'AD610';
    this.localIp = localIp;
    this.advert = advert;
    this.timings = timings;
    this.requestTimeoutMs = requestTimeoutMs;
    this.log = log;
    this.session = null;
    this.pending = new Map(); // addr -> [{ kind, resolve, reject, timer }]
    this.values = new Map(); // addr -> Buffer, the last value heard
    // the newer settings this firmware lacks: never read, shown or written. Settled at connect.
    this.lacking = new Set(AD610_NEWER_IDS);
    this.timeouts = 0;
    this.closed = false;
    this.lost = false;
  }

  get connected() {
    return Boolean(this.session?.ready) && !this.closed && !this.lost;
  }

  /** Opens the session and reads the unit's identity: `{ model, name, serial }`. */
  async connect() {
    const localIp = this.localIp ?? localInterfaceFor(this.host)?.address;
    if (!localIp) throw new Error('this computer has no network interface that can reach the access point');
    const session = new AcnSession({
      host: this.host,
      port: this.port,
      deviceCid: Buffer.from(this.cid, 'hex'),
      localIp,
      advert: this.advert,
      timings: this.timings,
      log: this.log,
    });
    session.on('dmp', (pdu) => this.#onDmp(pdu));
    session.on('error', (err) => this.#lost(err));
    session.on('leaving', () => this.#lost(new Error('the access point ended the session')));
    session.on('close', () => {
      if (this.session === session && !this.closed) this.#lost(new Error('the session closed'));
    });
    this.session = session;
    try {
      await session.connect();
    } catch (err) {
      session.removeAllListeners();
      await session.close();
      this.session = null;
      throw err;
    }
    const got = await this.readIds(['model', 'name', 'serial']);
    this.model = modelOf(got.values.model) ?? this.model;
    // one read of each newer setting this model can carry: only a value in reply means the firmware holds it
    const newer = AD610_NEWER_IDS.filter((id) => hasProp(AD610_BY_ID.get(id), this.model));
    this.lacking = new Set();
    const probe = newer.length ? await this.readIds(newer) : { values: {} };
    this.lacking = new Set(newer.filter((id) => probe.values[id] === null));
    return { model: got.values.model ?? this.model, name: got.values.name ?? null, serial: got.values.serial ?? null };
  }

  #lost(err) {
    if (this.closed || this.lost) return;
    this.lost = true;
    for (const queue of this.pending.values()) for (const r of queue) {
      clearTimeout(r.timer);
      r.reject(err);
    }
    this.pending.clear();
    this.emit('lost', err);
  }

  // --- inbound -------------------------------------------------------------------

  #onDmp({ vector, addr, value }) {
    this.timeouts = 0;
    if (addr === null) {
      // the unit's answer to the commit that followed a SET, naming no address
      this.#setProcessed();
      return;
    }
    if (vector === DMP.GET_REPLY || vector === DMP.EVENT) {
      this.values.set(addr, value);
      const def = AD610_BY_ADDR.get(addr >>> 0);
      if (def) {
        const decoded = decodeValue(def, value);
        if (decoded !== null) this.emit('prop', { id: def.id, value: decoded });
      }
      this.#settle(addr, 'ok', value, vector);
    } else if (vector === DMP.GET_FAIL || vector === DMP.SET_FAIL) {
      this.#settle(addr, 'fail', value[0], vector);
    }
  }

  #setProcessed() {
    for (const [addr, queue] of this.pending) {
      const index = queue.findIndex((p) => p.kind === 'set');
      if (index < 0) continue;
      const [request] = queue.splice(index, 1);
      clearTimeout(request.timer);
      if (!queue.length) this.pending.delete(addr);
      request.resolve(Buffer.alloc(0));
      return;
    }
  }

  #settle(addr, outcome, payload, vector) {
    const queue = this.pending.get(addr);
    if (!queue?.length) return;
    const index = queue.findIndex((p) => (outcome === 'ok' ? true : vector === DMP.SET_FAIL ? p.kind === 'set' : p.kind === 'get'));
    if (index < 0) return;
    const [request] = queue.splice(index, 1);
    clearTimeout(request.timer);
    if (!queue.length) this.pending.delete(addr);
    if (outcome === 'ok') request.resolve(payload);
    else request.reject(request.kind === 'set' ? new WriteRefused(addr, payload) : new ReadRefused(addr, payload));
  }

  #await(addr, kind) {
    let request;
    const promise = new Promise((resolve, reject) => {
      request = { kind, resolve, reject, timer: null };
      request.timer = setTimeout(() => {
        const queue = this.pending.get(addr) ?? [];
        const i = queue.indexOf(request);
        if (i >= 0) queue.splice(i, 1);
        if (!queue.length) this.pending.delete(addr);
        this.timeouts += 1;
        if (this.timeouts >= 6) this.#lost(new Error('the access point has stopped answering'));
        reject(new Error(`no answer from the access point for 0x${addr.toString(16)}`));
      }, this.requestTimeoutMs);
      const queue = this.pending.get(addr) ?? [];
      queue.push(request);
      this.pending.set(addr, queue);
    });
    promise.catch(noop);
    return promise;
  }

  #requireSession() {
    if (!this.connected) throw new Error('no live session with the access point');
    return this.session;
  }

  async #ask(addr, kind, pdu, { commit = false } = {}) {
    const session = this.#requireSession();
    const answer = this.#await(addr, kind);
    await session.send(pdu, { commit });
    return answer;
  }

  // --- reads ---------------------------------------------------------------------

  /** Raw bytes at `addr`; throws `ReadRefused` or a timeout error. */
  get(addr) {
    return this.#ask(addr, 'get', dmpPdu(DMP.GET, addr));
  }

  /**
   * Reads properties by id, a few in flight at once: `{ values: { id: value|null }, unanswered, asked }`.
   */
  async readIds(ids, { concurrency = 4 } = {}) {
    const props = ids.filter((id) => !this.lacking.has(id)).map((id) => AD610_BY_ID.get(id)).filter((p) => p && p.type !== 'action');
    const values = {};
    let unanswered = 0;
    const queue = [...props];
    const worker = async () => {
      while (queue.length && this.connected) {
        const prop = queue.shift();
        try {
          values[prop.id] = decodeValue(prop, await this.get(prop.addr));
        } catch (err) {
          values[prop.id] = null;
          if (!(err instanceof ReadRefused)) unanswered += 1;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, props.length) }, worker));
    return { values, unanswered, asked: props.length };
  }

  /** Everything this model carries, in one pass. */
  readAll() {
    return this.readIds(readIdsFor(this.model));
  }

  /** Asks the unit to push changes to these properties. */
  async subscribe(ids) {
    const session = this.#requireSession();
    const addrs = ids.map((id) => AD610_BY_ID.get(id)?.addr).filter(Number.isInteger);
    for (let i = 0; i < addrs.length; i += BATCH) await session.send(dmpBatch(DMP.SUBSCRIBE, addrs.slice(i, i + BATCH)));
  }

  // --- writes --------------------------------------------------------------------

  /**
   * SETs one setting and reads it back: `{ ok, value, id, refused? }`, `value` being what the
   * unit then holds.
   */
  async write(id, value) {
    const prop = AD610_BY_ID.get(id);
    if (!prop?.write || this.lacking.has(id)) throw new RangeError(`${id} is not a setting of this access point`);
    const bytes = encodeValue(prop, value);
    let refused;
    try {
      await this.#ask(prop.addr, 'set', dmpPdu(DMP.SET, prop.addr, bytes), { commit: true });
    } catch (err) {
      if (err instanceof WriteRefused) refused = err.reason;
      else throw err;
    }
    let after = null;
    try {
      after = decodeValue(prop, await this.get(prop.addr));
    } catch {
      // no read-back: the state stays unconfirmed
    }
    const out = { ok: refused === undefined && after !== null && after === decodeValue(prop, bytes), value: after, id };
    if (refused !== undefined) out.refused = refused;
    return out;
  }

  /**
   * A raw SET to `addr`, committed (the unit answers the commit, or refuses) or bare (nothing
   * answers; the read-back says). Returns `{ after, refused }`, `after` the bytes read back or null.
   */
  async setRaw(addr, bytes, { commit = true } = {}) {
    let refused;
    if (commit) {
      try {
        await this.#ask(addr, 'set', dmpPdu(DMP.SET, addr, bytes), { commit: true });
      } catch (err) {
        if (err instanceof WriteRefused) refused = err.reason;
        else throw err;
      }
    } else {
      await this.#requireSession().send(dmpPdu(DMP.SET, addr, bytes), { commit: false });
    }
    let after = null;
    try {
      after = await this.get(addr);
    } catch {
      // no read-back: unconfirmed
    }
    return { after, refused };
  }

  /**
   * An action: a committed SET to a write-only object, which has no value to read back. The unit
   * answers the commit, which is the only confirmation such an object gives; a reboot may drop the
   * session before it answers, which `tolerateSilence` accepts.
   */
  async pulse(id, { tolerateSilence = false, payload = null } = {}) {
    const prop = AD610_BY_ID.get(id);
    if (prop?.type !== 'action') throw new RangeError(`${id} is not an action of the access point`);
    // the newer actions came with the preferred host id: a firmware without that has none of them
    if (prop.newer && this.lacking.has('preferredHostId')) throw new RangeError(`${id} is not an action of this access point`);
    let bytes = Buffer.of(1);
    if (prop.payload === 'none') bytes = Buffer.alloc(0);
    else if (prop.payload === 'cid') {
      if (!Buffer.isBuffer(payload) || payload.length !== 16) throw new RangeError(`${id} takes a 16-byte component id`);
      bytes = payload;
    }
    try {
      await this.#ask(prop.addr, 'set', dmpPdu(DMP.SET, prop.addr, bytes), { commit: true });
    } catch (err) {
      if (!tolerateSilence || err instanceof WriteRefused) throw err;
    }
  }

  async close() {
    this.closed = true;
    const session = this.session;
    this.session = null;
    for (const queue of this.pending.values()) for (const r of queue) {
      clearTimeout(r.timer);
      r.reject(new Error('the session closed'));
    }
    this.pending.clear();
    if (session) await session.close();
  }
}
