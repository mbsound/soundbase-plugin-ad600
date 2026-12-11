// The scan engine, held to recorded reference data.
//
// What the engine puts on the wire has to stay exactly as it is, and that
// cannot be checked without a device. So it is checked against records:
//
//   - fixtures/engine-vectors.json holds inputs and expected outputs for
//     every pure function, and the first half of this file expects the same;
//   - the second half runs whole sessions against a pretend device
//     (driver/fake-ad600-device.js) and compares everything the engine sent,
//     decrypted, with fixtures/engine-session.json.
//
// A change that makes these fail is a change in what goes to the device.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  aesCtrAt,
  authTag,
  buildJoin,
  buildJoinAccept,
  buildWrapper,
  crc32,
  dmpPdu,
  findCtrPos,
  mgmt,
  parseRfScanData,
  parseWrapper,
  pduDecode,
  rootParse,
  skUtil,
  skip32,
  validDmpHead,
} from '../driver/node-engine/acn.js';
import {
  SCAN_SETUP,
  configureScan,
  forScanData,
  forScanId,
  isArmBlock,
  scanDataRange,
  planSetup,
  shapeOf,
  subscriptionsOf,
} from '../driver/node-engine/scan-setup.js';

import { slpAdvert } from '../driver/node-engine/session.js';
import {
  NODE_ENGINE,
  SCENARIOS,
  runSession,
} from './helpers/engine-session.js';
import { resolveEngine } from '../driver/engine-process.js';
import { Ad600Scanner } from '../driver/ad600-scanner.js';
import { SweepAssembler } from '../driver/sweep-assembler.js';
import {
  planScan,
  scanDataRange as driverScanDataRange,
} from '../driver/scan-plan.js';
import { ADDRESS } from '../driver/device-state.js';
import {
  fakeLevelTenths,
  startFakeDevice,
} from '../driver/fake-ad600-device.js';
import { freeUdpPort } from '../driver/fake-ad600.js';

const vectors = JSON.parse(
  readFileSync(
    new URL('./fixtures/engine-vectors.json', import.meta.url),
    'utf8'
  )
);
const hex = (text) => Buffer.from(text, 'hex');

test('the session key derivation matches', () => {
  for (const v of vectors.sk_util)
    assert.equal(skUtil(hex(v.in)).toString('hex'), v.out);
});

test('the stream cipher matches at any position', () => {
  for (const v of vectors.aes_ctr_at)
    assert.equal(
      aesCtrAt(hex(v.key), hex(v.nonce), v.pos, hex(v.data)).toString('hex'),
      v.out,
      `at position ${v.pos}`
    );
});

test('the authentication tag matches', () => {
  for (const v of vectors.skip32)
    assert.equal(skip32(hex(v.key), v.block), v.out);
  for (const v of vectors.auth_tag) {
    assert.equal(crc32(hex(v.msg)), v.crc);
    assert.equal(authTag(hex(v.key), hex(v.msg)).toString('hex'), v.out);
  }
});

test('packets are built and parsed the same', () => {
  for (const v of vectors.dmp_pdu)
    assert.equal(dmpPdu(v.vector, v.addr, hex(v.value)).toString('hex'), v.out);
  for (const v of vectors.join)
    assert.equal(
      buildJoin(hex(v.src), hex(v.member), v.chan).toString('hex'),
      v.out
    );
  for (const v of vectors.join_accept)
    assert.equal(
      buildJoinAccept(
        hex(v.src),
        hex(v.leader),
        v.leader_chan,
        v.rel,
        v.recip
      ).toString('hex'),
      v.out
    );
  for (const v of vectors.wrapper) {
    const packet = buildWrapper(
      hex(v.src),
      v.chan,
      v.total,
      v.rel,
      v.oldest,
      v.blocks.map(hex),
      v.reliable,
      hex(v.trailer)
    );
    assert.equal(packet.toString('hex'), v.out);
    const { cid, sdt } = rootParse(packet);
    assert.equal(cid.toString('hex'), v.src);
    const r = pduDecode(sdt, 0);
    assert.equal(sdt[r.start], v.reliable ? 1 : 2);
    const parsed = parseWrapper(sdt.subarray(r.start + 1, r.end));
    assert.equal(parsed.rel, v.rel);
    assert.deepEqual(
      parsed.blocks.map((b) => ({
        proto: b.proto,
        payload: b.payload.toString('hex'),
      })),
      v.parsed
    );
  }
  assert.deepEqual(
    {
      ack: mgmt.ack(0x8a31).toString('hex'),
      declare: mgmt.declare().toString('hex'),
      accept: mgmt.accept().toString('hex'),
      disconnect: mgmt.disconnect().toString('hex'),
      leaving: mgmt.leaving().toString('hex'),
    },
    vectors.mgmt
  );
});

