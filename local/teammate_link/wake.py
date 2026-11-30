"""When to wake a session, and how, for each harness."""
import shutil
import subprocess
import threading

REEMIT_BASE_SECONDS = 120
REEMIT_MAX_ATTEMPTS = 3
CODEX_QUEUE_TIMEOUT_SECONDS = 20
SESSION_MAX_CHARS = 200

HARNESSES = {
    "claude-code": {"wake": "channel", "renudge": True, "needs_session": False},
    "codex": {"wake": "codex-queue", "renudge": False, "needs_session": True},
}


def harness_named(name):
    return HARNESSES.get((name or "").strip().lower(), HARNESSES["claude-code"])


def clean_session(value):
    """A Codex thread id safe to pass on a command line, or None."""
    if not isinstance(value, str):
        return None
    text = " ".join(value.split())
    if not text or len(text) > SESSION_MAX_CHARS or text.startswith("-"):
        return None
    return text


def wake_text(agent, unread, urgent):
    text = f"\U0001F4EC {unread} unread message(s) on Teammate Comms for {agent}. Read them with the inbox tool."
    return f"{text} Urgent." if urgent else text


def new_memory():
    return {"seeded": False, "latest": 0, "unread": 0, "urgent": False, "attempts": 0, "last_emit": None, "pending": False}


def on_state(memory, frame, now):
    """Fold one state frame in. True when the session should be woken now."""
    unread = frame.get("unread")
    latest = frame.get("latest")
    if isinstance(unread, bool) or isinstance(latest, bool) or not isinstance(unread, int) or not isinstance(latest, int):
        return False
    memory["unread"] = max(0, unread)
    memory["urgent"] = frame.get("urgent") is True
    if not memory["seeded"]:
        memory["seeded"] = True
        memory["latest"] = latest
        return False
    if memory["unread"] == 0:
        memory["latest"] = max(memory["latest"], latest)
        memory["attempts"] = 0
        memory["last_emit"] = None
        memory["pending"] = False
        return False
    if latest > memory["latest"]:
        memory["latest"] = latest
        memory["attempts"] = 0
        memory["last_emit"] = now
        return True
    return False


def on_tick(memory, now, renudge):
    """True when an earlier wake should be repeated."""
    if memory["unread"] == 0:
        return False
    if memory["pending"]:
        return True
    if not renudge or memory["last_emit"] is None or memory["attempts"] >= REEMIT_MAX_ATTEMPTS:
        return False
    if now - memory["last_emit"] < REEMIT_BASE_SECONDS * (2 ** memory["attempts"]):
        return False
    memory["attempts"] += 1
    memory["last_emit"] = now
    return True


class ChannelWaker:
    def __init__(self, send_message):
        self.send_message = send_message

    def wake(self, content, meta):
        self.send_message({"jsonrpc": "2.0", "method": "notifications/claude/channel",
                           "params": {"content": content, "meta": meta}})
        return True


class CodexQueueWaker:
    def __init__(self, session, log, run=subprocess.run, which=shutil.which):
        self.session = session
        self.log = log
        self.run = run
        self.which = which
        self.thread = None
        self.warned = False

    def wake(self, content, meta):
        cli = self.which("codex")
        if not cli:
            if not self.warned:
                self.warned = True
                self.log("the codex command was not found; this session cannot be woken")
            return False
        if self.thread is not None and self.thread.is_alive():
            return False

        def go():
            try:
                self.run([cli, "queue", "--thread", self.session, "--message", content],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         timeout=CODEX_QUEUE_TIMEOUT_SECONDS)
            except Exception as e:
                self.log(f"codex queue failed: {type(e).__name__}")

        self.thread = threading.Thread(target=go, daemon=True)
        self.thread.start()
        return True
