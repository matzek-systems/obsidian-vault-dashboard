"""Call mode end to end: the phone app's Call button through to command-bridge and back.

Drives a real browser at iPhone size (390x844, touch) against THIS repo's phone server (remote-server/, in process,
no watcher or push threads) fronting a throwaway command-bridge (our fork, its own temp dir, token and port, with
COMMAND_BRIDGE_OPEN_CALL=1). The microphone is a WAV through Web Audio, as the fork's scripts/e2e.py does it; the
server, the proxy, ASR, TTS and playback are real. No brain runs: the "(call started)" turn is the greeting cue, and
the test speaks the agent's part with /say. The live command-bridge, its brain and the live phone server are never
touched.

Checks: the page and the service worker carry no token; the standby frame loads and opens no socket; one tap on Call
starts the call (default autoplay policy, no gesture-bypass flag); the "(call started)" turn reaches the page; a
spoken sentence with no wake phrase becomes an addressed turn; a `say` plays in the page; Hang up closes the channel,
releases the microphone, removes the frame and leaves him on the same page; a tap before the standby frame is ready
still starts the call (autostart); a foreign Origin is refused on a POST and on the WebSocket.

Run:  <command-bridge repo>/venv/Scripts/python.exe tools/call_e2e.py [--headed]   (COMMAND_BRIDGE_REPO names the repo)
Exit 0 = every check held.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

if not os.environ.get("COMMAND_BRIDGE_REPO"):
    sys.exit("set COMMAND_BRIDGE_REPO to the command-bridge fork's folder")
CB = Path(os.environ["COMMAND_BRIDGE_REPO"])
RS = Path(__file__).resolve().parents[1] / "remote-server"
sys.path.insert(0, str(CB))
sys.path.insert(0, str(CB / "scripts"))

from command_bridge import config, security, store, tts  # noqa: E402
import e2e as cb_e2e  # noqa: E402  (the fork's scripts/e2e.py: fake mic, /say retry, health wait)

SPOKEN = "What is the status of the deploy?"
REPLY = "The deploy finished twelve minutes ago and all checks passed."
PASSES: list[str] = []


class Failure(RuntimeError):
    pass


def check(cond: bool, label: str, detail: str = "") -> None:
    if not cond:
        raise Failure(label + (f" -- {detail}" if detail else ""))
    PASSES.append(label)
    print(f"  [PASS] {label}" + (f"  ({detail})" if detail else ""), flush=True)


def build_mic(path: str) -> None:
    """The sentence, with no wake phrase, padded like the fork's e2e (3 s head, a tail past end-of-utterance)."""
    import numpy as np
    from command_bridge import asr

    pcm, rate = tts.synthesize(SPOKEN, backend="sapi")
    s48 = asr.resample_linear(asr.pcm16_to_float32(pcm), rate, 48000)
    body = (np.clip(s48, -1, 1) * 32767).astype("<i2").tobytes()
    head = b"\x00\x00" * int(48000 * 3.0)
    tail = b"\x00\x00" * int(48000 * (config.END_OF_UTTERANCE_MS / 1000.0 + 1.5))
    tts.write_wav(path, head + body + tail, 48000)


