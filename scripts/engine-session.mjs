#!/usr/bin/env node
// Record what the Python scan engine sends a pretend AD600, session by
// session, as the record the Node engine is held to.
//
//   node scripts/engine-session.mjs [python] > __tests__/fixtures/engine-session.json
//
// Needs a Python 3.8 or newer; `python3` unless one is named. Run it again
// only when the Python engine or the pretend device (driver/
// fake-ad600-device.js) changes. __tests__/node-engine.test.js checks the
// Node engine against the result, and the Python engine too when it can find
// one, so a record that has gone stale is noticed.

import {
  SCENARIOS,
  pythonEngine,
  runSession,
} from '../__tests__/helpers/engine-session.js';

const python = process.argv[2] ?? 'python3';
const record = {};
for (const name of Object.keys(SCENARIOS)) {
  const { transcript, frames, said, code, badTags } = await runSession(
    pythonEngine(python),
    name
  );
  if (badTags) throw new Error(`${name}: ${badTags} block(s) with a bad tag`);
  record[name] = { said, code, frames, transcript };
  process.stderr.write(
    `${name}: ${transcript.length} packets, ${frames.length} scan tiles, ${said.join(' → ')}\n`
  );
}
process.stdout.write(`${JSON.stringify(record, null, 1)}\n`);
