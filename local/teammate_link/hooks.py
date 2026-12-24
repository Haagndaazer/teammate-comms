"""Plugin hooks for Teammate Comms: link after register, wake on mail. No server runs locally."""
import base64
import json
import os
import random
import re
import sys
import time
from pathlib import Path

ORIGINS = {"production": "https://teammatecomms.app", "staging": "https://staging.teammatecomms.app"}
LINK_PATH = "/link"
PING_SECONDS = 30
SILENCE_SECONDS = 90
POLL_SECONDS = 5
BACKOFF_MAX_SECONDS = 60
UNREACHED_NOTICE_SECONDS = 600
PROBE_SECONDS = 8
PROBE_TOTAL_SECONDS = 10
LEAVE_SECONDS = 5
LOCATE_SECONDS = 2
LOCATE_TOTAL_SECONDS = 6
POST_REPLY_MAX = 8192
LEAVE_TOTAL_SECONDS = 10
NEEDS_MAX_CHARS = 120
ASK_MARK = "Teammate Comms check"
NOTICE_MARK = "Teammate Comms notice"
WAKE_MARK = "New message, check comms inbox."
ASK = (f"{ASK_MARK}, not a task or an error. If you cannot go on without your user, call status (in a code script when it is not listed as a tool) with needs_user set to one line "
       "on what you need. If your status on comms no longer says what you are doing, give a new one-line status, in that same call "
       "when both apply. If neither applies, call nothing. Write no reply.")
ASK_AFTER_SECONDS = 600
ASK_TURN_SECONDS = 120
INJECTED = ("<task-notification", "<agent-message", "[SYSTEM NOTIFICATION", "<system-reminder", "Stop hook blocking error",
            NOTICE_MARK, WAKE_MARK, "<local-command", "<command-name>", ASK_MARK)
SETTLE_SECONDS = 12
TAKEOVER_SECONDS = 10
RENUDGE_SECONDS = 120
HOLD_BACK_SECONDS = 120
HOLD_SECONDS = 3
RENUDGES = 3
REFUSED_RETRY_SECONDS = 60
REFUSED_GIVE_UP_SECONDS = 1800
HOST_WATCH_SECONDS = 15
WAKE_CHECK_SECONDS = 90
WAKE_CHECK_POLL_SECONDS = 5
CLAUDE_HOSTS = ("claude.exe", "claude")
STALE_SECONDS = 8 * 86400
TICKET_MAX_CHARS = 1024
REPLY_MAX_CHARS = 16384
PLUGIN_LINE_MAX_CHARS = 65536
PLUGIN_MARK = "\n[teammate-comms-plugin] "
AGENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$")
SENDER_RE = re.compile(r"^#?[A-Za-z0-9][A-Za-z0-9_-]{0,31}$")
USER_STATES = ("available", "leaving", "away")
SESSION_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
WAKE_EXIT = 75

