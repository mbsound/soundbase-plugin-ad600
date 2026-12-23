// The AD610 access point: how its advert and its portables' records are read, the property
// map, and the card adapter against a fake access point on loopback — through the plugin's own
// discovery, so what is under test is what the host would drive.

import test from 'node:test';
import assert from 'node:assert/strict';
import { freeUdpPort } from '../driver/fake-ad600.js';

// before the plugin loads: where it listens for adverts, and how it sessions on loopback
const slpPort = await freeUdpPort();
process.env.SB_AD600_SLP_PORT = String(slpPort);
process.env.SB_AD600_FAST_SESSION = '1';

const { FakeAd610, fakePortableProps } = await import('../driver/fake-ad610.js');
const { buildAttrRply, deviceFromAttributes, gatewayFromAttributes, parseAttrRplies, portableFromAttributes } = await import('../driver/slp.js');
const { AD610_BY_ID, decodeValue, encodeValue, formatChannels, parseChannels, valueError } = await import('../driver/ad610/properties.js');
const { AD610_KEY, AD610_UNIT_KEY, APPLY_NETWORK, FORCE_ALL, FORCE_OFF, REBOOT, ad610Properties } = await import('../driver/ad610/monitor.js');
const { PRODUCT, PRODUCT_AD610, createMonitoringAdapter, discoverDevices } = await import('../adapter.js');

const ap = new FakeAd610({ slpPort, name: 'FOH AP' });
await ap.listen();
// the portables are devices of their own on the access point's address, each on its own port
const packDevice = new FakeAd610({ name: 'ADXR G57', cid: 'ff2c0001000011dda000000eddcccccc', props: fakePortableProps('ADXR', 'ADXR G57') });
const handheld = new FakeAd610({ name: 'ADX2 G57', cid: 'ff2c0002000011dda000000eddcccccc', props: fakePortableProps('ADX2', 'ADX2 G57') });
await packDevice.listen();
await handheld.listen();
const pack = ap.addPortable({ fctn: 'ADXR', uacn: 'ADXR G57', cid: packDevice.id, port: packDevice.controlPort });
ap.addPortable({ fctn: 'ADX2', uacn: 'ADX2 G57', cid: handheld.id, port: handheld.controlPort });
test.after(() => Promise.all([ap.close(), packDevice.close(), handheld.close()]));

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

test('an access point advertises itself and its portables in one reply, and is neither an AD600 nor a portable', () => {
  const records = parseAttrRplies(buildAttrRply(ap.attributeList()));
  assert.equal(records.length, 3);
  assert.deepEqual(gatewayFromAttributes(records[0], '127.0.0.1'), { host: '127.0.0.1', port: ap.controlPort, cid: ap.id, model: 'AD610', name: 'FOH AP' });
  assert.equal(deviceFromAttributes(records[0], '127.0.0.1'), null);
  assert.equal(portableFromAttributes(records[0], '127.0.0.1'), null);
  assert.deepEqual(portableFromAttributes(records[1], '127.0.0.1'), { host: '127.0.0.1', port: packDevice.controlPort, cid: pack, model: 'ADXR', fctn: 'ADXR', name: 'ADXR G57' });
  assert.equal(portableFromAttributes(records[2], '127.0.0.1').model, 'ADX2');
  // a single-record reply still parses as one
  assert.equal(parseAttrRplies(buildAttrRply('(cid=AD600001-0000-11DD-A000-000EDDCCCCCC),(acn-fctn=AD600),(csl-esta.dmp=esta.sdt/192.0.2.5:57383;esta.dmp/cd:0)')).length, 1);
});

