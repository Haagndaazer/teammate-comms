"""The local half of Teammate Comms: one outbound connection and the wake. No agent tools."""
import json
import os
import random
import re
import sys
import threading
import time

from . import __version__, wake, ws

PROTOCOL_VERSION = "2025-06-18"
DEFAULT_URL = "https://teammatecomms.app"
LINK_PATH = "/link"
PING_SECONDS = 30
SILENCE_SECONDS = 90
POLL_SECONDS = 5
BACKOFF_MAX_SECONDS = 60
FIRST_STATE_SECONDS = 15
TICKET_MAX_CHARS = 1024
AGENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$")

HOOK_TOOL = "link"
REPLY_MAX_CHARS = 16384

_stdout_lock = threading.Lock()


def log(text):
    print(f"[teammate-link] {text}", file=sys.stderr, flush=True)


def send_message(message):
    line = json.dumps(message, ensure_ascii=False) + "\n"
    with _stdout_lock:
        sys.stdout.buffer.write(line.encode("utf-8"))
        sys.stdout.buffer.flush()


def looks_like_ticket(value):
    return (isinstance(value, str) and len(value) <= TICKET_MAX_CHARS and value.startswith("tcl1.")
            and value.count(".") == 2 and all(c.isalnum() or c in "._-" for c in value))


class Link(threading.Thread):
    """Holds the connection for one ticket until stopped, replaced or refused."""

    def __init__(self, url, ticket, on_frame, on_end, connect=ws.connect, sleep=time.sleep):
        super().__init__(daemon=True)
        self.url = url
        self.ticket = ticket
        self.on_frame = on_frame
        self.on_end = on_end
        self.connect = connect
        self.sleep = sleep
        self.stop_event = threading.Event()
        self.connection = None

    def stop(self):
        self.stop_event.set()

    def _wait(self, seconds):
        deadline = time.monotonic() + seconds
        while not self.stop_event.is_set() and time.monotonic() < deadline:
            self.sleep(min(0.2, max(0.0, deadline - time.monotonic())))

    def _listen(self, connection):
        """None to connect again, or the reason this link is over."""
        last_heard = last_ping = time.monotonic()
        self.heard_state = False
        while not self.stop_event.is_set():
            try:
                text = connection.receive(POLL_SECONDS)
            except ws.Idle:
                text = None
            now = time.monotonic()
            if text is not None:
                last_heard = now
                if text != "pong":
                    try:
                        frame = json.loads(text)
                    except ValueError:
                        frame = None
                    kind = frame.get("t") if isinstance(frame, dict) else None
                    if kind == "state":
                        self.heard_state = True
                        self.on_frame(self, frame)
                    elif kind in ("replaced", "displaced", "refused"):
                        return kind
            if now - last_heard > SILENCE_SECONDS:
                return None
            if now - last_ping >= PING_SECONDS:
                last_ping = now
                connection.send_text("ping")
        return "stopped"

    def run(self):
        delay = 0.0
        while not self.stop_event.is_set():
            try:
                self.heard_state = False
                self.connection = self.connect(self.url, LINK_PATH, self.ticket)
                ended = self._listen(self.connection)
                if self.heard_state:
                    delay = 0.0
            except ws.Refused as e:
                ended = "ticket" if e.status in (401, 403) else None
            except ws.WsError:
                ended = None
            except Exception as e:
                log(f"link error: {type(e).__name__}")
                ended = None
            finally:
                if self.connection is not None:
                    self.connection.close()
                    self.connection = None
            if ended is not None:
                if ended != "stopped" and not self.stop_event.is_set():
                    try:
                        self.on_end(self, ended)
                    except Exception as e:
                        log(f"could not report the link ending: {type(e).__name__}")
                return
            delay = random.uniform(0, 5) if delay == 0.0 else min(BACKOFF_MAX_SECONDS, delay * 2)
            self._wait(delay + random.uniform(0, 1))


