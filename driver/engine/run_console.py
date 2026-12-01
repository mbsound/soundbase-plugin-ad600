#!/usr/bin/env python3
"""
run_console.py — how the SoundBase plugin starts ad600_console.py.

The console is run unmodified; this only adds the one thing a supervised child
needs that an operator-driven tool did not: it must not outlive its parent.

A session that is abandoned rather than closed leaves the AD600 holding our
membership and the scan slot, and the next controller is refused until the
device is power-cycled. The plugin asks for a clean exit itself (a `quit` line
in the command file, then SIGINT), but it cannot do that if it is killed. So
the plugin keeps our stdin open for as long as it lives, and when that pipe
closes we raise SIGTERM against ourselves — which the console already handles
by releasing the scan slot and leaving the session before it exits.

On Windows, os.kill(pid, SIGTERM) is TerminateProcess: the process would die
on the spot and the session would be dropped, not closed. There the signal is
raised in-process instead (signal.raise_signal), which runs the console's own
handler exactly as a delivered SIGTERM does elsewhere, and a `quit` line goes
into the command file as well, for good measure. The plugin starts us
detached on Windows, so this still runs when the plugin itself has been
killed.

It also makes one change to the console's built-in scan set-up, in memory,
before the console runs, and only for a scan that needs it. The set-up
subscribes to scan data for frequency indexes 11840 to 33040, which is 470 to
1000 MHz: what Wireless Workbench's own scan covers. The console can be told
to scan elsewhere (AD600_SCAN_START_KHZ / AD600_SCAN_STOP_KHZ) but would still
only be sent the data for that band. So when the range it is given reaches
outside the band, the subscription is stretched to take in the end that does.
A scan inside the band is sent exactly what it always was.

    python3 run_console.py <run_for_secs> <cmd_file> <log_file>

Stdlib only.
"""
import os
import signal
import sys
import threading


# index 0 is 174 MHz, 25 kHz an index: the device's own frequency plan
_BASE_KHZ, _IDX_KHZ = 174000, 25
_PROVEN_LO, _PROVEN_HI = 11840, 33040


def scan_data_range(start_khz, stop_khz):
    """The frequency indexes to subscribe to scan data for."""
    lo, hi = _PROVEN_LO, _PROVEN_HI
    if start_khz:
        lo = min(lo, int(round((start_khz - _BASE_KHZ) / _IDX_KHZ)))
    if stop_khz:
        hi = max(hi, int(round((stop_khz - _BASE_KHZ) / _IDX_KHZ)))
    return max(lo, 0), hi


def with_scan_data_range(commands, lo, hi, pdu_decode):
    """The scan set-up with its scan-data subscriptions made for `lo`-`hi`.

    The range is part of each subscription's name, so a range with a different
    number of digits changes the name's length, which is stated twice: in the
    two bytes before the name and in the PDU's own length."""
    old = b"FREQ_IDX=%d-%d" % (_PROVEN_LO, _PROVEN_HI)
    new = b"FREQ_IDX=%d-%d" % (lo, hi)
    if old == new:
        return commands
    grow = len(new) - len(old)
    out = []
    for command in commands:
        block = bytes.fromhex(command.strip().split()[-1])
        if old not in block:
            out.append(command)
            continue
        rebuilt = b""
        i = 0
        while i < len(block):
            r = pdu_decode(block, i)
            if not r:
                rebuilt += block[i:]
                break
            flags, start, end = r
            pdu = block[i:end]
            count = pdu.count(old)
            if count:
                # the name's length follows this PDU's own vector and address type
                field = (start - i) + (1 if flags & 0x4 else 0) + (1 if flags & 0x2 else 0)
                name_length = int.from_bytes(pdu[field:field + 2], "big") + count * grow
                body = pdu.replace(old, new)
                pdu = (bytes([(pdu[0] & 0xf0) | (len(body) >> 8), len(body) & 0xff])
                       + body[2:field] + name_length.to_bytes(2, "big") + body[field + 2:])
            rebuilt += pdu
            i = end
        out.append(rebuilt.hex())
    return tuple(out)


def _khz(name):
    try:
        return int(os.environ.get(name, "0") or 0)
    except ValueError:
        return 0


def _ask_to_quit():
    # argv: <run_for_secs> <cmd_file> <log_file>
    if len(sys.argv) < 3:
        return
    try:
        with open(sys.argv[2], "a") as f:
            f.write("quit\n")
    except Exception:
        pass


def _exit_with_parent():
    # the raw descriptor, not sys.stdin: a thread parked inside the buffered
    # reader holds its lock, and the interpreter aborts on the way out
    try:
        while os.read(0, 4096):
            pass
    except Exception:
        pass
    if os.name == "nt":
        _ask_to_quit()
        try:
            signal.raise_signal(signal.SIGTERM)
            return
        except Exception:
            pass
        # no in-process signal: the `quit` line above is what remains
        return
    try:
        os.kill(os.getpid(), signal.SIGTERM)
    except Exception:
        os._exit(0)


if __name__ == "__main__":
    threading.Thread(target=_exit_with_parent, daemon=True).start()
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import ad600_console
    from ad600_native import pdu_decode

    _lo, _hi = scan_data_range(_khz("AD600_SCAN_START_KHZ"), _khz("AD600_SCAN_STOP_KHZ"))
    if (_lo, _hi) != (_PROVEN_LO, _PROVEN_HI):
        ad600_console.INIT_COMMANDS = with_scan_data_range(
            ad600_console.INIT_COMMANDS, _lo, _hi, pdu_decode)
        print("scan data subscribed for frequency indexes %d-%d (%.3f-%.3f MHz)"
              % (_lo, _hi, (_BASE_KHZ + _lo * _IDX_KHZ) / 1000.0,
                 (_BASE_KHZ + _hi * _IDX_KHZ) / 1000.0), flush=True)

    ad600_console.main()
