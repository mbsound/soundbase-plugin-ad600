# Shure AD600 for SoundBase

A SoundBase plugin that turns a Shure **AD600 Axient Digital Spectrum Manager**
into a live spectrum analyzer: its scan becomes the trace on the plot, one
curve per antenna, with no Wireless Workbench in between.

> **Status: this plugin has not yet been run against a real AD600.** The
> Python scan engine it was built around has been — its authors verified it
> on hardware — and the rules this plugin applies to what an engine reports
> (how many points a scan has, how they arrive, how long a session takes to
> start) are theirs, measured on a device. The engine that now runs by
> default is a port of that one to Node, which sends a pretend AD600 exactly
> what the Python engine sends it, packet for packet, and has not met a real
> one. The Python engine is still included, one setting away.
> [Bringing it up on hardware](#bringing-it-up-on-hardware) lists what to
> check first.

## Before you start

- **macOS or Windows 10/11 (64-bit). Nothing else to install.** The scan
  engine is part of the plugin and runs under the same Node the plugin does.
  (Python is needed only if **Scan engine** in the plugin's settings is
  switched to the previous, Python engine; see
  [If the built-in engine misbehaves](#if-the-built-in-engine-misbehaves).)
- **On Windows, SoundBase allowed through Windows Defender Firewall on
  private networks**, and the network the AD600 is on set to **Private**. The
  engine receives the scan on UDP port 64198 and advertises on 8427; if
  Windows asks whether to allow it, allow it, because a blocked engine never
  sees the scan.
- **The AD600 on the same subnet as this computer**, on a show network or
  cabled straight to it. Discovery and the scan both rely on traffic that does
  not cross a router.
- **Wireless Workbench quit, on every computer on that network.** An AD600
  gives its scan to one controller at a time. If Wireless Workbench has it,
  this plugin cannot, and the reverse.

## Using it

An AD600 on the network appears in SoundBase's device picker by itself, as
`<its name> (<its address>)`. To add one by hand, give its IP address.

| SoundBase setting | What the AD600 does |
|---|---|
| Start / stop frequency | Scans that range, within 174 MHz–2 GHz, on its 25 kHz channel plan. Outside 470–1000 MHz is untested (see [Known limits](#known-limits)), and each antenna port has to be set for the range on the AD600 itself. The last point sits just short of the stop: the device sends `floor(span / step)` points from the start. |
| RBW | Picks the delivered resolution: 50 kHz to 900 kHz, in 25 kHz steps. Left on **Auto**, the resolution follows the range so that the trace has about 590 points: 900 kHz for the whole 470–1000 MHz band, which is what Wireless Workbench scans it at, 250 kHz for 470–616 MHz, 50 kHz for anything under about 30 MHz wide. Each point is the peak of everything the device measured across that width. A fine RBW over a wide range is coarsened to keep the trace within 2000 points. |
| Point count | Not offered. The device has no such setting: the points follow from the range and the RBW, and SoundBase shows the count the scan has. |
| Trace mode | Held by SoundBase, per antenna, from the raw data. |
| Antenna A–F (tick boxes) | Scans only the antennas that are ticked. This is the device's own curve selection, not a filter on the picture: an antenna left out is not scanned, so fewer antennas refresh faster. All six are ticked to begin with, and unticking all of them scans all six. |
| Antenna A–F bias | The 12 V DC supply on that antenna port. **Leave as set** (the default) does not touch the AD600; **On** and **Off** are written to it once the scan is running, and only if the switch is not already there. |

The trace is the strongest level any scanned antenna saw at each frequency;
the antennas are also there individually as curves **A–F**.

While it scans, the plugin passes on what the AD600 reports about itself:

| Warning | Means |
|---|---|
| RF overload | A signal at an antenna input is strong enough to upset the readings. |
| Antenna bias fault | The DC supply on that port is shorted or overloaded, so an active antenna there is unpowered. |
| Antenna disabled | An antenna that is ticked here is set to Disabled in the AD600's own antenna settings. |
| Antenna range | The scan reaches outside the frequency range an antenna port is set for on the AD600, so there may be nothing to see there. |
| Over temperature, fans | The unit says it is too hot, or that its fans need servicing. |

The unit's name, firmware version, temperature, bias switches and per-antenna
settings are written to the plugin log once per session, when the scan starts.

Things that are different from other analyzers:

- **Starting takes 20–30 seconds.** The AD600 wants a paced session handshake
  and a claim on its scan before it sends anything. Changing the range, the
  RBW or which antennas are scanned costs the same again: the device fixes
  its scan settings when a scan is armed, so a change means closing the
  session and arming a new one. A bias switch does not: it is written in the
  session that is running.
- **The AD600 is only spoken to while it scans.** Bias switches are applied,
  and its faults are reported, once a sweep has been started — not while the
  device is merely listed.
- **A wide range at a fine RBW fills in slowly.** The device sends such a scan
  in pieces, at very uneven rates — the top of the band has been seen to
  arrive a minute after the bottom. No trace is drawn until every antenna has
  the whole band, and the device says so while you wait. After that, each
  piece that arrives updates its part of the trace.
- **If another controller has the scan, the device shows a critical warning**
  rather than a trace, and says what to do: quit Wireless Workbench and
  restart the scan, or power-cycle the AD600, after which the scan resumes by
  itself. The plugin deliberately does not keep retrying in the meantime — a
  refused claim that is retried can leave the device needing a restart anyway.
- **The scan renews itself once an hour.** The engine's session has a fixed
  length; when it runs out the plugin starts another, and the trace pauses
  while it does. `SB_AD600_SESSION_SECS` changes the length.

## If the built-in engine misbehaves

The built-in engine is new. It was made by porting the Python engine line by
line and checking that the two send a pretend AD600 the same packets, but a
pretend AD600 is not a real one. If a real one will not start scanning, or
the trace stops, or looks wrong:

1. In the plugin's settings, set **Scan engine** to **Python (previous
   engine)**. That needs Python 3.8 or newer: on a Mac, Homebrew's,
   python.org's or the Xcode command-line tools' (`xcode-select --install`)
   is found by itself; on Windows, python.org's is found through the `py`
   launcher, `PATH` or its install folders. Otherwise give its location in
   **Python 3 path**.
2. Stop the scan and start it again.
3. Whether or not that cures it, please report it, with the plugin log from
   both. A difference between the two engines on real hardware is exactly
   what the tests here cannot find.

## Bringing it up on hardware

In rough order of how much each matters:

1. **Does it stream at all, with the built-in engine.** Quit Wireless
   Workbench, then `npm start` and drive it with `curl`, or load it into
   SoundBase Desktop (`docs/running-in-soundbase.md`). The plugin log shows
   the engine's milestones: `JOINED`, `OWNERSHIP CLAIMED`, `SCAN-READY`. If
   it does not, try the Python engine (above) on the same unit straight
   away: that says whether the fault is the port or something else.
   Things worth comparing between the two once both stream: how long the
   first trace takes, and the `done — decoded N DMP blocks; M undecryptable`
   line each prints when it stops, since a port that decodes fewer of the
   device's packets would show there first.
2. **Does SoundBase wait for it.** The plugin tells the host to expect ten
   seconds between traces (`resolved.sweepTimeMs`) so that the 20–30 second
   start is not taken for a stall. That figure is a placeholder for patience,
   not a measurement; replace it with one.
3. **Is the trace on the right axis.** The predicted point counts match every
   scan its authors measured, and if the device sends a different extent the
   plugin adopts it and logs `the AD600 is scanning … not the … that was
   expected`. A log line saying it is sending points some other distance apart
   than was asked for is more serious, and means the trace is mislabelled.
4. **Does a retune survive.** Change the range a few times while sweeping and
   confirm each new session still gets the scan.
5. **Antenna selection and bias.** Tick two antennas and confirm that only
   their curves arrive and that the trace refreshes faster; the engine logs
   `CURVE: CURVE_SELECT → 0x…` when it sends the selection. Its authors saw
   the device honour that setting; this plugin's use of it has only met the
   stand-in. Then move one bias switch and confirm the plugin log reports
   `antenna X bias is on/off` from the device, not just `switching`.
6. **What the device says about itself.** The log line `AD600: name …,
   firmware …, … °C, bias …, antenna mode …` is decoded from the device's
   property map and has never been compared with a real unit's front panel.
   Check it against one, the firmware version and temperature above all.
7. **Frequencies outside 470–1000 MHz.** The plugin now offers the whole
   174 MHz–2 GHz the device's property map gives for a scan, and for a scan
   that reaches outside 470–1000 MHz the engine widens its subscription to
   scan data to match (the engine logs `scan data subscribed for frequency
   indexes …`). Nobody has yet looked at what an AD600 sends for it. Check, in
   this order: that the antenna ports are set for the range on the AD600
   (the plugin warns when they are not); that a trace arrives at all; that a
   known carrier sits at the right frequency; and that a scan back inside
   470–1000 MHz still behaves as before.

`SB_AD600_ENGINE_LOG=/tmp/ad600.log npm start` keeps the engine's full log
(PowerShell: `$env:SB_AD600_ENGINE_LOG="$env:TEMP\ad600.log"; npm start`).
It grows by a line per scan packet.

## Developing

```sh
npm install
npm run doctor      # is the plugin well-formed?
npm test            # the contract and the driver, with nothing attached
npm run smoke       # boots main.js as a child process, as SoundBase does
SB_AD600_MOCK=1 npm start    # a pretend AD600, for poking at with curl
```

```
adapter.js                  discovery, capabilities, clamp-and-echo, warnings
driver/
  scan-plan.js              what can be asked for, and what comes back
  slp.js                    finding AD600s from their SLP adverts
  ad600-scanner.js          keeping a scan session alive; when to stop trying
  engine-process.js         the engine as a child process that can be killed
  sweep-assembler.js        scan tiles -> complete sweeps
  device-state.js           what the device reports about itself meanwhile
  node-engine/              the scan engine that runs: the session, in Node
  engine/                   the Python engine it was ported from, as a fallback
  fake-engine.js            a stand-in engine: same contract, no network
  fake-ad600.js             a fake unit that advertises on loopback
  fake-ad600-device.js      a pretend unit that speaks the session protocol
  protocol.md               the contract between the driver and the engine
```

The engine runs in its own process on purpose
([docs/native-runtimes.md](docs/native-runtimes.md)): the plugin stays
responsive whatever the session is doing, and can always end it. Ending it
*cleanly* is what matters for this device, so the engine is asked to leave
before it is signalled, and it exits by itself if the plugin dies.

**Scan engine** chooses between the two engines that ship: the built-in one
(`driver/node-engine/`) and the Python one it was ported from
(`driver/engine/`). **Scan engine override** runs some other engine in place
of both: the bridge app's `ad600_console.py`, or a compiled
`ad600_engine_bin`. Neither of those is shipped here.

`npm test` holds the built-in engine to the Python one in two ways
(`__tests__/node-engine.test.js`): every pure function against outputs the
Python functions produced, and whole sessions against a record of what the
Python engine sent the pretend device. Where there is a Python to run, the
test also checks that the record is still what the Python engine sends.
`scripts/engine-vectors.py` and `scripts/engine-session.mjs` write the two
fixtures.

Environment variables, all optional:

| | |
|---|---|
| `SB_AD600_MOCK=1` | No network: one pretend unit, served by `driver/fake-engine.js`. |
| `SB_AD600_ENGINE_KIND=python` | Run the Python engine instead of the built-in one. |
| `SB_AD600_PYTHON` | The Python 3 to run the Python engine under. |
| `SB_AD600_ENGINE` | An engine to run instead of the bundled one. |
| `SB_AD600_ENGINE_LOG` | A file for the engine's full log. Off by default. |
| `SB_AD600_SESSION_SECS` | Length of one engine session. Default 3600. |
| `SB_AD600_SLP_PORT` | Listen for adverts on this loopback port only (tests). |

The guide set the plugin template ships is in [docs/](docs/README.md), and
[CLAUDE.md](CLAUDE.md) is the short version of the plugin model.

## Known limits

- **The built-in engine has not yet scanned a real AD600**, on either
  platform. What it has done is match the Python engine against a pretend
  one; see [If the built-in engine misbehaves](#if-the-built-in-engine-misbehaves).
- **Windows has not yet scanned a real AD600** with either engine. See
  [Windows](#windows) for what differs.
- **The built-in engine does one thing.** It is the Python engine as this
  plugin ran it. The Python's many other modes, tried on the way to that
  one, are not ported.
- **One controller.** This plugin and Wireless Workbench cannot scan the same
  AD600 at the same time, and that is the device's rule, not the plugin's.
- **Outside 470–1000 MHz is untested.** Every scan checked against hardware
  so far lies inside that band, which is also all Wireless Workbench's own
  scan set-up asks for. The rest of 174 MHz–2 GHz is offered because the
  device says it scans it, and the request for its scan data is built from
  the device's own description of how that data is addressed.
- **50–900 kHz.** 25 kHz does not decode.
- **Antenna selection, bias and the device's own warnings have only met the
  stand-in.** The engine's authors confirmed on hardware that the device
  honours the curve selection and the bias switch; the code here that drives
  them, and the reading of fault and status properties, is tested against the
  fake engine only.
- **The measurement bandwidth stays at 25 kHz.** The device also has a
  200 kHz one, and a control for it was tried: testers found the scan slower
  with it than the standard one, so it was taken out. The engine will still
  ask for it if `AD600_RBW_KHZ=200` is in the plugin's environment.
- **No antenna range, preset or mode settings, no audio monitor, no
  identify.** The device has all of them; this plugin reads the antenna modes
  and changes none of it.

## Where the engine came from

`driver/node-engine/` is a port to Node of `driver/engine/`, made for this
plugin so that it needs no Python, and everything said of the one below is
true of the other: same protocol, same key derivation, same embedded
commands, same announcement of itself as Wireless Workbench.

`driver/engine/` is an independently written implementation of the AD600's ACN
(ANSI E1.17) session and scan protocol, developed by reverse engineering for
interoperability with hardware its users own. It is copied unmodified from
[mbsound/AD600-Web-Based-Spectrum-Scan](https://github.com/mbsound/AD600-Web-Based-Spectrum-Scan)
(MIT), which is itself a later revision of the engine in the *AD600 SoundBase
Bridge* app. [driver/engine/README.md](driver/engine/README.md) records
exactly which files, why this revision, and what they do on the wire. Read it
before publishing this plugin.

This plugin is not affiliated with, authorized or endorsed by Shure
Incorporated. "Shure", "AD600", "Axient" and "Wireless Workbench" are
trademarks of their owner, used here only to say what the plugin works with.

## Windows

What Windows needs that macOS does not, all of it in the driver and the
launchers — the two vendored engine files are untouched. The built-in engine
needs the least of it: it is stopped by `quit` in its command file or by its
stdin closing, which work the same everywhere.

- **Finding Python**, for the Python engine (`driver/engine-process.js`): tries `py`, `python`,
  `python3`, then `%LOCALAPPDATA%\Programs\Python\Python3*` and
  `%ProgramFiles%\Python3*`, newest first. It then runs the real
  `python.exe` the candidate reports (`sys.executable`), not the `py` or
  Microsoft Store launcher in front of it, so nothing stands between the
  plugin and the engine when it has to be stopped.
- **Stopping cleanly**: Node cannot send SIGINT or SIGTERM on Windows — its
  `kill()` is TerminateProcess, which would drop the AD600 session instead
  of closing it. So on Windows the driver asks with `quit` in the command
  file, then closes the engine's stdin, and only then kills.
  `driver/engine/run_console.py` turns a closed stdin into the console's own
  SIGTERM handler with `signal.raise_signal` (on Windows `os.kill` is
  TerminateProcess too) and also writes `quit` to the command file.
- **Surviving the plugin's death**: Node puts the children it starts in a job
  object that Windows kills when the plugin exits. The engine is started
  `detached` on Windows to stay out of it, so it still leaves cleanly. On
  exit the plugin writes `quit` rather than killing it.
- **No console windows**: every engine process is started with
  `windowsHide`.
- **Packing**: `npm run pack:release` uses Windows' own `tar.exe` for the zip,
  since Windows has no `zip`/`unzip`.

macOS behaviour is unchanged: every Windows path is behind
`process.platform === 'win32'` or `os.name == "nt"`.
