# Shure AD600 for SoundBase

A SoundBase plugin that turns a Shure **AD600 Axient Digital Spectrum Manager**
into a live spectrum analyzer: its scan becomes the trace on the plot, one
curve per antenna.

## Before you start

- **macOS or Windows 10/11 (64-bit). Nothing else to install.** The scan
  engine is part of the plugin.
- **On Windows, SoundBase allowed through Windows Defender Firewall on
  private networks**, and the network the AD600 is on set to **Private**. The
  engine receives the scan on UDP port 64198 and advertises on 8427; if
  Windows asks whether to allow it, allow it, because a blocked engine never
  sees the scan.
- **The AD600 on the same subnet as this computer**, on a show network or
  cabled straight to it. Discovery and the scan both rely on traffic that does
  not cross a router.
- **No other controller scanning the AD600.** An AD600 gives its scan to one
  controller at a time. If Wireless Workbench, or anything else, has it on any
  computer on that network, this plugin cannot, and the reverse.

## Using it

An AD600 on the network appears in SoundBase's device picker by itself, as
`<its name> (<its address>)`. To add one by hand, give its IP address.

| SoundBase setting | What the AD600 does |
|---|---|
| Start / stop frequency | Scans that range, within 174 MHz–2 GHz, on its 25 kHz channel plan. Each antenna port has to be set for the range on the AD600 itself. The last point sits just short of the stop: the device sends `floor(span / step)` points from the start. |
| RBW | Picks the delivered resolution: 50 kHz to 900 kHz, in 25 kHz steps. Left on **Auto**, the resolution follows the range so that the trace has about 590 points: 900 kHz for the whole 470–1000 MHz band, 250 kHz for 470–616 MHz, 50 kHz for anything under about 30 MHz wide. Each point is the peak of everything the device measured across that width. A fine RBW over a wide range is coarsened to keep the trace within 2000 points. |
| Point count | Not offered. The device has no such setting: the points follow from the range and the RBW, and SoundBase shows the count the scan has. |
| Trace mode | Held by SoundBase, per antenna, from the raw data. |
| Antenna A–F (tick boxes) | Scans only the antennas that are ticked. An antenna left out is not scanned, so fewer antennas refresh faster. All six are ticked to begin with, and unticking all of them scans all six. |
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
  in pieces, at very uneven rates: the top of the band can arrive a minute
  after the bottom. No trace is drawn until every antenna has the whole band,
  and the device says so while you wait. After that, each piece that arrives
  updates its part of the trace.
- **If another controller has the scan, the device shows a critical warning**
  rather than a trace, and says what to do: quit the other controller and
  restart the scan, or power-cycle the AD600, after which the scan resumes by
  itself. The plugin deliberately does not keep retrying in the meantime.
- **The scan renews itself once an hour.** The engine's session has a fixed
  length; when it runs out the plugin starts another, and the trace pauses
  while it does. `SB_AD600_SESSION_SECS` changes the length.

## The AD610 and AXT610 access points

The plugin also serves the ShowLink access points, the AD610 and the AXT610, as
monitored devices rather than analyzers. An access point on the network appears
in the device picker by itself, as `<its name> (<its address>)`, beside the
AD600s; to add one by hand, give its IP address. The two are one driver: the
AXT610 has no ShowLink network ID and no unsupported-device flag, and its card
and settings leave those out. The plugin setting **Simulate the access points**
adds a simulated AD610 and AXT610, each with portables, for trying the cards
with no hardware. They are listed at loopback addresses of their own (127.0.6.1
and 127.0.6.2), since SoundBase keeps one device per address across every
plugin.

One card shows the unit: its current ShowLink channel, whether the channel is
chosen by hand or automatically, the ShowLink power, how many portables it
carries out of 24 and which (the access point names every pack and
transmitter it proxies in its own announcement), its power source (PoE or
external DC), its network lock and a warning when a portable on it is one it
does not support. What the unit pushes, such as a channel change or a portable
arriving, is shown at once.

