#!/usr/bin/env node
// A stand-in for the scan engine, so the plugin has something to run in tests
// and on a machine with no AD600 on the network.
//
// It honours the same contract as the real one (driver/protocol.md): the same
// arguments, the same environment, the same milestone lines and the same
// FRAME lines on stdout, the same `quit` line in the command file. What it
// does not do is touch the network. The process plumbing — spawn, line
// parsing, clean stop, a process that dies on its own — is therefore tested
// for real, with only the radio swapped out.
//
// It also behaves the way the hardware has been seen to: floor(span / step)
// points, sent as tiles of a few hundred that share their edge points, and —
// when asked — tiles that go missing, arrive unevenly, or decode to garbage.
//
//   SB_AD600_MOCK=1 npm start        # the whole plugin against this
//
// SB_AD600_FAKE_SCENARIO picks what the pretend device does:
//
//   (unset)         joins, claims the scan, streams until told to quit
//   not-owner       joins, but another controller holds the scan
//   join-refused    the device refuses the session
//   unreachable     nothing ever answers
//   silent          claims the scan, and then no scan data ever arrives
//   no-scan-ready   as an older engine reports a device that never arms
//   crash           the engine itself dies on startup
//   stall:<n>       streams n passes, then goes silent
//   exit:<n>        streams n passes, then leaves as if its session ran out
//   short           streams one point fewer than the settings predict
//   lossy:<pct>     that share of tiles never arrives (a fixed pattern)
//   uneven:<n>      the top tile arrives on every nth pass only
//   no-top          the top tile never arrives
//   corrupt         now and then a tile is garbage (thousands of dBm)
//
// SB_AD600_FAKE_TILE is the number of steps a tile spans (300, as observed).
//
// Like the real one it scans only the antennas AD600_CURVE_SELECT names, prints
// what the device says about itself as `DMP GET_REPLY` lines when the session
// opens, and sends a `set` line from the command file on to the device, which
// answers a bias switch with a `DMP EVENT`. What the pretend device says:
//
//   SB_AD600_FAKE_BIAS      six of 0 or 1, the bias switches A–F (111111)
//   SB_AD600_FAKE_FAULTS    any of, comma-separated: overload, hot, fans,
//                           bias:<A–F> (a bias fault on that port),
//                           disabled:<A–F> (that antenna is disabled),
//                           narrow-only (it lists no 200 kHz bandwidth)
//   SB_AD600_FAKE_WRITES    a file every write it receives is appended to,
//                           as `<address> <value>` in hexadecimal

import { appendFileSync, readFileSync } from 'node:fs';

const [, , secondsArg, commandFile] = process.argv;
const env = process.env;
const scenario = env.SB_AD600_FAKE_SCENARIO ?? '';
const [mode, modeArg] = scenario.split(':');
const passMs = Number(env.SB_AD600_FAKE_SWEEP_MS) || 40;
const tileSteps = Number(env.SB_AD600_FAKE_TILE) || 300;

const FREQ_BASE_KHZ = 174_000;
const IDX_KHZ = 25;
// bit n of the mask is curve n; unset means all six
const curveMask = Number(env.AD600_CURVE_SELECT) || 0x7e;
const CURVES = [1, 2, 3, 4, 5, 6].filter((curve) => curveMask & (1 << curve));

const PORTS = 'ABCDEF';
const BIAS_ADDR = 0x01070470;
const bias = [...(env.SB_AD600_FAKE_BIAS || '111111').padEnd(6, '1')].map(
  (c) => c === '1'
);
const faults = (env.SB_AD600_FAKE_FAULTS || '').split(',').filter(Boolean);
const portsWith = (kind) =>
  faults
    .filter((fault) => fault.startsWith(`${kind}:`))
    .map((fault) => PORTS.indexOf(fault.slice(kind.length + 1)));

const startKhz = Number(env.AD600_SCAN_START_KHZ) || 470_000;
const stopKhz = Number(env.AD600_SCAN_STOP_KHZ) || 1_000_000;
const compression = Number(env.AD600_RT_COMPRESSION) || 36;
const lo = Math.round((startKhz - FREQ_BASE_KHZ) / IDX_KHZ);
const hi = Math.round((stopKhz - FREQ_BASE_KHZ) / IDX_KHZ);
// floor(span / step) points from the start; the stop is never one of them
const pointCount =
  Math.floor((hi - lo) / compression) - (mode === 'short' ? 1 : 0);

