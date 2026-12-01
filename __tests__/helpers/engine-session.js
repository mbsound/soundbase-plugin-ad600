// Runs the scan engine through one whole session against the pretend AD600
// (driver/fake-ad600-device.js) and reports what it sent and what it said.
// node-engine.test.js compares that with the sessions recorded in
// fixtures/engine-session.json.

import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freeUdpPort } from '../../driver/fake-ad600.js';
import { startFakeDevice } from '../../driver/fake-ad600-device.js';

export const NODE_ENGINE = {
  command: process.execPath,
  args: [
    fileURLToPath(new URL('../../driver/node-engine/main.js', import.meta.url)),
  ],
};
/** The sessions that are recorded and compared, by name. */
export const SCENARIOS = {
  // two antennas, a narrow range, the wider measurement filter; then a bias
  // switch is written and the session is closed
  scan: {
    device: {},
    scan: {
      AD600_COMPRESSION: '14',
      AD600_SCAN_START_KHZ: '470000',
      AD600_SCAN_STOP_KHZ: '616000',
      AD600_ANTENNA_MASK: '36',
      AD600_BANDWIDTH_KHZ: '200',
    },
    write: 'set 01070472 00',
  },
  // the default scan, from a device whose stream is continuous rather than
  // block-aligned
  'full-band': { device: { aligned: false }, scan: {} },
  // above 1 GHz: outside the band the set-up asks for scan data from, so the
  // subscription has to be widened to reach it
  'above-1ghz': {
    device: {},
    scan: {
      AD600_COMPRESSION: '2',
      AD600_SCAN_START_KHZ: '1240000',
      AD600_SCAN_STOP_KHZ: '1260000',
    },
  },
  // somebody else has the scan
  'not-owner': { device: { owner: false }, scan: {} },
};

const SET_BIAS = /^7009020201070472/;

/**
 * @param {{ command: string, args: string[] }} engine
 * @param {keyof typeof SCENARIOS} name
 * @returns {Promise<{ transcript: object[], frames: string[], said: string[], code: number | null, badTags: number, output: string }>}
 *   `frames` is every distinct scan tile the engine reported; `said` is the
 *   milestones the plugin's driver looks for, in the order they came.
 */
export async function runSession(engine, name) {
  const scenario = SCENARIOS[name];
  const device = await startFakeDevice(scenario.device);
  const dir = mkdtempSync(join(os.tmpdir(), 'ad600-session-'));
  const commandFile = join(dir, 'console_cmd.txt');
  writeFileSync(commandFile, 'start\n');

  const child = spawn(
    engine.command,
    [...engine.args, '60', commandFile, os.devNull],
    {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...scenario.scan,
        AD600_CONTROLLER_CID: 'a1b2c3d4000011dda000000eddcccccc',
        AD600_DEVICE_CID: device.cid,
        AD600_DEVICE_HOST: device.host,
        AD600_DEVICE_PORT: String(device.port),
        AD600_LOCAL_ADDRESS: '127.0.0.1',
        AD600_LOCAL_PORT: String(await freeUdpPort()),
        AD600_NO_ADVERT: '1',
        // the wait before the claim, shortened
        AD600_PRIME_SECONDS: '0.3',
      },
    }
  );
  const frames = new Set();
  const said = [];
  let output = '';
  let buffered = '';
  const MILESTONES = [
    ['joined', /\*\*\* JOINED/],
    ['connected', /^CONNECTED$/],
    ['owner', /SCAN CLAIMED/],
    ['not-owner', /SCAN REFUSED/],
    ['scan-ready', /SCAN READY — arming/],
    ['released', /scan slots released/],
    ['left', /clean disconnect sent/],
  ];
  const onLine = (line) => {
    if (line.startsWith('FRAME ')) frames.add(line);
    else {
      output += `${line}\n`;
      for (const [what, pattern] of MILESTONES)
        if (pattern.test(line) && !said.includes(what)) said.push(what);
    }
  };
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buffered += chunk;
      let end;
      while ((end = buffered.indexOf('\n')) >= 0) {
        onLine(buffered.slice(0, end).trimEnd());
        buffered = buffered.slice(end + 1);
      }
    });
  }
  const exited = new Promise((resolve) => child.on('exit', resolve));

  try {
    if (scenario.device.owner !== false) {
      // two passes of every tile of every antenna scanned
      const wanted = () => frames.size > 0 && framesSeen(frames) >= 2;
      await waitFor(wanted, exited, 'scan data');
      if (scenario.write) {
        appendFileSync(commandFile, `${scenario.write}\n`);
        await device.until((got) =>
          got.some((e) => e.blocks?.some((b) => SET_BIAS.test(b.dmp ?? '')))
        );
      }
      appendFileSync(commandFile, 'quit\n');
    }
    const code = await Promise.race([
      exited,
      new Promise((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(`the engine did not exit:\n${output.slice(-3000)}`)
            ),
          30_000
        ).unref()
      ),
    ]);
    // the goodbyes are datagrams: give the last of them time to land
    await new Promise((resolve) => setTimeout(resolve, 150));
    return {
      transcript: device.transcript,
      frames: [...frames].sort(),
      said,
      code,
      badTags: device.badTags,
      output,
    };
  } finally {
    child.kill('SIGKILL');
    await device.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// how many times the least-seen tile has been seen is not knowable from a set
// of distinct lines, so: enough distinct tiles, then a little longer
let firstFull = 0;
function framesSeen(frames) {
  if (!firstFull) firstFull = Date.now();
  return Date.now() - firstFull > 400 ? 2 : 0;
}

async function waitFor(test, exited, what) {
  firstFull = 0;
  let gone = false;
  exited.then(() => (gone = true));
  const deadline = Date.now() + 30_000;
  while (!test()) {
    if (gone) throw new Error(`the engine exited before ${what}`);
    if (Date.now() > deadline) throw new Error(`no ${what} within 30 s`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