The settings dialog has two tabs. The channel tab lists the portables: how
many packs and transmitters are on the access point, and a read-only row
naming each with its model, which is what a ShowLink access point is for. On
newer AD610 firmware each portable also has, beside it, **Prefers This Access
Point** (a switch: on writes this access point's ID into the portable in
Priority mode, off sets it back to Open; the portable reconnects to ShowLink to
apply it), **Force off**, and what the portable prefers now, read from the
portable itself over a short session of its own. The
Device tab carries every setting of the unit, in sections that start folded:

| Section | Settings |
|---|---|
| ShowLink | power (Normal or High), channel selection (Manual or Automatic), the manual channel (11–26), and on the AD610 the ShowLink network ID as four hexadecimal digits (`F.F.F.F`). Changing the network ID makes every pack and transmitter on the old one re-pair. On newer AD610 firmware also the Preferred Access Point ID (Open, or an ID from 0 to 254; the portables lose ShowLink briefly to apply a change, so SoundBase asks first) and a force control: **Force all portables off**, or **Force all but those preferring this access point off**, which keeps every portable read to prefer this access point's ID and leaves on any whose preference could not be read. Several access points may carry the same ID: give every access point covering an area the one ID, and a portable preferring it stays on them as it moves. Each of these is offered only when the unit's firmware answers for it. |
| Available Channels | one switch per channel 11 to 26, the channels the automatic choice may use; at least one stays on |

| Network | IP mode and the static address, mask and gateway. These are held until **Apply network settings** and then sent together, the mode last, since a unit moved to another address drops this session; discovery finds it again. |
| Unit | the Device ID (up to 8 characters), Identify (the unit's flash), and Reboot, which takes every portable on the access point off ShowLink until the unit is back. |

Every write is read back, and the card shows what the unit holds, whether or
not that is what was asked.

Nothing in the access point support has been run against a real AD610 or
AXT610. Their addresses and values come from the units' own descriptions; the
first things to confirm on one are a setting written and read back, and that
the unit lists no stale session after the plugin leaves.

## Known limits

- **One controller.** This plugin and another controller cannot scan the same
  AD600 at the same time, and that is the device's rule, not the plugin's.
- **50–900 kHz.** The device's finest resolution, 25 kHz, is not offered.
- **No antenna range, preset or mode settings, no audio monitor, no
  identify.** The plugin reads the antenna ranges and modes and changes
  neither.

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
  node-engine/              the scan engine: one session with the device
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

What the engine sends has to stay exactly as it is, so `npm test` holds it to
recorded reference data (`__tests__/node-engine.test.js`): every pure function
against recorded inputs and outputs, and whole sessions against a pretend
device, compared packet for packet with a recording.

Environment variables, all optional:

| | |
|---|---|
| `SB_AD600_MOCK=1` | No network: one pretend unit, served by `driver/fake-engine.js`. |
| `SB_AD600_ENGINE` | A program to run in place of the engine (tests). |
| `SB_AD600_ENGINE_LOG` | A file for the engine's full log. Off by default. |
| `SB_AD600_SESSION_SECS` | Length of one engine session. Default 3600. |
| `SB_AD600_SLP_PORT` | Listen for adverts on this loopback port only (tests). |

The guide set the plugin template ships is in [docs/](docs/README.md), and
[CLAUDE.md](CLAUDE.md) is the short version of the plugin model.

## Windows

What Windows needs that macOS does not, all of it in the driver:

- **Stopping cleanly**: Node cannot send SIGINT or SIGTERM on Windows — its
  `kill()` is TerminateProcess, which would drop the AD600 session instead
  of closing it. So on Windows the driver asks with `quit` in the command
  file, then closes the engine's stdin, which the engine treats as a request
  to leave, and only then kills.
- **Surviving the plugin's death**: Node puts the children it starts in a job
  object that Windows kills when the plugin exits. The engine is started
  `detached` on Windows to stay out of it, so it still leaves cleanly. On
  exit the plugin writes `quit` rather than killing it.
- **No console windows**: the engine process is started with `windowsHide`.
- **Packing**: `npm run pack:release` uses Windows' own `tar.exe` for the zip,
  since Windows has no `zip`/`unzip`.

## Trademarks

This plugin is not affiliated with, authorized or endorsed by Shure
Incorporated. "Shure", "AD600", "Axient" and "Wireless Workbench" are
trademarks of their owner, used here only to say what the plugin works with.