test('the advert a session opens with is the same', () => {
  const v = vectors.slp_advert;
  const advert = slpAdvert(hex(v.cid), v.address, v.port);
  assert.equal(advert.cid, v.cidstr);
  assert.equal(advert.packet.toString('hex'), v.out);
});

test('the scan set-up is the same list, and is rewritten the same', () => {
  assert.deepEqual(
    SCAN_SETUP.map((b) => b.toString('hex')),
    vectors.init_commands
  );
  const config = SCAN_SETUP.find((b) => b.includes('RF_SCAN:SCAN_START_FREQ'));
  for (const v of vectors.rewrite_config)
    assert.equal(
      configureScan(config, {
        compression: v.comp,
        startKhz: v.start,
        stopKhz: v.stop,
        bandwidthKhz: v.rbw,
        curveMask: v.mask,
      }).toString('hex'),
      v.out
    );
  for (const v of vectors.rewrite_scan_idx)
    assert.equal(
      forScanId(hex(v.in), v.idx).toString('hex'),
      v.out,
      `for scan id ${v.idx}`
    );
  for (const v of vectors.wrapper_expect) {
    const block = hex(v.in);
    assert.deepEqual(shapeOf(block), { count: v.n, vector: v.vec0 });
    assert.equal(isArmBlock(block), v.arm);
    assert.deepEqual(
      subscriptionsOf(block),
      v.subs.map(([, id]) => id)
    );
  }
});

test('a scan outside 470–1000 MHz has its scan data subscribed to, the same way', () => {
  for (const v of vectors.scan_data_range) {
    const range = scanDataRange({ startKhz: v.start, stopKhz: v.stop });
    assert.deepEqual(range, { lo: v.lo, hi: v.hi });
    assert.deepEqual(
      SCAN_SETUP.map((block) => forScanData(block, range).toString('hex')),
      v.out,
      `${v.start}–${v.stop} kHz`
    );
  }
  // inside the band nothing is touched at all
  const inside = scanDataRange({ startKhz: 470_000, stopKhz: 616_000 });
  for (const block of SCAN_SETUP)
    assert.equal(forScanData(block, inside), block);
  // and the driver's own statement of the rule agrees with the engine's
  for (const [startHz, stopHz] of [
    [1240e6, 1260e6],
    [174e6, 216e6],
    [470e6, 616e6],
  ]) {
    const plan = planScan({ startHz, stopHz });
    assert.deepEqual(scanDataRange(plan), driverScanDataRange(plan));
  }
});

test('the set-up opens the session in 39 steps and arms the scan in 3', () => {
  const { opening, arm } = planSetup({ compression: 14 });
  assert.equal(opening.length, 39);
  assert.deepEqual(
    arm.map((s) => `${s.kind}:${s.expected}`),
    ['set:0', 'sub:6', 'set:0']
  );
  const sent = [...opening, ...arm].map((s) => s.block.toString('hex'));
  // the claim on the scan is not part of the sequence, and nothing after the
  // scan start is sent
  for (const never of ['0107010f', '0109002a', '01010201'])
    assert.ok(
      !sent.some((block) => block.includes(never)),
      `${never} is not in anything sent`
    );
  assert.equal(sent.at(-1), '700902020107010300', 'the scan start is last');
});

test('scan events decode to the same curve, range and levels', () => {
  for (const v of vectors.rf_scan_data) {
    const got = parseRfScanData(hex(v.in));
    if (v.none !== undefined) {
      assert.equal(got === null, v.none);
      continue;
    }
    assert.deepEqual(
      { curve: got.curve, lo: got.lo, hi: got.hi },
      { curve: v.curve, lo: v.lo, hi: v.hi }
    );
    const tenths = [];
    for (let i = 0; i < got.raw.length; i += 2)
      tenths.push(got.raw.readInt16BE(i));
    assert.deepEqual(tenths, v.tenths);
  }
});

test('a decryption is recognised, and found again after the stream slips', () => {
  for (const v of vectors.valid_head) {
    const pt = hex(v.in);
    assert.equal(validDmpHead(pt, pt.length), v.strict, v.in);
    assert.equal(validDmpHead(pt, pt.length, true), v.loose, v.in);
    assert.equal(validDmpHead(pt, Math.max(0, pt.length - 1)), v.short, v.in);
  }
  for (const v of vectors.find_ctr_pos) {
    const found = findCtrPos(hex(v.key), hex(v.nonce), hex(v.ct), v.hint);
    assert.equal(found?.pos ?? null, v.pos, `from ${v.hint}`);
    assert.equal(found?.plaintext.toString('hex') ?? null, v.out);
  }
});

