"""Call mode in the phone app (operator, session 1164: "next, i want this in the phone app").

The call is command-bridge (our fork, branch `ours`), running on this PC. This module puts it on the phone
app's own origin, so the app's Call overlay frames it as a same-origin page:

  GET /call                the command-bridge audio shell (its `/`); the app frames it with ?standby=1 or ?autostart=1
  CALL_EXACT, CALL_PREFIXES the shell's and its UI frame's own routes, passed to the same path, HTTP and WebSocket

Why same origin: iOS Safari starts a frame's microphone and audio only inside a tap that counts in that frame, and a
tap counts for every SAME-origin frame on the page. So the app's Call tap can start the call in the frame directly:
one tap, and the app never leaves standalone mode. Cross-origin, the frame would need a second tap of its own.

THE TOKEN never reaches the browser. It is read from its file on every request and added here as a Bearer header; a
`token` the page puts in a query is removed; no Set-Cookie passes back. The app's HTML and its service worker never
hold it. A request carrying an Origin must name this server's own host (POSTs, and the WebSocket, which a page on
another site could otherwise open with the token added).

POSTURE: the phone app has no sign-in and answers on the tailnet only (DL-686), so anyone who can open the app can
open a call and read the call's transcript (`/history`). That is the reach the app already has over the seats.

Settings: CALL_BRIDGE (host:port, default 127.0.0.1:8765), CALL_BRIDGE_TOKEN_FILE (default
%LOCALAPPDATA%/command-bridge-ours/token). With no token file the app shows no Call control.
"""
from __future__ import annotations

import http.client
import os
import socket
import threading
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit

BRIDGE = os.environ.get("CALL_BRIDGE", "127.0.0.1:8765")
TOKEN_FILE = Path(os.environ.get("CALL_BRIDGE_TOKEN_FILE")
                  or Path(os.environ.get("LOCALAPPDATA", ".")) / "command-bridge-ours" / "token")

# The routes the shell, its UI frame and the canvas frame call (command_bridge/server.py build_app and canvas/aio.py
# setup). Not passed: `/` (the app's board), `/health`, `/status`, `/shutdown`, pairing, guests, `/say` and the other
# agent-side routes, which no page calls.
CALL_EXACT = frozenset({
    "/ui", "/ws", "/events", "/history", "/session", "/lane", "/fleet/state", "/fleet/pin",
    "/canvas", "/settle", "/switch", "/placed", "/inspected", "/rendered", "/draw", "/reload",
})
CALL_PREFIXES = ("/page/", "/canvas/", "/vendor/")

HOP = frozenset({"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
                 "transfer-encoding", "upgrade", "host", "content-length"})
DROP_UP = HOP | {"cookie", "authorization", "origin", "forwarded", "x-forwarded-for", "x-forwarded-host",
                 "x-forwarded-proto", "x-real-ip"}
DROP_DOWN = HOP | {"set-cookie", "date", "server"}           # this server writes its own Date and Server
WS_PASS = ("upgrade", "connection", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions",
           "sec-websocket-protocol", "user-agent")


def available() -> bool:
    """Is call mode set up on this machine? No token file, no Call control."""
    return TOKEN_FILE.is_file()


def _token() -> str | None:
    try:
        return TOKEN_FILE.read_text(encoding="utf-8").strip() or None
    except OSError:
        return None


def upstream_path(path: str) -> str | None:
    """The command-bridge path for a request path (query included), or None when it is not a call route."""
    p, _, q = path.partition("?")
    if p in ("/call", "/call/"):
        p = "/"
    elif not (p in CALL_EXACT or p.startswith(CALL_PREFIXES)):
        return None
    pairs = [(k, v) for k, v in parse_qsl(q, keep_blank_values=True) if k != "token"]
    return p + ("?" + urlencode(pairs) if pairs else "")


def _origin_ok(h) -> bool:
    origin = h.headers.get("Origin")
    if not origin:
        return True
    host = urlsplit(origin).netloc.lower()
    mine = {(h.headers.get("Host") or "").lower()}
    fwd = h.headers.get("X-Forwarded-Host")
    if fwd:
        mine.add(fwd.split(",")[0].strip().lower())
    return bool(host) and host in mine


