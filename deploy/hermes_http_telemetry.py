"""Record one Hermes Resend HTTP attempt on the local VPS Monitor socket."""

import json
import os
import socket
import time
from urllib.error import HTTPError


def open_resend(opener, request, *, timeout):
    path = os.environ.get("MONITOR_OUTBOUND_SOCKET")
    if not path:
        return opener.open(request, timeout=timeout)

    started = time.monotonic()
    status, failed = 0, False
    try:
        response = opener.open(request, timeout=timeout)
        status = response.status
        return response
    except HTTPError as error:
        status = error.code
        raise
    except OSError:
        failed = True
        raise
    finally:
        if status or failed:
            event = {
                "ts": time.time(), "status": status, "method": "POST",
                "duration": time.monotonic() - started, "error": failed,
            }
            # The OTP worker keeps its original behavior if the monitor is down.
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                    client.settimeout(0.05)
                    client.connect(path)
                    client.sendall(b'{"app":"hermes-resend-login"}\n' + json.dumps(event).encode() + b"\n")
                    client.recv(32)  # Read the collector handshake before closing.
            except OSError:
                pass