// tiles share their edge points: [0..300], [300..600], … to the last point
const tiles = [];
for (let first = 0; first < pointCount - 1; first += tileSteps)
  tiles.push([first, Math.min(first + tileSteps, pointCount - 1)]);
if (tiles.length === 0) tiles.push([0, pointCount - 1]);

const started = Date.now();
const say = (text) =>
  process.stdout.write(
    `  ${((Date.now() - started) / 1000).toFixed(2).padStart(6)}s  ${text}\n`
  );
const bump = (x, center, width, height) =>
  height * Math.exp(-(((x - center) / width) ** 2));
// repeatable "randomness" for which tiles go missing
let seed = 12345;
const chance = () => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed / 2 ** 31;
};

// a property value, the way the engine prints every one it decodes
const property = (kind, addr, bytes) =>
  say(
    `DMP ${kind.padEnd(11)} addr=0x${addr.toString(16).padStart(8, '0')}  ` +
      `val[${bytes.length}]=${Buffer.from(bytes).subarray(0, 16).toString('hex')}`
  );

// the part of the opening exchange the plugin reads
function describeDevice() {
  property('GET_REPLY', 0x01000012, Buffer.from('FOH AD600'));
  property('GET_REPLY', 0x01000004, [0, 1, 0, 3, 0, 2, 0, 0]);
  property('GET_REPLY', 0x01000024, [41]);
  property('GET_REPLY', 0x01000026, [faults.includes('fans') ? 1 : 0]);
  property('GET_REPLY', 0x01000028, [faults.includes('hot') ? 1 : 0]);
  property('GET_REPLY', 0x01301019, [faults.includes('overload') ? 1 : 0]);
  property(
    'GET_REPLY',
    0x01070221,
    Buffer.from(faults.includes('narrow-only') ? ';25' : ';200;25')
  );
  const faulted = portsWith('bias');
  const disabled = portsWith('disabled');
  for (let i = 0; i < 6; i += 1) {
    property('GET_REPLY', BIAS_ADDR + i, [bias[i] ? 1 : 0]);
    property('GET_REPLY', 0x01070480 + i, [faulted.includes(i) ? 1 : 0]);
    property('GET_REPLY', 0x010704d0 + i, [disabled.includes(i) ? 0 : 2]);
    property('GET_REPLY', 0x01070440 + i, Buffer.from('470000-1000000'));
  }
  // and the odd scan packet the real engine misreads as a property
  property('EVENT', BIAS_ADDR + 2, [0x52, 0x46, 0x5f, 0x53, 0x43, 0x41, 0x4e]);
}

// `set <address> <value>`: the device takes it, and reports a bias switch
function write(addrHex, valueHex = '') {
  const addr = parseInt(addrHex, 16);
  const value = Buffer.from(valueHex, 'hex');
  if (env.SB_AD600_FAKE_WRITES) {
    try {
      appendFileSync(env.SB_AD600_FAKE_WRITES, `${addrHex} ${valueHex}\n`);
    } catch {
      // nobody is keeping a record
    }
  }
  const port = addr - BIAS_ADDR;
  if (port >= 0 && port < 6 && value.length === 1) {
    bias[port] = value[0] === 1;
    property('EVENT', addr, [value[0]]);
    process.stdout.write(`BIAS ${PORTS[port]} ${value[0]}\n`);
  }
}

let passes = 0;
let timer = null;
let leaving = false;

function leave(code = 0) {
  if (leaving) return;
  leaving = true;
  clearInterval(timer);
  process.stdout.write(
    '→ RELEASE_SCAN_ID bookend sent (slots 0..15 freed) — slot-0 free for next launch\n' +
      '→ clean disconnect sent (disassoc + LEAVING + root-leave)\n',
    () => process.exit(code)
  );
}