def _plain(h, code: int, text: str) -> None:
    body = text.encode("utf-8")
    h.send_response(code)
    h.send_header("Content-Type", "text/plain; charset=utf-8")
    h.send_header("Content-Length", str(len(body)))
    h.send_header("Cache-Control", "no-store")
    h.end_headers()
    h.wfile.write(body)


def serve(h, method: str) -> bool:
    """Answer `h` (a BaseHTTPRequestHandler) if its path is a call route. False = not ours, the caller goes on."""
    up = upstream_path(h.path)
    if up is None:
        return False
    if not _origin_ok(h):
        _refuse(h, 403, "This call route answers the phone app's own pages only.")
        return True
    tok = _token()
    if not tok:
        _refuse(h, 503, "Call mode is not set up on the desk: no command-bridge token file.")
        return True
    if method == "GET" and "websocket" in (h.headers.get("Upgrade") or "").lower():
        _websocket(h, up, tok)
    else:
        _http(h, method, up, tok)
    return True


def _refuse(h, code: int, text: str) -> None:
    """Read the body first (up to 1 MB): a socket closed over unread bytes resets on Windows, and the client then
    loses the answer."""
    try:
        n = min(int(h.headers.get("Content-Length") or 0), 1 << 20)
        if n:
            h.rfile.read(n)
    except (OSError, ValueError):
        pass
    _plain(h, code, text)


def _http(h, method: str, up: str, tok: str) -> None:
    host, _, port = BRIDGE.rpartition(":")
    headers = {k: v for k, v in h.headers.items() if k.lower() not in DROP_UP}
    headers["Host"] = BRIDGE
    headers["Authorization"] = "Bearer " + tok
    n = int(h.headers.get("Content-Length") or 0)
    body = h.rfile.read(n) if n else None
    conn = http.client.HTTPConnection(host, int(port), timeout=30)
    try:
        conn.request(method, up, body=body, headers=headers)
        resp = conn.getresponse()
    except OSError:
        conn.close()
        _plain(h, 502, "The call server (command-bridge) is not answering on the desk.")
        return
    try:
        stream = (resp.getheader("Content-Type") or "").startswith("text/event-stream")
        h.send_response(resp.status, resp.reason)
        for k, v in resp.getheaders():
            if k.lower() not in DROP_DOWN:
                h.send_header(k, v)
        if stream:
            # An event stream stays open: no length, written as it arrives, closed when either end goes.
            h.send_header("Connection", "close")
            h.end_headers()
            h.close_connection = True
            if conn.sock:
                conn.sock.settimeout(None)
            while True:
                chunk = resp.read1(65536)
                if not chunk:
                    break
                h.wfile.write(chunk)
                h.wfile.flush()
        else:
            data = resp.read()
            h.send_header("Content-Length", str(len(data)))
            h.end_headers()
            if method != "HEAD":
                h.wfile.write(data)
    except OSError:
        h.close_connection = True                     # the phone went away mid-answer
    finally:
        conn.close()


def _websocket(h, up: str, tok: str) -> None:
    host, _, port = BRIDGE.rpartition(":")
    try:
        sock = socket.create_connection((host, int(port)), timeout=10)
    except OSError:
        _plain(h, 502, "The call server (command-bridge) is not answering on the desk.")
        return
    lines = [f"GET {up} HTTP/1.1", f"Host: {BRIDGE}", f"Authorization: Bearer {tok}"]
    for name in WS_PASS:
        v = h.headers.get(name)
        if v:
            lines.append(f"{name}: {v}")
    sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("latin-1"))
    sock.settimeout(None)
    client = h.connection
    client.settimeout(None)
    h.close_connection = True

    def down():
        # command-bridge -> phone: the 101 answer, then frames, byte for byte.
        try:
            while True:
                data = sock.recv(65536)
                if not data:
                    break
                client.sendall(data)
        except OSError:
            pass
        finally:
            for s in (client, sock):
                try:
                    s.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    t = threading.Thread(target=down, daemon=True, name="call-ws-down")
    t.start()
    try:
        # phone -> command-bridge, through rfile so anything it already buffered goes first.
        while True:
            data = h.rfile.read1(65536)
            if not data:
                break
            sock.sendall(data)
    except (OSError, ValueError):
        pass
    finally:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        t.join(timeout=5)
        sock.close()