test('the property map round-trips channels, addresses and labels, and refuses what the unit would', () => {
  assert.equal(formatChannels(0x07fff800), '11-26');
  assert.equal(formatChannels(parseChannels('11-15, 20, 25')), '11-15, 20, 25');
  assert.throws(() => parseChannels('10-12'), /11 to 26/);
  assert.throws(() => parseChannels(''), /11 to 26/);
  const mask = AD610_BY_ID.get('channelMask');
  assert.equal(decodeValue(mask, encodeValue(mask, '11-13')), '11-13');
  assert.equal(decodeValue(AD610_BY_ID.get('networkId'), Buffer.from('beef', 'hex')), 'B.E.E.F');
  assert.deepEqual(encodeValue(AD610_BY_ID.get('networkId'), 'b.e.e.f'), Buffer.from('beef', 'hex'));
  assert.deepEqual(encodeValue(AD610_BY_ID.get('staticIp'), '192.168.1.20'), Buffer.from([192, 168, 1, 20]));
  assert.match(valueError(AD610_BY_ID.get('staticIp'), '127.0.0.1'), /host address/);
  assert.match(valueError(AD610_BY_ID.get('staticSubnet'), '255.0.255.0'), /subnet mask/);
  assert.equal(valueError(AD610_BY_ID.get('staticGateway'), '0.0.0.0'), null);
  assert.deepEqual(encodeValue(AD610_BY_ID.get('manualChannel'), 20), Buffer.of(20));
  assert.match(valueError(AD610_BY_ID.get('manualChannel'), 27), /11 to 26/);
  assert.equal(decodeValue(AD610_BY_ID.get('powerSource'), Buffer.of(4)), 'PoE');
  assert.equal(decodeValue(AD610_BY_ID.get('mac'), Buffer.from('000edd0a0b0c', 'hex')), '00:0e:dd:0a:0b:0c');
  assert.throws(() => encodeValue(AD610_BY_ID.get('currentChannel'), 12), /not a setting/);
  assert.match(valueError(AD610_BY_ID.get('name'), 'Too long name'), /1 to 8/);
});

test('discovery lists the access point as its own product beside the analyzers', async () => {
  const row = await until(async () => (await discoverDevices()).find((d) => d.product === PRODUCT_AD610), 3000, 'the access point');
  assert.deepEqual(row, { id: 'net:127.0.0.1', name: 'FOH AP (127.0.0.1)', product: PRODUCT_AD610, transport: { kind: 'network', host: '127.0.0.1', port: ap.controlPort } });
  assert.ok(!(await discoverDevices()).some((d) => d.product === PRODUCT && d.id === 'net:127.0.0.1'), 'not an AD600');
  assert.throws(() => createMonitoringAdapter({ id: 'net:127.0.0.1', product: PRODUCT, config: {} }), /spectrum analyzer/);
});

