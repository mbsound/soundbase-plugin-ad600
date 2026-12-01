// One run of the scan engine, as a child process this plugin can always kill.
//
// The engine (driver/node-engine/) is what speaks to the AD600: the advert,
// the session join, the session key, the claim on the scan, the arm, and the
// decode of the scan stream. It is run as
//
//   node main.js <run-for-seconds> <command-file> <log-file>
//
// with the session's identity and the scan settings in the environment, and
// it reports on stdout: one `FRAME <curve> <lo> <hi> <base64>` line per decoded
// scan tile, and human-readable milestone lines in between. This module
// spawns it, turns those lines into callbacks, and stops it cleanly.
//
// "Cleanly" matters more here than for most devices. An AD600 serves one scan
// controller, and a session that is dropped rather than closed leaves it
// holding the slot until it is power-cycled. So stopping asks first (a `quit`
// line in the command file, which makes the engine release the slot and leave)
// and only then escalates through SIGINT and SIGTERM to SIGKILL.
//
// On Windows there are no signals to escalate through: Node's kill() there is
// TerminateProcess, which gives the engine no chance to leave. So on Windows
// the second request is closing the engine's stdin, which the engine treats
// as a request to leave, and only the last resort kills.
//
// driver/protocol.md describes the contract with the engine in full.

import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENGINE_DIR = fileURLToPath(new URL('./node-engine/', import.meta.url));
/** the engine that is run unless another is asked for */
export const NODE_ENGINE = join(ENGINE_DIR, 'main.js');
export const FAKE_ENGINE = fileURLToPath(
  new URL('./fake-engine.js', import.meta.url)
);

// The UDP port the engine binds and advertises. A second AD600 scanned at
// the same time gets the next one up.
const BASE_SOURCE_PORT = 64198;
// How long one session lasts. When it runs out the engine leaves cleanly and
// the scanner starts another; see README.md.
const DEFAULT_SESSION_SECS = 3600;

const IS_WINDOWS = process.platform === 'win32';

const QUIT_GRACE_MS = 3_000;
// Windows only: after the stdin pipe closes, the engine's clean exit
const STDIN_CLOSE_GRACE_MS = 3_000;
const SIGINT_GRACE_MS = 2_000;
const SIGTERM_GRACE_MS = 1_000;
const KEPT_LINES = 30;

// The fixed tail of a component id.
const CID_TAIL = '000011dda000000eddcccccc';

/**
 * A component id for one session, never used before. An id the device has
 * seen recently is refused as already in use when a session is reopened
 * quickly, which is exactly what a retune does.
 */
export const sessionCid = () =>
  randomInt(0x10000000, 0xf0000000).toString(16).padStart(8, '0') + CID_TAIL;

/** The engine cannot be started on this machine, and the message says what to do. */
export class EngineUnavailableError extends Error {}

/**
 * How to start the engine on this machine. It is part of the plugin and runs
 * under the Node the plugin is running under, so there is nothing to find.
 * `SB_AD600_ENGINE` names another program to run in its place, which is how
 * the tests and the mock put a stand-in there.
 *
 * @returns {Promise<{ command: string, args: string[], label: string }>}
 */
export async function resolveEngine(_pluginConfig = {}, env = process.env) {
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const override =
    text(env.SB_AD600_ENGINE) ??
    (env.SB_AD600_MOCK === '1' ? FAKE_ENGINE : null);
  if (!override)
    return {
      command: process.execPath,
      args: [NODE_ENGINE],
      label: 'built-in engine',
    };
  if (!existsSync(override)) {
    throw new EngineUnavailableError(
      `The scan engine named in SB_AD600_ENGINE, "${override}", does not exist.`
    );
  }
  const kind = extname(override).toLowerCase();
  if (kind === '.js' || kind === '.mjs')
    return { command: process.execPath, args: [override], label: override };
  return { command: override, args: [], label: override };
}

const sourcePorts = new Set();
const claimSourcePort = () => {
  let port = BASE_SOURCE_PORT;
  while (sourcePorts.has(port)) port += 1;
  sourcePorts.add(port);
  return port;
};

/** each running engine, with its command file */
const children = new Map();
// a plugin that is exiting cannot wait, but it can still ask
process.once('exit', () => {
  for (const [child, commandFile] of children) {
    if (IS_WINDOWS) {
      // kill() would be TerminateProcess, which is exactly the unclean exit
      // this is trying to avoid. Ask instead: the engine reads `quit`, and it
      // also leaves cleanly once our end of its stdin closes, which happens
      // as this process goes.
      try {
        appendFileSync(commandFile, 'quit\n');
      } catch {
        // already gone
      }
      continue;
    }
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
  }
});