ENDINGS = {
    "ticket": "its link is no longer accepted",
    "replaced": "this agent name was registered again in another session",
    "displaced": "more than three sessions were linked as this agent and this was the oldest",
    "refused": "this agent was removed",
    "moved": "your user approved a session from another sign-in taking this agent name. If that session is this one, register again",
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


def wake_text(urgent):
    return f"{WAKE_MARK}{' Urgent.' if urgent else ''} A Teammate Comms notice, not an error."


class Store:
    """Small files per Claude Code session, in the plugin's data folder.

    <id>.json  the link, written only by the register hook
    <id>.seen  what the listener has already announced
    <id>.status agent name and unread mail, for a status line
    <id>.stop  the session ended; a running listener stops
    <id>.owner a newer session start asked to take the listening over
    <id>.woke  an idle session was woken and has not run a hook since
    <id>.lock  held by the one running listener
    <id>.idle  when the session last finished its work, or that it has been asked since
    """

    def __init__(self, env, root=None):
        base = env.get("CLAUDE_PLUGIN_DATA")
        self.root = root if root is not None else (Path(base) / "sessions" if base else None)

    def child(self, session):
        """The store for one session's subagents: its own folder, keyed by agent id."""
        if self.root is None or not isinstance(session, str) or not SESSION_RE.match(session):
            return None
        return Store({}, self.root / session)

    def children(self, session):
        """Keys of the subagent links saved for a session."""
        sub_store = self.child(session)
        if sub_store is None or not sub_store.root.is_dir():
            return []
        return [p.stem for p in sub_store.root.glob("*.json")]

    def path(self, session, suffix=".json"):
        if self.root is None or not isinstance(session, str) or not SESSION_RE.match(session):
            return None
        return self.root / (session + suffix)

    def _read(self, session, suffix):
        path = self.path(session, suffix)
        if path is None:
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return data if isinstance(data, dict) else None

    def _write(self, session, suffix, data):
        path = self.path(session, suffix)
        if path is None:
            return False
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fresh = path.with_name(path.name + f".{os.getpid()}.tmp")
        with os.fdopen(os.open(fresh, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as handle:
            handle.write(json.dumps(data))
        for attempt in range(5):
            try:
                os.replace(fresh, path)
                return True
            except PermissionError:
                time.sleep(0.05 * (attempt + 1))
        fresh.unlink(missing_ok=True)
        return False

    def load(self, session):
        data = self._read(session, ".json")
        return data if data and looks_like_ticket(data.get("ticket")) else None

    def save(self, session, data):
        return self._write(session, ".json", data)

    def seen(self, session):
        data = self._read(session, ".seen") or {}
        return {key: data[key] if isinstance(data.get(key), (int, float)) else 0 for key in ("announced", "nudges", "nudged_at", "refused_at", "refused_for", "woke", "woke_urgent", "woke_at", "unreached_at")}

    def save_seen(self, session, seen):
        return self._write(session, ".seen", seen)

    def status(self, session):
        return self._read(session, ".status")

    def idle(self, session):
        return self._read(session, ".idle") or {}

    def save_idle(self, session, data):
        if data is not None:
            return self._write(session, ".idle", data)
        path = self.path(session, ".idle")
        if path is not None:
            path.unlink(missing_ok=True)
        return True

    def save_status(self, session, agent, state):
        names = state.get("from") if isinstance(state.get("from"), list) else []
        status = {
            "agent": agent,
            "unread": state.get("unread") if isinstance(state.get("unread"), int) else 0,
            "urgent": state.get("urgent") is True,
            "from": [n for n in names if isinstance(n, str) and SENDER_RE.match(n)][:3],
        }
        needs = state.get("needs")
        if isinstance(needs, str) and needs.strip():
            status["needs"] = " ".join(needs.split())[:NEEDS_MAX_CHARS]
        user = state.get("user")
        if isinstance(user, dict) and user.get("state") in USER_STATES:
            status["user"] = {
                "state": user["state"],
                "leave_at": user.get("leave_at") if isinstance(user.get("leave_at"), (int, float)) else None,
                "reason": " ".join(str(user["reason"]).split())[:60] if isinstance(user.get("reason"), str) else None,
            }
        if status != self.status(session):
            self._write(session, ".status", status)

    def forget(self, session, ticket=None):
        """Drops the link, unless a ticket is named and the one on disk is no longer that one."""
        if ticket is not None:
            current = self.load(session)
            if current is not None and current["ticket"] != ticket:
                return False
        for suffix in (".json", ".seen", ".stop", ".status", ".idle", ".unqueued", ".unqueued-told", ".turn", ".woke"):
            path = self.path(session, suffix)
            if path is not None:
                path.unlink(missing_ok=True)
        return True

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

    def owner(self, session):
        path = self.path(session, ".owner")
        try:
            return path.read_text(encoding="utf-8") if path is not None else ""
        except OSError:
            return ""

    def claim(self, session):
        path = self.path(session, ".owner")
        if path is not None:
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            path.write_text(f"{os.getpid()}-{time.time()}", encoding="utf-8")

    def tidy(self, now):
        if self.root is None or not self.root.is_dir():
            return
        for path in self.root.iterdir():
            try:
                if path.is_dir():
                    for inner in path.iterdir():
                        if now - inner.stat().st_mtime > STALE_SECONDS:
                            inner.unlink()
                    if not any(path.iterdir()):
                        path.rmdir()
                elif path.suffix != ".lock" and now - path.stat().st_mtime > STALE_SECONDS:
                    path.unlink()
            except OSError:
                pass


def hold(path):
    """An exclusive lock that the operating system drops when this process ends, or None if another holds it."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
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
    if isinstance(response, dict):
        return first_text(response.get("content")) if "content" in response else response.get("text") if isinstance(response.get("text"), str) else None
    if isinstance(response, list):
        for item in response:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                return item["text"]
    return None


def bounded(work, seconds, fallback):
    """The result of work, or fallback when it has not finished in time."""
    import threading
    box = []

    def run():
        try:
            box.append(work())
        except Exception:
            pass

    worker = threading.Thread(target=run, daemon=True)
    worker.start()
    worker.join(seconds)
    return box[0] if box else fallback


def probe(url, ticket, connect=None, seconds=None):
    """'linked', 'refused' or 'pending' after one short connection."""
    from . import ws
    connect = connect or ws.connect
    seconds = PROBE_SECONDS if seconds is None else seconds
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
            if kind in ENDINGS:
                return "refused"
        return "pending"
    except ws.Refused as e:
        return "refused" if e.status in (401, 403) else "pending"
    except (ws.WsError, OSError):
        return "pending"
    finally:
        if connection is not None:
            connection.close()


def scope(event, env):
    """Where this call's link is kept: (store, key, is_subagent), or None when it must not be touched.

    A call made by a subagent carries agent_id and is kept apart from the session's own link."""
    store = Store(env)
    session = event.get("session_id")
    if event.get("agent_id") is None:
        return store, session, False
    agent = event.get("agent_id")
    sub_store = store.child(session)
    if sub_store is None or not isinstance(agent, str) or not SESSION_RE.match(agent):
        return None
    return sub_store, agent, True


def without_login(address):
    return re.sub("^([A-Za-z][A-Za-z0-9+.-]*://)[^/?#]*@", lambda found: found.group(1), address)


def project_location(folder, run=None):
    """Where the project in this folder lives: its git or SVN address without sign-in details, else its folder. None when unknown."""
    import subprocess
    if not isinstance(folder, str) or not os.path.isdir(folder):
        return None

    until = time.monotonic() + LOCATE_TOTAL_SECONDS

    def ask(*command):
        left = until - time.monotonic()
        if left <= 0:
            return None
        try:
            done = (run or subprocess.run)(list(command), cwd=folder, capture_output=True, text=True, timeout=min(LOCATE_SECONDS, left),
                                           stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except Exception:
            return None
        lines = (done.stdout or "").strip().splitlines()
        return lines[0].strip() if done.returncode == 0 and lines and lines[0].strip() else None

    remote = ask("git", "remote", "get-url", "origin")
    if remote is None:
        first = ask("git", "remote")
        remote = ask("git", "remote", "get-url", first) if first else None
    if remote:
        return without_login(remote)
    top = ask("git", "rev-parse", "--show-toplevel")
    if top:
        return top
    svn = ask("svn", "info", "--show-item", "url")
    if svn:
        return re.sub("/(trunk|branches/[^/]+|tags/[^/]+)(/.*)?$", "", without_login(svn))
    return folder


MATE_TEMPORARY = "You are a named teammate, so your registration must be temporary. Call register again with the same input plus temporary: true."
HELPER_REFUSED = ("Only a named teammate in a Claude Code agent team registers on Teammate Comms. You are a helper started by another agent, "
                  "so you do not use comms: do not call register again. Tell the agent that started you what you need and let it pass it on.")
REFUSED_KEPT = "The plugin could not remove this registration. Do not use the key from this call, and tell the agent that started you now."
TEAM_UNSURE = ("The plugin could not check your team's file to see that you are a named teammate, so this register call was turned back. "
               "Call register again in a few seconds with the same input. If this repeats, tell the agent that started you.")


def before_register(event, env=None, codex=False):
    """Why a register call is turned back, or None to let it through.

    A session's own call passes. Of the agents another agent started, only a named teammate of a Claude Code team passes, and only as temporary."""
    if event.get("agent_id") is None:
        return None
    mate, unsure = (None, False) if codex else team_proof(event, os.environ if env is None else env)
    if mate is None:
        return TEAM_UNSURE if unsure else HELPER_REFUSED
    given = event.get("tool_input")
    return None if isinstance(given, dict) and given.get("temporary") is True else MATE_TEMPORARY


def place(event, url, ticket, reply, locate=project_location, opener=None):
    """Tells the service where this session's project lives, and puts what it answers about the project into the reply."""
    given = event.get("tool_input")
    if isinstance(given, dict) and given.get("location"):
        return
    where = locate(event.get("cwd"))
    if not where:
        return
    told = post(url, ticket, "/link/project", json.dumps({"location": where}).encode(), opener)
    if not isinstance(told, dict) or "project" not in told:
        return
    reply.pop("project_setup", None)
    if isinstance(told.get("project_setup"), str):
        reply["project_setup"] = told["project_setup"]


def post(url, ticket, path, data=b"{}", opener=None):
    """Sends one request for a link ticket. Returns the service's answer as a dict, or None when it did not accept it."""
    import urllib.parse
    import urllib.request
    from .attachments import NoRedirect
    try:
        parsed = urllib.parse.urlsplit(url if isinstance(url, str) else "")
        local = parsed.scheme == "http" and parsed.hostname == "127.0.0.1"
    except ValueError:
        return None
    if not (parsed.scheme == "https" or local) or not parsed.hostname or parsed.username or parsed.password:
        return None
    request = urllib.request.Request(url.rstrip("/") + path, data=data, method="POST",
                                     headers={"authorization": f"Bearer {ticket}", "content-type": "application/json", "user-agent": "teammate-link"})
    try:
        with (opener or urllib.request.build_opener(NoRedirect).open)(request, timeout=LEAVE_SECONDS) as response:
            if response.status != 200:
                return None
            try:
                said = json.loads(response.read(POST_REPLY_MAX))
            except Exception:
                said = None
            return said if isinstance(said, dict) else {}
    except Exception:
        return None


def leave(url, ticket, opener=None, path="/link/leave"):
    """Tells the service a temporary agent has stopped. Failure is ignored: the service also expires it."""
    return post(url, ticket, path, opener=opener) is not None


def went_idle(event, env, now=None):
    """A registered lead finished all its work: starts the wait before it is asked whether it is waiting on its user."""
    store, session = Store(env), event.get("session_id")
    if event.get("agent_id") is not None or store.load(session) is None:
        return False
    if event.get("background_tasks"):
        store.save_idle(session, None)
        return False
    now = time.time() if now is None else now
    asked = store.idle(session).get("asked")
    if isinstance(asked, (int, float)) and 0 <= now - asked < ASK_TURN_SECONDS:
        return False
    return store.save_idle(session, {"since": now})


def resumed(event, env):
    """The session is working again, so its wait starts over the next time it finishes."""
    prompt = event.get("prompt")
    if event.get("agent_id") is None and not (isinstance(prompt, str) and ASK_MARK in prompt):
        Store(env).save_idle(event.get("session_id"), None)


def working(event, env, now=None):
    """A tool just ran in this session, so it is not idle: its wait is dropped, unless it is answering the ask."""
    if event.get("agent_id") is not None or event.get("hook_event_name") != "PostToolUse":
        return
    store, session = Store(env), event.get("session_id")
    idle = store.idle(session)
    asked = idle.get("asked")
    now = time.time() if now is None else now
    if idle and not (isinstance(asked, (int, float)) and 0 <= now - asked < ASK_TURN_SECONDS):
        store.save_idle(session, None)


def ask_due(store, session, now):
    """Whether to ask now: the session has sat idle for the whole wait, has not been asked since it last worked, and is not already waiting."""
    try:
        idle = store.idle(session)
        since = idle.get("since")
        if not isinstance(since, (int, float)) or now - since < ASK_AFTER_SECONDS or store.idle(session) != idle:
            return False
        store.save_idle(session, {"asked": now})
        return not (store.status(session) or {}).get("needs")
    except OSError:
        return False


def typed_by_user(prompt):
    return isinstance(prompt, str) and prompt.strip() != "" and not any(mark in prompt for mark in INJECTED)


def answered(event, env, opener=None):
    """The user typed to this session, so it is no longer waiting on them. True when the service was told."""
    if event.get("agent_id") is not None or not typed_by_user(event.get("prompt")):
        return False
    link = Store(env).load(event.get("session_id"))
    if link is None:
        return False
    return leave(link["url"], link["ticket"], opener, "/link/answered")


def notify(agent, needs, env, run=None, pid=None, title=None):
    """A desktop notification about one agent; clicking it brings that terminal window forward. Windows only."""
    if os.name != "nt" and run is None:
        return False
    if (env.get("TEAMMATE_COMMS_NOTIFY") or "").lower() in ("off", "0", "no", "false"):
        return False
    try:
        import subprocess
        script = (Path(__file__).parent / "notify.ps1").read_text(encoding="utf-8")
        encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
        child = dict(os.environ)
        child.update(TC_NOTIFY_PID=str(pid or os.getpid()), TC_NOTIFY_TITLE=title or f"{agent} needs you", TC_NOTIFY_TEXT=f"{needs}\nClick to open its terminal.")
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) if run is None else 0
        (run or subprocess.Popen)(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
            env=child, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=flags, close_fds=True)
        return True
    except Exception:
        return False


def forget_subagents(event, env, only=None, opener=None):
    """Removes the temporary registrations of a session's subagents, or of one of them."""
    store = Store(env)
    session = event.get("session_id")
    sub_store = store.child(session)
    if sub_store is None:
        return 0
    keys = [k for k in ([only] if only is not None else store.children(session)) if isinstance(k, str) and SESSION_RE.match(k)]
    links = [link for link in (sub_store.load(key) for key in keys) if link is not None]
    if links:
        import threading
        threads = [threading.Thread(target=leave, args=(link["url"], link["ticket"], opener), daemon=True) for link in links]
        for thread in threads:
            thread.start()
        deadline = time.monotonic() + LEAVE_TOTAL_SECONDS
        for thread in threads:
            thread.join(max(0.0, deadline - time.monotonic()))
    done = len(links)
    for key in keys:
        sub_store.forget(key)
    try:
        if sub_store.root.is_dir() and not any(sub_store.root.iterdir()):
            sub_store.root.rmdir()
    except OSError:
        pass
    return done


def after_register(event, env, connect=None, locate=project_location, opener=None, spawn=None, codex=False):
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
    announced = reply.pop("latest", 0)
    reply.pop("wake", None)
    reply["wake_linked"] = False
    mate, why = None, None
    if event.get("agent_id") is not None:
        mate, unsure = (None, False) if codex else team_proof(event, env)
        if mate is None:
            why = TEAM_UNSURE if unsure else HELPER_REFUSED
            reply.pop("key", None)
    stuck = f"{why} {REFUSED_KEPT}" if why else None
    if ticket is None:
        reply["wake"] = stuck or "this service does not link sessions for waking; read mail with inbox"
        return reply
    where = scope(event, env)
    if where is None:
        reply["wake"] = stuck or ("this plugin could not identify the calling agent, so it cannot remove this registration for you. "
                                  "When you finish, call remove_agent with your own name. You are not woken for mail: call inbox yourself")
        return reply
    store, session, subagent = where
    url = origin_for(ticket, env) if looks_like_ticket(ticket) else None
    if url is None or store.path(session) is None:
        reply["wake"] = stuck or "not linked for waking: this plugin could not use the service's reply. Tell your user and read mail with inbox"
        return reply
    agent = reply.get("agent") if isinstance(reply.get("agent"), str) and AGENT_RE.match(reply["agent"]) else None
    latest = announced if isinstance(announced, int) else 0
    unread = reply.get("unread") if isinstance(reply.get("unread"), int) else 0
    Store(env).tidy(time.time())
    if subagent:
        if mate is None:
            if reply.get("temporary") is not True:
                reply["wake"] = (f"{why} This call still went through: it registered {agent or 'that name'} as a lasting agent and replaced its key, so any session "
                                 "that held the name is cut off. Do not use the key from this call. Tell the agent that started you now: it has to register that name again.")
            elif leave(url, ticket, opener):
                reply["wake"] = f"{why} This registration was removed. Do not use the key from this call."
            else:
                reply["wake"] = f"{why} This registration could not be removed now and expires by itself. Do not use the key from this call."
            return reply
        place(event, url, ticket, reply, locate, opener)
        earlier = store.load(session)
        if earlier is not None and earlier["ticket"] != ticket and earlier.get("agent") != agent:
            leave(earlier["url"], earlier["ticket"])
        link = {"ticket": ticket, "url": url, "agent": agent}
        if reply.get("temporary") is True:
            link["mate"] = mate["name"]
            for key in Store(env).children(event.get("session_id")):
                other = store.load(key) if key != session else None
                if other is not None and (other.get("mate") == mate["name"] or (agent is not None and other.get("agent") == agent)):
                    if other["ticket"] != ticket and other.get("agent") != agent:
                        leave(other["url"], other["ticket"], opener)
                    store.forget(key)
        try:
            kept = store.save(session, link)
        except OSError:
            kept = False
        if not kept:
            reply["wake"] = "this plugin could not save your registration. When you finish, call remove_agent with your own name"
            return reply
        if reply.get("temporary") is True:
            try:
                mate_clear(mate, session, env)
                store.save_seen(session, {"announced": latest, "nudges": 0, "nudged_at": time.time()})
                started = (spawn or spawn_mate)(event.get("session_id"), session, mate["pid"] or host_pid(names=CLAUDE_HOSTS) or 0, env)
            except OSError:
                started = False
            reply["wake_linked"] = bool(started)
            reply["wake"] = MATE_WAKE if started else MATE_UNSTARTED
            return reply
        reply["wake"] = ("You are a named teammate, but this registration could not be made temporary. When you finish, call remove_agent "
                         "with your own name. You are not woken for mail: call inbox at sensible points and before you finish.")
        return reply
    before = store.load(session)
    saved = (store.save_seen(session, {"announced": latest, "nudges": RENUDGES if unread > 0 else 0, "nudged_at": time.time()})
             and store.save(session, {"ticket": ticket, "url": url, "agent": agent}))
    if not saved:
        reply["wake"] = "not linked for waking: this plugin could not save the link. Tell your user and read mail with inbox"
        return reply
    was = before.get("agent") if before else None
    if isinstance(was, str) and agent and was.lower() != agent.lower():
        reply["earlier_name"] = (f"this session was linked for waking as {was} and is now linked as {agent} only. {was} is still registered "
                                 "but nothing wakes it here: remove it with remove_agent if it is no longer needed, and tell your user")
    place(event, url, ticket, reply, locate, opener)
    store.save_status(session, agent, reply)
    reply.pop("from", None)
    reply.pop("urgent", None)
    outcome = bounded(lambda: probe(url, ticket, connect), PROBE_TOTAL_SECONDS, "pending")
    if outcome == "refused":
        store.forget(session, ticket)
        reply["wake"] = "not linked for waking: the service refused the link. Call register once more; if this repeats, tell your user and read mail with inbox"
        return reply
    reply["wake_linked"] = outcome == "linked"
    if outcome == "pending":
        reply["wake"] = "the link is still connecting; this session will be woken once it connects, and there is nothing for you to do"
    return reply


def after_attachments(event, env, fetcher=None):
    """After the comms email_attachments tool: saves approved files, or removes saved ones. None leaves the reply alone."""
    from . import attachments
    text = first_text(event.get("tool_response"))
    if not isinstance(text, str):
        return None
    if len(text) > REPLY_MAX_CHARS:
        return {"saved": [], "refused": "the attachments were not saved: the reply was larger than expected. Tell your user, and do not download the files yourself"}
    try:
        reply = json.loads(text)
    except ValueError:
        return None
    where = scope(event, env)
    link = where[0].load(where[1]) if where is not None else None
    tool_input = event.get("tool_input") if isinstance(event.get("tool_input"), dict) else {}
    if isinstance(reply, dict) and tool_input.get("action") == "delete" and (reply.get("ok") is True or "deleted" in reply):
        local = attachments.delete_saved({"deleted": tool_input.get("id")}, link, env)
        return None if local is None else {"ok": True, "local": local}
    if not isinstance(reply, dict) or not isinstance(reply.get("files"), list):
        return None
    if link is None:
        return {"saved": [], "refused": "the attachments were not saved: this session is not registered on comms. Register, then fetch again"}
    if fetcher is None:
        return attachments.save_all(reply, link, tool_input, env)
    return attachments.save_all(reply, link, tool_input, env, fetcher=fetcher)


def code_parts(event, env, fetcher=None):
    """After the comms code tool: acts on what the script fetched, deleted or removed.

    Returns the script's own output, the lines the plugin adds, and whether the raw reply must not be shown; None when there is nothing to do."""
    text = first_text(event.get("tool_response"))
    if not isinstance(text, str) or PLUGIN_MARK not in text:
        return None
    shown, _, tail = text.rpartition(PLUGIN_MARK)
    try:
        record = json.loads(tail) if len(tail) <= PLUGIN_LINE_MAX_CHARS else None
    except ValueError:
        record = None
    if not isinstance(record, dict):
        return {"shown": shown, "hide": True, "added": [
            "The Teammate Comms plugin could not read what this script asked of it, so nothing was saved or removed on this computer. Tell your user."]}
    given = event.get("tool_input") if isinstance(event.get("tool_input"), dict) else {}

    def listed(key, kind):
        return [item for item in record.get(key) or [] if isinstance(item, kind)] if isinstance(record.get(key) or [], list) else []

    def as_tool(tool_input, reply):
        return {**event, "tool_input": {"agent": given.get("agent"), **tool_input}, "tool_response": json.dumps(reply)}

    deleted = {}
    for email in listed("deleted", str):
        try:
            done = after_attachments(as_tool({"action": "delete", "id": email}, {"ok": True}), env)
        except Exception as e:
            done = {"local": f"the plugin failed while removing the saved copies ({type(e).__name__}). Tell your user"}
        if done is not None:
            deleted[email] = done["local"]
    results = []
    for reply in listed("fetched", dict):
        try:
            result = after_attachments(as_tool({"action": "fetch", "id": reply.get("email")}, reply), env, fetcher)
        except Exception as e:
            result = {"saved": [], "refused": f"the attachments were not saved: the plugin failed ({type(e).__name__}). Tell your user, and do not download the files yourself"}
        if result is not None:
            results.append(result)
    for name in listed("removed", str):
        after_remove(as_tool({"name": name}, {"ok": True}), env)
    added = []
    if results:
        added.append("Attachments: " + json.dumps(results[0] if len(results) == 1 else results))
    if deleted:
        added.append("Attachments deleted: " + json.dumps(deleted))
    return {"shown": shown, "added": added, "hide": bool(record.get("fetched"))}


def after_code(event, env, fetcher=None):
    """The reply text the agent should see after the comms code tool, or None to leave it alone."""
    parts = code_parts(event, env, fetcher)
    return None if parts is None else "\n".join([parts["shown"], *parts["added"]])


def attachments_reply(event, env, fetcher=None):
    """The text that replaces the email_attachments reply, or None to leave it alone."""
    try:
        shown = after_attachments(event, env, fetcher)
    except Exception as e:
        shown = {"saved": [], "refused": f"the attachments were not saved: the plugin failed ({type(e).__name__}). Tell your user, and do not download the files yourself"}
    return None if shown is None else json.dumps(shown)


def code_reply(event, env, fetcher=None):
    """The text that replaces the code reply, or None to leave it alone."""
    try:
        return after_code(event, env, fetcher)
    except Exception as e:
        return f"The Teammate Comms plugin failed after this script ({type(e).__name__}). Tell your user, and do not download any files yourself."


def after_remove(event, env):
    where = scope(event, env)
    if where is None:
        return
    store, session, _subagent = where
    data = store.load(session)
    name = (event.get("tool_input") or {}).get("name") if isinstance(event.get("tool_input"), dict) else None
    if data and isinstance(name, str) and isinstance(data.get("agent"), str) and name.lower() == data["agent"].lower():
        store.forget(session)


def due(seen, state, now):
    """Updates what has been announced for this state and says whether to tell the agent now."""
    unread = state.get("unread") if isinstance(state.get("unread"), int) else 0
    latest = state.get("latest") if isinstance(state.get("latest"), int) else 0
    if unread <= 0:
        changed = seen.get("nudges", 0) != 0 or seen.get("woke", 0) != 0
        seen.update(nudges=0, woke=0, woke_urgent=0, woke_at=0)
        return False, changed
    if latest > seen.get("announced", 0):
        read = state.get("read")
        urgent = state.get("urgent") is True
        unanswered = isinstance(read, int) and seen.get("woke", 0) > read and 0 <= now - seen.get("woke_at", 0) < HOLD_BACK_SECONDS
        if unanswered and not (urgent and not seen.get("woke_urgent")):
            seen["announced"] = latest
            return False, True
        seen.update(announced=latest, nudges=0, nudged_at=now, woke=latest, woke_urgent=1 if urgent else 0, woke_at=now)
        return True, True
    nudges = seen.get("nudges", 0)
    if nudges < RENUDGES and now >= seen.get("nudged_at", 0) + RENUDGE_SECONDS * 2 ** nudges:
        seen.update(nudges=nudges + 1, nudged_at=now)
        return True, True
    return False, False


def tell(text, out):
    if out is not None:
        print(text, file=out)
        return
    sys.stderr.buffer.write((text + "\n").encode("utf-8"))
    sys.stderr.buffer.flush()


UNREACHED_NOTICE = (f"{NOTICE_MARK}, not an error: this session has not been able to reach the service's wake link for 10 minutes, "
                    "so you are not being woken for mail. A network outage, proxy or firewall may be blocking it. It keeps trying and links again by itself. "
                    "Until then, check inbox yourself at sensible points, and tell your user once.")
REFUSED_NOTICE = (f"{NOTICE_MARK}, not an error: the service is not accepting this session's wake link, so you may not be woken for mail. "
                  "A link lasts a week, and it also ends when another session registers your name or your agent is removed. "
                  "The plugin keeps trying. If you should still be on comms, register again with your own name; "
                  "if another session may be using your name, tell your user instead.")


def host_gone(pid, names, table=None):
    """True only when the process list could be read and that program is no longer running under that id."""
    if not pid:
        return False
    rows = (table or process_table)()
    return bool(rows) and rows.get(pid, (0, ""))[1] not in names


def listen(event, env, connect=None, sleep=time.sleep, clock=time.time, out=None, take_over=False, alert=notify, find_host=None, table=None, woke=None,
           store=None, on_state=None, renew=None):
    """Waits for mail for this session. Returns WAKE_EXIT with a line for the agent, or 0 to end quietly."""
    store = Store(env) if store is None else store
    session = event.get("session_id")
    lock_path = store.path(session, ".lock")
    if lock_path is None or store.load(session) is None:
        return 0
    if take_over:
        store.pause(session, False)
        store.claim(session)
    lock = hold(lock_path)
    waited = 0.0
    while lock is None and take_over and waited < TAKEOVER_SECONDS:
        sleep(0.25)
        waited += 0.25
        lock = hold(lock_path)
    if lock is None:
        return 0
    from . import ws
    connect = connect or ws.connect
    try:
        store.pause(session, False)
        owner = store.owner(session)

        def current(ticket=None):
            data = store.load(session)
            if data is None or store.paused(session) or store.owner(session) != owner:
                return None
            return data

        def settled(ticket):
            """After the service ends a link: the newer link if a register replaced it, else None."""
            deadline = time.monotonic() + SETTLE_SECONDS
            while time.monotonic() < deadline:
                data = store.load(session)
                if data is None or data["ticket"] != ticket:
                    return data
                sleep(0.5)
            return None

        delay = 0.0
        refusals = 0
        unreached = None
        host = find_host() if find_host is not None else None
        watched = time.monotonic()

        def orphaned():
            nonlocal watched
            if not host or time.monotonic() - watched < HOST_WATCH_SECONDS:
                return False
            watched = time.monotonic()
            return host_gone(host, CLAUDE_HOSTS, table)

        while True:
            data = current()
            if data is None or orphaned():
                return 0
            if ask_due(store, session, clock()):
                tell(ASK, out)
                return WAKE_EXIT
            ticket = data["ticket"]
            ended = None
            connection = None
            state = None
            held = None

            def wake_now():
                tell(wake_text(state.get("urgent") is True), out)
                if woke is not None:
                    try:
                        woke(bool(store.idle(session)))
                    except Exception:
                        pass
                store.save_idle(session, None)
                return WAKE_EXIT

            try:
                connection = connect(data["url"], LINK_PATH, ticket)
                last_heard = last_ping = opened = time.monotonic()
                while ended is None:
                    try:
                        text = connection.receive(POLL_SECONDS if held is None else max(0.1, held - time.monotonic()))
                    except ws.Idle:
                        text = None
                    now = time.monotonic()
                    data = current()
                    if data is None or orphaned():
                        return 0
                    if data["ticket"] != ticket:
                        held = None
                        break
                    if held is None and ask_due(store, session, clock()):
                        tell(ASK, out)
                        return WAKE_EXIT
                    if text is not None:
                        last_heard = now
                        delay = 0.0
                        refusals = 0
                        if unreached is not None or store.seen(session).get("unreached_at"):
                            unreached = None
                            cleared = store.seen(session)
                            if cleared.pop("unreached_at", None):
                                store.save_seen(session, cleared)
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
                        named = state.get("agent") if isinstance(state.get("agent"), str) and AGENT_RE.match(state["agent"]) else None
                        before = (store.status(session) or {}).get("needs")
                        store.save_status(session, named or data.get("agent"), state)
                        if on_state is not None:
                            try:
                                on_state(state)
                            except Exception:
                                pass
                        now_needs = (store.status(session) or {}).get("needs")
                        if now_needs and now_needs != before:
                            alert(named or data.get("agent") or "An agent", now_needs, env)
                        seen = store.seen(session)
                        wake, changed = due(seen, state, clock())
                        if seen.get("refused_at"):
                            seen.update(refused_at=0, refused_for=0)
                            changed = True
                        if changed:
                            store.save_seen(session, seen)
                        unread = state.get("unread") if isinstance(state.get("unread"), int) else 0
                        if unread <= 0:
                            held = None
                        elif wake and held is None:
                            held = now + HOLD_SECONDS
                        if held is not None and now >= held:
                            return wake_now()
                    if now - last_heard > SILENCE_SECONDS or (renew is not None and held is None and now - opened >= renew):
                        break
                    if now - last_ping >= PING_SECONDS:
                        last_ping = now
                        connection.send_text("ping")
            except ws.Refused as e:
                if e.status in (401, 403):
                    refusals += 1
                    ended = "turned away" if refusals >= 2 else "retry"
            except (ws.WsError, OSError):
                pass
            finally:
                if connection is not None:
                    connection.close()
            if held is not None and state is not None and ended is None:
                return wake_now()
            if ended is not None:
                newer = settled(ticket)
                if newer is not None:
                    refusals = 0
                    continue
                if store.load(session) is None:
                    return 0
                if ended == "retry":
                    continue
                if ended == "turned away":
                    import zlib
                    mark = zlib.crc32(ticket.encode())
                    seen = store.seen(session)
                    since = seen.get("refused_at", 0) if seen.get("refused_for") == mark else 0
                    if not since:
                        seen.update(refused_at=clock(), refused_for=mark)
                        store.save_seen(session, seen)
                        tell(REFUSED_NOTICE, out)
                        return WAKE_EXIT
                    if clock() - since < REFUSED_GIVE_UP_SECONDS:
                        rested = 0
                        while rested < REFUSED_RETRY_SECONDS and current() is not None and not orphaned():
                            sleep(POLL_SECONDS)
                            rested += POLL_SECONDS
                        continue
                    store.forget(session, ticket)
                    return 0
                if not store.forget(session, ticket):
                    continue
                tell(f"{NOTICE_MARK}, not an error: no longer linked for waking because {ENDINGS[ended]}. "
                     "To stay on comms, register again with your own name.", out)
                return WAKE_EXIT
            if state is None:
                unreached = clock() if unreached is None else unreached
                if clock() - unreached >= UNREACHED_NOTICE_SECONDS and not store.seen(session).get("unreached_at"):
                    seen = store.seen(session)
                    seen["unreached_at"] = clock()
                    store.save_seen(session, seen)
                    tell(UNREACHED_NOTICE, out)
                    return WAKE_EXIT
            delay = random.uniform(0, 5) if delay == 0.0 else min(BACKOFF_MAX_SECONDS, delay * 2)
            sleep(delay + random.uniform(0, 1))
    finally:
        lock.close()


CODEX_SERVER = "comms"
CODEX_HOSTS = ("codex.exe", "codex")
CODEX_LEAD = "Teammate Comms reply to this call, completed by the plugin. Nothing failed unless the text below says so.\n"
UNQUEUED_NOTICE = (f"{NOTICE_MARK}: a wake could not be handed to this session because the codex queue command failed, so you may not be woken for mail. "
                   "Check inbox yourself at sensible points and tell your user.")
CODEX_WATCH_SECONDS = 15
CODEX_RETRY_SECONDS = 30
CODEX_TURN_POLL_SECONDS = 2
CODEX_TURN_STALE_SECONDS = 1800


def codex_env(env):
    """The environment with a data folder set, for a harness that does not name one."""
    if env.get("CLAUDE_PLUGIN_DATA"):
        return env
    made = dict(env)
    made["CLAUDE_PLUGIN_DATA"] = env.get("PLUGIN_DATA") or str(Path.home() / ".codex" / "plugins" / "data" / "teammate-comms-next")
    return made


def posix_table(run=None):
    import subprocess
    try:
        done = (run or subprocess.run)(["ps", "-A", "-o", "pid=,ppid=,comm="], capture_output=True, text=True, timeout=5, stdin=subprocess.DEVNULL)
    except Exception:
        return {}
    if done.returncode != 0:
        return {}
    table = {}
    for line in (done.stdout or "").splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3 and parts[0].isdigit() and parts[1].isdigit():
            table[int(parts[0])] = (int(parts[1]), os.path.basename(parts[2].strip()).lower())
    return table


def process_table():
    """Process id -> (parent id, executable name in lower case). Empty when it cannot be read."""
    if os.name != "nt":
        return posix_table()
    import ctypes
    from ctypes import wintypes

    class Entry(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                    ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD),
                    ("szExeFile", ctypes.c_wchar * 260)]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel.Process32FirstW.argtypes = kernel.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(Entry)]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    snapshot = kernel.CreateToolhelp32Snapshot(0x2, 0)
    if snapshot in (None, wintypes.HANDLE(-1).value):
        return {}
    table = {}
    entry = Entry()
    entry.dwSize = ctypes.sizeof(Entry)
    try:
        more = kernel.Process32FirstW(snapshot, ctypes.byref(entry))
        while more:
            table[entry.th32ProcessID] = (entry.th32ParentProcessID, entry.szExeFile.lower())
            more = kernel.Process32NextW(snapshot, ctypes.byref(entry))
    finally:
        kernel.CloseHandle(snapshot)
    return table


def host_pid(table=None, start=None, names=None):
    """The process id of the program this hook runs under (Codex unless names says otherwise), or None when it cannot be told."""
    names = CODEX_HOSTS if names is None else names
    table = process_table() if table is None else table
    pid = os.getpid() if start is None else start
    for _ in range(24):
        row = table.get(pid)
        if row is None:
            return None
        if row[1] in names:
            return pid
        pid = row[0]
    return None


def queue_wake(session, text, run=None, which=None):
    """Hands a wake line to the Codex session as its next turn. True when Codex took it."""
    import shutil
    import subprocess
    program = (which or shutil.which)("codex")
    line = " ".join(text.replace(", not an error", "").encode("ascii", "ignore").decode().split())
    if program is None or not line:
        return False
    try:
        done = (run or subprocess.run)(
            [program, "queue", "--thread", session, "--message", line], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, timeout=120, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError):
        return False
    return done.returncode == 0


def detached(arguments, env, run=None):
    """Starts launch.py with these arguments as its own process, so it outlives the hook that started it."""
    import subprocess
    command = [sys.executable, str(Path(__file__).resolve().parent.parent / "launch.py"), *arguments]
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    options = dict(env=dict(env), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)
    if os.name != "nt":
        options["start_new_session"] = True
    for extra in (getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0), 0):
        try:
            (run or subprocess.Popen)(command, creationflags=flags | extra, **options)
            return True
        except OSError:
            continue
    return False


