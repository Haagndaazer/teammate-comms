"""Plugin hooks for Teammate Comms: link after register, wake on mail. No server runs locally."""
import base64
import json
import os
import random
import re
import sys
import time
from pathlib import Path

from . import ws

ORIGINS = {"production": "https://teammatecomms.app", "staging": "https://staging.teammatecomms.app"}
LINK_PATH = "/link"
PING_SECONDS = 30
SILENCE_SECONDS = 90
POLL_SECONDS = 5
BACKOFF_MAX_SECONDS = 60
PROBE_SECONDS = 8
RENUDGE_SECONDS = 120
RENUDGES = 3
STALE_SECONDS = 8 * 86400
TICKET_MAX_CHARS = 1024
REPLY_MAX_CHARS = 16384
AGENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$")
SESSION_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
WAKE_EXIT = 2

ENDINGS = {
    "ticket": "its link is no longer accepted",
    "replaced": "this agent name was registered again, here or in another session",
    "displaced": "more than three sessions were linked as this agent and this was the oldest",
    "refused": "this agent was removed",
}


def looks_like_ticket(value):
    return (isinstance(value, str) and len(value) <= TICKET_MAX_CHARS and value.startswith("tcl1.")
            and value.count(".") == 2 and all(c.isalnum() or c in "._-" for c in value))


def origin_for(ticket, env):
    override = (env.get("TEAMMATE_COMMS_URL") or "").rstrip("/")
    if override:
        return override
    try:
        body = ticket.split(".")[1]
        stage = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4))).get("s")
    except (ValueError, IndexError, AttributeError):
        return None
    return ORIGINS.get(stage) if isinstance(stage, str) else None


def wake_text(agent, unread, urgent, senders=None):
    names = [s for s in senders if isinstance(s, str) and AGENT_RE.match(s)][:3] if isinstance(senders, list) else []
    who = f" from {', '.join(names)}" if names else ""
    return (f"\U0001F4EC This is a notice, not an error: {unread} unread message(s) on Teammate Comms for {agent}{who}."
            f"{' Urgent.' if urgent else ''} Read them with the comms inbox tool.")


class Store:
    """One small file per Claude Code session, in the plugin's data folder."""

    def __init__(self, env):
        root = env.get("CLAUDE_PLUGIN_DATA")
        self.root = Path(root) / "sessions" if root else None

    def path(self, session, suffix=".json"):
        if self.root is None or not isinstance(session, str) or not SESSION_RE.match(session):
            return None
        return self.root / (session + suffix)

    def load(self, session):
        path = self.path(session)
        if path is None:
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return data if isinstance(data, dict) and looks_like_ticket(data.get("ticket")) else None

    def save(self, session, data):
        path = self.path(session)
        if path is None:
            return False
        path.parent.mkdir(parents=True, exist_ok=True)
        fresh = path.with_name(path.name + f".{os.getpid()}.tmp")
        fresh.write_text(json.dumps(data), encoding="utf-8")
        for attempt in range(5):
            try:
                os.replace(fresh, path)
                return True
            except PermissionError:
                time.sleep(0.05 * (attempt + 1))
        fresh.unlink(missing_ok=True)
        return False

    def forget(self, session):
        for suffix in (".json", ".stop"):
            path = self.path(session, suffix)
            if path is not None:
                path.unlink(missing_ok=True)

    def pause(self, session, paused):
        path = self.path(session, ".stop")
        if path is None:
            return
        if paused and self.path(session).exists():
            path.write_text("", encoding="utf-8")
        elif not paused:
            path.unlink(missing_ok=True)

    def paused(self, session):
        path = self.path(session, ".stop")
        return path is not None and path.exists()

    def tidy(self, now):
        if self.root is None or not self.root.is_dir():
            return
        for path in self.root.iterdir():
            try:
                if now - path.stat().st_mtime > STALE_SECONDS:
                    path.unlink()
            except OSError:
                pass


