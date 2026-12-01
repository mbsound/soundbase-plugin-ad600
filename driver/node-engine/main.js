#!/usr/bin/env node
// The scan engine, as the program engine-process.js runs.
//
//   node main.js <run-for-seconds> <command-file> <log-file>
//
// The contract with the driver is ../protocol.md: who is talking to whom and
// what to scan come from the environment, the session is reported on stdout a
// line at a time, and a `quit` line in the command file, SIGINT, SIGTERM or
// its stdin closing all make it release the scan, leave the session and exit.
//
// Stdin closing matters: the plugin holds the other end for as long as it
// lives, so an engine whose stdin closes has lost its plugin, and a session
// that is abandoned rather than closed leaves the AD600 unusable until it is
// power-cycled.

import {
  appendFileSync,
  closeSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import { ScanSession } from './session.js';

const [, , secondsArg, commandFile, logFile] = process.argv;
const env = process.env;

const number = (name) => Number(env[name]) || 0;
const seconds = (name, fallback) =>
  (env[name] === undefined ? fallback : Number(env[name])) * 1000;
const cid = (name) => {
  const text = (env[name] ?? '').replace(/[^0-9a-f]/gi, '');
  if (text.length !== 32) {
    process.stderr.write(
      `${name} must be a component id of 32 hexadecimal digits\n`
    );
    process.exit(2);
  }
  return Buffer.from(text, 'hex');
};

// stdout for the driver; the log, when there is one, with the time of day
const log = logFile && logFile !== os.devNull ? logFile : null;
const write = (line) => {
  process.stdout.write(`${line}\n`);
  if (!log) return;
  try {
    const stamp = new Date().toISOString().slice(11, 23);
    appendFileSync(
      log,
      line
        .split('\n')
        .map((part) => `${stamp} ${part}\n`)
        .join('')
    );
  } catch {
    // a log that cannot be written is not worth the session
  }
};

// the command file is appended to; only whole lines are taken
let consumed = 0;
function readCommands() {
  if (!commandFile) return [];
  let size;
  try {
    size = statSync(commandFile).size;
  } catch {
    return [];
  }
  if (size <= consumed) return [];
  const chunk = Buffer.alloc(size - consumed);
  let fd;
  try {
    fd = openSync(commandFile, 'r');
    readSync(fd, chunk, 0, chunk.length, consumed);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const end = chunk.lastIndexOf(0x0a);
  if (end < 0) return [];
  consumed += end + 1;
  return chunk
    .subarray(0, end)
    .toString('utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

const session = new ScanSession({
  cid: cid('AD600_CONTROLLER_CID'),
  deviceCid: cid('AD600_DEVICE_CID'),
  device: {
    host: env.AD600_DEVICE_HOST,
    port: number('AD600_DEVICE_PORT') || 57383,
  },
  local: {
    address: env.AD600_LOCAL_ADDRESS,
    port: number('AD600_LOCAL_PORT') || 64198,
  },
  scan: {
    compression: number('AD600_COMPRESSION'),
    startKhz: number('AD600_SCAN_START_KHZ'),
    stopKhz: number('AD600_SCAN_STOP_KHZ'),
    bandwidthKhz: number('AD600_BANDWIDTH_KHZ'),
    curveMask: number('AD600_ANTENNA_MASK'),
  },
  runForMs: (Number(secondsArg) || 600) * 1000,
  channel: parseInt(env.AD600_CHANNEL ?? '', 16) || undefined,
  advertise: env.AD600_NO_ADVERT !== '1',
  // each wait can be set, in seconds: the tests shorten the long ones
  timings: {
    subscribeMs: seconds('AD600_SUBSCRIBE_SECONDS', 2.0),
    readMs: seconds('AD600_READ_SECONDS', 1.0),
    settleMs: seconds('AD600_SETTLE_SECONDS', 0.15),
    primeMs: seconds('AD600_PRIME_SECONDS', 4.5),
    claimMs: seconds('AD600_CLAIM_SECONDS', 12.0),
    readyMs: seconds('AD600_READY_SECONDS', 12.0),
  },
  print: write,
  emit: write,
  readCommands,
});

if (!env.AD600_DEVICE_HOST || !env.AD600_LOCAL_ADDRESS) {
  process.stderr.write(
    'AD600_DEVICE_HOST and AD600_LOCAL_ADDRESS are required\n'
  );
  process.exit(2);
}

const leave = () => session.stop();
process.on('SIGINT', leave);
process.on('SIGTERM', leave);
process.stdin.on('end', leave);
process.stdin.on('close', leave);
process.stdin.on('error', () => {});
process.stdin.resume();

write(`\n${'='.repeat(78)}`);
write(`ad600 scan engine  |  cmd=${commandFile ?? ''}`);
write('='.repeat(78));

session
  .run()
  .then(() => process.exit(0))
  .catch((err) => {
    process.stderr.write(`${err?.stack ?? err}\n`);
    process.exit(1);
  });