def raw_ws_status(port: int, origin: str) -> int:
    """The status code a WebSocket handshake to the phone server's /ws gets with this Origin."""
    s = socket.create_connection(("127.0.0.1", port), timeout=10)
    key = base64.b64encode(os.urandom(16)).decode()
    s.sendall((f"GET /ws?token= HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
               f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nOrigin: {origin}\r\n\r\n").encode())
    line = s.recv(200).split(b"\r\n", 1)[0].decode()
    s.close()
    return int(line.split()[1])


def run(headed: bool) -> int:
    from playwright.sync_api import sync_playwright

    work = tempfile.mkdtemp(prefix="call-e2e-")
    token = security.generate_token()
    tok_file = Path(work) / "token"
    tok_file.write_text(token, encoding="utf-8")
    cb_port, phone_port = cb_e2e.free_port(), cb_e2e.free_port()
    session = config.DEFAULT_SESSION
    wav = os.path.join(work, "mic.wav")
    build_mic(wav)
    check(os.path.getsize(wav) > 1000, "fake microphone WAV synthesized")

    env = dict(os.environ, COMMAND_BRIDGE_DIR=work, COMMAND_BRIDGE_TOKEN=token, COMMAND_BRIDGE_TTS="sapi",
               COMMAND_BRIDGE_OPEN_CALL="1", COMMAND_BRIDGE_TRANSCRIBING_CUE="0")
    for k in ("COMMAND_BRIDGE_PUBLIC_URL", "COMMAND_BRIDGE_ALLOW_CIDRS", "COMMAND_BRIDGE_TRUSTED_PROXIES"):
        env.pop(k, None)
    proc = subprocess.Popen(
        [sys.executable, "-c", f"import sys; sys.path.insert(0, r'{CB}'); from command_bridge.cli import main; "
                               f"raise SystemExit(main(['serve','--session','{session}','--port','{cb_port}']))"],
        cwd=str(CB), env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8",
        errors="replace")
    threading.Thread(target=lambda: [None for _ in proc.stdout], daemon=True).start()   # drain, never shown

    # The phone server, in process: the request handler only (no attention watcher, no push, no app threads).
    os.environ["CALL_BRIDGE"] = f"127.0.0.1:{cb_port}"
    os.environ["CALL_BRIDGE_TOKEN_FILE"] = str(tok_file)
    sys.path.insert(0, str(RS))
    import serve_tailnet
    from http.server import ThreadingHTTPServer
    httpd = ThreadingHTTPServer(("127.0.0.1", phone_port), serve_tailnet.H)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{phone_port}"

    def cb_status() -> dict:
        return cb_e2e.http_json(f"http://127.0.0.1:{cb_port}/status?token={token}", timeout=10)

    def wait_status(pred, seconds=20) -> dict:
        end, last = time.time() + seconds, {}
        while time.time() < end:
            last = cb_status()
            if pred(last):
                return last
            time.sleep(0.25)
        return last

    pw = browser = None
    try:
        cb_e2e.wait_for_server(cb_port, timeout=90)
        check(True, "throwaway command-bridge is healthy")

        print("\n== the proxy and the token ==")
        seats_html = urllib.request.urlopen(base + "/seats", timeout=30).read().decode("utf-8", "replace")
        check('class="callbtn"' in seats_html, "the Seats page has a Call control")
        check(token not in seats_html, "the token is not in the page HTML")
        sw = urllib.request.urlopen(base + "/sw.js", timeout=10).read().decode()
        check(token not in sw and "destination==='iframe'" in sw, "the service worker never answers a frame and holds no token")
        r = urllib.request.urlopen(base + "/call?standby=1&token=wrong", timeout=10)
        shell = r.read().decode("utf-8", "replace")
        check("cbShell" in shell and r.headers.get("Set-Cookie") is None, "/call serves the shell, no cookie, a bad page token ignored")
        check(token not in shell, "the shell as served carries no token")
        hist = cb_e2e.http_json(base + "/history", timeout=10)
        check(isinstance(hist, dict), "a call route is authorized by the proxy (GET /history)")
        try:
            req = urllib.request.Request(base + "/lane", data=b"{}", method="POST",
                                         headers={"Content-Type": "application/json", "Origin": "https://evil.example"})
            urllib.request.urlopen(req, timeout=10)
            check(False, "a POST from a foreign Origin is refused")
        except urllib.error.HTTPError as exc:
            check(exc.code == 403, "a POST from a foreign Origin is refused", f"HTTP {exc.code}")
        check(raw_ws_status(phone_port, "https://evil.example") == 403, "a WebSocket from a foreign Origin is refused")
        check(raw_ws_status(phone_port, base) == 101, "a WebSocket from the app's own origin is let through", "101")

        print("\n== iPhone-size browser, WAV as microphone, default autoplay policy ==")
        pw = sync_playwright().start()
        args = ["--use-fake-ui-for-media-stream"]   # no --autoplay-policy flag: the tap has to count for real
        try:
            browser = pw.chromium.launch(headless=not headed, channel="chrome", args=args)
        except Exception:
            browser = pw.chromium.launch(headless=not headed, args=args)
        ctx = browser.new_context(
            viewport={"width": 390, "height": 844}, device_scale_factor=3, is_mobile=True, has_touch=True,
            user_agent=("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 "
                        "(KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"))
        ctx.add_init_script(cb_e2e._fake_mic_script(wav))      # every frame, the call frames included
        page = ctx.new_page()
        page.on("console", lambda m: m.type == "error" and print(f"    [console:error] {m.text[:200]}", flush=True))
        cdp = ctx.new_cdp_session(page)                  # every frame's 4xx, favicons included
        cdp.send("Network.enable")
        cdp.on("Network.responseReceived", lambda e: e["response"]["status"] >= 400 and print(
            f"    [http {e['response']['status']}] {e['response']['url'][:160]}", flush=True))
        page.goto(base + "/seats", wait_until="load")
        page.wait_for_function("() => window.vaultCall && window.vaultCall.standby && "
                               "window.vaultCall.standby.contentWindow.cbShell", timeout=30000)
        check(True, "the standby call frame loaded behind the page")
        sb = page.evaluate("() => { const w = vaultCall.standby.contentWindow; return {ws: w.__voiceTunnel.connected,"
                           " ui: w.document.getElementById('ui').getAttribute('src')}; }")
        check(sb["ws"] is False and not sb["ui"], "standby opened no socket and no UI frame", json.dumps(sb))
        check(wait_status(lambda s: s.get("clients") == 0, 5).get("clients") == 0, "the server sees no client before the tap")
        url_before = page.url
        page.evaluate("() => window.scrollTo({top: 240, behavior: 'instant'})")
        page.wait_for_timeout(300)
        scroll_before = page.evaluate("() => scrollY")

        print("\n== one tap on Call ==")
        page.tap(".callbtn")
        page.wait_for_function("() => { const f = vaultCall.live; const s = f && f.contentWindow.cbShell;"
                               " return s && s.state.running && s.state.channelOpen; }", timeout=30000)
        check(True, "one tap: the microphone is running and the channel is open")
        ac = page.evaluate("() => vaultCall.live.contentWindow.__voiceTunnel.errors")
        st = wait_status(lambda s: s.get("channel_open") is True and s.get("capturing") is True)
        check(st.get("channel_open") is True and st.get("capturing") is True, "the server has the call open and capturing",
              f"clients={st.get('clients')} errors={ac}")
        page.wait_for_function("() => document.querySelector('.callbar.up')", timeout=15000)
        check(True, "the call bar shows the call is up")

        end, greet = time.time() + 20, None
        while time.time() < end and not greet:
            greet = next((t for t in store.read_turns(session, base=work) if t.get("text") == "(call started)"), None)
            time.sleep(0.25)
        check(bool(greet and greet.get("addressed")), "the tap logged the addressed '(call started)' turn the agent greets on")
        page.wait_for_function("() => { const u = vaultCall.live.contentWindow.document.getElementById('ui');"
                               " const d = u && u.contentDocument; return d && d.body &&"
                               " d.body.textContent.includes('(call started)'); }", timeout=20000)
        check(True, "the '(call started)' turn reached the call page")

        print("\n== he speaks, no wake phrase ==")
        end, said_turn = time.time() + 150, None
        while time.time() < end and not said_turn:
            said_turn = next((t for t in store.read_turns(session, base=work)
                              if "deploy" in (t.get("text") or "").lower()), None)
            time.sleep(0.5)
        check(said_turn is not None, "the spoken WAV became a turn", repr(said_turn and said_turn.get("text")))
        check(said_turn.get("addressed") is True, "it is addressed with no wake phrase (open call)",
              f"reason={said_turn.get('reason')}")

        print("\n== the agent answers ==")
        before = page.evaluate("() => vaultCall.live.contentWindow.__voiceTunnel.played.length")
        said = cb_e2e.say(cb_port, token, {"text": REPLY})
        page.wait_for_function(f"() => vaultCall.live.contentWindow.__voiceTunnel.played.length > {before}",
                               timeout=60000)
        played = page.evaluate("() => vaultCall.live.contentWindow.__voiceTunnel.played")
        check(played[-1] == said.get("id"), "the say played in the call page", f"clip {said.get('id')}")
        page.screenshot(path=os.path.join(work, "on-call.png"))

        print("\n== hang up ==")
        page.tap(".callbar .hang")
        page.wait_for_function("() => !vaultCall.live && !document.querySelector('iframe.callframe.live')"
                               " && !document.body.classList.contains('oncall') && !document.querySelector('.callbar')",
                               timeout=10000)
        check(True, "hang up took the call frame and bar away")
        st = wait_status(lambda s: not s.get("channel_open") and not s.get("capturing") and s.get("clients") == 0)
        check(not st.get("channel_open") and not st.get("capturing") and st.get("clients") == 0,
              "the server has the channel shut, the mic released, no client", json.dumps(
                  {k: st.get(k) for k in ("channel_open", "capturing", "clients")}))
        scroll_after = page.evaluate("() => scrollY")
        check(page.url == url_before and abs(scroll_after - scroll_before) < 2,
              "he is back where he was (same page, same scroll)", f"{page.url} scrollY {scroll_before} -> {scroll_after}")
        page.wait_for_function("() => vaultCall.standby && vaultCall.standby.contentWindow.cbShell", timeout=20000)
        check(True, "a fresh standby frame is ready for the next call")

        print("\n== a tap before the standby frame is ready (autostart) ==")
        page.goto(base + "/", wait_until="domcontentloaded")
        page.wait_for_selector(".callbtn")
        page.tap(".callbtn")
        kind = page.evaluate("() => vaultCall.live && vaultCall.live.src")
        check(bool(kind) and "autostart=1" in kind, "the early tap opened an autostart frame", kind or "")
        page.wait_for_function("() => { const f = vaultCall.live; const s = f && f.contentWindow.cbShell;"
                               " return s && s.state.running && s.state.channelOpen; }", timeout=30000)
        check(True, "autostart: the call came up with no second tap (Chromium)")
        n_greet = sum(1 for t in store.read_turns(session, base=work) if t.get("text") == "(call started)")
        check(n_greet >= 2, "the second call logged its own '(call started)'", f"{n_greet}")
        page.tap(".callbar .hang")
        st = wait_status(lambda s: not s.get("channel_open") and s.get("clients") == 0)
        check(not st.get("channel_open"), "the autostart call hung up cleanly")
        print(f"\nscreenshot: {os.path.join(work, 'on-call.png')}")
    finally:
        try:
            if browser:
                browser.close()
            if pw:
                pw.stop()
        except Exception:
            pass
        httpd.shutdown()
        proc.terminate()
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
    print(f"\n{len(PASSES)} checks passed.")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--headed", action="store_true")
    a = ap.parse_args()
    try:
        return run(a.headed)
    except Failure as exc:
        print(f"\n  [FAIL] {exc}\n{len(PASSES)} checks passed before it.")
        return 1


if __name__ == "__main__":
    sys.exit(main())