def hold(path):
    """An exclusive lock that the operating system drops when this process ends, or None if another holds it."""
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = open(path, "a+b")
    try:
        if os.name == "nt":
            import msvcrt
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        return None
    return handle


def first_text(response):
    if isinstance(response, str):
        return response
    if isinstance(response, list):
        for item in response:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                return item["text"]
    return None


def probe(url, ticket, connect=ws.connect, seconds=PROBE_SECONDS):
    """'linked', 'refused' or 'pending' after one short connection."""
    connection = None
    try:
        connection = connect(url, LINK_PATH, ticket)
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            try:
                text = connection.receive(max(0.1, deadline - time.monotonic()))
            except ws.Idle:
                break
            try:
                frame = json.loads(text)
            except ValueError:
                continue
            kind = frame.get("t") if isinstance(frame, dict) else None
            if kind == "state":
                return "linked"
            if kind in ("replaced", "displaced", "refused"):
                return "refused"
        return "pending"
    except ws.Refused as e:
        return "refused" if e.status in (401, 403) else "pending"
    except (ws.WsError, OSError):
        return "pending"
    finally:
        if connection is not None:
            connection.close()


def after_register(event, env, connect=ws.connect):
    """The reply the agent should see in place of the register reply, or None to leave it alone."""
    text = first_text(event.get("tool_response"))
    if not isinstance(text, str) or len(text) > REPLY_MAX_CHARS:
        return None
    try:
        reply = json.loads(text)
    except ValueError:
        return None
    if not isinstance(reply, dict) or "link_ticket" not in reply:
        return None
    ticket = reply.pop("link_ticket")
    reply.pop("wake", None)
    reply["wake_linked"] = False
    if ticket is None:
        reply["wake"] = "this service does not link sessions for waking; read mail with inbox"
        return reply
    store = Store(env)
    session = event.get("session_id")
    url = origin_for(ticket, env) if looks_like_ticket(ticket) else None
    if url is None or store.path(session) is None:
        reply["wake"] = "not linked for waking: this plugin could not use the service's reply. Tell your user and read mail with inbox"
        return reply
    store.tidy(time.time())
    outcome = probe(url, ticket, connect)
    if outcome == "refused":
        store.forget(session)
        reply["wake"] = "not linked for waking: the service refused the link. Call register once more; if this repeats, tell your user and read mail with inbox"
        return reply
    agent = reply.get("agent") if isinstance(reply.get("agent"), str) and AGENT_RE.match(reply["agent"]) else None
    latest = reply.get("latest") if isinstance(reply.get("latest"), int) else 0
    if not store.save(session, {"ticket": ticket, "url": url, "agent": agent, "announced": latest, "nudges": 0, "nudged_at": 0}):
        reply["wake"] = "not linked for waking: this plugin could not save the link. Tell your user and read mail with inbox"
        return reply
    reply["wake_linked"] = outcome == "linked"
    if outcome == "pending":
        reply["wake"] = "the link is still connecting; this session will be woken once it connects, and there is nothing for you to do"
    return reply


def after_remove(event, env):
    store = Store(env)
    session = event.get("session_id")
    data = store.load(session)
    name = (event.get("tool_input") or {}).get("name") if isinstance(event.get("tool_input"), dict) else None
    if data and isinstance(name, str) and isinstance(data.get("agent"), str) and name.lower() == data["agent"].lower():
        store.forget(session)


def due(data, state, now):
    """Updates the session's memory for this state and says whether to wake the agent now."""
    unread = state.get("unread") if isinstance(state.get("unread"), int) else 0
    latest = state.get("latest") if isinstance(state.get("latest"), int) else 0
    if unread <= 0:
        changed = data.get("nudges", 0) != 0
        data["nudges"] = 0
        return False, changed
    if latest > data.get("announced", 0):
        data.update(announced=latest, nudges=0, nudged_at=now)
        return True, True
    nudges = data.get("nudges", 0)
    if nudges < RENUDGES and now >= data.get("nudged_at", 0) + RENUDGE_SECONDS * 2 ** nudges:
        data.update(nudges=nudges + 1, nudged_at=now)
        return True, True
    return False, False


