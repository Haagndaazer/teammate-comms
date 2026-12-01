"""Example Claude Code status line for Teammate Comms.

Prints this session's comms name and unread mail, for example:
    Sylvie: 2 unread from Ada, Bob
    Sylvie: no unread
It prints nothing for a session that has not joined comms. Setup: see the plugin README.
"""
import json
import re
import sys
from pathlib import Path


def line(event, home=None):
    session = event.get("session_id") if isinstance(event, dict) else None
    if not isinstance(session, str) or not re.match(r"^[A-Za-z0-9_-]{1,64}$", session):
        return ""
    data = Path(home or Path.home()) / ".claude" / "plugins" / "data"
    for folder in sorted(data.glob("teammate-comms*")):
        try:
            status = json.loads((folder / "sessions" / f"{session}.status").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(status, dict):
            continue
        agent = status.get("agent") or "comms"
        unread = status.get("unread") if isinstance(status.get("unread"), int) else 0
        if unread <= 0:
            return f"{agent}: no unread"
        names = [n for n in status.get("from") or [] if isinstance(n, str)]
        who = f" from {', '.join(names)}" if names else ""
        return f"{agent}: {unread} unread{who}{' (urgent)' if status.get('urgent') is True else ''}"
    return ""


if __name__ == "__main__":
    try:
        event = json.loads(sys.stdin.buffer.read().decode("utf-8-sig") or "{}")
    except ValueError:
        event = {}
    sys.stdout.buffer.write(line(event).encode("utf-8"))
