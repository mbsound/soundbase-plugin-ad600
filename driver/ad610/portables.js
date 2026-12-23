// The portables on an access point, each reached on its own port at the access point's address,
// for the one thing the access point's card sets on them: which access point they prefer. A short
// session per read or write; nothing is held open. The in-ear receivers take a bare SET read back,
// the transmitters a committed one.

import { Ad610Device } from './device.js';

export const PREFERRED_ID_CLIENT_ADDR = 0x01021041;
export const PREFERRED_ACCESS_MODE_ADDR = 0x01021042;
/** the portable prefers no access point */
export const PREFERRED_OPEN = 255;
export const ACCESS_MODES = Object.freeze(['Priority', 'Strict']);
const noop = () => {};
const committedFor = (model) => !/^ADXR/i.test(String(model ?? ''));

/** A portable's preference as the row words it. */
export function preferenceText(pref) {
  if (!pref) return '—';
  if (pref.lacking) return 'Not on this firmware';
  if (pref.preferredId == null) return '—';
  if (pref.preferredId === PREFERRED_OPEN) return 'Open';
  return `${pref.preferredId}${pref.accessMode == null ? '' : ` · ${pref.accessMode}`}`;
}

export class PortablePreferences {
  /**
   * @param {object} options
   * @param {object} [options.session] Ad610Device options for the short sessions: localIp, advert, timings
   * @param {number} [options.ttlMs=60000] how long a reading stands
   */
  constructor({ session = {}, ttlMs = 60_000, log = noop } = {}) {
    this.session = session;
    this.ttlMs = ttlMs;
    this.log = log;
    this.known = new Map(); // cid -> { preferredId, accessMode, lacking, readAt }
    this.busy = null;
  }

  get(cid) {
    return this.known.get(cid) ?? null;
  }

  async #open(portable) {
    const dev = new Ad610Device({ host: portable.host, port: portable.port, cid: portable.cid, ...this.session, log: this.log });
    await dev.connect();
    return dev;
  }

  async #readWith(dev) {
    const byte = async (addr) => {
      const raw = await dev.get(addr);
      return Buffer.isBuffer(raw) && raw.length === 1 ? raw[0] : null;
    };
    try {
      const preferredId = await byte(PREFERRED_ID_CLIENT_ADDR);
      const mode = await byte(PREFERRED_ACCESS_MODE_ADDR).catch(() => null);
      return { preferredId, accessMode: mode == null ? null : ACCESS_MODES[mode] ?? null, lacking: false, readAt: Date.now() };
    } catch (err) {
      // a refusal is final: the portable's firmware has no such setting. Silence leaves it unread.
      if (err?.name === 'ReadRefused' || /no value at/.test(err?.message ?? '')) return { preferredId: null, accessMode: null, lacking: true, readAt: Date.now() };
      throw err;
    }
  }

  /** Reads one portable's preference; what was learned is kept and returned. */
  async read(portable) {
    const dev = await this.#open(portable);
    try {
      const pref = await this.#readWith(dev);
      this.known.set(portable.cid, pref);
      return pref;
    } finally {
      await dev.close().catch(noop);
    }
  }

  /** Reads every portable whose reading is stale, one after another, within `budgetMs`. One pass at a time. */
  async refresh(portables, { budgetMs = 4000 } = {}) {
    if (this.busy) return this.busy;
    this.busy = (async () => {
      const deadline = Date.now() + budgetMs;
      const now = Date.now();
      for (const p of portables) {
        if (Date.now() >= deadline) break;
        const known = this.known.get(p.cid);
        if (known && now - known.readAt < this.ttlMs) continue;
        await this.read(p).catch((err) => this.log('info', `${p.name || p.cid}: preference not read (${err.message})`));
      }
    })().finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  /**
   * Writes a portable's preference and reads it back: `{ pref, refused }`. `accessMode` is an
   * index into ACCESS_MODES, or null to leave it.
   */
  async write(portable, { preferredId, accessMode = null }) {
    const commit = committedFor(portable.model);
    const dev = await this.#open(portable);
    try {
      let refused;
      const r1 = await dev.setRaw(PREFERRED_ID_CLIENT_ADDR, Buffer.of(preferredId), { commit });
      refused = r1.refused;
      if (accessMode != null && refused === undefined) {
        const r2 = await dev.setRaw(PREFERRED_ACCESS_MODE_ADDR, Buffer.of(accessMode), { commit });
        refused = r2.refused;
      }
      const pref = await this.#readWith(dev);
      this.known.set(portable.cid, pref);
      return { pref, refused };
    } finally {
      await dev.close().catch(noop);
    }
  }
}