// ---------------------------------------------------------------------------
// whole sessions
// ---------------------------------------------------------------------------

const recorded = JSON.parse(
  readFileSync(
    new URL('./fixtures/engine-session.json', import.meta.url),
    'utf8'
  )
);

// Everything the engine sends reliably — the join, the protocol declaration,
// every block of reads, subscriptions and writes in order, decrypted, with
// its sequence numbers, and the goodbye — and every scan tile it reports.
for (const name of Object.keys(SCENARIOS)) {
  const expected = recorded[name];

  test(`session "${name}": the engine sends what is on record`, async () => {
    const got = await runSession(NODE_ENGINE, name);
    assert.equal(got.badTags, 0, 'every block it sent carried a good tag');
    assert.equal(got.code, expected.code);
    assert.deepEqual(got.said, expected.said);
    assert.equal(got.transcript.length, expected.transcript.length);
    got.transcript.forEach((packet, i) =>
      assert.deepEqual(packet, expected.transcript[i], `packet ${i + 1}`)
    );
    assert.deepEqual(got.frames, expected.frames);
  });
}

test('the record covers the claim, the arm and the release', () => {
  const sent = recorded.scan.transcript.flatMap((p) =>
    (p.blocks ?? []).map((b) => b.dmp ?? '')
  );
  const index = (hexStart) => sent.findIndex((b) => b.startsWith(hexStart));
  const claim = index('700801020107010f');
  const config = sent.findIndex((b) =>
    b.includes(Buffer.from('SCAN_START_FREQ').toString('hex'))
  );
  const start = index('700902020107010300');
  const release = index('700902020107010e00');
  assert.ok(claim > 0 && config > claim && start > config && release > start);
  // the scan asked for: 470–616 MHz, compression 14, antennas B and E, 200 kHz
  const block = Buffer.from(sent[config], 'hex');
  const setting = (name) =>
    block.readUInt32BE(block.indexOf(`${name}/SCAN=0`) + name.length + 7);
  assert.equal(setting('SCAN_START_FREQ'), 470_000);
  assert.equal(setting('SCAN_STOP_FREQ'), 616_000);
  assert.equal(setting('REAL_TIME_COMPRESSION'), 14);
  assert.equal(setting('CURVE_SELECT'), 0b100100);
  assert.equal(setting('SCAN_RESOLUTION_BW'), 200);
  // sixteen slots released, then the bias write that was asked for before it
  assert.equal(sent.filter((b) => b.startsWith('700902020107010e')).length, 16);
  assert.ok(index('700902020107047200') > start);
  // a session someone else holds is left without arming anything
  const refused = recorded['not-owner'].transcript.flatMap((p) =>
    (p.blocks ?? []).map((b) => b.dmp ?? '')
  );
  assert.ok(!refused.some((b) => b.startsWith('7009020201070103')));
});

// ---------------------------------------------------------------------------
// the plugin's own driver, the real engine, a pretend device
// ---------------------------------------------------------------------------