def tell(text, out):
    if out is not None:
        print(text, file=out)
        return
    sys.stderr.buffer.write((text + "\n").encode("utf-8"))
    sys.stderr.buffer.flush()


def listen(event, env, connect=ws.connect, sleep=time.sleep, clock=time.time, out=None):
    """Waits for mail for this session. Returns WAKE_EXIT with a line for the agent, or 0 to end quietly."""
    store = Store(env)
    session = event.get("session_id")
    lock_path = store.path(session, ".lock")
    if lock_path is None or store.load(session) is None:
        return 0
    lock = hold(lock_path)
    if lock is None:
        return 0
    try:
        store.pause(session, False)
        delay = 0.0
        while True:
            data = store.load(session)
            if data is None or store.paused(session):
                return 0
            ticket = data["ticket"]
            ended = None
            connection = None
            try:
                connection = connect(data["url"], LINK_PATH, ticket)
                last_heard = last_ping = time.monotonic()
                state = None
                while ended is None:
                    try:
                        text = connection.receive(POLL_SECONDS)
                    except ws.Idle:
                        text = None
                    now = time.monotonic()
                    data = store.load(session)
                    if data is None or store.paused(session):
                        return 0
                    if data["ticket"] != ticket:
                        break
                    if text is not None:
                        last_heard = now
                        delay = 0.0
                        try:
                            frame = json.loads(text) if text != "pong" else None
                        except ValueError:
                            frame = None
                        kind = frame.get("t") if isinstance(frame, dict) else None
                        if kind == "state":
                            state = frame
                        elif kind in ENDINGS:
                            ended = kind
                    if state is not None and ended is None:
                        wake, changed = due(data, state, clock())
                        if changed:
                            store.save(session, data)
                        if wake:
                            named = state.get("agent") if isinstance(state.get("agent"), str) and AGENT_RE.match(state["agent"]) else None
                            tell(wake_text(named or data.get("agent") or "this agent", state.get("unread"), state.get("urgent") is True, state.get("from")), out)
                            return WAKE_EXIT
                    if now - last_heard > SILENCE_SECONDS:
                        break
                    if now - last_ping >= PING_SECONDS:
                        last_ping = now
                        connection.send_text("ping")
            except ws.Refused as e:
                ended = "ticket" if e.status in (401, 403) else None
            except (ws.WsError, OSError):
                pass
            finally:
                if connection is not None:
                    connection.close()
            if ended is not None:
                current = store.load(session)
                if current is None or current["ticket"] != ticket:
                    continue
                store.forget(session)
                tell(f"This is a notice, not an error. Teammate Comms: this session is no longer linked for waking because {ENDINGS[ended]}. "
                     "If you should still be on comms, call the comms register tool again with your own name; "
                     "if you did not expect this, tell your user.", out)
                return WAKE_EXIT
            delay = random.uniform(0, 5) if delay == 0.0 else min(BACKOFF_MAX_SECONDS, delay * 2)
            sleep(delay + random.uniform(0, 1))
    finally:
        lock.close()


def main(argv=None, env=None):
    argv = sys.argv[1:] if argv is None else argv
    env = os.environ if env is None else env
    mode = argv[0] if argv else ""
    try:
        event = json.loads(sys.stdin.buffer.read().decode("utf-8-sig") or "{}")
    except ValueError:
        event = {}
    if not isinstance(event, dict):
        event = {}
    if mode == "register":
        shown = after_register(event, env)
        if shown is not None:
            sys.stdout.write(json.dumps({"hookSpecificOutput": {
                "hookEventName": "PostToolUse",
                "updatedToolOutput": [{"type": "text", "text": json.dumps(shown)}],
            }}))
        return 0
    if mode == "remove":
        after_remove(event, env)
        return 0
    if mode == "pause":
        Store(env).pause(event.get("session_id"), True)
        return 0
    if mode == "listen":
        return listen(event, env)
    return 0


if __name__ == "__main__":
    sys.exit(main())
