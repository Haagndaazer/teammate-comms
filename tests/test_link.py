"""Acceptance suite for the local wake program (local/teammate_link). Standard library only."""
import base64
import hashlib
import json
import os
import socket
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "local"))

from teammate_link import server, wake, ws  # noqa: E402

failures = []
TICKET = "tcl1.payload.signature"


def check(ok, label):
    print(("PASS " if ok else "FAIL ") + label)
    if not ok:
        failures.append(label)


def frame(opcode, payload=b"", final=True, masked=False):
    head = bytes([(0x80 if final else 0) | opcode])
    size = len(payload)
    bit = 0x80 if masked else 0
    if size < 126:
        head += bytes([bit | size])
    elif size < 65536:
        head += bytes([bit | 126]) + struct.pack(">H", size)
    else:
        head += bytes([bit | 127]) + struct.pack(">Q", size)
    return head + (b"\x00\x00\x00\x00" if masked else b"") + payload


class FakeService:
    """Accepts WebSocket upgrades on 127.0.0.1 and runs a script against each connection."""

    def __init__(self, script, status=101, bad_accept=False):
        self.script = script
        self.status = status
        self.bad_accept = bad_accept
        self.requests = []
        self.received = []
        self.connections = 0
        self.listener = socket.socket()
        self.listener.bind(("127.0.0.1", 0))
        self.listener.listen(8)
        self.url = f"http://127.0.0.1:{self.listener.getsockname()[1]}"
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        while True:
            try:
                conn, _ = self.listener.accept()
            except OSError:
                return
            threading.Thread(target=self._one, args=(conn,), daemon=True).start()

    def _one(self, conn):
        try:
            data = b""
            while b"\r\n\r\n" not in data:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                data += chunk
            text = data.decode("latin-1")
            self.requests.append(text)
            self.connections += 1
            if self.status != 101:
                conn.sendall(f"HTTP/1.1 {self.status} Nope\r\nContent-Length: 0\r\n\r\n".encode())
                return
            key = [line.split(":", 1)[1].strip() for line in text.split("\r\n") if line.lower().startswith("sec-websocket-key")][0]
            accept = base64.b64encode(hashlib.sha1((key + ws.GUID).encode()).digest()).decode()
            if self.bad_accept:
                accept = "wrong"
            conn.sendall(f"HTTP/1.1 101 Switching\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n".encode())
            self.script(self, conn, self.connections)
        except OSError:
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def read(self, conn):
        """One client frame: (opcode, unmasked payload)."""
        def exact(n):
            data = b""
            while len(data) < n:
                chunk = conn.recv(n - len(data))
                if not chunk:
                    return data
                data += chunk
            return data

        head = exact(2)
        if len(head) < 2:
            return None, b""
        size = head[1] & 0x7F
        masked = bool(head[1] & 0x80)
        mask = exact(4) if masked else b"\x00" * 4
        payload = exact(size)
        out = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.received.append((head[0] & 0x0F, out, masked))
        return head[0] & 0x0F, out

    def close(self):
        self.listener.close()


def state(unread, latest, urgent=False, agent="Ada"):
    return frame(1, json.dumps({"t": "state", "agent": agent, "unread": unread, "latest": latest, "urgent": urgent}).encode())