const MILESTONES = [
  ['joined', /\*\*\* JOINED/],
  ['join-refused', /JOIN_REFUSE/],
  ['owner', /SCAN CLAIMED/],
  ['not-owner', /SCAN REFUSED/],
  ['scan-ready', /SCAN READY/],
];
// every property value the device reports: an answer to a read, or a change
// it pushes afterwards (driver/protocol.md, "What it says")
const PROPERTY =
  /\bDMP (GET_REPLY|EVENT)\s+addr=0x([0-9a-f]{8})\s+val\[(\d+)\]=([0-9a-f]*)\s*$/;
// one of these per scan tile or sweep: never worth keeping
const CHATTER = /SCAN DATA curve=|SWEEP STATE|LARGE PACKET/;

export class EngineRun {
  /**
   * @param {{
   *   engine: { command: string, args: string[] },
   *   device: { host: string, port: number, cid: string },
   *   local: { name: string, address: string },
   *   plan: { startKhz: number, stopKhz: number, compression: number, curveMask?: number },
   *   extraEnv?: Record<string, string>,
   *   onFrame: (curve: number, lo: number, hi: number, amps: number[]) => void,
   *   onMilestone?: (name: string, line: string) => void,
   *   onProperty?: (addr: number, bytes: Buffer, length: number) => void,
   * }} options
   *   `onProperty` gets every property value the device reports: `bytes` is
   *   the value or, past 16 bytes, the start of it, and `length` its full size.
   */
  constructor({
    engine,
    device,
    local,
    plan,
    extraEnv,
    onFrame,
    onMilestone,
    onProperty,
  }) {
    this.engine = engine;
    this.device = device;
    this.local = local;
    this.plan = plan;
    this.extraEnv = extraEnv ?? {};
    this.onFrame = onFrame;
    this.onMilestone = onMilestone ?? (() => {});
    this.onProperty = onProperty ?? (() => {});
    this.child = null;
    this.lines = [];
    this.stopping = null;
    this.scratch = null;
    this.sourcePort = null;
    /** resolves with `{ code, signal, requested }` when the process is gone */
    this.exited = new Promise((resolve) => (this.resolveExited = resolve));
  }

  start() {
    const base = process.env.SB_PLUGIN_DATA_DIR || os.tmpdir();
    this.scratch = mkdtempSync(join(base, 'ad600-engine-'));
    this.commandFile = join(this.scratch, 'commands.txt');
    // the engine opens the session as soon as it is up
    writeFileSync(this.commandFile, 'start\n');
    // It logs a line per scan frame, without limit, so by default it logs to
    // nowhere. Point SB_AD600_ENGINE_LOG at a file to keep a session.
    const logFile = process.env.SB_AD600_ENGINE_LOG || os.devNull;
    const seconds = String(
      Number(process.env.SB_AD600_SESSION_SECS) || DEFAULT_SESSION_SECS
    );

    this.sourcePort = claimSourcePort();
    const env = {
      ...process.env,
      AD600_DEVICE_CID: this.device.cid,
      AD600_DEVICE_HOST: this.device.host,
      AD600_DEVICE_PORT: String(this.device.port),
      AD600_CONTROLLER_CID: sessionCid(),
      AD600_LOCAL_ADDRESS: this.local.address,
      AD600_LOCAL_PORT: String(this.sourcePort),
      AD600_COMPRESSION: String(this.plan.compression),
      AD600_SCAN_START_KHZ: String(this.plan.startKhz),
      AD600_SCAN_STOP_KHZ: String(this.plan.stopKhz),
      // zero, or absent, is every antenna
      AD600_ANTENNA_MASK: String(this.plan.curveMask ?? 0),
      ...this.extraEnv,
    };

    const child = spawn(
      this.engine.command,
      [...this.engine.args, seconds, this.commandFile, logFile],
      {
        cwd: ENGINE_DIR,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // without this, a console window opens for each session when
        // SoundBase starts the plugin
        windowsHide: true,
        // Windows: Node puts every child it starts in a job object that is
        // killed outright the moment this process exits. Detached, the engine
        // is outside it, so if the plugin dies the engine still gets to see
        // its stdin close and leave the AD600's session cleanly.
        detached: IS_WINDOWS,
      }
    );
    this.child = child;
    children.set(child, this.commandFile);
    // held open, never written: the engine leaves when it closes
    child.stdin?.on('error', () => {});

    this.#readLines(child.stdout);
    this.#readLines(child.stderr);
    let settled = false;
    const settle = (code, signal, error) => {
      if (settled) return;
      settled = true;
      children.delete(child);
      sourcePorts.delete(this.sourcePort);
      try {
        rmSync(this.scratch, { recursive: true, force: true });
      } catch {
        // a scratch directory left behind is not worth failing over
      }
      this.resolveExited({
        code,
        signal,
        error,
        requested: this.stopping !== null,
      });
    };
    child.on('error', (err) => settle(null, null, err));
    child.on('exit', (code, signal) => settle(code, signal, null));
  }

