// An AD610 on older firmware: the newer settings are asked for once at connect, then never
// again, and the dialog is what it was before them. Its own process, so this is the only
// access point the browser hears.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freeUdpPort } from '../driver/fake-ad600.js';

const slpPort = await freeUdpPort();
process.env.SB_AD600_SLP_PORT = String(slpPort);
process.env.SB_AD600_FAST_SESSION = '1';

const { FakeAd610 } = await import('../driver/fake-ad610.js');
const { AD610_BY_ID } = await import('../driver/ad610/properties.js');
const { AD610_KEY, AD610_UNIT_KEY } = await import('../driver/ad610/monitor.js');
const { PRODUCT_AD610, createMonitoringAdapter, discoverDevices } = await import('../adapter.js');

const ap = new FakeAd610({ slpPort, name: 'Old AP', newer: false });
await ap.listen();
ap.addPortable({ fctn: 'ADX2', uacn: 'ADX2 G57', cid: 'ff2c0002000011dda000000eddcccccc', port: 57391 });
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

test('older firmware: asked once for the newer settings, then left alone; the rest of the dialog stands', async (t) => {
  await until(async () => (await discoverDevices()).find((d) => d.product === PRODUCT_AD610), 3000, 'the access point');
  const adapter = createMonitoringAdapter({ id: 'net:127.0.0.1', product: PRODUCT_AD610, config: {} });
  const state = {};
  const warnings = [];
  adapter.onState = (k, v) => {
    state[k] = v;
  };
  adapter.onWarnings = (w) => warnings.push(w);
  adapter.onFatal = () => {};
  t.after(() => adapter.close());
  const opened = await adapter.open();
  const ids = opened.properties.map((p) => p.id);
  assert.ok(!ids.includes('preferredHostId') && !ids.includes('forceAllLeave') && !ids.some((id) => /^(forcePortable|preferPortable|preference)/.test(id)), 'none of the newer rows');
  for (const id of ['name', 'showLinkPower', 'channelMode', 'manualChannel', 'channel11', 'networkId', 'ipMode', 'applyNetwork', 'reboot', 'identify', 'portable1']) assert.ok(ids.includes(id), id);
  const newer = AD610_BY_ID.get('preferredHostId').addr;
  assert.equal(ap.gets.filter((a) => a === newer).length, 1, 'asked once, at connect');
  assert.ok(!('preferredHostId' in state[AD610_UNIT_KEY]));
  assert.equal(state[AD610_KEY].channels[1].forcePortable1, undefined);
  assert.deepEqual(warnings.at(-1), [], 'no warning for what it lacks');
  // later reads leave it alone, and a write is an unknown property
  const before = ap.gets.length;
  await adapter.refresh();
  assert.ok(ap.gets.length > before, 'the unit is still being read');
  assert.equal(ap.gets.filter((a) => a === newer).length, 1, 'never asked again');
  assert.deepEqual(warnings.at(-1), []);
  await assert.rejects(adapter.setProperty({ propertyId: 'preferredHostId', value: 4 }), /No setting/);
  await assert.rejects(adapter.setProperty({ propertyId: 'forceAllLeave', value: 'Force all portables off' }), /No setting/);
  await assert.rejects(adapter.setProperty({ propertyId: 'forcePortable1', channelIndex: 1, value: 'Force off' }), /No setting/);
  // the older unit still takes its own settings
  await adapter.setProperty({ propertyId: 'showLinkPower', value: 'High' });
  assert.equal(state[AD610_UNIT_KEY].showLinkPower, 'High');
});