def wait_for(test, seconds=5.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if test():
            return True
        time.sleep(0.02)
    return False


def test_wake_rules():
    m = wake.new_memory()
    check(wake.on_state(m, {"unread": 2, "latest": 5}, 0, announced=True) is False, "the first state does not wake when register reports it")
    check(wake.on_tick(m, 10_000, True) is False, "and mail present at linking is not nudged")
    check(wake.on_state(m, {"unread": 3, "latest": 6, "urgent": True}, 100) is True, "newer mail wakes")
    check(m["urgent"] is True, "and carries the urgent flag")
    check(wake.on_state(m, {"unread": 3, "latest": 6}, 101) is False, "the same latest does not wake twice")
    check(wake.on_tick(m, 100 + 119, True) is False, "no nudge before 120 seconds")
    check(wake.on_tick(m, 100 + 120, True) is True, "first nudge at 120 seconds")
    check(wake.on_tick(m, 220 + 239, True) is False, "second not before 240 more")
    check(wake.on_tick(m, 220 + 240, True) is True, "second nudge at 240 more")
    check(wake.on_tick(m, 460 + 480, True) is True, "third nudge at 480 more")
    check(wake.on_tick(m, 10 ** 6, True) is False, "then no more nudges")
    check(wake.on_state(m, {"unread": 0, "latest": 6}, 2000) is False and m["last_emit"] is None, "reading the inbox clears the nudges")
    check(wake.on_state(m, {"unread": 1, "latest": 7}, 3000) is True, "and later mail wakes again")
    check(wake.on_tick(m, 3000 + 500, False) is False, "a durable-wake harness is never nudged")
    m["pending"] = True
    check(wake.on_tick(m, 3001, False) is True, "but a wake that could not be delivered is retried")
    wake.not_delivered(m, 4000, failed=False)
    check(wake.on_tick(m, 4001, False) is False and wake.on_tick(m, 4002, False) is True, "a busy wake is retried after two seconds")
    for n in range(1, wake.RETRY_MAX_FAILURES + 1):
        wake.not_delivered(m, 5000, failed=True)
        check(wake.on_tick(m, 5000 + 10 * n - 1, False) is False and wake.on_tick(m, 5000 + 10 * n, False) is True,
              f"failed wake {n} is retried after {10 * n} seconds")
    wake.not_delivered(m, 6000, failed=True)
    check(wake.on_tick(m, 10 ** 7, False) is False, "and given up after repeated failures")
    check(wake.on_state(m, {"unread": 2, "latest": 8}, 7000) is True and m["failures"] == 0, "until new mail arrives")
    late = wake.new_memory()
    check(wake.on_state(late, {"unread": 3, "latest": 4}, 0, announced=False) is True, "a first state nobody reported to the agent does wake")
    told = wake.new_memory()
    check(wake.on_state(told, {"unread": 3, "latest": 4}, 0, announced=True) is False, "one that register reports does not")
    for bad in ({"unread": "2", "latest": 9}, {"unread": True, "latest": 9}, {"latest": 9}, {"unread": 1}):
        check(wake.on_state(wake.new_memory(), bad, 0) is False, f"a malformed state is ignored: {bad}")
    check(wake.clean_session("  abc   def ") == "abc def", "a thread id is tidied")
    check(wake.clean_session("-rf") is None and wake.clean_session("") is None and wake.clean_session("x" * 201) is None
          and wake.clean_session(7) is None, "an unsafe thread id is refused")
    check("Urgent." in wake.wake_text("Ada", 2, True) and "Urgent" not in wake.wake_text("Ada", 2, False), "wake text marks urgent mail")

    runs = []
    gate = threading.Event()

    def slow(argv, **kwargs):
        runs.append(argv)
        gate.wait(2)

    waker = wake.CodexQueueWaker("thread-1", lambda t: None, run=slow, which=lambda name: "codex.exe")
    check(waker.wake("hello", {}) is True, "codex wake starts")
    check(waker.wake("again", {}) is False, "a second codex wake is refused while one is in flight")
    gate.set()
    wait_for(lambda: not waker.thread.is_alive())
    check(runs == [["codex.exe", "queue", "--thread", "thread-1", "--message", "hello"]], "codex wake runs the queue command once")
    check(wake.CodexQueueWaker("t", lambda t: None, which=lambda name: None).wake("x", {}) is False, "no codex command means no wake")

    class Done:
        returncode = 3

    bad = wake.CodexQueueWaker("t", lambda t: None, run=lambda argv, **k: Done(), which=lambda name: "codex")
    bad.wake("x", {})
    check(wait_for(bad.failed.is_set), "a codex queue that exits non-zero is reported as failed")

    def boom(argv, **k):
        raise subprocess.TimeoutExpired(argv, 1)

    slow_fail = wake.CodexQueueWaker("t", lambda t: None, run=boom, which=lambda name: "codex")
    slow_fail.wake("x", {})
    check(wait_for(slow_fail.failed.is_set), "and so is one that times out")


def test_websocket_client():
    def happy(service, conn, n):
        conn.sendall(frame(1, b"hel", final=False) + frame(9, b"p1") + frame(0, b"lo"))
        service.read(conn)
        service.read(conn)
        conn.sendall(frame(8, struct.pack(">H", 1000)))
        service.read(conn)

    service = FakeService(happy)
    c = ws.connect(service.url, "/link", TICKET)
    check("authorization: bearer " + TICKET in service.requests[0].lower() and "GET /link " in service.requests[0], "the ticket travels in the header, not the address")
    check(c.receive(2) == "hello", "a fragmented message with a ping in the middle is joined")
    c.send_text("ping")
    wait_for(lambda: len(service.received) >= 2)
    check(service.received[0] == (10, b"p1", True), "the ping is answered with a masked pong")
    check(service.received[1] == (1, b"ping", True), "text is sent masked")
    try:
        c.receive(2)
        check(False, "a close frame ends the connection")
    except ws.Closed:
        check(True, "a close frame ends the connection")
    c.close()
    service.close()

    def split(service, conn, n):
        whole = frame(1, b"x" * 300)
        conn.sendall(whole[:3])
        time.sleep(0.6)
        conn.sendall(whole[3:200])
        time.sleep(0.6)
        conn.sendall(whole[200:] + frame(1, b"first ", final=False))
        time.sleep(0.6)
        conn.sendall(frame(0, b"second"))
        time.sleep(0.5)

    service = FakeService(split)
    c = ws.connect(service.url, "/link", TICKET)
    got, idles = [], 0
    while len(got) < 2 and idles < 40:
        try:
            got.append(c.receive(0.2))
        except ws.Idle:
            idles += 1
    check(got == ["x" * 300, "first second"] and idles >= 3, f"a frame or message split across timeouts is read whole ({idles} timeouts)")
    c.close()
    service.close()

    for label, script, error in (
        ("a masked server frame", lambda s, conn, n: conn.sendall(frame(1, b"x", masked=True)), ws.WsError),
        ("an oversized frame", lambda s, conn, n: conn.sendall(frame(1, b"x" * (ws.MAX_MESSAGE_BYTES + 1))), ws.WsError),
        ("a stray continuation", lambda s, conn, n: conn.sendall(frame(0, b"x")), ws.WsError),
        ("text that is not UTF-8", lambda s, conn, n: conn.sendall(frame(1, b"\xff\xfe")), ws.WsError),
        ("a dropped connection", lambda s, conn, n: None, ws.Closed),
    ):
        service = FakeService(script)
        c = ws.connect(service.url, "/link", TICKET)
        try:
            c.receive(2)
            check(False, f"{label} is refused")
        except error:
            check(True, f"{label} is refused")
        c.close()
        service.close()

    service = FakeService(lambda s, conn, n: time.sleep(1))
    c = ws.connect(service.url, "/link", TICKET)
    try:
        c.receive(0.2)
        check(False, "silence raises Idle")
    except ws.Idle:
        check(True, "silence raises Idle, and the connection stays usable")
    c.close()
    service.close()

    service = FakeService(lambda s, conn, n: None, status=401)
    try:
        ws.connect(service.url, "/link", TICKET)
        check(False, "a 401 is reported as refused")
    except ws.Refused as e:
        check(e.status == 401, "a 401 is reported as refused")
    service.close()

    service = FakeService(lambda s, conn, n: None, bad_accept=True)
    try:
        ws.connect(service.url, "/link", TICKET)
        check(False, "a wrong handshake answer is refused")
    except ws.WsError:
        check(True, "a wrong handshake answer is refused")
    service.close()

    for url in ("http://example.com", "ftp://x", "http://localhost:1", ""):
        try:
            ws.endpoint(url)
            check(False, f"address refused: {url!r}")
        except ws.WsError:
            check(True, f"address refused: {url!r}")
    check(ws.endpoint("https://teammatecomms.app") == ("teammatecomms.app", 443, True), "an https address is accepted")


def test_session():
    sent = []
    hold = threading.Event()

    def script(service, conn, n):
        if n == 1:
            conn.sendall(state(2, 5))
            hold.wait(5)
            conn.sendall(state(3, 6, urgent=True))
            time.sleep(0.3)
            return
        conn.sendall(state(3, 6))
        time.sleep(0.2)
        conn.sendall(state(0, 6))
        time.sleep(0.2)
        conn.sendall(frame(1, json.dumps({"t": "replaced"}).encode()))
        time.sleep(0.5)

    service = FakeService(script)
    session = server.Session(send=sent.append, env={"TEAMMATE_COMMS_URL": service.url})
    check(session.register({"ticket": "nope"}).get("refused") is not None, "a value that is not a ticket is refused")
    check(session.register({"ticket": TICKET, "url": "https://evil.example"}).get("refused") is not None, "an extra argument such as an address is refused")
    check(service.connections == 0, "and nothing was dialled")
    got = session.register({"ticket": TICKET})
    check(got == {"linked": True, "agent": "Ada", "unread": 2, "urgent": False}, f"register reports the first state: {got}")
    check(session.register({"ticket": TICKET}).get("note") == "already linked with this ticket", "the same ticket again does nothing")
    hold.set()
    check(not wait_for(lambda: sent, 0.3), "nothing wakes the session before it is initialized")
    session.initialized.set()
    session.tick()
    check(wait_for(lambda: len(sent) == 1), "new mail wakes the session through the channel")
    note = sent[0]
    check(note["method"] == "notifications/claude/channel" and "3 unread" in note["params"]["content"] and "Urgent." in note["params"]["content"]
          and note["params"]["meta"] == {"count": "3", "agent": "Ada"}, f"with the right text and meta: {note}")
    check(wait_for(lambda: service.connections == 2, 12), "a dropped connection is dialled again")
    check(wait_for(lambda: len(sent) == 2, 5), "being replaced tells the session once")
    check("no longer linked" in sent[1]["params"]["content"] and "registered again" in sent[1]["params"]["content"], "and says why")
    time.sleep(1.2)
    check(service.connections == 2 and session.link is None, "after being replaced it does not dial again")
    check(len(sent) == 2, "the reconnect's first state did not wake again for mail already announced")
    session.close()
    service.close()

    service = FakeService(lambda s, conn, n: None, status=401)
    sent = []
    session = server.Session(send=sent.append, env={"TEAMMATE_COMMS_URL": service.url})
    session.initialized.set()
    got = session.register({"ticket": TICKET})
    check("refused" in got and "no longer accepted" in got["refused"] and got.get("retry") is True, f"a refused ticket is reported by register: {got}")
    shown = session.link_from_reply({"reply": json.dumps({"agent": "Ada", "key": "k", "link_ticket": TICKET})})
    check(shown["wake_linked"] is False and "Call register once more" in shown["wake"] and shown["key"] == "k", f"through the hook a refused ticket suggests one retry: {shown}")
    time.sleep(0.5)
    check(service.connections == 2, "and neither attempt is retried")
    service.close()

    def late_script(service, conn, n):
        time.sleep(0.6)
        conn.sendall(frame(1, json.dumps({"t": "state", "agent": 'x"; rm -rf', "unread": 2, "latest": 9}).encode()))
        time.sleep(0.3)
        conn.sendall(frame(1, json.dumps({"t": "displaced"}).encode()))
        time.sleep(0.5)

    service = FakeService(late_script)
    sent = []
    server.FIRST_STATE_SECONDS = 0.2
    session = server.Session(send=sent.append, env={"TEAMMATE_COMMS_URL": service.url})
    session.initialized.set()
    got = session.register({"ticket": TICKET})
    server.FIRST_STATE_SECONDS = 15
    check(got.get("linked") is False and "still connecting" in got.get("note", ""), f"register says so when the service has not answered yet: {got}")
    check(wait_for(lambda: len(sent) >= 1), "and the late first state then wakes the session, since nobody reported it")
    check("rm -rf" not in json.dumps(sent[0]) and "this agent" in sent[0]["params"]["content"], "an agent name with unsafe characters never reaches the wake")
    check(wait_for(lambda: len(sent) >= 2) and "more than three" in sent[1]["params"]["content"], "a displaced program says why it stopped")
    service.close()

    def raising(message):
        raise BrokenPipeError()

    service = FakeService(lambda s, conn, n: (conn.sendall(state(0, 1)), time.sleep(0.3), conn.sendall(state(1, 2)), time.sleep(1.5)))
    session = server.Session(send=raising, env={"TEAMMATE_COMMS_URL": service.url})
    session.initialized.set()
    session.register({"ticket": TICKET})
    time.sleep(1.0)
    check(session.link is not None and session.link.is_alive() and session.memory["pending"], "a wake that cannot be written does not kill the link")
    session.close()
    service.close()

    failing = server.Session(send=sent.append, env={"TEAMMATE_HARNESS": "codex", "TEAMMATE_COMMS_URL": "https://example.invalid"})
    failing.link = object()
    failing.waker = wake.CodexQueueWaker("t", lambda t: None, which=lambda name: None)
    failing.waker.failed.set()
    failing.memory.update(seeded=True, unread=1)
    failing.tick()
    check(failing.memory["pending"] and failing.memory["failures"] == 1 and not failing.waker.failed.is_set(), "a failed codex wake is queued for a retry")

    codex = server.Session(send=sent.append, env={"TEAMMATE_HARNESS": "codex", "TEAMMATE_COMMS_URL": "https://example.invalid"})
    check("thread id" in codex.register({"ticket": TICKET}).get("refused", ""), "Codex needs its thread id")
    check("thread id" in codex.register({"ticket": TICKET, "harness_session": "--bad"}).get("refused", ""), "and a safe one")
    shown = codex.link_from_reply({"reply": json.dumps({"agent": "Ada", "link_ticket": TICKET}), "session": "--bad"})
    check(shown["wake_linked"] is False and "thread id" in shown["wake"] and "link_ticket" not in shown and "will not help" in shown["wake"],
          f"the hook reports a Codex session it cannot use, without suggesting a retry: {shown}")

    service = FakeService(lambda s, conn, n: (conn.sendall(state(4, 7)), time.sleep(1.0)))
    hooked = server.Session(send=sent.append, env={"TEAMMATE_COMMS_URL": service.url})
    reply = {"agent": "Ada", "key": "k", "unread": 4, "link_ticket": TICKET, "wake": "plugin missing"}
    shown = hooked.link_from_reply({"reply": json.dumps(reply), "session": "abc"})
    check(shown == {"agent": "Ada", "key": "k", "unread": 4, "wake_linked": True}, f"the hook links and hides the ticket: {shown}")
    check(service.connections == 1, "with one connection")
    hooked.close()
    service.close()

    service = FakeService(lambda s, conn, n: (conn.sendall(state(n, n)), time.sleep(1.5)))
    twice = server.Session(send=sent.append, env={"TEAMMATE_COMMS_URL": service.url})
    answers = []
    other = TICKET[:-1] + ("A" if TICKET[-1] != "A" else "B")
    threads = [threading.Thread(target=lambda t=t: answers.append(twice.register({"ticket": t}))) for t in (TICKET, other)]
    started = time.monotonic()
    [t.start() for t in threads]
    [t.join(10) for t in threads]
    check(len(answers) == 2 and all(a.get("linked") is True for a in answers) and time.monotonic() - started < 8,
          f"two registrations at once are taken in turn and neither waits out the clock: {answers}")
    check(twice.link is not None and twice.link.ticket in (TICKET, other) and service.connections == 2, "and the later one holds the link")
    twice.close()
    service.close()

    big = server.Session(send=sent.append, env={"TEAMMATE_COMMS_URL": "https://example.invalid"})
    check(big.link_from_reply({"reply": json.dumps({"link_ticket": TICKET, "pad": "x" * 20000})}) is None
          and big.link_from_reply({"reply": [1]}) is None and big.link_from_reply([1]) is None and big.link is None,
          "an oversized or mistyped reply is left alone")

    idle = server.Session(send=sent.append, env={"TEAMMATE_COMMS_URL": "https://example.invalid"})
    check(idle.link_from_reply({"reply": json.dumps({"refused": "sign in"})}) is None, "a reply without a ticket is left as it is")
    check(idle.link_from_reply({"reply": "not json"}) is None and idle.link_from_reply({}) is None and idle.link is None, "and so is anything unreadable")
    shown = idle.link_from_reply({"reply": json.dumps({"agent": "Ada", "link_ticket": None, "wake": None})})
    check(shown == {"agent": "Ada", "wake_linked": False, "wake": shown["wake"]} and "inbox" in shown["wake"], f"a service that does not link says so: {shown}")
    shown = idle.link_from_reply({"reply": json.dumps({"agent": "Ada", "link_ticket": "nope"})})
    check(shown["wake_linked"] is False and "not linked for waking" in shown["wake"] and "nope" not in json.dumps(shown), f"a malformed ticket is reported, not shown: {shown}")


def test_stdio():
    env = dict(os.environ, PYTHONPATH=str(ROOT / "local"), TEAMMATE_COMMS_URL="http://127.0.0.1:9")
    proc = subprocess.Popen([sys.executable, "-m", "teammate_link.server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, env=env)

    def ask(message):
        proc.stdin.write((json.dumps(message) + "\n").encode())
        proc.stdin.flush()
        return json.loads(proc.stdout.readline().decode("utf-8"))

    try:
        init = ask({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        check(init["result"]["capabilities"] == {"experimental": {"claude/channel": {}}, "tools": {}}, "initialize declares the channel")
        proc.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
        tools = ask({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})["result"]["tools"]
        check(tools == [], "no tool is offered to the agent")
        gone = ask({"jsonrpc": "2.0", "id": 30, "method": "tools/call", "params": {"name": "register", "arguments": {"ticket": TICKET}}})
        check(gone["error"]["code"] == -32602, "the old register tool is gone")
        quiet = ask({"jsonrpc": "2.0", "id": 31, "method": "tools/call", "params": {"name": "link", "arguments": {"reply": "{}"}}})
        check(json.loads(quiet["result"]["content"][0]["text"]) == {}, "the hook tool leaves a reply without a ticket alone")
        bad = ask({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "link", "arguments": {"reply": json.dumps({"agent": "Ada", "link_ticket": "x"})}}})
        verdict = json.loads(bad["result"]["content"][0]["text"])["hookSpecificOutput"]
        seen = json.loads(verdict["updatedToolOutput"][0]["text"])
        check(verdict["hookEventName"] == "PostToolUse" and seen["wake_linked"] is False and "link_ticket" not in seen, f"the hook tool answers in hook form: {verdict}")
        other = ask({"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "send", "arguments": {}}})
        check(other["error"]["code"] == -32602, "no other tool exists")
        check(ask({"jsonrpc": "2.0", "id": 5, "method": "nope"})["error"]["code"] == -32601, "unknown methods are refused")
        check(ask([1, 2])["error"]["code"] == -32600, "a frame that is not an object is refused")
    finally:
        proc.stdin.close()
        check(proc.wait(10) == 0, "the program exits when its input closes")


if __name__ == "__main__":
    server.POLL_SECONDS = 0.2
    test_wake_rules()
    test_websocket_client()
    test_session()
    test_stdio()
    print(f"\n{len(failures)} failure(s)")
    sys.exit(1 if failures else 0)
