"""A seat's helper agents (omp `task` subagents), for the phone's header (operator, session 1176: "phone app doesn't
show active agents"; "it should sit in the header next to back seat call ... and it should drop down").

omp writes each helper's transcript beside its parent's: `<parent>.jsonl` -> `<parent>/<Name>.jsonl`, and the helper's
final answer to `<parent>/<Name>.md` when it finishes. So: a `.md` means done; no `.md` and recent writes means running;
no `.md` and a long-quiet transcript means it ended without an answer (killed, or the seat went down).

Only names, times, cost and the last tool's own intent line are read. Never message text or thinking: a seat must not
read model reasoning back into itself (OMP-CONTEXT.md, s1156).
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

QUIET_S = 600          # no write for this long, and no answer: it is not running any more


def _summary(jp: Path) -> dict:
    started = None
    cost = 0.0
    last_intent = ""
    with jp.open(encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if started is None and o.get("type") == "session":
                started = o.get("timestamp")
            m = o.get("message") if o.get("type") == "message" else None
            if not m or m.get("role") != "assistant":
                continue
            cost += float((((m.get("usage") or {}).get("cost") or {}).get("total")) or 0)
            for c in m.get("content") or []:
                if isinstance(c, dict) and c.get("type") == "toolCall":
                    args = c.get("arguments") or {}
                    i = args.get("i") if isinstance(args, dict) else None
                    last_intent = str(i or c.get("name") or "")[:90]
    return {"started": started, "cost": round(cost, 2), "doing": last_intent}


def for_transcript(parent_jsonl: str | None) -> list[dict]:
    """Every helper of the seat whose omp transcript is `parent_jsonl`, running first, newest first within."""
    if not parent_jsonl:
        return []
    d = Path(parent_jsonl)
    d = d.with_suffix("") if d.suffix == ".jsonl" else d
    if not d.is_dir():
        return []
    now = time.time()
    out = []
    for jp in d.glob("*.jsonl"):
        try:
            mtime = jp.stat().st_mtime
            s = _summary(jp)
        except OSError:
            continue
        done = jp.with_suffix(".md").exists()
        state = "done" if done else ("running" if now - mtime < QUIET_S else "ended")
        out.append({"name": jp.stem, "state": state, "idle_s": int(now - mtime), **s})
    rank = {"running": 0, "ended": 1, "done": 2}
    out.sort(key=lambda a: (rank[a["state"]], -(now - a["idle_s"])))
    return out


def omp_jsonl_for(n) -> str | None:
    """The seat's raw omp transcript path from the session registry (helpers sit beside it, not beside the CC view)."""
    try:
        import vaultpath
        reg = json.loads((vaultpath.CLAUDE_DIR / "System Operations" / "session-registry.json").read_text(encoding="utf-8"))
        jp = ((reg.get("sessions") or {}).get(str(int(n))) or {}).get("jsonl")
        return jp if jp and os.path.exists(jp) else None
    except Exception:
        return None
