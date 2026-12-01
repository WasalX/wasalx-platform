#!/usr/bin/python3 -IB
"""Request ACPI poweroff of the pinned QEMU process and confirm guest shutdown."""

import json
from pathlib import Path
import socket
import struct
import sys
import time


LIMIT = 300
MAX_LINE = 65536


def poweroff(path, pid):
    if not path.is_absolute() or not path.is_socket() or path.is_symlink() or pid <= 1:
        raise ValueError("invalid QMP target")
    deadline = time.monotonic() + LIMIT
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(LIMIT)
        connection.connect(str(path))
        peer = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        if struct.unpack("3i", peer)[0] != pid:
            raise ValueError("QMP peer does not match the VM process")
        with connection.makefile("rb") as stream:

            def read():
                connection.settimeout(max(0.001, deadline - time.monotonic()))
                line = stream.readline(MAX_LINE + 1)
                if time.monotonic() >= deadline or len(line) > MAX_LINE or not line:
                    raise ValueError("incomplete QMP exchange")
                message = json.loads(line)
                if not isinstance(message, dict) or "error" in message:
                    raise ValueError("invalid QMP reply")
                return message

            def send(name):
                connection.sendall(
                    json.dumps({"execute": name, "id": name}).encode("ascii") + b"\n"
                )

            if not isinstance(read().get("QMP"), dict):
                raise ValueError("missing QMP greeting")
            send("qmp_capabilities")
            while (reply := read()).get("event"):
                pass
            if reply.get("id") != "qmp_capabilities" or "return" not in reply:
                raise ValueError("QMP capabilities were not acknowledged")
            send("system_powerdown")
            acknowledged = guest_shutdown = False
            while not (acknowledged and guest_shutdown):
                reply = read()
                if reply.get("event") == "SHUTDOWN":
                    data = reply.get("data", {})
                    if data.get("guest") is not True:
                        raise ValueError("shutdown was not initiated by the guest")
                    if data.get("reason") != "guest-shutdown":
                        raise ValueError("shutdown was not initiated by the guest")
                    guest_shutdown = True
                elif not reply.get("event"):
                    if reply.get("id") != "system_powerdown" or "return" not in reply:
                        raise ValueError("QMP powerdown was not acknowledged")
                    acknowledged = True


def main(args):
    try:
        if len(args) != 2:
            raise ValueError("expected a QMP socket and VM process ID")
        poweroff(Path(args[0]), int(args[1]))
    except (AttributeError, OSError, ValueError):
        print("HOLD_DEV_CLEAN_SHUTDOWN", file=sys.stderr)
        return 75
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