test('the card adapter: joins the access point, reads it, lists its portables, writes with read-back, stages the network, flashes and reboots', async (t) => {
  const adapter = createMonitoringAdapter({ id: 'net:127.0.0.1', product: PRODUCT_AD610, config: {} });
  const state = {};
  const warnings = [];
  let fatal = null;
  adapter.onState = (k, v) => {
    state[k] = v;
  };
  adapter.onWarnings = (w) => warnings.push(w);
  adapter.onFatal = (err) => {
    fatal = err;
  };
  t.after(() => adapter.close());
  const opened = await adapter.open();
  assert.equal(opened.channelCount, 1);
  assert.deepEqual(opened.identity, { model: 'AD610', serial: 'AD610000001', firmware: null });
  assert.deepEqual(opened.propertyGroups.map((g) => g.label), ['ShowLink', 'Available Channels', 'Network', 'Unit']);
  assert.ok(opened.propertyGroups.every((g) => g.collapsed === true));
  const ids = opened.properties.map((p) => p.id);
  for (const id of ['channelName', 'name', 'showLinkPower', 'channelMode', 'manualChannel', 'channel11', 'channel26', 'portableCount', 'portable1', 'portable24', 'networkId', 'preferredHostId', 'forceAllLeave', 'forcePortable1', 'preferPortable1', 'preference1', 'ipMode', 'staticIp', 'staticSubnet', 'staticGateway', 'applyNetwork', 'reboot', 'identify']) assert.ok(ids.includes(id), id);
  assert.equal(opened.properties.find((p) => p.id === 'currentChannel').access, 'readOnly');
  assert.deepEqual(opened.properties.find((p) => p.id === 'manualChannel').visibleWhen, { property: 'channelMode', in: ['Manual'] });
  assert.deepEqual(opened.properties.find((p) => p.id === 'staticSubnet').value, { type: 'string', maxLength: 15, format: 'subnetMask' });
  for (const p of opened.properties) {
    assert.ok(p.label, `${p.id} has a label`);
    if (p.id !== 'channelName' && p.role !== 'identify' && !/^(portable|forcePortable|preferPortable|preference)/.test(p.id)) assert.ok(p.group, `${p.id} has a section`);
  }
  // the controller answered the unit's own declaration
  const ctl = [...ap.controllers.values()][0];
  assert.equal(ctl.peerAssociated, true);
  assert.equal(ap.ignoredJoins, 0);

  assert.equal(state.deviceName, 'FOH AP');
  assert.deepEqual(state.channelName, { channels: { 1: 'FOH AP' } });
  const card = state[AD610_KEY].channels[1];
  assert.deepEqual([card.channel, card.channelMode, card.showLinkPower, card.connected, card.powerSource, card.networkLock, card.portables, card.row1, card.row2, card.show3], ['25', 'Automatic', 'Normal', '2 / 24', 'PoE', false, 2, 'ADXR · ADXR G57', 'ADX2 · ADX2 G57', false]);
  assert.deepEqual([state[AD610_UNIT_KEY].currentIp, state[AD610_UNIT_KEY].channelMask, state[AD610_UNIT_KEY].networkId, state[AD610_UNIT_KEY].applyNetwork, state[AD610_UNIT_KEY].identify], ['192.0.2.9', '11-26', 'F.F.F.F', 'Ready', false]);
  assert.deepEqual(warnings.at(-1), []);

  // settings, written and read back; the fake confirms what landed
  await adapter.setProperty({ propertyId: 'showLinkPower', value: 'High' });
  assert.equal(state[AD610_UNIT_KEY].showLinkPower, 'High');
  assert.equal(state[AD610_KEY].channels[1].showLinkPower, 'High');
  assert.deepEqual(ap.writes.at(-1), { addr: 0x0102010d, value: Buffer.of(2), committed: true });
  await adapter.setProperty({ propertyId: 'channelMode', value: 'Manual' });
  await adapter.setProperty({ propertyId: 'manualChannel', value: 20 });
  assert.equal(ap.get(0x0102010a)[0], 20);
  // one switch per channel, writing the unit's mask; the last channel cannot be switched off
  assert.deepEqual([state[AD610_UNIT_KEY].channel11, state[AD610_UNIT_KEY].channel26, card.portableCount, card.portable1, card.portable3], [true, true, 2, 'ADXR · ADXR G57', undefined]);
  assert.deepEqual(opened.properties.find((p) => p.id === 'portable2').visibleWhen.in.slice(0, 3), [2, 3, 4]);
  await adapter.setProperty({ propertyId: 'channel26', value: false });
  assert.deepEqual([state[AD610_UNIT_KEY].channelMask, state[AD610_UNIT_KEY].channel26, ap.get(0x01020103).readUInt32BE(0)], ['11-25', false, 0x03fff800]);
  await adapter.setProperty({ propertyId: 'channel26', value: true });
  assert.equal(state[AD610_UNIT_KEY].channelMask, '11-26');
  for (const n of [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]) await adapter.setProperty({ propertyId: `channel${n}`, value: false });
  await assert.rejects(adapter.setProperty({ propertyId: 'channel26', value: false }), /at least one channel/);
  await adapter.setProperty({ propertyId: 'channel11', value: true });
  assert.equal(state[AD610_UNIT_KEY].channelMask, '11, 26');
  // every setting on the Device tab; the channel tab carries only the portables, above any section
  for (const p of opened.properties) assert.equal(p.scope, /^(portable|forcePortable|preferPortable|preference)/.test(p.id) ? 'channel' : 'device', p.id);
  assert.ok(opened.properties.filter((p) => p.scope === 'channel').every((p) => !p.group));
  // two columns: the count beside the capacity, then each portable beside its own Force off
  assert.deepEqual(opened.properties.filter((p) => p.scope === 'channel').slice(0, 6).map((p) => p.id), ['portableCount', 'portableCapacity', 'portable1', 'preferPortable1', 'forcePortable1', 'preference1']);
  assert.equal(card.portableCapacity, 24);
  await adapter.setProperty({ propertyId: 'networkId', value: 'B.E.E.F' });
  assert.equal(state[AD610_UNIT_KEY].networkId, 'B.E.E.F');
  // newer firmware: the preferred host id, and portables forced off ShowLink one by one or all at once
  const hostId = opened.properties.find((p) => p.id === 'preferredHostId');
  assert.deepEqual([hostId.label, hostId.effects, hostId.value.options.slice(0, 3), hostId.value.labels], [`Preferred Access Point ID ${'(several access points may share one ID)'.replaceAll(' ', '\u00a0')}`, ['communicationRestart'], [255, 0, 1], { 255: 'Open' }]);
  await adapter.setProperty({ propertyId: 'preferredHostId', value: 3 });
  assert.equal(state[AD610_UNIT_KEY].preferredHostId, 3);
  // the portables' own preference, read over sessions of their own; one told to prefer this access point
  await until(() => state[AD610_KEY].channels[1].preference2 === 'Open', 8000, "the handheld's preference");
  assert.deepEqual([state[AD610_KEY].channels[1].preferPortable2, state[AD610_KEY].channels[1].preference1], [false, 'Open']);
  await adapter.setProperty({ propertyId: 'preferPortable2', channelIndex: 1, value: true });
  assert.deepEqual([handheld.props.get(0x01021041)[0], handheld.props.get(0x01021042)[0], handheld.writes.at(-1).committed], [3, 0, true]);
  assert.deepEqual([state[AD610_KEY].channels[1].preferPortable2, state[AD610_KEY].channels[1].preference2], [true, '3 · Priority']);
  // a receiver takes a bare SET, read back
  await adapter.setProperty({ propertyId: 'preferPortable1', channelIndex: 1, value: true });
  assert.deepEqual([packDevice.props.get(0x01021041)[0], packDevice.writes.at(-1).committed], [3, false]);
  assert.equal(state[AD610_KEY].channels[1].preference1, '3 · Priority');
  await adapter.setProperty({ propertyId: 'preferPortable1', channelIndex: 1, value: false });
  assert.deepEqual([packDevice.props.get(0x01021041)[0], state[AD610_KEY].channels[1].preference1, state[AD610_KEY].channels[1].preferPortable1], [255, 'Open', false]);
  // all but those preferring this access point: the pack goes, the handheld stays
  await adapter.setProperty({ propertyId: 'forceAllLeave', value: FORCE_ALL.others });
  assert.deepEqual(ap.actions.slice(-1), ['forceLeave']);
  assert.deepEqual(ap.writes.at(-1).value, Buffer.from(pack, 'hex'));
  assert.equal(ap.portables.size, 1);
  ap.addPortable({ fctn: 'ADXR', uacn: 'ADXR G57', cid: pack, port: packDevice.controlPort });
  await adapter.setProperty({ propertyId: 'preferredHostId', value: 255 });
  assert.equal(state[AD610_UNIT_KEY].preferredHostId, 255);
  await assert.rejects(adapter.setProperty({ propertyId: 'preferPortable2', channelIndex: 1, value: true }), /Preferred Access Point ID first/);
  await assert.rejects(adapter.setProperty({ propertyId: 'forceAllLeave', value: FORCE_ALL.others }), /Preferred Access Point ID first/);
  assert.deepEqual(opened.properties.filter((p) => p.scope === 'channel').slice(2, 6).map((p) => p.id), ['portable1', 'preferPortable1', 'forcePortable1', 'preference1']);
  assert.deepEqual(opened.properties.find((p) => p.id === 'forcePortable2').visibleWhen, { property: 'portableCount', in: Array.from({ length: 23 }, (_, i) => i + 2) });
  assert.equal(state[AD610_KEY].channels[1].forcePortable2, 'Ready');
  await adapter.setProperty({ propertyId: 'forcePortable2', channelIndex: 1, value: FORCE_OFF.go });
  assert.equal(ap.actions.at(-1), 'forceLeave');
  assert.deepEqual(ap.writes.at(-1).value, Buffer.from('ff2c0002000011dda000000eddcccccc', 'hex'));
  assert.equal(ap.portables.size, 1);
  await adapter.setProperty({ propertyId: 'forceAllLeave', value: FORCE_ALL.go });
  assert.equal(ap.actions.at(-1), 'forceAllLeave');
  assert.equal(ap.portables.size, 0);
  ap.addPortable({ fctn: 'ADXR', uacn: 'ADXR G57', cid: pack, port: packDevice.controlPort });
  ap.addPortable({ fctn: 'ADX2', uacn: 'ADX2 G57', cid: handheld.id, port: handheld.controlPort });
  // older firmware: none of those rows
  const older = ad610Properties('AD610', new Set(['preferredHostId'])).map((p) => p.id);
  assert.ok(!older.some((id) => id === 'preferredHostId' || id === 'forceAllLeave' || id.startsWith('forcePortable') || id.startsWith('preferPortable') || id.startsWith('preference')));
  assert.ok(older.includes('networkId') && older.includes('portable1'));
  await adapter.setProperty({ propertyId: 'channelName', channelIndex: 1, value: 'Stage L' });
  assert.equal(state.deviceName, 'Stage L');
  await assert.rejects(adapter.setProperty({ propertyId: 'manualChannel', value: 9 }), /11 to 26/);
  await assert.rejects(adapter.setProperty({ propertyId: 'currentChannel', value: 12 }), /No setting/);
  // a refused write is reported as what the unit holds
  ap.checks.set(0x0102010d, () => false);
  await adapter.setProperty({ propertyId: 'showLinkPower', value: 'Normal' });
  assert.equal(state[AD610_UNIT_KEY].showLinkPower, 'High');
  ap.checks.delete(0x0102010d);

  // the network settings are held until Apply, then sent with the mode last
  await adapter.setProperty({ propertyId: 'staticIp', value: '192.168.1.40' });
  await adapter.setProperty({ propertyId: 'ipMode', value: 'Static' });
  assert.equal(ap.get(0x01010105).join('.'), '192.168.1.20', 'nothing sent yet');
  assert.deepEqual([state[AD610_UNIT_KEY].staticIp, state[AD610_UNIT_KEY].ipMode, state[AD610_UNIT_KEY].networkPending], ['192.168.1.40', 'Static', true]);
  await adapter.setProperty({ propertyId: 'applyNetwork', value: APPLY_NETWORK.cancel });
  assert.deepEqual([state[AD610_UNIT_KEY].staticIp, state[AD610_UNIT_KEY].ipMode, state[AD610_UNIT_KEY].networkPending], ['192.168.1.20', 'DHCP', false]);
  await adapter.setProperty({ propertyId: 'staticIp', value: '192.168.1.40' });
  await adapter.setProperty({ propertyId: 'ipMode', value: 'Static' });
  const before = ap.writes.length;
  await adapter.setProperty({ propertyId: 'applyNetwork', value: APPLY_NETWORK.go });
  assert.deepEqual(ap.writes.slice(before).map((w) => w.addr), [0x01010105, 0x01010101]);
  assert.deepEqual([ap.get(0x01010105).join('.'), ap.get(0x01010101)[0], state[AD610_UNIT_KEY].networkPending], ['192.168.1.40', 1, false]);

  // what the unit pushes arrives at once
  ap.setRaw(0x01020109, Buffer.of(20));
  await until(() => state[AD610_KEY].channels[1].channel === '20', 1500, 'the pushed channel');
  // a portable that leaves drops off the card
  ap.removePortable(pack);
  await until(() => state[AD610_KEY].channels[1].portables === 1, 20_000, 'the roster to shrink');
  assert.equal(state[AD610_KEY].channels[1].row1, 'ADX2 · ADX2 G57');
  assert.equal(state[AD610_KEY].channels[1].connected, '1 / 24');

  // identify and reboot are actions: nothing to read back
  await adapter.setProperty({ propertyId: 'identify', value: true });
  assert.equal(ap.flashing, true);
  assert.equal(state[AD610_UNIT_KEY].identify, true);
  await adapter.setProperty({ propertyId: 'identify', value: false });
  assert.equal(ap.flashing, false);
  await adapter.setProperty({ propertyId: 'reboot', value: REBOOT.go });
  assert.ok(warnings.at(-1).some((w) => w.id === 'rebooting'));
  await until(() => ap.restarts === 1, 2000, 'the restart');
  await until(() => fatal, 3000, 'the session to be reported lost');
  assert.match(fatal.message, /restarting/);
});