  /** The engine's last few lines, for a log entry explaining a failure. */
  recentOutput() {
    return this.lines.join('\n');
  }

  /**
   * Write one device property: a `set` line in the command file, which the
   * engine sends as it stands. Nothing comes back for a write that worked; a
   * property the device reports on shows the new value through `onProperty`.
   *
   * @param {number} addr
   * @param {Buffer | number[]} value
   * @returns {boolean} false when there is no engine to ask
   */
  write(addr, value) {
    if (!this.child || this.stopping) return false;
    const hex = (n, width) => n.toString(16).padStart(width, '0');
    try {
      appendFileSync(
        this.commandFile,
        `set ${hex(addr, 8)} ${[...value].map((b) => hex(b, 2)).join('')}\n`
      );
      return true;
    } catch {
      return false;
    }
  }

  /** Ask the engine to leave the session and exit; insist if it does not. */
  stop() {
    if (!this.child) return Promise.resolve();
    this.stopping ??= this.#stop();
    return this.stopping;
  }

  async #stop() {
    const child = this.child;
    const gone = (ms) =>
      Promise.race([
        this.exited.then(() => true),
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), ms);
          timer.unref?.();
        }),
      ]);
    try {
      appendFileSync(this.commandFile, 'quit\n');
    } catch {
      // the scratch directory is gone, so the process is too
    }
    if (await gone(QUIT_GRACE_MS)) return;
    if (IS_WINDOWS) {
      // what SIGINT is elsewhere: the launcher exits cleanly when stdin closes
      try {
        child.stdin?.end();
      } catch {
        // already closed
      }
      if (await gone(STDIN_CLOSE_GRACE_MS)) return;
      child.kill();
      await this.exited;
      return;
    }
    child.kill('SIGINT');
    if (await gone(SIGINT_GRACE_MS)) return;
    child.kill('SIGTERM');
    if (await gone(SIGTERM_GRACE_MS)) return;
    child.kill('SIGKILL');
    await this.exited;
  }

  #readLines(stream) {
    if (!stream) return;
    let buffered = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buffered += chunk;
      let end;
      while ((end = buffered.indexOf('\n')) >= 0) {
        this.#onLine(buffered.slice(0, end).trimEnd());
        buffered = buffered.slice(end + 1);
      }
    });
    stream.on('error', () => {});
  }

  #onLine(line) {
    if (line.startsWith('FRAME ')) {
      const [, curve, lo, hi, encoded] = line.split(' ');
      const raw = Buffer.from(encoded ?? '', 'base64');
      const count = raw.length >> 1;
      if (count === 0) return;
      // int16 big-endian, tenths of a dBm
      const amps = new Array(count);
      for (let i = 0; i < count; i += 1) amps[i] = raw.readInt16BE(i * 2) / 10;
      this.onFrame(Number(curve), Number(lo), Number(hi), amps);
      return;
    }
    if (!line.trim() || CHATTER.test(line)) return;
    const property = PROPERTY.exec(line);
    if (property) {
      const [, , addr, length, hex] = property;
      this.onProperty(
        parseInt(addr, 16),
        Buffer.from(hex, 'hex'),
        Number(length)
      );
      // there are a couple of hundred of these as a session opens, and none
      // of them explains a failure: not kept
      return;
    }
    this.lines.push(line.trim());
    if (this.lines.length > KEPT_LINES) this.lines.shift();
    for (const [name, pattern] of MILESTONES)
      if (pattern.test(line)) this.onMilestone(name, line.trim());
  }
}
