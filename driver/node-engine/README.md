# The scan engine

What speaks to the AD600: one scan session, from the advert to the clean
goodbye, with nothing to install.

| File | |
|---|---|
| `main.js` | The program `../engine-process.js` runs. Arguments, environment, stdout and the command file are the contract in `../protocol.md`. |
| `session.js` | The session: join, key, the opening reads and subscriptions, the claim on the scan, the arm, the scan data, the release. The order of events is at the top of the file. |
| `scan-setup.js` | What is sent to open a session and arm a scan, and how the list below is changed for one scan. |
| `scan-setup-data.js` | The command blocks themselves. Not edited by hand. |
| `acn.js` | Packet building and parsing, the key derivation, the stream cipher, the tag. No I/O. |

## Keeping it right

What the engine sends has to stay exactly as it is, and that cannot be
checked without a device, so every `npm test` checks it against records
(`../../__tests__/node-engine.test.js`):

- **Function by function.** `fixtures/engine-vectors.json` holds a few
  hundred inputs and the outputs expected for them: the session key, the
  cipher at any stream position, the tag, every packet builder, every rewrite
  of the scan configuration, the decode of a scan event, and the search that
  finds a block again after the stream slips.
- **Session by session.** `../fake-ad600-device.js` is a pretend AD600 that
  takes a join, agrees a key, answers reads and subscriptions, grants or
  refuses the scan and streams scan data, and keeps everything it was sent,
  decrypted. `fixtures/engine-session.json` records four sessions with it.
  The engine must send the same: every reliable packet, in the same order,
  with the same sequence numbers and the same contents, and report the same
  scan tiles.

A change that makes either fail is a change in what goes to the device.