test('the driver and the engine turn a pretend AD600 into sweeps', async (t) => {
  const device = await startFakeDevice();
  const engine = await resolveEngine({}, {});
  const plan = planScan({
    startHz: 470e6,
    stopHz: 616e6,
    rbwHz: 350e3,
    curves: [2, 5],
  });
  const sweeps = [];
  const assembler = new SweepAssembler({
    onSweep: (sweep) => sweeps.push(sweep),
  });
  assembler.reset(plan);
  const statuses = [];
  const reported = [];
  const fatals = [];
  const previous = { ...process.env };
  Object.assign(process.env, {
    AD600_NO_ADVERT: '1',
    AD600_PRIME_SECONDS: '0.3',
  });
  const scanner = new Ad600Scanner({
    engine,
    device: { host: device.host, port: device.port, cid: device.cid },
    local: { name: 'lo0', address: '127.0.0.1' },
    discovery: { hold: () => () => {}, isPresent: () => null },
    timings: { backoffMs: 50, settleMs: 50, quietMs: 50 },
  });
  scanner.onFrame = (...frame) => assembler.feed(...frame);
  scanner.onStatus = (status) => statuses.push(status.state);
  scanner.onProperty = (addr, bytes) => reported.push([addr, bytes[0]]);
  scanner.onFatal = (failure) => fatals.push(failure);
  t.after(async () => {
    await scanner.stop();
    await device.close();
    for (const key of ['AD600_NO_ADVERT', 'AD600_PRIME_SECONDS'])
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
  });

  scanner.start(plan);
  const deadline = Date.now() + 20_000;
  while (!sweeps.length) {
    assert.deepEqual(fatals, []);
    assert.ok(Date.now() < deadline, 'a sweep arrived');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // the scan the plan described reached the device
  assert.deepEqual(device.scan, {
    startKhz: 470_000,
    stopKhz: 616_000,
    compression: 14,
    mask: 0b100100,
  });
  // and came back as the two antennas asked for, every point where it belongs
  const [sweep] = sweeps;
  assert.deepEqual(
    sweep.series.map((s) => s.name),
    ['B', 'E']
  );
  assert.equal(sweep.amplitudesDbm.length, plan.pointCount);
  for (const [series, curve] of [
    [sweep.series[0], 2],
    [sweep.series[1], 5],
  ])
    for (const i of [0, 1, 300, 301, plan.pointCount - 1])
      assert.equal(
        series.amplitudesDbm[i],
        Math.max(fakeLevelTenths(curve, i) / 10, -130),
        `antenna ${series.name}, point ${i}`
      );

  // the device's own report of a bias switch, and a write to one
  assert.ok(
    reported.some(([addr, on]) => addr === ADDRESS.antennaBias + 2 && on === 1)
  );
  assert.equal(scanner.write(ADDRESS.antennaBias + 2, [0]), true);
  await device.until((got) =>
    got.some((e) => e.blocks?.some((b) => b.dmp === '700902020107047200'))
  );

  // stopping releases the scan and leaves the session
  await scanner.stop();
  await new Promise((resolve) => setTimeout(resolve, 150));
  const sent = device.transcript.flatMap((p) =>
    (p.blocks ?? []).map((b) => b.dmp ?? b.sdt)
  );
  assert.equal(sent.filter((b) => b.startsWith('700902020107010e')).length, 16);
  assert.equal(sent.at(-1), '700307', 'the last thing said is "leaving"');
  assert.equal(statuses.at(-1), 'stopped');
  assert.deepEqual(fatals, []);
});

test('a session outlives its sequence counters passing 0xffff', async (t) => {
  // The counters are 32-bit on the wire. A session whose channel is near the
  // top of the 16-bit range reaches 0xffff within its first packets; it has
  // to carry on to 0x10000, not wrap to 0, or the device drops it as a packet
  // from the past. A real session gets there after about 30,000 packets,
  // eight to ten minutes into a scan.
  const device = await startFakeDevice();
  const engine = await resolveEngine({}, {});
  const plan = planScan({
    startHz: 470e6,
    stopHz: 616e6,
    rbwHz: 350e3,
    curves: [2, 5],
  });
  let sweeps = 0;
  const assembler = new SweepAssembler({ onSweep: () => (sweeps += 1) });
  assembler.reset(plan);
  const statuses = [];
  const fatals = [];
  const previous = { ...process.env };
  Object.assign(process.env, {
    AD600_NO_ADVERT: '1',
    AD600_PRIME_SECONDS: '0.3',
    AD600_CHANNEL: 'fff0',
  });
  const scanner = new Ad600Scanner({
    engine,
    device: { host: device.host, port: device.port, cid: device.cid },
    local: { name: 'lo0', address: '127.0.0.1' },
    discovery: { hold: () => () => {}, isPresent: () => null },
    timings: { backoffMs: 50, settleMs: 50, quietMs: 50 },
  });
  scanner.onFrame = (...frame) => assembler.feed(...frame);
  scanner.onStatus = (status) => statuses.push(status.state);
  scanner.onFatal = (failure) => fatals.push(failure);
  t.after(async () => {
    await scanner.stop();
    await device.close();
    for (const key of ['AD600_NO_ADVERT', 'AD600_PRIME_SECONDS', 'AD600_CHANNEL'])
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
  });

  scanner.start(plan);
  const settle = async (done, what) => {
    const deadline = Date.now() + 20_000;
    while (!done()) {
      assert.deepEqual(fatals, []);
      assert.ok(Date.now() < deadline, what);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  await settle(() => sweeps > 0, 'a sweep arrived');
  // the device has seen the counter run on past 0xffff, and the session is still the one
  await settle(() => device.peerTotal > 0x10000 + 32, 'the counter ran on past 0xffff');
  const after = sweeps;
  await settle(() => sweeps >= after + 2, 'sweeps kept coming on the far side');
  assert.equal(device.stale, 0, 'the device saw no packet from the past');
  assert.ok(!statuses.includes('reconnecting'), `no restart: ${statuses.join(' ')}`);
});
