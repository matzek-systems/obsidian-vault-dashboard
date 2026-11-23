"""Apps area (SYS-558): small apps on the phone, next to the board, supplied by other plugins.

vault-dashboard ships no app of its own (DL-961: the cold-email app is its own build). An installed
plugin joins the Apps tab by putting a `phone_app.py` in its plugin folder,
`<vault>/.obsidian/plugins/<id>/phone_app.py`. The module provides:

    APP                     {"id", "title", "blurb"}; its page lives at /apps/<id>
    available() -> bool     the app has what it needs to show anything
    chips() -> list         [(text, css class)] for its row in the Apps list
    page(sub, host)         sub = the path after /apps/<id>; returns (bytes, content type) or None
    poll(host)              optional: called each watcher cycle (notifications)
    background(host)        optional: started once in its own thread

`host` (serve_tailnet.PhoneAppHost) gives the app the shell, escaping, push and state paths.
A broken app is skipped and logged; it never stops the server.
"""
import importlib.util
import sys
from pathlib import Path

from vaultpath import VAULT

PLUGINS = VAULT / ".obsidian" / "plugins"
_loaded: list | None = None


def load(log=None) -> list:
    """Every installed plugin's phone_app module, loaded once per server run."""
    global _loaded
    if _loaded is not None:
        return _loaded
    _loaded = []
    for f in sorted(PLUGINS.glob("*/phone_app.py")):
        if f.parent.name == "vault-dashboard":
            continue
        try:
            spec = importlib.util.spec_from_file_location(f"phone_app_{f.parent.name.replace('-', '_')}", f)
            mod = importlib.util.module_from_spec(spec)
            sys.path.insert(0, str(f.parent))
            spec.loader.exec_module(mod)
            app = getattr(mod, "APP", None) or {}
            if app.get("id") and callable(getattr(mod, "page", None)):
                _loaded.append(mod)
        except Exception as e:  # noqa: BLE001
            if log:
                log({"error": f"phone app {f.parent.name}: {type(e).__name__}: {str(e)[:120]}"})
    return _loaded


def find(app_id: str):
    return next((m for m in load() if m.APP["id"] == app_id), None)


def rows() -> list[dict]:
    """The Apps list: one dict per app that has something to show."""
    out = []
    for m in load():
        try:
            if getattr(m, "available", lambda: True)():
                out.append({"id": m.APP["id"], "title": m.APP.get("title") or m.APP["id"],
                            "blurb": m.APP.get("blurb") or "", "chips": list(getattr(m, "chips", lambda: [])())})
        except Exception:  # noqa: BLE001
            continue
    return out
