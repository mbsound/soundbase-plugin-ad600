// A fake AD610 access point, for tests and the plugin's own simulation: the real wire, no
// hardware. It advertises the way the unit does, one SLP reply carrying its own record and one
// per portable it proxies, to a loopback port (as driver/fake-ad600.js does) and in answer to a
// request; it joins a controller back on a channel of its own, declares DMP and accepts the
// controller's declaration, answers GETs, applies committed SETs and echoes them, accepts
// subscriptions and pushes what changes, and acknowledges every reliable wrapper.

import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import {
  COMMIT_PDU,
  DMP,
  SDT,
  buildJoin,
  buildJoinAccept,
  buildWrapper,
  clientBlock,
  dmpPdu,
  mgmtAck,
  parseDmp,
  parseWrapper,
  pduEncode,
  rootParse,
  sdtMessages,
} from './acn/pdu.js';
import { buildAttrRply } from './slp.js';
import { AD610_BY_ID, ad610Defaults, modelOf } from './ad610/properties.js';

const noop = () => {};
const PLAIN = 2;
const FAIL_NOT_A_PROPERTY = 2;
const FAIL_DATA_ERROR = 5;
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
};
/** a reply that names no address: how a unit answers the commit after a write-only SET */
const NO_ADDRESS_REPLY = Buffer.from([0x70, 0x06, DMP.GET_REPLY, 0x00, 0x00, 0x00]);
const SUBSCRIBE = 7;
const SUB_ACCEPT = 12;
const SUB_REJECT = 13;
const ACTIONS = new Map(['reboot', 'flash', 'stopFlash', 'forceLeave', 'forceAllLeave'].map((id) => [AD610_BY_ID.get(id).addr, id]));
/** the actions newer AD610 firmware added; older firmware, and an AXT610, refuse them as not a property */
const NEWER_ACTIONS = new Set(['forceLeave', 'forceAllLeave']);
const cidText = (hex) => [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-').toUpperCase();

/** The property store of a portable (a pack or a transmitter) behind the access point: its model, name and preference. */
export function fakePortableProps(model, name, { preferredId = 255, accessMode = 0 } = {}) {
  const text = (s) => Buffer.from([0, s.length + 2, ...Buffer.from(s)]);
  return new Map([[0x01000000, text(model)], [0x01000012, text(name.slice(0, 8))], [0x01021041, Buffer.of(preferredId)], [0x01021042, Buffer.of(accessMode)]]);
}

export class FakeAd610 extends EventEmitter {
  /**
   * @param {object} options
   * @param {number} options.slpPort the loopback port a browser listens on; adverts go there
   * @param {string} [options.host]
   * @param {string} [options.cid] 32 hex digits
   * @param {string} [options.model='AD610'] 'AD610' or 'AXT610': what it advertises and which properties it has
   * @param {boolean} [options.newer=true] newer firmware: the preferred host id and the force-off commands; false is older firmware, which refuses those addresses
   * @param {string} [options.name] the Device ID the unit carries
   * @param {Map<number, Buffer>} [options.props]
   * @param {boolean} [options.echoSets=true] answer a committed SET with an EVENT, as an AD4Q does
   * @param {boolean} [options.declares=true] declare DMP to the controller once joined
   * @param {number} [options.advertMs=100]
   * @param {number} [options.restartMs=400] how long a reboot keeps the unit off the network
   */
  constructor({ slpPort, host = '127.0.0.1', cid = 'ad610001000011dda000000eddcccccc', model = 'AD610', name = model, props, echoSets = true, declares = true, advertMs = 100, restartMs = 400, newer = true } = {}) {
    super();
    this.slpPort = slpPort;
    this.host = host;
    this.cid = Buffer.from(cid, 'hex');
    this.model = modelOf(model) ?? 'AD610';
    this.name = name;
    this.newer = newer;
    this.props = props ?? ad610Defaults({ name, model: this.model });
    if (!newer) this.props.delete(AD610_BY_ID.get('preferredHostId').addr);
    this.echoSets = echoSets;
    this.declares = declares;
    this.advertMs = advertMs;
    this.restartMs = restartMs;
    this.devChan = 0x4200 | (randomBytes(1)[0] << 4);
    this.portables = new Map(); // cid hex -> { fctn, uacn, cid, port }
    this.controllers = new Map(); // "ip:port" -> controller state
    this.checks = new Map(); // address -> (value: Buffer) => boolean
    this.socket = null;
    this.slpSocket = null;
    this.timer = null;
    this.controlPort = 0;
    this.powered = true;
    this.restarting = false;
    this.restarts = 0;
    this.flashing = false;
    this.writes = []; // every SET, `{ addr, value, committed }`
    this.gets = []; // every GET, by address
    this.actions = []; // every action pulsed, by id
    this.joins = 0;
    this.ignoredJoins = 0;
  }

  get id() {
    return this.cid.toString('hex');
  }

  async listen() {
    this.socket = dgram.createSocket('udp4');
    this.socket.on('error', noop);
    this.socket.on('message', (data, rinfo) => this.#onDatagram(data, rinfo));
    await new Promise((resolve) => this.socket.bind({ port: 0, address: this.host }, resolve));
    this.controlPort = this.socket.address().port;
    this.slpSocket = dgram.createSocket('udp4');
    this.slpSocket.on('error', noop);
    // a request from anyone is answered to whoever asked
    this.slpSocket.on('message', (data, rinfo) => {
      if (this.powered && data.length > 5 && data[0] === 0x02 && data[1] === 0x01) this.slpSocket?.send(this.advert(), rinfo.port, rinfo.address, noop);
    });
    await new Promise((resolve) => this.slpSocket.bind({ port: 0, address: this.host }, resolve));
    this.#advertise();
    this.timer = setInterval(() => this.#advertise(), this.advertMs);
    this.timer.unref?.();
    return this;
  }

  /** The attribute list the unit advertises: itself first, then every portable it proxies. */
  attributeList() {
    const record = ({ cid, fctn, uacn, port }) =>
      `(cid=${cidText(cid)}),(acn-fctn=${fctn}),(acn-uacn=${uacn}),(acn-services=esta.dmp),` +
      `(csl-esta.dmp=esta.sdt/${this.host}:${port};esta.dmp/cd:00000000-0000-0000-0000-000000000000),` +
      `(device-description=$:tftp://${this.host}/$.ddl)`;
    const name = this.props.get(AD610_BY_ID.get('name').addr);
    const uacn = name ? name.subarray(2).toString('ascii') : this.name;
    return [{ cid: this.id, fctn: this.model, uacn, port: this.controlPort }, ...this.portables.values()].map(record).join(',');
  }

  advert() {
    return buildAttrRply(this.attributeList());
  }

  #advertise() {
    if (this.powered && this.slpPort) this.slpSocket?.send(this.advert(), this.slpPort, '127.0.0.1', noop);
  }

  /** A pack or transmitter on this access point: a record in the advert, with a port of its own. */
  addPortable({ fctn, uacn = fctn, cid = randomBytes(16).toString('hex'), port = 57390 + this.portables.size }) {
    this.portables.set(cid.toLowerCase(), { fctn, uacn, cid: cid.toLowerCase(), port });
    this.#count();
    return cid.toLowerCase();
  }

  removePortable(cid) {
    this.portables.delete(String(cid).toLowerCase());
    this.#count();
  }

  #count() {
    this.setRaw(AD610_BY_ID.get('associated').addr, Buffer.of(this.portables.size));
    // the proxied count is the AD610's; an AXT610 has no such property
    const proxied = AD610_BY_ID.get('proxied').addr;
    if (this.props.has(proxied)) this.setRaw(proxied, Buffer.from([0, this.portables.size]));
  }

  get(addr) {
    return this.props.get(addr) ?? null;
  }

  /** Changes a property as the unit itself would and pushes it to the controllers that subscribed. */
  setRaw(addr, value, { notify = true } = {}) {
    this.props.set(addr, Buffer.from(value));
    if (notify) for (const ctl of this.controllers.values()) if (ctl.declared && ctl.subscribed.has(addr)) this.#dmp(ctl, dmpPdu(DMP.EVENT, addr, this.props.get(addr)));
  }

  powerOff() {
    this.powered = false;
    this.controllers.clear();
  }

  powerOn() {
    this.powered = true;
    this.#advertise();
  }

  /** What a reboot looks like from the network: silence, every session gone, then adverts again. */
  restart({ afterMs = 0 } = {}) {
    setTimeout(() => {
      this.restarts += 1;
      this.powerOff();
      setTimeout(() => this.powerOn(), this.restartMs);
    }, afterMs);
  }

  async close() {
    clearInterval(this.timer);
    this.timer = null;
    for (const sock of [this.socket, this.slpSocket]) await new Promise((resolve) => (sock ? sock.close(resolve) : resolve()));
    this.socket = null;
    this.slpSocket = null;
    this.controllers.clear();
  }

  // --- the wire --------------------------------------------------------------------

  #sendTo(ctl, packet) {
    if (ctl && this.powered) this.socket?.send(packet, ctl.rinfo.port, ctl.rinfo.address, noop);
  }

  #onDatagram(data, rinfo) {
    if (!this.powered) return;
    const root = rootParse(data);
    if (!root) return;
    for (const { vector, data: body } of sdtMessages(root.sdt)) {
      if (vector === SDT.JOIN) this.#onJoin(root.cid, body, rinfo);
      else if (vector === SDT.REL_WRAP || vector === SDT.UNREL_WRAP) this.#onWrapper(this.controllers.get(`${rinfo.address}:${rinfo.port}`), vector === SDT.REL_WRAP, body);
      else if (vector === 8) {
        // the member's root-layer LEAVING: our cid, our channel, its member number
        const ctl = this.controllers.get(`${rinfo.address}:${rinfo.port}`);
        if (ctl) {
          this.controllers.delete(`${rinfo.address}:${rinfo.port}`);
          this.emit('left', { channel: body.length >= 25 ? body.readUInt16BE(16) : null, member: body.length >= 25 ? body.readUInt16BE(18) : null });
        }
      }
    }
  }

  #onJoin(controllerCid, body, rinfo) {
    // a JOIN for one of the portables, or anyone else, is not this unit's to answer
    if (!body.subarray(0, 16).equals(this.cid)) {
      this.ignoredJoins += 1;
      return;
    }
    const chan = body.readUInt16BE(18);
    const relSeq = body.readUInt32BE(26);
    const ctl = { cid: controllerCid, chan, rinfo, lastTotal: body.readUInt32BE(22), totalSeq: 1, relSeq: this.devChan, firstRel: null, declared: false, declaredToPeer: false, peerAssociated: false, subscribed: new Set() };
    this.controllers.set(`${rinfo.address}:${rinfo.port}`, ctl);
    this.joins += 1;
    this.#sendTo(ctl, buildJoinAccept(this.cid, controllerCid, chan, relSeq, this.devChan));
    // the unit joins the controller back on its own channel, as member 1
    this.#sendTo(ctl, buildJoin(this.cid, controllerCid, this.devChan));
  }

  #onWrapper(ctl, reliable, body) {
    const wrapper = parseWrapper(body);
    if (!wrapper || !ctl) return;
    const ahead = (wrapper.total - ctl.lastTotal) >>> 0;
    if (ahead === 0 || ahead >= 0x80000000) return;
    ctl.lastTotal = wrapper.total;
    for (const { payload } of wrapper.blocks) {
      if (payload.length >= 7 && payload[0] === 0x70 && payload[2] === 0x09 && payload.readUInt32BE(3) === PLAIN) {
        ctl.declared = true;
        this.#reliable(ctl, clientBlock(1, 1, 0, pduEncode(0x0a, null, u32(PLAIN))));
        if (this.declares && !ctl.declaredToPeer) {
          // the unit declares DMP too, on the controller's channel
          ctl.declaredToPeer = true;
          this.#reliable(ctl, clientBlock(1, 1, ctl.chan, pduEncode(0x09, null, u32(PLAIN))));
        }
      } else if (payload.length >= 7 && payload[0] === 0x70 && payload[2] === 0x0a && payload.readUInt32BE(3) === PLAIN) {
        ctl.peerAssociated = true;
      } else if (ctl.declared && payload.length >= 6) {
        // management PDUs (acks, leave, disassociate) name no address and fall out of the parse
        this.#onDmp(ctl, payload);
      }
    }
    if (reliable) this.#unreliable(ctl, clientBlock(1, 1, ctl.chan, mgmtAck(wrapper.rel)));
  }

  #reliable(ctl, ...blocks) {
    ctl.relSeq = (ctl.relSeq + 1) >>> 0;
    ctl.firstRel ??= ctl.relSeq;
    const total = ctl.totalSeq;
    ctl.totalSeq = (ctl.totalSeq + 1) >>> 0;
    this.#sendTo(ctl, buildWrapper(this.cid, this.devChan, total, ctl.relSeq, ctl.firstRel, blocks, true));
  }

  #unreliable(ctl, ...blocks) {
    const total = ctl.totalSeq;
    ctl.totalSeq = (ctl.totalSeq + 1) >>> 0;
    this.#sendTo(ctl, buildWrapper(this.cid, this.devChan, total, ctl.relSeq, ctl.relSeq, blocks, false));
  }

  #dmp(ctl, ...pdus) {
    this.#reliable(ctl, clientBlock(1, PLAIN, 0, Buffer.concat(pdus)));
  }

  #onDmp(ctl, payload) {
    const committed = payload.length >= COMMIT_PDU.length && payload.subarray(-COMMIT_PDU.length).equals(COMMIT_PDU);
    const replies = [];
    for (const { vector, addr, value } of parseDmp(payload)) {
      if (addr === null || addr === undefined) continue;
      const entry = this.props.get(addr);
      if (vector === DMP.GET) {
        this.gets.push(addr);
        replies.push(entry ? dmpPdu(DMP.GET_REPLY, addr, entry) : dmpPdu(DMP.GET_FAIL, addr, Buffer.of(FAIL_NOT_A_PROPERTY)));
      } else if (vector === SUBSCRIBE) {
        if (entry) ctl.subscribed.add(addr);
        replies.push(entry ? dmpPdu(SUB_ACCEPT, addr) : dmpPdu(SUB_REJECT, addr, Buffer.of(FAIL_NOT_A_PROPERTY)));
      } else if (vector === DMP.SET) {
        this.writes.push({ addr, value: Buffer.from(value), committed });
        const known = ACTIONS.get(addr);
        const action = known && NEWER_ACTIONS.has(known) && !(this.newer && this.model === 'AD610') ? null : known;
        if (action) {
          this.actions.push(action);
          if (action === 'flash') this.flashing = true;
          if (action === 'stopFlash') this.flashing = false;
          if (action === 'forceLeave') this.removePortable(Buffer.from(value).toString('hex'));
          if (action === 'forceAllLeave') for (const cid of [...this.portables.keys()]) this.removePortable(cid);
          if (committed) replies.push(NO_ADDRESS_REPLY);
          if (action === 'reboot') this.restart({ afterMs: 30 });
          continue;
        }
        const check = this.checks.get(addr);
        if (!entry || (check && !check(value))) {
          if (committed) replies.push(dmpPdu(DMP.SET_FAIL, addr, Buffer.of(entry ? FAIL_DATA_ERROR : FAIL_NOT_A_PROPERTY)));
          continue;
        }
        this.props.set(addr, Buffer.from(value));
        // a bare SET takes effect and is never answered; a committed one is echoed
        if (committed && this.echoSets) replies.push(dmpPdu(DMP.EVENT, addr, this.props.get(addr)));
        this.emit('set', { addr, value: Buffer.from(value) });
        for (const other of this.controllers.values()) if (other !== ctl && other.declared && other.subscribed.has(addr)) this.#dmp(other, dmpPdu(DMP.EVENT, addr, this.props.get(addr)));
      }
    }
    // each reply in its own wrapper, as the unit's are, back to the controller that asked
    for (const pdu of replies) this.#dmp(ctl, pdu);
  }
}