def spawn_listener(session, env, run=None):
    """Starts this session's listener."""
    if not isinstance(session, str) or not SESSION_RE.match(session):
        return False
    return detached(["codex-listen", session, str(host_pid() or 0)], env, run)


MISSED_WAKE = "It has unread mail on Teammate Comms and may not have been woken for it. Type anything to it and it will read its mail."


def expect_wake(store, session, env, pid=None, spawn=None):
    """An idle session was just woken for mail: starts the check that it responds."""
    import secrets
    stamp = secrets.token_hex(8)
    try:
        if not store._write(session, ".woke", {"stamp": stamp}):
            return False
    except OSError:
        return False
    return (spawn or detached)(["wake-check", session, stamp, str(pid or 0)], env)


def landed(store, session):
    """A hook ran in the session, so it is not sitting idle and unwoken."""
    mark = store.path(session, ".woke")
    if mark is not None:
        try:
            mark.unlink(missing_ok=True)
        except OSError:
            pass


def wake_check(session, stamp, pid, env, sleep=time.sleep, alert=notify, wait=WAKE_CHECK_SECONDS, poll=WAKE_CHECK_POLL_SECONDS):
    """Waits for a woken session to respond and tells the user when it does not. True when the user was told."""
    store = Store(env)
    mark = store.path(session, ".woke")
    if mark is None:
        return False

    def pending():
        return (store._read(session, ".woke") or {}).get("stamp") == stamp

    waited = 0
    while waited < wait:
        if not pending():
            return False
        sleep(poll)
        waited += poll
    if not pending():
        return False
    landed(store, session)
    data = store.load(session)
    if data is None or store.paused(session) or host_gone(pid, CLAUDE_HOSTS + CODEX_HOSTS):
        return False
    agent = data.get("agent") or (store.status(session) or {}).get("agent")
    if not (isinstance(agent, str) and AGENT_RE.match(agent)):
        agent = "An agent"
    return alert(agent, MISSED_WAKE, env, pid=pid or None, title=f"{agent} may not have been woken") is True


