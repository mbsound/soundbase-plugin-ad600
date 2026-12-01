# The built-in scan engine

What speaks to the AD600 when the plugin is used as it comes: one scan
session, from the advert to the clean goodbye, in Node, with nothing to
install.

| File | |
|---|---|
| `main.js` | The program `../engine-process.js` runs. Arguments, environment, stdout and the command file are the contract in `../protocol.md`. |
| `session.js` | The session: join, key, the opening reads and subscriptions, the claim on the scan, the arm, the scan data, the release. The order of events is at the top of the file. |
| `scan-setup.js` | What is sent to open a session and arm a scan, and how the list below is changed for one scan. |
| `scan-setup-data.js` | The command blocks themselves. Generated from the Python engine's list; not edited by hand. |
| `acn.js` | Packet building and parsing, the key derivation, the stream cipher, the tag. No I/O. |

## Where it came from

It is a port of `../engine/` (Python), which was written and validated on real
hardware by other people; `../engine/README.md` says where that came from and
what it does on the wire, all of which applies here unchanged. The Python has
a great many switches for other ways of doing each step. This has the one way
the plugin has always selected, and none of the switches.

## How it is known to be right

It is not known to work on an AD600: nobody who has worked on it had one.
What is known is narrower and is checked on every `npm test`
(`../../__tests__/node-engine.test.js`):

- **Function by function.** `scripts/engine-vectors.py` runs the Python
  functions on a few hundred inputs and writes down what they return. The
  same inputs through `acn.js` and `scan-setup.js` must give the same bytes:
  the session key, the cipher at any stream position, the tag, every packet
  builder, every rewrite of the scan configuration, the decode of a scan
  event, and the search that finds a block again after the stream slips.
- **Session by session.** `../fake-ad600-device.js` is a pretend AD600 that
  takes a join, agrees a key, answers reads and subscriptions, grants or
  refuses the scan and streams scan data, and keeps everything it was sent,
  decrypted. `scripts/engine-session.mjs` records what the Python engine
  sends it over four sessions. This engine must send the same: every
  reliable packet, in the same order, with the same sequence numbers and the
  same contents, and report the same scan tiles. Where there is a Python to
  run, the test also re-runs the Python engine against the record, so the
  record cannot quietly go stale.

What that leaves out is everything the pretend device gets wrong about a real
one, and timing: packets lost, late, or out of order on a real network, where
the two engines' different clocks (a 4 ms socket timeout there, a 4 ms timer
here) could make them choose differently. If a real unit behaves differently
with this engine than with the Python one, that is where to look first.

## Deliberate differences from the Python

- A retransmitted block is recognised by remembering recent ones. The Python
  remembers every block of the session; this remembers the last 1024.
- The search for a block's position generates the keystream for the window
  it searches, not from the start of the stream.
- The log has fewer lines: nothing per packet received.
- It exits when its stdin closes, which the Python needs `run_console.py` for.
- It widens the scan-data subscription for a scan outside 470–1000 MHz
  itself, where the Python has it done by `run_console.py`. What is sent is
  the same, and checked to be.
- It prints up to 64 bytes of a property value, not 16, so that a list of
  antenna ranges reaches the plugin whole.
