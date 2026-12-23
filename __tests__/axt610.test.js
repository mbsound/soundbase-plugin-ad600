// The AXT610 access point: the same driver as the AD610 with the properties it does not carry
// left out, against a fake AXT610 on loopback through the plugin's own discovery. Its own
// process, so that this access point is the only one the browser hears.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freeUdpPort } from '../driver/fake-ad600.js';

const slpPort = await freeUdpPort();
process.env.SB_AD600_SLP_PORT = String(slpPort);
process.env.SB_AD600_FAST_SESSION = '1';

const { FakeAd610 } = await import('../driver/fake-ad610.js');
const { gatewayFromAttributes, parseAttrRplies, portableFromAttributes } = await import('../driver/slp.js');
const { AD610_BY_ID, ad610Defaults, liveIdsFor, modelOf, propsFor, readIdsFor } = await import('../driver/ad610/properties.js');
const { AD610_KEY, AD610_UNIT_KEY, ad610Properties } = await import('../driver/ad610/monitor.js');
const { PRODUCT_AD610, PRODUCT_AXT610, createMonitoringAdapter, discoverDevices } = await import('../adapter.js');

const ap = new FakeAd610({ slpPort, model: 'AXT610', name: 'Stage AP', cid: 'ax6100010000011dda000000eddccccc'.replace('x', 'a') });
await ap.listen();
ap.addPortable({ fctn: 'AXT200 G1', uacn: 'Lead', cid: 'ff2c0003000011dda000000eddcccccc', port: 57400 });
ap.addPortable({ fctn: 'AXT100 G1', uacn: 'AXT100 G1', cid: 'ff2c0004000011dda000000eddcccccc', port: 57401 });
test.after(() => ap.close());

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (probe, ms, what) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const hit = await probe();
    if (hit) return hit;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(40);
  }
};

test('the property map knows what an AXT610 does not carry', () => {
  assert.deepEqual([modelOf('Shure AXT610'), modelOf('AD610'), modelOf('plugin:shure-ad600/axt610'), modelOf('AD600')], ['AXT610', 'AD610', 'AXT610', null]);
  const missing = propsFor('AD610').filter((p) => !propsFor('AXT610').includes(p)).map((p) => p.id);
  assert.deepEqual(missing, ['networkId', 'preferredHostId', 'forceLeave', 'forceAllLeave', 'unsupportedDevice', 'proxied']);
  assert.ok(!readIdsFor('AXT610').includes('networkId'));
  assert.ok(!liveIdsFor('AXT610').includes('proxied') && liveIdsFor('AXT610').includes('currentChannel'));
  const store = ad610Defaults({ model: 'AXT610' });
  assert.ok(!store.has(AD610_BY_ID.get('networkId').addr) && store.has(AD610_BY_ID.get('channelMask').addr));
  assert.ok(!ad610Properties('AXT610').some((p) => p.id === 'networkId'));
  assert.ok(ad610Properties('AD610').some((p) => p.id === 'networkId'));
});

test('an AXT610 advertises itself as one, and its Axient transmitters as portables', () => {
  const records = parseAttrRplies(ap.advert());
  assert.equal(records.length, 3);
  assert.deepEqual(gatewayFromAttributes(records[0], '127.0.0.1'), { host: '127.0.0.1', port: ap.controlPort, cid: ap.id, model: 'AXT610', name: 'Stage AP' });
  assert.equal(portableFromAttributes(records[1], '127.0.0.1').model, 'AXT200');
  assert.equal(portableFromAttributes(records[2], '127.0.0.1').model, 'AXT100');
});

test('discovery lists the AXT610 as its own product, and the card adapter serves it without the AD610-only properties', async (t) => {
  const row = await until(async () => (await discoverDevices()).find((d) => d.product === PRODUCT_AXT610), 3000, 'the access point');
  assert.deepEqual(row, { id: 'net:127.0.0.1', name: 'Stage AP (127.0.0.1)', product: PRODUCT_AXT610, transport: { kind: 'network', host: '127.0.0.1', port: ap.controlPort } });
  assert.ok(!(await discoverDevices()).some((d) => d.product === PRODUCT_AD610), 'not an AD610');

  const adapter = createMonitoringAdapter({ id: 'net:127.0.0.1', product: PRODUCT_AXT610, config: {} });
  const state = {};
  const warnings = [];
  adapter.onState = (k, v) => {
    state[k] = v;
  };
  adapter.onWarnings = (w) => warnings.push(w);
  adapter.onFatal = () => {};
  t.after(() => adapter.close());
  const opened = await adapter.open();
  assert.deepEqual(opened.identity, { model: 'AXT610', serial: 'AXT610000001', firmware: null });
  const ids = opened.properties.map((p) => p.id);
  for (const id of ['channelName', 'name', 'showLinkPower', 'channelMode', 'manualChannel', 'channel11', 'portable1', 'ipMode', 'applyNetwork', 'reboot', 'identify']) assert.ok(ids.includes(id), id);
  assert.ok(!ids.includes('networkId'), 'no network id on an AXT610');
  assert.ok(!ids.includes('preferredHostId') && !ids.includes('forceAllLeave') && !ids.includes('forcePortable1'), 'no preferred host id or force-off on an AXT610');

  assert.equal(state.deviceName, 'Stage AP');
  const card = state[AD610_KEY].channels[1];
  assert.deepEqual([card.channel, card.channelMode, card.showLinkPower, card.connected, card.powerSource, card.portables, card.row1, card.row2], ['25', 'Automatic', 'Normal', '2 / 24', 'PoE', 2, 'AXT200 · Lead', 'AXT100 · AXT100 G1']);
  assert.ok(!('networkId' in card) && !('unsupportedDevice' in card));
  const unit = state[AD610_UNIT_KEY];
  assert.equal(unit.model, 'AXT610');
  assert.ok(!('networkId' in unit) && !('proxied' in unit) && !('unsupportedDevice' in unit));
  // nothing was asked of the unit that it does not have: no unanswered reads
  assert.deepEqual(warnings.at(-1), []);

  await adapter.setProperty({ propertyId: 'showLinkPower', value: 'High' });
  assert.equal(state[AD610_UNIT_KEY].showLinkPower, 'High');
  assert.deepEqual(ap.writes.at(-1), { addr: 0x0102010d, value: Buffer.of(2), committed: true });
  await assert.rejects(adapter.setProperty({ propertyId: 'networkId', value: 'B.E.E.F' }), /No setting networkId on this AXT610/);
  await adapter.setProperty({ propertyId: 'channelName', channelIndex: 1, value: 'Stage R' });
  assert.equal(state.deviceName, 'Stage R');
});