ENDINGS = {
    "ticket": "its ticket is no longer accepted",
    "replaced": "this agent name was registered again, here or in another session",
    "displaced": "more than three programs were linked as this agent and this was the oldest",
    "refused": "this agent was removed",
}


class Session:
    def __init__(self, send=send_message, env=None, link_factory=Link, clock=time.monotonic):
        env = os.environ if env is None else env
        self.send = send
        self.url = (env.get("TEAMMATE_COMMS_URL") or DEFAULT_URL).rstrip("/")
        self.harness = wake.harness_named(env.get("TEAMMATE_HARNESS"))
        self.link_factory = link_factory
        self.clock = clock
        self.lock = threading.Lock()
        self.joining = threading.Lock()
        self.initialized = threading.Event()
        self.link = None
        self.waker = None
        self.agent = None
        self.memory = wake.new_memory()
        self.first = threading.Event()
        self.first_frame = None
        self.ended = None
        self.session_id = None
        self.reporting = False

    def _emit(self, text):
        if not self.initialized.is_set() or self.waker is None:
            return False
        try:
            return self.waker.wake(text, {"count": str(self.memory["unread"]), "agent": self.agent or ""})
        except Exception as e:
            log(f"wake failed: {type(e).__name__}")
            return False

    def _wake(self):
        if not self._emit(wake.wake_text(self.agent or "this agent", self.memory["unread"], self.memory["urgent"])):
            wake.not_delivered(self.memory, self.clock(), failed=False)
            if not self.initialized.is_set():
                self.memory["retry_at"] = 0.0

    def on_frame(self, link, frame):
        with self.lock:
            if link is not self.link:
                return
            if isinstance(frame.get("agent"), str) and AGENT_RE.match(frame["agent"]):
                self.agent = frame["agent"]
            should = wake.on_state(self.memory, frame, self.clock(), announced=self.reporting)
            if self.first_frame is None:
                self.first_frame = frame
                self.first.set()
            if should:
                self._wake()

    def on_end(self, link, reason):
        with self.lock:
            if link is not self.link:
                return
            self.link = None
            self.ended = reason
            self.first.set()
            self._emit(
                f"Teammate Comms: this session is no longer linked for waking because {ENDINGS.get(reason, reason)}. "
                "If you should still be on comms, call the comms register tool again with your own name; "
                "if you did not expect this, tell your user."
            )

    def tick(self):
        with self.lock:
            if self.link is None:
                return
            failed = getattr(self.waker, "failed", None)
            if failed is not None and failed.is_set():
                failed.clear()
                wake.not_delivered(self.memory, self.clock(), failed=True)
            if wake.on_tick(self.memory, self.clock(), self.harness["renudge"]):
                self._wake()

    def register(self, arguments):
        with self.joining:
            return self._register(arguments)

    def _register(self, arguments):
        if not isinstance(arguments, dict) or set(arguments) - {"ticket", "harness_session"}:
            return {"refused": "unexpected arguments"}
        ticket = arguments.get("ticket")
        if not looks_like_ticket(ticket):
            return {"refused": "the reply carried no usable link_ticket"}
        session = None
        if self.harness["needs_session"]:
            session = wake.clean_session(arguments.get("harness_session"))
            if session is None:
                return {"refused": "no usable Codex thread id was supplied"}
        with self.lock:
            old = self.link
            if old is not None and old.ticket == ticket and old.is_alive() and session == self.session_id:
                return {"linked": True, "agent": self.agent, "unread": self.memory["unread"], "note": "already linked with this ticket"}
            self.waker = (wake.CodexQueueWaker(session, log) if self.harness["wake"] == "codex-queue"
                          else wake.ChannelWaker(self.send))
            self.memory = wake.new_memory()
            self.first = threading.Event()
            self.first_frame = None
            self.ended = None
            self.agent = None
            self.session_id = session
            self.reporting = True
            first = self.first
            self.link = self.link_factory(self.url, ticket, self.on_frame, self.on_end)
            link = self.link
        if old is not None:
            old.stop()
        link.start()
        first.wait(FIRST_STATE_SECONDS)
        with self.lock:
            self.reporting = False
            if self.ended is not None:
                return {"refused": ENDINGS.get(self.ended, self.ended), "retry": True}
            if self.first_frame is None:
                return {"linked": False, "note": "the link is still connecting; this session will be woken once it connects, and there is nothing for you to do"}
            return {"linked": True, "agent": self.agent, "unread": self.memory["unread"], "urgent": self.memory["urgent"]}

    def link_from_reply(self, arguments):
        """Called by the plugin hook with the comms register reply; returns the reply the agent sees."""
        text = arguments.get("reply") if isinstance(arguments, dict) else None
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
        if ticket is None:
            reply["wake_linked"] = False
            reply["wake"] = "this service does not link sessions for waking; read mail with inbox"
            return reply
        request = {"ticket": ticket}
        if self.harness["needs_session"]:
            request["harness_session"] = arguments.get("session")
        done = self.register(request)
        reply["wake_linked"] = done.get("linked") is True
        if "refused" in done:
            advice = ("Call register once more; if this repeats, tell your user and read mail with inbox"
                      if done.get("retry") else "Tell your user and read mail with inbox; registering again will not help")
            reply["wake"] = f"not linked for waking: {done['refused']}. {advice}"
        elif not reply["wake_linked"]:
            reply["wake"] = done.get("note", "not linked yet")
        return reply

    def close(self):
        with self.lock:
            link, self.link = self.link, None
        if link is not None:
            link.stop()


