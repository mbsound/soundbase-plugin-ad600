// The simulated access points: listed by discovery when the plugin setting asks for them, and
// opened on loopback like the real thing. Its own process, so no fake of another test is heard.

import test from 'node:test';
import assert from 'node:assert/strict';

const { AD610_KEY, AD610_UNIT_KEY } = await import('../driver/ad610/monitor.js');
const { PRODUCT_AD610, PRODUCT_AXT610, SIM_AD610_ID, SIM_AXT610_ID, createMonitoringAdapter, discoverDevices, stopSimulators } = await import('../adapter.js');

test.after(() => stopSimulators());

test('the simulated AD610 and AXT610 are listed only when asked for, and open with their portables', async (t) => {
  assert.ok(!(await discoverDevices({})).some((d) => d.id.startsWith('sim:')), 'off by default');
  const rows = (await discoverDevices({ simulate: true })).filter((d) => d.id.startsWith('sim:'));
  assert.deepEqual(rows.map((d) => [d.id, d.product, d.config.host]), [[SIM_AD610_ID, PRODUCT_AD610, '127.0.6.1'], [SIM_AXT610_ID, PRODUCT_AXT610, '127.0.6.2']]);

  for (const [row, model, serial, first] of [[rows[1], 'AXT610', 'AXT610000001', 'AXT200 · Lead'], [rows[0], 'AD610', 'AD610000001', 'ADXR · ADXR G57']]) {
    const adapter = createMonitoringAdapter(row, { simulate: true });
    const state = {};
    adapter.onState = (k, v) => {
      state[k] = v;
    };
    adapter.onWarnings = () => {};
    adapter.onFatal = () => {};
    t.after(() => adapter.close());
    const opened = await adapter.open();
    assert.deepEqual(opened.identity, { model, serial, firmware: null });
    assert.equal(state.deviceName, model === 'AD610' ? 'SIM 610' : 'SIM X610');
    const card = state[AD610_KEY].channels[1];
    assert.deepEqual([card.portables, card.row1, card.connected], [2, first, '2 / 24']);
    assert.equal(state[AD610_UNIT_KEY].model, model);
    assert.equal('networkId' in state[AD610_UNIT_KEY], model === 'AD610');
  }
});