// a noise floor, a carrier a third of the way up and another at two thirds,
// and on every seventh pass a transient in the middle
function pass() {
  passes += 1;
  const transient = passes % 7 === 0;
  const lines = [];
  for (const curve of CURVES) {
    tiles.forEach(([first, last], t) => {
      const top = t === tiles.length - 1;
      if (top && mode === 'no-top') return;
      if (top && mode === 'uneven' && passes % Number(modeArg) !== 0) return;
      if (mode === 'lossy' && chance() < Number(modeArg) / 100) return;
      const count = last - first + 1;
      const raw = Buffer.alloc(count * 2);
      const garbage = mode === 'corrupt' && curve === 2 && passes % 3 === 0;
      for (let k = 0; k < count; k += 1) {
        const x = (first + k) / (pointCount - 1);
        let dbm = -100 - curve + (Math.random() * 4 - 2);
        dbm += bump(x, 1 / 3, 0.01, 45);
        dbm += bump(x, 2 / 3, 0.006, 30);
        if (transient) dbm += bump(x, 0.5, 0.004, 50);
        if (garbage && k % 5 === 0) dbm = 2253;
        raw.writeInt16BE(Math.round(dbm * 10), k * 2);
      }
      const from = lo + first * compression;
      const to = lo + last * compression;
      lines.push(`FRAME ${curve} ${from} ${to} ${raw.toString('base64')}`);
    });
  }
  if (lines.length) process.stdout.write(`${lines.join('\n')}\n`);
  if (mode === 'stall' && passes >= Number(modeArg)) clearInterval(timer);
  if (mode === 'exit' && passes >= Number(modeArg)) leave();
}

function begin() {
  if (mode === 'crash') {
    process.stderr.write(
      'Traceback (most recent call last):\n' +
        'RuntimeError: the fake engine was told to crash\n'
    );
    process.exit(1);
  }
  process.stdout.write(
    `our CID=${env.WWB_CID ?? ''}  our chan=0x8A30  src port=64198  dev=${env.WWB_DEVIP ?? ''}:${env.WWB_DEVPORT ?? ''}\n` +
      '→ JOIN sent (leader chan 0x8A30, reliable seq-base=0x8A30 → first reliable=0x8A31)\n'
  );
  if (mode === 'unreachable') return;
  if (mode === 'join-refused') {
    process.stdout.write(
      `← JOIN_REFUSE full=00  leaderCID=${env.WWB_CID ?? ''}(OURS)  reason=6(NO_RECIPROCAL)\n` +
        `   [IDENTITY IN USE] our WWB_CID=${env.WWB_CID ?? ''}\n`
    );
    return;
  }
  process.stdout.write(
    '*** JOINED — us=0x8A30 dev=0x0001  key=00 ***\nCONNECTED\n'
  );
  describeDevice();
  if (mode === 'not-owner') {
    say(
      '⚠️  NOT OWNER (0x0107010f GFAIL) — need boot-first / WWB off; ABORTING arm to avoid poisoning'
    );
    // the engine gives up the session by itself when the claim is refused
    leave();
    return;
  }
  say('★★★ OWNERSHIP CLAIMED (slot 0) — GET 0x0107010f ANSWERED; arming sweep');
  if (mode === 'no-scan-ready') {
    say(
      '⚠️  scan-ready EVENT 0x01070137=0e NOT pushed within 6.0s of ownership — owner-ready never reached; NOT firing arm (no-op START avoided)'
    );
    return;
  }
  if (Number(env.AD600_RBW_KHZ))
    say(
      `STEP/RBW: SCAN_STEP_FREQ → · kHz, SCAN_RESOLUTION_BW → ${env.AD600_RBW_KHZ} kHz`
    );
  say('✪✪ SCAN-READY gate open — ARM firing');
  if (mode === 'silent') return;
  timer = setInterval(pass, passMs);
}

// the command file is the control channel: `quit` means leave cleanly, and
// `set` is a write to the device
let consumed = 0;
setInterval(() => {
  let text = '';
  try {
    text = readFileSync(commandFile, 'utf8');
  } catch {
    return;
  }
  const fresh = text.slice(consumed);
  consumed = text.length;
  for (const line of fresh.split('\n')) {
    const [verb, ...rest] = line.trim().split(/\s+/);
    if (verb === 'set' && rest.length) write(...rest);
    if (verb === 'quit') leave();
  }
}, 20);

process.on('SIGINT', () => leave());
process.on('SIGTERM', () => leave());
// like the real launcher: an engine never outlives the plugin that started it
process.stdin.on('end', () => leave());
process.stdin.on('error', () => {});
process.stdin.resume();
setTimeout(
  () => leave(),
  Math.min((Number(secondsArg) || 3600) * 1000, 2 ** 31 - 1)
);

setTimeout(begin, 10);
