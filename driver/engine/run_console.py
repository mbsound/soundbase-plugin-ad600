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

It also takes two commands out of the console's built-in scan set-up before
the console runs: the pair that switch the AD600's FTP service on and, a few
commands later, off again (property 0x01010201). They are there because the
set-up is Wireless Workbench's own, and Workbench opens the FTP service to
fetch a frequency list at that point. Nothing here fetches one, the commands
that asked the device to prepare it are already left out by the console, and
the pair has two side effects nobody wants from a spectrum scan: a session
that dies between them leaves the service on, and one that does not turns off
a service the owner may have switched on. AD600_KEEP_FTP_TOGGLE=1 puts them
back, for a device that turns out to want them.

    python3 run_console.py <run_for_secs> <cmd_file> <log_file>

Stdlib only.
"""
import os
import signal
import sys
import threading


# NETWORK_IPSERVICES:ENABLE_FTP_SERVICE, as the address bytes of a DMP SET
_FTP_SERVICE = bytes.fromhex("01010201")
_DMP_SET = 0x02


def without_ftp_toggle(commands):
    """The scan set-up, less the commands that write the FTP service switch.

    Each command is one block of hexadecimal: a PDU of two length bytes, the
    vector, the address type, then the four address bytes."""
    kept = []
    for command in commands:
        try:
            block = bytes.fromhex(command.strip().split()[-1])
        except (ValueError, IndexError):
            kept.append(command)
            continue
        if len(block) >= 8 and block[2] == _DMP_SET and block[4:8] == _FTP_SERVICE:
            continue
        kept.append(command)
    return tuple(kept)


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

    if os.environ.get("AD600_KEEP_FTP_TOGGLE") != "1":
        _all = ad600_console.INIT_COMMANDS
        ad600_console.INIT_COMMANDS = without_ftp_toggle(_all)
        print("FTP service left alone: %d set-up command(s) that switch it not sent"
              % (len(_all) - len(ad600_console.INIT_COMMANDS)), flush=True)

    ad600_console.main()