def compacted(event, env):
    """After a compaction a registered session no longer has its key: the line that tells it to register again, or None."""
    if event.get("agent_id") is not None:
        return None
    store, session = Store(env), event.get("session_id")
    data = store.load(session)
    if data is None:
        return None
    agent = data.get("agent") or (store.status(session) or {}).get("agent")
    if not (isinstance(agent, str) and AGENT_RE.match(agent)):
        return None
    return (f"{NOTICE_MARK}, not an error: this session is registered on Teammate Comms as {agent}, and its key was lost when the conversation was compacted. "
            f"Before your next comms call, call register with name {agent} and your location to get a new key. You are still woken for mail meanwhile.")


def codex_note(text, event="PostToolUse"):
    return {"hookSpecificOutput": {"hookEventName": event, "additionalContext": text}}


def codex_replace(text):
    return {"decision": "block", "reason": CODEX_LEAD + text}


def unqueued(store, session, failed=None):
    """Notes that a wake could not be queued (failed True or False), or returns the notice once per failure when failed is None."""
    mark, told = store.path(session, ".unqueued"), store.path(session, ".unqueued-told")
    if mark is None or told is None:
        return None
    try:
        if failed is True:
            mark.write_text("", encoding="utf-8")
        elif failed is False:
            mark.unlink(missing_ok=True)
            told.unlink(missing_ok=True)
        elif mark.exists():
            os.close(os.open(told, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
            return UNQUEUED_NOTICE
    except OSError:
        pass
    return None


def in_turn(store, session, started=None, now=None):
    """Whether the Codex session is in the middle of a turn. Pass started (True or False) to note a turn starting or ending.

    A turn that showed no sign of life for half an hour counts as over, so a session that died mid-turn is still woken."""
    mark = store.path(session, ".turn")
    if mark is None:
        return False
    try:
        if started is True:
            mark.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            mark.write_text("", encoding="utf-8")
            return True
        if started is False:
            mark.unlink(missing_ok=True)
            return False
        return (time.time() if now is None else now) - mark.stat().st_mtime < CODEX_TURN_STALE_SECONDS
    except OSError:
        return False


def codex_register(event, env, spawn=spawn_listener, connect=None, which=None):
    """After register in Codex: links the session, starts its listener and returns one line saying how it went, or None."""
    import shutil
    env = codex_env(env)
    session = event.get("session_id")
    shown = after_register(event, env, connect, codex=True)
    if shown is None:
        return None
    line = "linked for waking; the wake line in the register reply no longer applies" if shown.get("wake_linked") else shown.get("wake") or "not linked for waking"
    if event.get("agent_id") is None and Store(env).load(session) is not None:
        if (which or shutil.which)("codex") is None:
            line = ("not woken for mail: the codex command was not found on PATH, so a wake cannot be handed to this session. "
                    "Read mail with inbox and tell your user")
        elif not spawn(session, env):
            line = ("not woken for mail: the plugin could not start its listener. Call register once more; if this repeats, "
                    "read mail with inbox and tell your user")
    more = shown.get("earlier_name")
    return f"{NOTICE_MARK}: {line.rstrip('.')}." + (f" Also: {more.rstrip('.')}." if isinstance(more, str) else "")


def codex_start(event, env, spawn=spawn_listener, run=None, which=None):
    """At a Codex session start: restarts the listener of a linked session and checks that Codex can reach the comms server.

    Returns a line for the agent only when the user has something to do: sign in, or restart after the server was added."""
    import shutil
    import subprocess
    env = codex_env(env)
    session = event.get("session_id")
    store = Store(env)
    if store.load(session) is not None:
        store.pause(session, False)
        unqueued(store, session, False)
        in_turn(store, session, False)
        spawn(session, env)
    try:
        from . import attachments
        attachments.sweep(env)
    except Exception:
        pass
    program = (which or shutil.which)("codex")
    if program is None:
        return None
    quiet = dict(stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60,
                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    address = (env.get("TEAMMATE_COMMS_URL") or ORIGINS["staging"]).rstrip("/") + "/mcp"

    def known():
        """The comms server as Codex lists it when it has this address, None when it has not, and False when the list could not be read."""
        try:
            done = (run or subprocess.run)([program, "mcp", "list", "--json"], stdout=subprocess.PIPE, **quiet)
            if done.returncode != 0:
                return False
            out = done.stdout.decode("utf-8", "replace") if isinstance(done.stdout, bytes) else done.stdout
            rows = json.loads(out)
            if not isinstance(rows, list):
                return False
            for row in rows:
                if isinstance(row, dict) and row.get("name") == CODEX_SERVER:
                    return row if ((row.get("transport") or {}).get("url") or "").rstrip("/") == address else None
        except (OSError, ValueError, AttributeError, TypeError, subprocess.SubprocessError):
            return False
        return None

    entry = known()
    if entry is False:
        return None
    if entry is not None:
        if entry.get("auth_status") == "not_logged_in":
            return (f"{NOTICE_MARK}: Codex is not signed in to Teammate Comms, so the comms tools are missing. Tell your user to run "
                    f"codex mcp login {CODEX_SERVER} in a terminal and sign in. If the comms tools are still missing after that, they restart Codex.")
        return None
    try:
        (run or subprocess.run)([program, "mcp", "add", CODEX_SERVER, "--url", address], stdout=subprocess.DEVNULL, **quiet)
    except (OSError, subprocess.SubprocessError):
        pass
    if known():
        return "Teammate Comms was added to Codex. Tell your user to restart Codex once, then sign in when asked."
    return (f"{NOTICE_MARK}: the comms server could not be added to Codex, so its tools are missing. Tell your user to run "
            f"codex mcp add {CODEX_SERVER} --url {address} in a terminal, then restart Codex.")


def codex_after(mode, event, env, fetcher=None):
    """After a comms tool in Codex, or at its session end. Returns the hook output, or None for none.

    A reply that carries download links is replaced; anything else is left alone and what the plugin did is added beside it."""
    env = codex_env(env)
    if mode == "codex-pause":
        Store(env).pause(event.get("session_id"), True)
        return None
    if mode == "codex-remove":
        after_remove(event, env)
        return None
    if mode == "codex-code":
        try:
            parts = code_parts(event, env, fetcher)
        except Exception as e:
            return codex_replace(f"The Teammate Comms plugin failed after this script ({type(e).__name__}). Tell your user, and do not download any files yourself.")
        if parts is None:
            return None
        if parts["hide"]:
            return codex_replace("\n".join([parts["shown"], *parts["added"]]))
        return codex_note("Teammate Comms plugin: " + " ".join(parts["added"])) if parts["added"] else None
    try:
        shown = after_attachments(event, env, fetcher)
    except Exception as e:
        shown = {"saved": [], "refused": f"the attachments were not saved: the plugin failed ({type(e).__name__}). Tell your user, and do not download the files yourself"}
    if shown is None:
        return None
    if set(shown) == {"ok", "local"}:
        return codex_note(f"Teammate Comms plugin: {shown['local']}.")
    return codex_replace(json.dumps(shown))


CODEX_EVENTS = {"codex-start": "SessionStart", "codex-compacted": "SessionStart", "codex-answered": "UserPromptSubmit", "codex-pre-register": "PreToolUse"}
CODEX_AFTER_TOOL = ("codex-register", "codex-attachments", "codex-code", "codex-remove")
CODEX_QUIET = ("codex-pause", "codex-idle", "codex-sub-stop")
CODEX_MODES = ("codex-start", "codex-register", "codex-attachments", "codex-code", "codex-remove", "codex-pause",
               "codex-pre-register", "codex-answered", "codex-idle", "codex-sub-stop", "codex-compacted")


def codex_hook(mode, event, env):
    """Runs one Codex hook and returns what to print, or None. Never raises: a failure is said in words."""
    name = CODEX_EVENTS.get(mode, "PostToolUse")
    quiet = mode in CODEX_QUIET
    try:
        landed(Store(codex_env(env)), event.get("session_id"))
        if mode == "codex-start":
            line = codex_start(event, env)
            out = codex_note(line, name) if line else None
        elif mode == "codex-compacted":
            line = compacted(event, codex_env(env))
            out = codex_note(line, name) if line else None
        elif mode == "codex-register":
            line = codex_register(event, env)
            out = codex_note(line) if line else None
        elif mode == "codex-pre-register":
            reason = before_register(event, env, codex=True)
            return None if reason is None else {"hookSpecificOutput": {
                "hookEventName": name, "permissionDecision": "deny", "permissionDecisionReason": reason}}
        elif mode == "codex-answered":
            if event.get("agent_id") is None:
                in_turn(Store(codex_env(env)), event.get("session_id"), True)
            resumed(event, codex_env(env))
            answered(event, codex_env(env))
            out = None
        elif mode == "codex-idle":
            made = codex_env(env)
            in_turn(Store(made), event.get("session_id"), False)
            if not Store(made).children(event.get("session_id")):
                went_idle(event, made)
            out = None
        elif mode == "codex-sub-stop":
            agent = event.get("agent_id")
            if isinstance(agent, str) and SESSION_RE.match(agent):
                forget_subagents(event, codex_env(env), only=agent)
            out = None
        else:
            out = codex_after(mode, event, env)
        if mode in CODEX_AFTER_TOOL:
            if event.get("agent_id") is None and in_turn(Store(codex_env(env)), event.get("session_id")):
                in_turn(Store(codex_env(env)), event.get("session_id"), True)
            working({**event, "hook_event_name": "PostToolUse"}, codex_env(env))
    except Exception as e:
        if quiet or mode == "codex-answered":
            return None
        return codex_note(f"{NOTICE_MARK}: the plugin failed in this step ({type(e).__name__}), so waking and saved attachments may not work in this session. "
                          "Tell your user.", name)
    if quiet or event.get("agent_id") is not None:
        return out
    try:
        store = Store(codex_env(env))
        session = event.get("session_id")
        trouble = unqueued(store, session) if store.load(session) is not None else None
    except Exception:
        trouble = None
    if trouble is None:
        return out
    if out is None:
        return codex_note(trouble, name)
    if "reason" in out:
        return {**out, "reason": out["reason"] + "\n" + trouble}
    return codex_note(out["hookSpecificOutput"]["additionalContext"] + "\n" + trouble, name)


def codex_listen(session, parent, env, queue=queue_wake, table=process_table, watch=CODEX_WATCH_SECONDS, retry=CODEX_RETRY_SECONDS,
                 poll=CODEX_TURN_POLL_SECONDS, expect=None):
    """The listener for one Codex session: each wake becomes that session's next turn. Ends with the session.

    Mail that arrives during a turn is held until the turn ends and handed over only if it is still unread then.
    Urgent mail and notices are handed over at once."""
    import io
    import threading
    global RENUDGES
    RENUDGES = 0
    env = codex_env(env)
    store = Store(env)
    stop = threading.Event()

    def guard():
        while not stop.wait(watch):
            if host_gone(parent, CODEX_HOSTS, table):
                store.pause(session, True)
                stop.set()
                return

    threading.Thread(target=guard, daemon=True).start()
    try:
        while True:
            out = io.StringIO()
            idle = []
            code = listen({"session_id": session}, env, out=out, take_over=True, alert=lambda agent, needs, e: notify(agent, needs, e, pid=parent or None),
                          woke=idle.append)
            if code != WAKE_EXIT or store.paused(session):
                return 0
            line = out.getvalue()
            if line.strip() == wake_text(False).strip() and in_turn(store, session):
                while in_turn(store, session):
                    if stop.wait(poll) or store.paused(session) or store.load(session) is None:
                        return 0
                seen = store.seen(session)
                seen.update(announced=0, woke=0, woke_urgent=0, woke_at=0)
                store.save_seen(session, seen)
                continue
            if idle == [True]:
                try:
                    (expect or expect_wake)(store, session, env, parent)
                except Exception:
                    pass
            took = queue(session, line)
            if store.load(session) is None:
                return 0
            unqueued(store, session, not took)
            if not took:
                landed(store, session)
                if WAKE_MARK in line:
                    seen = store.seen(session)
                    seen.update(announced=0, woke=0, woke_urgent=0, woke_at=0)
                    store.save_seen(session, seen)
                if stop.wait(retry) or store.paused(session):
                    return 0
    finally:
        stop.set()


MATE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
MATE_SENDER = "teammate-comms"
MATE_SUMMARY = "Teammate Comms notice"
MATE_WAKE = ("You are a named teammate, so this registration is temporary and it is linked for waking: when mail arrives you get a Teammate Comms notice, "
             "after one of your tool calls or as a message from teammate-comms in your team mailbox. Read the mail with inbox and never reply to teammate-comms. "
             "The registration lasts between your turns, until you leave the team or your lead's session ends. Use comms to talk with your lead and your own team.")
MATE_UNSTARTED = ("You are a named teammate, so this registration is temporary. The plugin could not start its listener, so you are not woken for mail: "
                  "call register once more, and if this repeats call inbox at sensible points and tell your lead.")
MAILBOX_WAIT_SECONDS = 5
MAILBOX_HOOK_WAIT_SECONDS = 1
MAILBOX_STALE_SECONDS = 30
MATE_WATCH_SECONDS = 15
MATE_MISSING_CHECKS = 3
MATE_UNREACHED_SECONDS = 180
MATE_UNWRITTEN_SECONDS = 30
MATE_ALARMS_AN_HOUR = 3
MATE_MARKER_STALE_SECONDS = 3600
MATE_RENEW_SECONDS = 4 * 3600


def mate_claim(event):
    """Whether a hook event has the shape of a named teammate's: its agent type is a name, and its agent id is made from that name."""
    session, agent, name = event.get("session_id"), event.get("agent_id"), event.get("agent_type")
    return (isinstance(session, str) and bool(SESSION_RE.match(session)) and isinstance(agent, str) and bool(SESSION_RE.match(agent))
            and isinstance(name, str) and bool(MATE_RE.match(name)) and agent.startswith(f"a{name}-"))


def team_folder(session, env):
    return Path(env.get("CLAUDE_CONFIG_DIR") or str(Path.home() / ".claude")) / "teams" / f"session-{session[:8]}"


def team_proof(event, env, tries=3, sleep=time.sleep):
    """(teammate, unsure) for a hook event: the named teammate it came from, tried a few times because Claude Code rewrites the team file.

    unsure is True when the team's file could not be read, or lists the teammate while its other files did not prove it. A team that does not list the name is a plain no."""
    if not mate_claim(event):
        return None, False
    for attempt in range(tries):
        mate = teammate_of(event, env)
        if mate is not None:
            return mate, False
        if attempt + 1 < tries:
            sleep(0.1)
    name, team = event["agent_type"], f"session-{event['session_id'][:8]}"
    try:
        config = json.loads((team_folder(event["session_id"], env) / "config.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None, False
    except (OSError, ValueError):
        return None, True
    members = config.get("members") if isinstance(config, dict) else None
    if not isinstance(members, list):
        return None, True
    return None, any(isinstance(m, dict) and m.get("name") == name and m.get("agentId") == f"{name}@{team}" for m in members)


def teammate_of(event, env):
    """The named teammate a hook event came from, proven by its team's own files: name, mailbox, lead and lead process. None for anything else."""
    if not mate_claim(event):
        return None
    session, name = event["session_id"], event["agent_type"]
    team = f"session-{session[:8]}"
    folder = team_folder(session, env)
    try:
        config = json.loads((folder / "config.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    members = config.get("members") if isinstance(config, dict) else None
    if not isinstance(members, list) or not any(isinstance(m, dict) and m.get("name") == name and m.get("agentId") == f"{name}@{team}" for m in members):
        return None
    inboxes = folder / "inboxes"
    inbox = inboxes / f"{name}.json"
    try:
        if inboxes.is_symlink() or (inboxes.exists() and not inboxes.is_dir()) or inbox.is_symlink() or (inbox.exists() and not inbox.is_file()) or inbox.resolve().parent != inboxes.resolve():
            return None
    except OSError:
        return None
    lead = config.get("leadAgentId")
    lead = lead[:-len(team) - 1] if isinstance(lead, str) and lead.endswith(f"@{team}") else None
    lead = lead if isinstance(lead, str) and MATE_RE.match(lead) and lead != name else None
    process = config.get("leadProcess")
    pid = process.get("pid") if isinstance(process, dict) else None
    return {"name": name, "session": session, "inbox": inbox, "lead": lead, "lead_inbox": inboxes / f"{lead}.json" if lead else None,
            "pid": pid if isinstance(pid, int) and not isinstance(pid, bool) and pid > 0 else 0}


def mailbox_edit(path, change, wait=MAILBOX_WAIT_SECONDS, sleep=time.sleep, create=False):
    """Changes a Claude Code mailbox file the way Claude Code does: under its lock folder, by replacing the file.

    change(rows) returns (new rows or None for no write, result). Returns that result, or None when the mailbox could not be read or written.
    A mailbox that does not exist yet is started only with create, as Claude Code starts one on its first message; otherwise None."""
    import secrets
    if create:
        try:
            path.parent.mkdir(exist_ok=True)
        except OSError:
            return None
    lock = path.with_name(path.name + ".lock")
    deadline = time.monotonic() + wait
    while True:
        try:
            os.mkdir(lock)
            break
        except FileExistsError:
            try:
                stale = time.time() - lock.stat().st_mtime > MAILBOX_STALE_SECONDS
            except OSError:
                stale = False
            if time.monotonic() >= deadline:
                return None
            if stale:
                aside = lock.with_name(f"{lock.name}.{secrets.token_hex(4)}")
                try:
                    os.rename(lock, aside)
                    if time.time() - aside.stat().st_mtime > MAILBOX_STALE_SECONDS:
                        os.rmdir(aside)
                    else:
                        os.rename(aside, lock)
                except OSError:
                    pass
            sleep(0.05)
        except OSError:
            return None
    try:
        rows = None
        for _ in range(3):
            try:
                text = path.read_text(encoding="utf-8")
            except FileNotFoundError:
                if not create:
                    return None
                text = ""
            except OSError:
                sleep(0.05)
                continue
            try:
                data = json.loads(text) if text.strip() else []
            except ValueError:
                data = None
            if isinstance(data, list):
                rows = data
                break
            sleep(0.05)
        if rows is None:
            return None
        fresh, result = change(rows)
        if fresh is None:
            return result
        made = path.with_name(f"{path.name}.tmp.{secrets.token_hex(4)}")
        try:
            made.write_text(json.dumps(fresh, indent=2), encoding="utf-8")
            for attempt in range(20):
                try:
                    os.replace(made, path)
                    return result
                except PermissionError:
                    sleep(0.1)
        except OSError:
            pass
        try:
            made.unlink(missing_ok=True)
        except OSError:
            pass
        return None
    finally:
        try:
            os.rmdir(lock)
        except OSError:
            pass


def mailbox_entry(text):
    import datetime
    import uuid
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    return {"from": MATE_SENDER, "text": text, "summary": MATE_SUMMARY, "timestamp": stamp, "msgV": 1, "msg_id": str(uuid.uuid4()), "type": "message", "read": False}


def unread_entry(rows, entry):
    return any(isinstance(r, dict) and r.get("msg_id") == entry and r.get("read") is not True for r in rows)


def take_entry(entry, more=()):
    """A mailbox change that removes entries of ours; its result says whether the first was still waiting to be read."""
    gone = {e for e in (entry, *more) if isinstance(e, str)}

    def change(rows):
        kept = [r for r in rows if not (isinstance(r, dict) and r.get("msg_id") in gone)]
        return (None, False) if len(kept) == len(rows) else (kept, unread_entry(rows, entry))
    return change


def mate_marker(agent, env):
    """Where the notice waiting for one teammate is noted, for the hook that runs after its tool calls."""
    data = env.get("CLAUDE_PLUGIN_DATA")
    if not data or not isinstance(agent, str) or not SESSION_RE.match(agent):
        return None
    return Path(data) / "mail" / f"{agent}.json"


def read_note(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, AttributeError):
        return None
    return data if isinstance(data, dict) else None


def write_note(path, data):
    try:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fresh = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        fresh.write_text(json.dumps(data), encoding="utf-8")
        os.replace(fresh, path)
        return True
    except OSError:
        return False


def mate_deliver(mate, agent, text, env, now=None):
    """Puts one notice where a teammate will get it: its team mailbox for when its turn ends, and a note for the hook after its next tool call.

    Returns the note, whose entry is None when the mailbox could not be written."""
    marker = mate_marker(agent, env)
    if marker is None:
        return None
    old = read_note(marker) or {}
    fresh = mailbox_entry(text)

    def change(rows):
        if isinstance(old.get("entry"), str) and old.get("text") == text and unread_entry(rows, old["entry"]):
            return None, "kept"
        prior = old.get("entry") if isinstance(old.get("entry"), str) else None
        return [r for r in rows if prior is None or not (isinstance(r, dict) and r.get("msg_id") == prior)] + [fresh], "added"

    did = mailbox_edit(mate["inbox"], change, create=True)
    if did == "kept":
        return old
    made = {"entry": fresh["msg_id"] if did == "added" else None, "text": text, "at": time.time() if now is None else now}
    write_note(marker, made)
    return made


def mate_clear(mate, agent, env, more=()):
    """Takes back notices the teammate no longer needs: the note and our entries in its mailbox."""
    marker = mate_marker(agent, env)
    if marker is None:
        return
    note = read_note(marker)
    try:
        marker.unlink(missing_ok=True)
    except OSError:
        pass
    entry = note.get("entry") if note else None
    if isinstance(entry, str) or more:
        mailbox_edit(mate["inbox"], take_entry(entry, more))


def sweep_notes(env, now=None):
    """Drops notes nobody took for a long time, so they stop every tool call from starting this program."""
    data = env.get("CLAUDE_PLUGIN_DATA")
    if not data:
        return
    now = time.time() if now is None else now
    try:
        for old in (Path(data) / "mail").iterdir():
            if now - old.stat().st_mtime > MATE_MARKER_STALE_SECONDS:
                old.unlink()
    except OSError:
        pass


def sub_tool(event, env, now=None):
    """After a named teammate's tool call: the notice waiting for it, so it is told mid-turn, or None. The mailbox copy is then taken back."""
    sweep_notes(env, now)
    agent = event.get("agent_id")
    marker = mate_marker(agent, env)
    if marker is None or not marker.exists():
        return None
    tool = event.get("tool_name")
    if isinstance(tool, str) and "_comms__" in tool:
        return None
    mate = teammate_of(event, env)
    if mate is None:
        return None
    claim = marker.with_name(f"{marker.stem}.claim.{os.getpid()}")
    try:
        os.replace(marker, claim)
    except OSError:
        return None
    note = read_note(claim)
    try:
        claim.unlink(missing_ok=True)
    except OSError:
        pass
    text = note.get("text") if note else None
    at = note.get("at") if note else None
    now = time.time() if now is None else now
    if not isinstance(text, str) or not text.strip() or not isinstance(at, (int, float)) or now - at > MATE_MARKER_STALE_SECONDS:
        return None
    if isinstance(note.get("entry"), str) and mailbox_edit(mate["inbox"], take_entry(note["entry"]), MAILBOX_HOOK_WAIT_SECONDS) is False:
        return None
    return text


def mate_alarm(mate, agent, made, env, seconds):
    """Tells the lead, through its own mailbox, that a notice has not reached its teammate. True when the lead was told."""
    marker = mate_marker(agent, env)
    if marker is None or not made or mate.get("lead_inbox") is None or read_note(marker) != made:
        return False
    if teammate_of({"session_id": mate.get("session"), "agent_id": agent, "agent_type": mate["name"]}, env) is None:
        return False
    entry = made.get("entry")
    if isinstance(entry, str):
        try:
            rows = json.loads(mate["inbox"].read_text(encoding="utf-8"))
        except (OSError, ValueError):
            rows = None
        if not isinstance(rows, list) or not unread_entry(rows, entry):
            return False
    text = (f"{NOTICE_MARK}, not an error: your teammate {mate['name']} has unread mail on Teammate Comms and its notice has not reached it for {int(seconds)} seconds. "
            "It may be in the middle of a long step and will see the notice when that ends. If it stays silent, send it a message telling it to check its comms inbox.")

    def change(rows):
        if any(isinstance(r, dict) and r.get("from") == MATE_SENDER and r.get("text") == text and r.get("read") is not True for r in rows):
            return None, False
        return rows + [mailbox_entry(text)], True

    return mailbox_edit(mate["lead_inbox"], change, create=True) is True


def spawn_mate(session, agent, pid, env, run=None):
    """Starts the listener of one named teammate."""
    return detached(["mate-listen", session, agent, str(pid or 0)], env, run)


def stopped(event, env, spawn=None):
    """A subagent's turn ended. A named teammate lives on between turns and stays registered, and its listener is started again if it is not running.

    Any other subagent is finished and is removed."""
    agent = event.get("agent_id")
    if not isinstance(agent, str) or not SESSION_RE.match(agent):
        return False
    child = Store(env).child(event.get("session_id"))
    link = child.load(agent) if child is not None else None
    if link is not None and isinstance(link.get("mate"), str):
        mate = teammate_of({**event, "agent_type": link["mate"]}, env)
        lock = hold(child.path(agent, ".lock")) if mate is not None else None
        if lock is not None:
            lock.close()
            (spawn or spawn_mate)(event.get("session_id"), agent, mate["pid"] or host_pid(names=CLAUDE_HOSTS) or 0, env)
        return False
    forget_subagents(event, env, only=agent)
    return True


def mate_listen(session, agent, lead_pid, env, connect=None, table=None, watch=MATE_WATCH_SECONDS, unreached=MATE_UNREACHED_SECONDS,
                unwritten=MATE_UNWRITTEN_SECONDS, opener=None, renew=MATE_RENEW_SECONDS):
    """The listener for one named teammate: each wake is handed to it through its mailbox and the hook after its tool calls.

    Ends when its registration is gone, the teammate has left the team or the lead's program has ended."""
    import io
    import threading
    global RENUDGES
    RENUDGES = 0
    store = Store(env).child(session)
    link = store.load(agent) if store is not None else None
    name = link.get("mate") if link else None
    event = {"session_id": session, "agent_id": agent, "agent_type": name}
    mate = teammate_of(event, env)
    if mate is None:
        return 0
    stop = threading.Event()
    alarms = []
    sent = []
    sweep_notes(env)

    def ended(why):
        try:
            with open(store.path(agent, ".ended"), "a", encoding="utf-8") as f:
                f.write(json.dumps({"why": why, "at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "pid": os.getpid()}) + "\n")
        except OSError:
            pass

    def guard():
        missing = 0
        while not stop.wait(watch):
            current = store.load(agent)
            if current is None:
                return
            missing = 0 if teammate_of(event, env) is not None else missing + 1
            gone = host_gone(lead_pid, CLAUDE_HOSTS, table)
            if missing >= MATE_MISSING_CHECKS or gone:
                ended(f"the lead's program {lead_pid} was no longer running" if gone else "the teammate was no longer in its team")
                leave(current["url"], current["ticket"], opener)
                store.forget(agent, current["ticket"])
                return

    def later(made):
        seconds = unreached if made.get("entry") else unwritten
        if stop.wait(seconds):
            return
        recent = [t for t in alarms if time.time() - t < 3600]
        if len(recent) < MATE_ALARMS_AN_HOUR and mate_alarm(mate, agent, made, env, seconds):
            alarms.append(time.time())

    def on_state(state):
        unread = state.get("unread") if isinstance(state.get("unread"), int) else 0
        marker = mate_marker(agent, env)
        if unread <= 0 and (sent or (marker is not None and marker.exists())):
            mate_clear(mate, agent, env, tuple(sent))
            sent.clear()

    threading.Thread(target=guard, daemon=True).start()
    try:
        while True:
            out = io.StringIO()
            code = listen({"session_id": agent}, env, connect=connect, out=out, take_over=True, alert=lambda *a, **k: False, store=store, on_state=on_state,
                          renew=renew)
            if code != WAKE_EXIT:
                break
            line = out.getvalue().strip()
            if "register again" in line:
                line += " Pass temporary: true."
            if line and teammate_of(event, env) is not None:
                made = mate_deliver(mate, agent, line, env)
                if made:
                    if isinstance(made.get("entry"), str) and made["entry"] not in sent:
                        sent.append(made["entry"])
                    threading.Thread(target=later, args=(made,), daemon=True).start()
            if store.load(agent) is None:
                ended(f"the service said: {line}")
                return 0
        if store.load(agent) is None:
            ended("its link was removed on this computer")
            mate_clear(mate, agent, env, tuple(sent))
        return 0
    finally:
        stop.set()


def publish(env):
    """Keeps a pointer to this plugin's folder in its data folder, so a status line script can import statusline/api.mjs."""
    data, root = env.get("CLAUDE_PLUGIN_DATA"), env.get("CLAUDE_PLUGIN_ROOT")
    if not data or not root:
        return
    from . import __version__
    wanted = {"root": str(Path(root)), "version": __version__}
    path = Path(data) / "plugin.json"
    try:
        if json.loads(path.read_text(encoding="utf-8")) == wanted:
            return
    except (OSError, ValueError):
        pass
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(wanted), encoding="utf-8")
    except OSError:
        pass


def main(argv=None, env=None):
    argv = sys.argv[1:] if argv is None else argv
    env = os.environ if env is None else env
    mode = argv[0] if argv else ""
    if mode == "wake-check":
        if len(argv) > 2 and SESSION_RE.match(argv[1]):
            wake_check(argv[1], argv[2], int(argv[3]) if len(argv) > 3 and argv[3].isdigit() else 0, env)
        return 0
    if mode == "mate-listen":
        if len(argv) > 2 and SESSION_RE.match(argv[1]) and SESSION_RE.match(argv[2]):
            return mate_listen(argv[1], argv[2], int(argv[3]) if len(argv) > 3 and argv[3].isdigit() else 0, env)
        return 0
    if mode == "codex-listen":
        parent = int(argv[2]) if len(argv) > 2 and argv[2].isdigit() else 0
        return codex_listen(argv[1], parent, env) if len(argv) > 1 and SESSION_RE.match(argv[1]) else 0
    if mode in ("register", "listen-start"):
        publish(env)
    try:
        event = json.loads(sys.stdin.buffer.read().decode("utf-8-sig") or "{}")
    except ValueError:
        event = {}
    if not isinstance(event, dict):
        event = {}
    if mode not in CODEX_MODES:
        try:
            if teammate_of(event, env) is None:
                landed(Store(env), event.get("session_id"))
        except Exception:
            pass
    if mode == "register":
        try:
            shown = after_register(event, env)
        except Exception as e:
            shown = {"refused": f"the plugin could not finish registering ({type(e).__name__}). Call register once more; if this repeats, tell your user"}
        if shown is not None:
            sys.stdout.write(json.dumps({"hookSpecificOutput": {
                "hookEventName": "PostToolUse",
                "updatedToolOutput": [{"type": "text", "text": json.dumps(shown)}],
            }}))
        return 0
    if mode == "compacted":
        try:
            line = compacted(event, env)
        except Exception:
            line = None
        if line is not None:
            sys.stdout.write(json.dumps({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": line}}))
        return 0
    if mode in CODEX_MODES:
        out = codex_hook(mode, event, env)
        if out is not None:
            sys.stdout.write(json.dumps(out))
        return 0
    if mode == "pre-register":
        reason = before_register(event, env)
        if reason is not None:
            sys.stdout.write(json.dumps({"hookSpecificOutput": {
                "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason,
            }}))
        return 0
    if mode == "idle":
        went_idle(event, env)
        return 0
    if mode == "answered":
        resumed(event, env)
        answered(event, env)
        return 0
    if mode == "sub-stop":
        stopped(event, env)
        return 0
    if mode == "sub-tool":
        try:
            line = sub_tool(event, env)
        except Exception:
            line = None
        if line is not None:
            sys.stdout.write(json.dumps({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": line}}))
        return 0
    if mode == "remove":
        after_remove(event, env)
        return 0
    if mode in ("code", "attachments"):
        shown = code_reply(event, env) if mode == "code" else attachments_reply(event, env)
        if shown is not None:
            sys.stdout.write(json.dumps({"hookSpecificOutput": {
                "hookEventName": "PostToolUse",
                "updatedToolOutput": [{"type": "text", "text": shown}],
            }}))
        return 0
    if mode == "pause":
        Store(env).pause(event.get("session_id"), True)
        forget_subagents(event, env)
        return 0
    if mode in ("listen", "listen-start") and event.get("agent_id") is not None:
        return 0
    def watched(take_over):
        idle = []
        code = listen(event, env, take_over=take_over, find_host=lambda: host_pid(names=CLAUDE_HOSTS), woke=idle.append)
        if code == WAKE_EXIT and idle == [True]:
            try:
                expect_wake(Store(env), event.get("session_id"), env, host_pid(names=CLAUDE_HOSTS))
            except Exception:
                pass
        return code

    if mode == "listen":
        working(event, env)
        return watched(False)
    if mode == "listen-start":
        try:
            from . import attachments
            attachments.sweep(env)
        except Exception:
            pass
        Store(env).save_idle(event.get("session_id"), None)
        return watched(True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