def handle(session, message):
    method = message.get("method")
    ident = message.get("id")
    if method == "initialize":
        return {"jsonrpc": "2.0", "id": ident, "result": {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {"experimental": {"claude/channel": {}}, "tools": {}},
            "serverInfo": {"name": "teammate-link", "version": __version__},
        }}
    if method == "notifications/initialized":
        session.initialized.set()
        return None
    if ident is None:
        return None
    if method == "ping":
        return {"jsonrpc": "2.0", "id": ident, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": ident, "result": {"tools": []}}
    if method == "tools/call":
        params = message.get("params") if isinstance(message.get("params"), dict) else {}
        if params.get("name") != HOOK_TOOL:
            return {"jsonrpc": "2.0", "id": ident, "error": {"code": -32602, "message": "unknown tool"}}
        shown = session.link_from_reply(params.get("arguments") or {})
        verdict = {} if shown is None else {"hookSpecificOutput": {
            "hookEventName": "PostToolUse",
            "updatedToolOutput": [{"type": "text", "text": json.dumps(shown)}],
        }}
        return {"jsonrpc": "2.0", "id": ident, "result": {"content": [{"type": "text", "text": json.dumps(verdict)}]}}
    return {"jsonrpc": "2.0", "id": ident, "error": {"code": -32601, "message": "method not found"}}


def answer(session, message):
    try:
        reply = handle(session, message)
    except Exception as e:
        log(f"request failed: {type(e).__name__}")
        reply = ({"jsonrpc": "2.0", "id": message.get("id"), "error": {"code": -32603, "message": "internal error"}}
                 if message.get("id") is not None else None)
    if reply is not None:
        try:
            send_message(reply)
        except OSError:
            pass


def main():
    session = Session()
    stop = threading.Event()

    def ticker():
        while not stop.wait(1.0):
            try:
                session.tick()
            except Exception as e:
                log(f"tick failed: {type(e).__name__}")

    threading.Thread(target=ticker, daemon=True).start()
    try:
        while True:
            raw = sys.stdin.buffer.readline()
            if not raw:
                break
            try:
                message = json.loads(raw.decode("utf-8-sig"))
            except ValueError:
                continue
            if not isinstance(message, dict):
                send_message({"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "invalid request"}})
                continue
            if message.get("method") == "tools/call":
                threading.Thread(target=answer, args=(session, message), daemon=True).start()
            else:
                answer(session, message)
    finally:
        stop.set()
        session.close()


if __name__ == "__main__":
    main()
