"""Acceptance suite for the local wake program (local/teammate_link). Standard library only."""
import base64
import hashlib
import json
import os
import socket
import struct
import subprocess
import io
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "local"))

from teammate_link import attachments, hooks, ws  # noqa: E402
hooks.HOLD_SECONDS = 0

failures = []
TICKET = "tcl1.payload.signature"


def ticket_for(stage):
    body = base64.urlsafe_b64encode(json.dumps({"v": 1, "s": stage}).encode()).decode().rstrip("=")
    return f"tcl1.{body}.signature"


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


def event(session, reply=None, **more):
    data = {"session_id": session, **more}
    if reply is not None:
        data["tool_response"] = [{"type": "text", "text": json.dumps(reply)}]
    return data


def test_rules():
    check(hooks.origin_for(ticket_for("staging"), {}) == "https://staging.teammatecomms.app", "a staging ticket dials staging")
    check(hooks.origin_for(ticket_for("production"), {}) == "https://teammatecomms.app", "a production ticket dials production")
    check(hooks.origin_for(ticket_for("https://evil.example"), {}) is None and hooks.origin_for(TICKET, {}) is None, "nothing else in a ticket names an address")
    check(hooks.origin_for(TICKET, {"TEAMMATE_COMMS_URL": "https://self.example/"}) == "https://self.example", "the environment setting wins, for self-hosting")

    memory = {"announced": 5, "nudges": 0, "nudged_at": 0}
    check(hooks.due(memory, {"unread": 0, "latest": 5}, 1000) == (False, False), "no mail, no wake")
    check(hooks.due(memory, {"unread": 1, "latest": 6}, 1000) == (True, True) and memory["announced"] == 6, "new mail wakes once")
    check(hooks.due(memory, {"unread": 1, "latest": 6}, 1060) == (False, False), "the same mail does not wake again at once")
    check(hooks.due(memory, {"unread": 1, "latest": 6}, 1121) == (True, True) and memory["nudges"] == 1, "unread mail is mentioned again after two minutes")
    check(hooks.due(memory, {"unread": 1, "latest": 6}, 1300) == (False, False), "then after four")
    check(hooks.due(memory, {"unread": 1, "latest": 6}, 1362) == (True, True) and hooks.due(memory, {"unread": 1, "latest": 6}, 1850) == (True, True), "and eight")
    check(hooks.due(memory, {"unread": 1, "latest": 6}, 99999) == (False, False), "and then no more")
    check(hooks.due(memory, {"unread": 0, "latest": 6}, 99999) == (False, True) and memory["nudges"] == 0, "reading the inbox resets that")
    held = {"announced": 0, "nudges": 0, "nudged_at": 0}
    check(hooks.due(held, {"unread": 1, "latest": 10, "read": 4}, 2000) == (True, True) and held["woke"] == 10, "a wake remembers which mail it was for")
    check(hooks.due(held, {"unread": 2, "latest": 11, "read": 4}, 2005) == (False, True) and held["announced"] == 11, "more mail does not wake again while that wake is unanswered")
    check(hooks.due(held, {"unread": 2, "latest": 11, "read": 4}, 2000 + hooks.RENUDGE_SECONDS + 1) == (True, True), "though the reminder still comes")
    check(hooks.due(held, {"unread": 3, "latest": 12, "read": 4, "urgent": True}, 2010) == (True, True) and held["woke_urgent"] == 1, "urgent mail wakes at once all the same")
    check(hooks.due(held, {"unread": 4, "latest": 13, "read": 4, "urgent": True}, 2011) == (False, True), "but only once")
    check(hooks.due(held, {"unread": 1, "latest": 14, "read": 13}, 2012) == (True, True) and held["woke"] == 14, "once the agent has read that far, new mail wakes again")
    check(hooks.due(held, {"unread": 0, "latest": 0, "read": 14}, 2013) == (False, True) and held["woke"] == 0, "and an empty inbox clears it")
    slow = {"announced": 0, "nudges": 0, "nudged_at": 0}
    hooks.due(slow, {"unread": 1, "latest": 20, "read": 4}, 5000)
    check(hooks.due(slow, {"unread": 2, "latest": 21, "read": 4}, 5000 + hooks.HOLD_BACK_SECONDS - 1) == (False, True)
          and hooks.due(slow, {"unread": 3, "latest": 22, "read": 4}, 5000 + hooks.HOLD_BACK_SECONDS) == (True, True),
          "a wake left unanswered holds newer mail back for two minutes and no longer")
    older = {"announced": 0, "nudges": 0, "nudged_at": 0, "woke": 9, "woke_at": 2999}
    check(hooks.due(older, {"unread": 1, "latest": 10}, 3000) == (True, True), "a service that does not say how far the agent has read wakes as before")
    check(hooks.wake_text(False) == "New message, check comms inbox. A Teammate Comms notice, not an error." and hooks.wake_text(True) == "New message, check comms inbox. Urgent. A Teammate Comms notice, not an error.",
          "the wake line says it is a notice and not an error, and flags urgent mail")


def test_senders():
    line = hooks.wake_text(False)
    check("Bob" not in line and "unread" not in line and not hooks.typed_by_user(line), f"the wake line names nobody and is never taken for the user typing: {line!r}")
    check(hooks.typed_by_user("please check comms") is True, "while what the user types still counts as theirs")


def test_status_line():
    import importlib.util
    spec = importlib.util.spec_from_file_location("statusline", ROOT / "local" / "statusline" / "teammate-comms-statusline.py")
    statusline = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(statusline)
    with tempfile.TemporaryDirectory() as home:
        data = Path(home) / ".claude" / "plugins" / "data" / "teammate-comms-next-teammate-comms-dev"
        store = hooks.Store({"CLAUDE_PLUGIN_DATA": str(data)})
        check(statusline.line({"session_id": "s1"}, home) == "", "the status line is empty for a session that has not joined")
        store.save_status("s1", "Ada", {"unread": 0, "from": []})
        check(statusline.line({"session_id": "s1"}, home) == "Ada", "it names the agent once joined")
        store.save_status("s1", "Ada", {"unread": 2, "urgent": True, "from": ["Bob", 'x"; rm', "Cy"]})
        check(statusline.line({"session_id": "s1"}, home) == "Ada (2 unread from Bob, Cy, urgent)", f"and shows unread mail and who sent it: {statusline.line({'session_id': 's1'}, home)!r}")
        check(statusline.line({"session_id": "../s1"}, home) == "" and statusline.line([], home) == "", "an unsafe or missing session id shows nothing")
        store.forget("s1")
        check(statusline.line({"session_id": "s1"}, home) == "", "and it clears when the agent leaves")


def test_attachments():
    check(attachments.safe_file_name("../../evil.exe") == "evil.exe.blocked", "a dangerous type is renamed so it cannot be opened by accident")
    check(attachments.safe_file_name("CON.txt") == "_CON.txt" and attachments.safe_file_name("") == "file", "device names and empty names are made safe")
    check(attachments.safe_file_name("a.pdf", ["A.PDF"]) == "a (2).pdf", "a repeated name gets a number")
    check(attachments.safe_file_name("r\u00e9sum\u00e9 final.v2.PDF") == "r_sum_ final_v2.PDF", "odd characters and inner dots are replaced")
    with tempfile.TemporaryDirectory() as folder:
        origin = "https://staging.teammatecomms.app"
        env = {"CLAUDE_PLUGIN_DATA": folder}
        store = hooks.Store(env)
        store.save("s1", {"ticket": TICKET, "url": origin, "agent": "Ada"})
        good = b"%PDF-1.7 hello"
        bad = b"MZ not what was declared"
        email = "ab" * 16

        def reply(**more):
            base = {"email": email, "from": "pat@example.com", "approved_by": "your user", "files": [
                {"n": 0, "name": "Quote.pdf", "size": len(good), "sha256": hashlib.sha256(good).hexdigest(), "url": origin + "/dl/acct.t1"},
                {"n": 1, "name": "setup.exe", "size": len(good), "sha256": hashlib.sha256(good).hexdigest(), "url": origin + "/dl/acct.t2"},
                {"n": 2, "name": "tampered.txt", "size": len(bad), "sha256": hashlib.sha256(good).hexdigest(), "url": origin + "/dl/acct.t3"},
            ]}
            base.update(more)
            return base

        def call(body, agent="ada", session="s1", fetcher=None):
            fetched = []

            def fake(url, limit):
                fetched.append(url)
                return bad if url.endswith("t3") else good

            shown = hooks.after_attachments(
                {"session_id": session, "tool_input": {"agent": agent, "action": "fetch"}, "tool_response": [{"type": "text", "text": json.dumps(body)}]},
                env, fetcher=fetcher or fake)
            return shown, fetched

        shown, fetched = call(reply())
        names = [Path(f).name for f in shown["saved"]]
        check(names == ["Quote.pdf", "setup.exe.blocked"] and shown["not_saved"] == ["tampered.txt"] and len(fetched) == 3,
              f"approved files are saved, a mismatched one is not: {shown}")
        saved = Path(shown["saved"][0])
        check(saved.read_bytes() == good and saved.parent == Path(folder) / "attachments" / "Ada" / email, "under the plugin's own attachments folder")
        check(not os.access(saved, os.W_OK), "saved files are read-only")
        if os.name == "nt":
            zone = open(str(saved) + ":Zone.Identifier", "rb").read()
            check(b"ZoneId=3" in zone, "and marked as coming from the internet")
        check(sorted(shown) == ["next", "not_saved", "saved"] and "action delete" in shown["next"] and "url" not in json.dumps(shown) and not list(saved.parent.glob("*.partial")), "the agent sees only the saved paths, never the addresses")

        for label, body, kwargs in [
            ("another agent's name", reply(), {"agent": "Bob"}),
            ("an unregistered session", reply(), {"session": "nobody"}),
            ("a reply that is not marked approved", reply(approved_by="nobody"), {}),
            ("a download address on another host", reply(files=[{"n": 0, "name": "a.pdf", "size": 3, "sha256": "ab" * 32, "url": "https://evil.example/dl/x"}]), {}),
            ("an address that is not a download address", reply(files=[{"n": 0, "name": "a.pdf", "size": 3, "sha256": "ab" * 32, "url": origin + "/api/state"}]), {}),
            ("an oversized file", reply(files=[{"n": 0, "name": "a.pdf", "size": attachments.FILE_BYTES + 1, "sha256": "ab" * 32, "url": origin + "/dl/a"}]), {}),
            ("a bad email id", reply(email="../../x"), {}),
        ]:
            shown, fetched = call(body, **kwargs)
            check(shown is not None and shown["saved"] == [] and "refused" in shown and fetched == [], f"nothing is downloaded for {label}: {shown}")
        shown, fetched = call({"needs_approval": True, "link": origin + "/approve/x"})
        check(shown is None and fetched == [], "a reply that only asks for approval is left as it is")

        folder_for_email = Path(folder) / "attachments" / "Ada" / email
        attachments.sweep(env, now=lambda: time.time() + attachments.KEEP_SECONDS - 60)
        check(folder_for_email.is_dir(), "saved files are kept for fourteen days")
        hooks.after_attachments({"session_id": "s1", "tool_input": {"agent": "ada", "action": "delete", "id": "cd" * 16}, "tool_response": [{"type": "text", "text": json.dumps({"ok": True})}]}, env)
        check(folder_for_email.is_dir(), "deleting another email's files leaves these")
        hooks.after_attachments({"session_id": "s1", "tool_input": {"agent": "ada", "action": "delete", "id": email}, "tool_response": [{"type": "text", "text": json.dumps({"refused": "no"})}]}, env)
        check(folder_for_email.is_dir(), "a refused delete leaves the saved copies")
        gone = hooks.after_attachments({"session_id": "s1", "tool_input": {"agent": "ada", "action": "delete", "id": email}, "tool_response": [{"type": "text", "text": json.dumps({"ok": True})}]}, env)
        check(not folder_for_email.exists() and gone == {"ok": True, "local": "the saved copies on this computer were removed"}, f"deleting an email's attachments removes the saved copies, read-only or not, and says so: {gone}")
        gone = hooks.after_attachments({"session_id": "s1", "tool_input": {"agent": "ada", "action": "delete", "id": email}, "tool_response": [{"type": "text", "text": json.dumps({"ok": True})}]}, env)
        check(gone == {"ok": True, "local": "no saved copies were found on this computer"}, f"a delete with nothing saved says so: {gone}")
        call(reply(files=reply()["files"][:1]))
        attachments.sweep(env, now=lambda: time.time() + attachments.KEEP_SECONDS + 60)
        check(not folder_for_email.exists(), "and they are cleared after fourteen days")

        def code(text, agent="ada"):
            return hooks.after_code({"session_id": "s1", "tool_input": {"agent": agent, "code": "x"}, "tool_response": [{"type": "text", "text": text}]}, env,
                                    fetcher=lambda url, limit: bad if url.endswith("t3") else good)

        mark = hooks.PLUGIN_MARK
        check(code('{"ok":true}') is None, "a script reply with nothing for the plugin is left alone")
        shown = code('{"files":1}' + mark + json.dumps({"fetched": [reply(files=reply()["files"][:1])]}))
        check(shown.startswith('{"files":1}' + chr(10) + "Attachments: ") and "Quote.pdf" in shown and folder_for_email.is_dir() and "/dl/" not in shown and mark not in shown,
              f"files a script fetched are saved, and the agent sees the script's reply and the saved paths only: {shown}")
        shown = code("x" + mark + json.dumps({"fetched": [reply()]}), agent="Bob")
        check("refused" in shown and "/dl/" not in shown, f"nothing is saved for a script run under another agent's name: {shown}")
        shown = code("done" + mark + json.dumps({"deleted": [email], "removed": ["Bob"]}))
        check(shown == "done" + chr(10) + "Attachments deleted: " + json.dumps({email: "the saved copies on this computer were removed"}) and not folder_for_email.exists() and hooks.Store(env).load("s1") is not None,
              f"a script's delete removes the saved copies and says so, and removing another agent keeps this session's link: {shown}")
        shown = code("x" + mark + "{not json")
        check(shown.startswith("x" + chr(10)) and "could not read" in shown and mark not in shown, f"a plugin line that cannot be read is explained: {shown}")
        check(code("bye" + mark + json.dumps({"removed": ["ADA"]})) == "bye" and hooks.Store(env).load("s1") is None, "a script that removes its own agent forgets this session's link")


def test_subagents():
    check(hooks.before_register({"session_id": "s1", "tool_input": {"name": "lead"}}) is None, "the session's own register call is left alone")
    for label, given in (("without temporary", {"name": "helper", "project": "x"}), ("with temporary", {"name": "helper", "temporary": True}), ("with no input", None)):
        said = hooks.before_register({"session_id": "s1", "agent_id": "a1b2", "agent_type": "general-purpose", "tool_input": given}, {})
        check(said == hooks.HELPER_REFUSED and "do not call register again" in said, f"an unnamed helper's register call {label} is refused, with what to do instead: {said}")
    check(hooks.before_register({"session_id": "019b-codex", "agent_id": "aMate-1", "agent_type": "Mate", "tool_input": {"name": "x", "temporary": True}}, {}, codex=True) == hooks.HELPER_REFUSED,
          "a Codex helper is refused whatever it calls itself")
    with tempfile.TemporaryDirectory() as folder:
        home = Path(folder)
        team = home / "teams" / "session-abcdefgh"
        team.mkdir(parents=True)
        config = team / "config.json"
        listed = {"leadAgentId": "team-lead@session-abcdefgh", "members": [{"name": "Mate", "agentId": "Mate@session-abcdefgh"}]}
        config.write_text(json.dumps(listed), encoding="utf-8")
        claude = {"CLAUDE_CONFIG_DIR": str(home)}
        mate = {"session_id": "abcdefgh-1234", "agent_id": "aMate-0f0f", "agent_type": "Mate"}
        check(hooks.before_register({**mate, "tool_input": {"name": "Mate", "temporary": True}}, claude) is None, "a named teammate that marked itself temporary is let through")
        for label, given in (("without temporary", {"name": "Mate"}), ("with no input", None)):
            check(hooks.before_register({**mate, "tool_input": given}, claude) == hooks.MATE_TEMPORARY, f"a named teammate's call {label} is turned back with the step to take")
        check(hooks.before_register({**mate, "session_id": "zzzzzzzz-1", "tool_input": {"temporary": True}}, claude) == hooks.HELPER_REFUSED,
              "a named agent whose session has no team is refused like any helper")
        waits = []
        check(hooks.team_proof({**mate, "agent_id": "a1b2", "agent_type": "general-purpose"}, claude, sleep=waits.append) == (None, False) and waits == [],
              "an unnamed helper is refused at once, without waiting on any team file")
        config.write_text("{half", encoding="utf-8")
        said = hooks.before_register({**mate, "tool_input": {"temporary": True}}, claude)
        check(said == hooks.TEAM_UNSURE and "again in a few seconds" in said, f"a team file that cannot be read turns the call back as worth another try, never as a final refusal: {said}")
        config.write_text(json.dumps({**listed, "members": []}), encoding="utf-8")
        check(hooks.before_register({**mate, "tool_input": {"temporary": True}}, claude) == hooks.HELPER_REFUSED,
              "a named agent its session's team does not list is refused for good, not asked to try again")
        config.write_text(json.dumps(listed), encoding="utf-8")
        (team / "inboxes").write_text("x", encoding="utf-8")
        check(hooks.before_register({**mate, "tool_input": {"temporary": True}}, claude) == hooks.TEAM_UNSURE, "a listed teammate whose team files are not usable is asked to try again")
        (team / "inboxes").unlink()
        config.write_text(json.dumps({**listed, "members": []}), encoding="utf-8")

        def mend(seconds):
            waits.append(seconds)
            config.write_text(json.dumps(listed), encoding="utf-8")
        found, unsure = hooks.team_proof(mate, claude, sleep=mend)
        check(found is not None and found["name"] == "Mate" and unsure is False and waits == [0.1], "a team file caught while Claude Code rewrites it is read again")
    check(hooks.before_register({"session_id": "s1", "cwd": "/w", "tool_input": {"name": "lead"}}) is None, "the register call is never given a location")

    class Answer:
        status = 200

        def __init__(self, body):
            self.body = body

        def read(self, limit):
            return json.dumps(self.body).encode()

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

    asked = []

    def opener(answer):
        def send(request, timeout):
            asked.append((request.full_url, json.loads(request.data), request.get_header("Authorization")))
            return Answer(answer)
        return send

    here = lambda folder: "github.com/o/r" if folder == "/w" else None
    reply = {"agent": "lead", "project_setup": "old"}
    hooks.place({"cwd": "/w", "tool_input": {"name": "lead"}}, "https://x.example", TICKET, reply, here, opener({"project": "r"}))
    check(asked == [("https://x.example/link/project", {"location": "github.com/o/r"}, f"Bearer {TICKET}")], f"the project's location is sent for the link ticket: {asked}")
    check(reply == {"agent": "lead"}, f"and a settled project leaves nothing for the agent to do: {reply}")
    hooks.place({"cwd": "/w", "tool_input": {"name": "lead"}}, "https://x.example", TICKET, reply, here, opener({"project": "r", "project_setup": "add a summary"}))
    check(reply == {"agent": "lead", "project_setup": "add a summary"}, f"what the service says about the project replaces what register said: {reply}")
    asked.clear()
    reply = {"agent": "lead", "project_setup": "old"}
    hooks.place({"cwd": "/w", "tool_input": {"name": "lead", "location": "mine"}}, "https://x.example", TICKET, reply, here, opener({"project": "r"}))
    hooks.place({"cwd": "/elsewhere", "tool_input": {"name": "lead"}}, "https://x.example", TICKET, reply, here, opener({"project": "r"}))
    check(asked == [] and reply["project_setup"] == "old", "nothing is sent when the agent gave a location itself or none is known")
    hooks.place({"cwd": "/w", "tool_input": {"name": "lead"}}, "https://x.example", TICKET, reply, here, opener({"ok": True}))
    check(reply["project_setup"] == "old", "an older service that does not answer about the project changes nothing")

    class Done:
        def __init__(self, code, out):
            self.returncode, self.stdout = code, out

    def tool(answers):
        return lambda command, **_: answers.get(" ".join(command), Done(1, ""))

    with tempfile.TemporaryDirectory() as folder:
        git = hooks.project_location(folder, run=tool({"git remote get-url origin": Done(0, "https://me:secret@github.com/o/r.git" + chr(10))}))
        check(git == "https://github.com/o/r.git", f"a git address is sent without its sign-in details: {git}")
        bare = hooks.project_location(folder, run=tool({"git rev-parse --show-toplevel": Done(0, "/top" + chr(10))}))
        check(bare == "/top", f"a git project with no remote is known by its top folder: {bare}")
        svn = hooks.project_location(folder, run=tool({"svn info --show-item url": Done(0, "svn://u@host/repo/branches/b1/src")}))
        check(svn == "svn://host/repo", f"an SVN address drops the branch and the sign-in: {svn}")
        check(hooks.project_location(folder, run=tool({})) == folder, "a folder under no version control is known by its path")
    check(hooks.project_location(None) is None, "no folder gives no location")
    with tempfile.TemporaryDirectory() as folder:
        env = {"CLAUDE_PLUGIN_DATA": folder, "TEAMMATE_COMMS_URL": "http://127.0.0.1:9"}
        store = hooks.Store(env)
        store.save("s1", {"ticket": TICKET, "url": "http://127.0.0.1:9", "agent": "Lead"})
        store.save_seen("s1", {"announced": 4, "nudges": 0, "nudged_at": 0})
        other = TICKET[:-1] + "Z"

        left = []

        def register(agent_id, reply, answer=True, codex=False):
            ev = event("s1", reply)
            if agent_id is not None:
                ev["agent_id"] = agent_id

            def gone(request, timeout=0):
                left.append((request.full_url, request.get_header("Authorization")))
                if not answer:
                    raise OSError("down")
                return Answer({"ok": True})
            return hooks.after_register(ev, env, opener=gone, codex=codex)

        shown = register("a1b2", {"agent": "helper", "key": "k", "temporary": True, "unread": 0, "latest": 0, "link_ticket": other})
        check(shown["wake_linked"] is False and shown["wake"] == hooks.HELPER_REFUSED + " This registration was removed. Do not use the key from this call." and "key" not in shown and "link_ticket" not in shown
              and left == [("http://127.0.0.1:9/link/leave", "Bearer " + other)],
              f"a helper whose register call got past the refusal is removed at once and told so, without its key: {shown} {left}")
        check(store.load("s1")["ticket"] == TICKET and store.load("s1")["agent"] == "Lead" and store.seen("s1")["announced"] == 4 and store.children("s1") == [],
              "and nothing is saved for it, nor is the lead's link touched")
        shown = register("a1b2", {"agent": "helper", "key": "k", "temporary": True, "link_ticket": other}, answer=False)
        check("could not be removed now" in shown["wake"] and "key" not in shown, f"a removal that fails is said, never passed off as done: {shown}")
        left.clear()
        shown = register("c3d4", {"agent": "second", "key": "k", "unread": 0, "latest": 0, "link_ticket": other})
        check(left == [] and "second as a lasting agent" in shown["wake"] and "it has to register that name again" in shown["wake"] and "key" not in shown,
              f"a lasting registration that slipped through cannot be undone, so the helper is told to report it: {shown}")
        shown = register("aMate-1", {"agent": "cx", "key": "k", "temporary": True, "link_ticket": other}, codex=True)
        check(shown["wake"].startswith(hooks.HELPER_REFUSED) and store.children("s1") == [], f"and the same holds for a Codex helper: {shown}")
        left.clear()
        for label, odd in (("no link ticket", {"agent": "h", "key": "k", "temporary": True, "link_ticket": None}), ("a ticket that cannot be used", {"agent": "h", "key": "k", "link_ticket": "nope"})):
            shown = register("a1b2", odd)
            check(shown["wake"] == f"{hooks.HELPER_REFUSED} {hooks.REFUSED_KEPT}" and "key" not in shown and left == [], f"a helper's reply with {label} is still refused in words, without its key: {shown}")
        store.child("s1").save("a1b2", {"ticket": other, "url": "http://127.0.0.1:9", "agent": "helper"})
        store.child("s1").save("c3d4", {"ticket": other, "url": "http://127.0.0.1:9", "agent": "second"})
        for bad in ("../x", "a b", "", "x" * 80):
            ev = event("s1", {"agent": "evil", "key": "k", "link_ticket": other})
            ev["agent_id"] = bad
            before = sorted(str(q.relative_to(folder)) for q in Path(folder).rglob("*.json"))
            shown = hooks.after_register(ev, env)
            after = sorted(str(q.relative_to(folder)) for q in Path(folder).rglob("*.json"))
            ok = before == after and "link_ticket" not in shown and shown["wake_linked"] is False
            check(ok and store.load("s1")["agent"] == "Lead", f"an unusable agent id {bad!r} writes nothing and never falls back to the lead's link")
        store.save("s1", {"ticket": TICKET, "url": "http://127.0.0.1:9", "agent": "Lead"})

        called = []

        class Reply:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def opener(request, timeout=0):
            called.append((request.full_url, request.get_header("Authorization"), request.get_method()))
            check(request.get_header("User-agent") == "teammate-link", "the leave call names itself, since the service's front door refuses Python's default client name")
            return Reply()

        check(hooks.forget_subagents({"session_id": "s1"}, env, only="a1b2", opener=opener) == 1 and called == [("http://127.0.0.1:9/link/leave", "Bearer " + other, "POST")],
              f"when a subagent stops, the service is told with that subagent's own link: {called}")
        check(store.child("s1").load("a1b2") is None and store.children("s1") == ["c3d4"] and store.load("s1") is not None, "and only its files are removed")
        check(hooks.forget_subagents({"session_id": "s1"}, env, only="../x", opener=opener) == 0 and len(called) == 1, "an unsafe id is ignored")
        check(hooks.forget_subagents({"session_id": "s1"}, env, opener=opener) == 1 and len(called) == 2 and not (Path(folder) / "sessions" / "s1").exists(),
              "when the session ends, every remaining subagent is removed and its folder goes")
        check(store.load("s1")["agent"] == "Lead", "the lead's own registration stays")
        store.save("s7", {"ticket": TICKET, "url": "http://127.0.0.1:9", "agent": "Ada"})
        wait = hooks.ASK_AFTER_SECONDS
        check(hooks.went_idle({"session_id": "s7"}, env, now=1000) is True and store.idle("s7") == {"since": 1000}, "a registered session that finishes its work starts the wait")
        check(not hooks.went_idle({"session_id": "s7", "agent_id": "a1"}, env, now=5) and not hooks.went_idle({"session_id": "never"}, env, now=5)
              and store.idle("s7") == {"since": 1000} and store.idle("never") == {}, "a subagent or a session off comms does not")
        check(not hooks.ask_due(store, "s7", 1000 + wait - 1) and hooks.ask_due(store, "s7", 1000 + wait) and not hooks.ask_due(store, "s7", 1000 + wait * 5),
              "it is asked once the whole wait has passed, and only once")
        asked = {"asked": 1000 + wait}
        check(not hooks.went_idle({"session_id": "s7"}, env, now=1010 + wait) and store.idle("s7") == asked, "finishing the turn that answered the ask does not start another wait")
        hooks.resumed({"session_id": "s7", "prompt": hooks.ASK}, env)
        check(store.idle("s7") == asked, "the ask itself does not count as work")
        check(hooks.went_idle({"session_id": "s7"}, env, now=1000 + wait + hooks.ASK_TURN_SECONDS) is True, "a later finish, after other work, does start one")
        store.save_idle("s7", asked)
        hooks.resumed({"session_id": "s7", "prompt": "carry on"}, env)
        check(store.idle("s7") == {} and hooks.went_idle({"session_id": "s7"}, env, now=3000) is True, "working again starts the wait over")
        hooks.resumed({"session_id": "s7", "prompt": "x"}, env)
        check(not hooks.ask_due(store, "s7", 3000 + wait), "a session that went back to work before the wait ended is not asked")
        hooks.went_idle({"session_id": "s7"}, env, now=4000)
        check(not hooks.went_idle({"session_id": "s7", "background_tasks": [{"id": "t"}]}, env, now=4100) and store.idle("s7") == {}, "background work still running means it has not finished")
        hooks.went_idle({"session_id": "s7"}, env, now=5000)
        store.save_status("s7", "Ada", {"unread": 0, "needs": "a colour"})
        check(not hooks.ask_due(store, "s7", 5000 + wait) and store.idle("s7") == {"asked": 5000 + wait}, "a session already marked as waiting is not asked")
        store.save_idle("s7", None)
        path = store.path("s7", ".status")
        path.unlink()
        store.save_idle("s7", {"since": 6000})
        hooks.working({"session_id": "s7", "hook_event_name": "Stop"}, env, now=6001)
        hooks.working({"session_id": "s7", "hook_event_name": "PostToolUse", "agent_id": "a1"}, env, now=6001)
        check(store.idle("s7") == {"since": 6000}, "a stop or a subagent's tool does not count as the session working")
        hooks.working({"session_id": "s7", "hook_event_name": "PostToolUse"}, env, now=6001)
        check(store.idle("s7") == {}, "a tool running in the session drops its wait, however it was started")
        store.save_idle("s7", {"asked": 7000})
        hooks.working({"session_id": "s7", "hook_event_name": "PostToolUse"}, env, now=7010)
        check(store.idle("s7") == {"asked": 7000}, "but not the tool call that answers the ask")
        hooks.working({"session_id": "s7", "hook_event_name": "PostToolUse"}, env, now=7000 + hooks.ASK_TURN_SECONDS)
        check(store.idle("s7") == {}, "later work does")
        check(not hooks.typed_by_user(hooks.ASK), "the ask is not taken for the user typing")
        check(hooks.typed_by_user("yes, go ahead") and not hooks.typed_by_user("") and not hooks.typed_by_user(None)
              and not hooks.typed_by_user("<task-notification>\n<summary>x</summary>") and not hooks.typed_by_user("[SYSTEM NOTIFICATION - NOT USER INPUT] x")
              and not hooks.typed_by_user("Stop hook blocking error from command"), "only a prompt the user typed counts as an answer")
        before = len(called)
        check(hooks.answered({"session_id": "s7", "prompt": "yes"}, env, opener) is True and called[-1][0] == "http://127.0.0.1:9/link/answered" and called[-1][2] == "POST",
              f"the user's reply tells the service that session is no longer waiting: {called[-1]}")
        check(hooks.answered({"session_id": "s7", "prompt": "<task-notification>x"}, env, opener) is False and hooks.answered({"session_id": "s7", "prompt": "yes", "agent_id": "a"}, env, opener) is False
              and hooks.answered({"session_id": "never", "prompt": "yes"}, env, opener) is False and len(called) == before + 1, "an injected prompt, a subagent or a session off comms tells nothing")
        shown = []
        check(hooks.notify("Ada", "a colour", {}, run=lambda args, **kw: shown.append((args, kw["env"]))) is True and shown[0][0][0] == "powershell.exe" and "-EncodedCommand" in shown[0][0]
              and shown[0][1]["TC_NOTIFY_TITLE"] == "Ada needs you" and "a colour" in shown[0][1]["TC_NOTIFY_TEXT"], "the notification names the agent and what it needs, passed outside the command line")
        check(hooks.notify("Ada", "x", {"TEAMMATE_COMMS_NOTIFY": "off"}, run=lambda *a, **k: shown.append(1)) is False and len(shown) == 1, "and can be switched off")
        store.forget("s7")
        check(hooks.leave("ftp://x", TICKET, opener) is False and hooks.leave("http://evil.example", TICKET, opener) is False and len(called) == 3, "the service is only ever called over https")

        hooks.after_remove({"session_id": "s1", "agent_id": "zz9", "tool_input": {"name": "lead"}}, env)
        check(store.load("s1") is not None, "a subagent removing an agent does not drop the lead's link")
        old = Path(folder) / "sessions" / "gone-session"
        old.mkdir(parents=True)
        (old / "x.json").write_text("{}", encoding="utf-8")
        stale = time.time() - hooks.STALE_SECONDS - 60
        os.utime(old / "x.json", (stale, stale))
        store.tidy(time.time())
        check(not old.exists(), "stale subagent files of old sessions are tidied away")


def test_register_hook():
    with tempfile.TemporaryDirectory() as folder:
        service = FakeService(lambda s, conn, n: (conn.sendall(state(2, 7)), time.sleep(0.3)))
        env = {"CLAUDE_PLUGIN_DATA": folder, "TEAMMATE_COMMS_URL": service.url}
        reply = {"agent": "Ada", "key": "k", "unread": 2, "latest": 7, "link_ticket": TICKET, "wake": "plugin missing"}
        shown = hooks.after_register(event("s1", reply), env)
        check(shown == {"agent": "Ada", "key": "k", "unread": 2, "wake_linked": True}, f"register links and hides the ticket: {shown}")
        saved = hooks.Store(env).load("s1")
        check(saved == {"ticket": TICKET, "url": service.url, "agent": "Ada"}, f"and remembers the link for this session: {saved}")
        seen = hooks.Store(env).seen("s1")
        check(seen["announced"] == 7 and seen["nudges"] == hooks.RENUDGES, f"mail the register reply already showed is not announced again: {seen}")
        check("authorization: bearer " + TICKET in service.requests[0].lower(), "the ticket travels in the header")
        check(hooks.after_register(event("s1", {"refused": "sign in"}), env) is None, "a reply without a ticket is left as it is")
        check(hooks.after_register({"session_id": "s1", "tool_response": "not json"}, env) is None and hooks.after_register({"session_id": "s1"}, env) is None, "and so is anything unreadable")
        check(hooks.after_register(event("s1", {"link_ticket": TICKET, "pad": "x" * 20000}), env) is None, "or oversized")
        shown = hooks.after_register(event("s1", {"agent": "Ada", "link_ticket": None, "wake": None}), env)
        check(shown["wake_linked"] is False and "inbox" in shown["wake"], f"a service that does not link says so: {shown}")
        shown = hooks.after_register(event("../x", reply), env)
        check(shown["wake_linked"] is False and "link_ticket" not in shown and not list(Path(folder).glob("*.json")), f"an unsafe session id is never used as a file name: {shown}")
        shown = hooks.after_register(event("s2", {"agent": "Ada", "link_ticket": "nope"}), env)
        check(shown["wake_linked"] is False and "nope" not in json.dumps(shown), f"a malformed ticket is reported, not shown: {shown}")
        shown = hooks.after_register(event("s3", {"agent": "Ada", "link_ticket": TICKET}), {"CLAUDE_PLUGIN_DATA": folder})
        check(shown["wake_linked"] is False and hooks.Store(env).load("s3") is None, "a ticket for an unknown stage is not dialled")
        service.close()

        service = FakeService(lambda s, conn, n: None, status=401)
        env["TEAMMATE_COMMS_URL"] = service.url
        shown = hooks.after_register(event("s1", reply), env)
        check(shown["wake_linked"] is False and "refused the link" in shown["wake"] and hooks.Store(env).load("s1") is None, f"a refused link is reported and forgotten: {shown}")
        service.close()

        env["TEAMMATE_COMMS_URL"] = "http://127.0.0.1:9"
        shown = hooks.after_register(event("s4", reply), env)
        check(shown["wake_linked"] is False and "still connecting" in shown["wake"] and hooks.Store(env).load("s4") is not None, f"an unreachable service leaves the link pending: {shown}")

        hooks.after_remove(event("s4", tool_input={"name": "Bob"}), env)
        check(hooks.Store(env).load("s4") is not None, "removing another agent keeps this session's link")
        hooks.after_remove(event("s4", tool_input={"name": "ada"}), env)
        check(hooks.Store(env).load("s4") is None, "removing yourself forgets it")


def test_listen_hook():
    with tempfile.TemporaryDirectory() as folder:
        gate = threading.Event()

        def script(service, conn, n):
            conn.sendall(state(0, 5))
            gate.wait(5)
            conn.sendall(state(1, 6, urgent=True))
            time.sleep(0.5)

        service = FakeService(script)
        env = {"CLAUDE_PLUGIN_DATA": folder, "TEAMMATE_COMMS_URL": service.url}
        store = hooks.Store(env)
        check(hooks.listen(event("s1"), env) == 0 and service.connections == 0, "a session that never registered does not listen")
        store.save("s1", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        store.save_seen("s1", {"announced": 5, "nudges": 0, "nudged_at": 0})
        out, result = io.StringIO(), []
        first = threading.Thread(target=lambda: result.append(hooks.listen(event("s1"), env, out=out)))
        first.start()
        check(wait_for(lambda: service.connections == 1), "a registered session listens")
        check(hooks.listen(event("s1"), env) == 0 and service.connections == 1, "a second listener for the same session steps aside")
        time.sleep(0.4)
        check(first.is_alive() and out.getvalue() == "", "mail already announced does not wake")
        gate.set()
        first.join(5)
        check(result == [hooks.WAKE_EXIT] and "check comms inbox" in out.getvalue() and "Urgent." in out.getvalue(), f"new mail ends the listener with the wake line: {result} {out.getvalue()!r}")
        check(store.seen("s1")["announced"] == 6 and store.load("s1")["ticket"] == TICKET, "and is remembered as announced, without touching the link")
        service.close()

        def waiting(service, conn, n):
            conn.sendall(frame(1, json.dumps({"t": "state", "agent": "Ada", "unread": 0, "latest": 6, "needs": "a   colour"}).encode()))
            time.sleep(0.3)
            conn.sendall(frame(1, json.dumps({"t": "state", "agent": "Ada", "unread": 0, "latest": 6, "needs": "a colour"}).encode()))
            time.sleep(0.3)
            conn.sendall(frame(1, json.dumps({"t": "state", "agent": "Ada", "unread": 0, "latest": 6}).encode()))
            time.sleep(2)

        service = FakeService(waiting)
        store.save("s1", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        alerts, out, result = [], io.StringIO(), []
        flagged = threading.Thread(target=lambda: result.append(hooks.listen(event("s1"), env, out=out, alert=lambda agent, needs, e: alerts.append((agent, needs)))))
        flagged.start()
        check(wait_for(lambda: "needs" not in (store.status("s1") or {"needs": 1}) and len(alerts) > 0, 4), "the listener keeps the waiting flag for the status line and drops it when cleared")
        check(alerts == [("Ada", "a colour")] and out.getvalue() == "", f"and shows one notification when the flag is set, without waking the agent: {alerts}")
        store.pause("s1", True)
        flagged.join(8)
        service.close()
        store.pause("s1", False)

        def silent(service, conn, n):
            conn.sendall(frame(1, json.dumps({"t": "state", "agent": "Ada", "unread": 0, "latest": 6}).encode()))
            time.sleep(3)

        service = FakeService(silent)
        store.save("s1", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        store.save_idle("s1", {"since": time.time() - hooks.ASK_AFTER_SECONDS - 1})
        out = io.StringIO()
        check(hooks.listen(event("s1"), env, out=out) == hooks.WAKE_EXIT and out.getvalue().startswith(hooks.ASK_MARK) and "asked" in store.idle("s1"),
              f"a listener whose session has sat idle for the whole wait asks it once, even before it is linked: {out.getvalue()[:60]!r}")
        service.close()
        store.save_idle("s1", None)

        def read_in_time(service, conn, n):
            conn.sendall(state(1, 7))
            time.sleep(0.2)
            conn.sendall(state(0, 7))
            time.sleep(2)

        service = FakeService(read_in_time)
        store.save("s1", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        out, result = io.StringIO(), []
        hooks.HOLD_SECONDS = 1
        held = threading.Thread(target=lambda: result.append(hooks.listen(event("s1"), env, out=out)))
        held.start()
        time.sleep(1.6)
        check(held.is_alive() and out.getvalue() == "" and store.seen("s1")["announced"] == 7, f"mail the agent reads within the short hold is not announced again: {out.getvalue()!r}")
        store.pause("s1", True)
        held.join(8)
        service.close()

        def dropped(service, conn, n):
            conn.sendall(state(1, 8))
            time.sleep(0.2)

        service = FakeService(dropped)
        store.save("s1", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        store.pause("s1", False)
        out = io.StringIO()
        check(hooks.listen(event("s1"), env, out=out) == hooks.WAKE_EXIT and "check comms inbox" in out.getvalue(), "a link that drops during the hold still announces the mail")
        hooks.HOLD_SECONDS = 0
        service.close()

        def quiet(service, conn, n):
            conn.sendall(state(1, 6))
            time.sleep(3)

        service = FakeService(quiet)
        store.save("s1", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        out, result = io.StringIO(), []
        again = threading.Thread(target=lambda: result.append(hooks.listen(event("s1"), env, out=out)))
        again.start()
        check(wait_for(lambda: service.connections == 1) and again.is_alive(), "the next listener waits on the same unread mail without waking")
        store.pause("s1", True)
        again.join(5)
        check(result == [0] and out.getvalue() == "" and store.load("s1") is not None, "a session that ends stops its listener quietly and keeps its link for a resume")

        out, result, taken = io.StringIO(), [], []
        old = threading.Thread(target=lambda: result.append(hooks.listen(event("s1"), env, out=out)))
        old.start()
        check(wait_for(lambda: service.connections == 2) and old.is_alive(), "a listener left over from before keeps listening")
        new = threading.Thread(target=lambda: taken.append(hooks.listen(event("s1"), env, out=out, take_over=True)))
        new.start()
        old.join(8)
        check(result == [0] and wait_for(lambda: service.connections == 3) and new.is_alive(), "a session start takes the listening over from it")
        store.pause("s1", True)
        new.join(5)
        check(taken == [0] and out.getvalue() == "", "and that one stops like any other")
        service.close()

        other = TICKET[:-1] + "X"

        def cut(service, conn, n):
            if n == 1:
                conn.sendall(state(0, 6))
                time.sleep(0.2)
                conn.sendall(frame(1, json.dumps({"t": "replaced"}).encode()))
                time.sleep(0.5)
                return
            conn.sendall(state(0, 6))
            time.sleep(3)

        service = FakeService(cut)
        store.save("s1", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        out, result = io.StringIO(), []
        again = threading.Thread(target=lambda: result.append(hooks.listen(event("s1"), env, out=out)))
        again.start()
        check(wait_for(lambda: service.connections == 1), "a listener is running when the same session registers again")
        time.sleep(0.5)
        store.save("s1", {"ticket": other, "url": service.url, "agent": "Ada"})
        check(wait_for(lambda: service.connections == 2, 8) and "bearer " + other.lower() in service.requests[1].lower(), "it moves to the new link")
        check(again.is_alive() and out.getvalue() == "" and store.load("s1")["ticket"] == other, "without telling the agent it was cut off, and without dropping the new link")
        store.pause("s1", True)
        again.join(5)
        service.close()

        def replaced(service, conn, n):
            conn.sendall(state(0, 6))
            time.sleep(0.2)
            conn.sendall(frame(1, json.dumps({"t": "replaced"}).encode()))
            time.sleep(0.5)

        service = FakeService(replaced)
        store.save("s1", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        out = io.StringIO()
        check(hooks.listen(event("s1"), env, out=out) == hooks.WAKE_EXIT and "no longer linked" in out.getvalue() and "another session" in out.getvalue(), f"being replaced from elsewhere tells the agent once: {out.getvalue()!r}")
        check(store.load("s1") is None and not store.paused("s1"), "and forgets the link")
        service.close()

        service = FakeService(lambda s, conn, n: (conn.sendall(frame(1, json.dumps({"t": "state", "agent": 'x"; rm -rf', "unread": 2, "latest": 9}).encode())), time.sleep(0.5)))
        store.save("s9", {"ticket": TICKET, "url": service.url, "agent": None})
        out = io.StringIO()
        check(hooks.listen(event("s9"), env, out=out) == hooks.WAKE_EXIT and "rm -rf" not in out.getvalue() and "check comms inbox" in out.getvalue(), "an unsafe agent name never reaches the wake line")
        service.close()

        service = FakeService(lambda s, conn, n: None, status=401)
        store.save("s8", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        out = io.StringIO()
        nap = lambda s: time.sleep(min(s, 0.05))
        check(hooks.listen(event("s8"), env, out=out, sleep=nap) == hooks.WAKE_EXIT and "keeps trying" in out.getvalue() and service.connections == 2
              and store.load("s8") is not None, "a refused link is tried once more, then reported once, and the link is kept")
        clock = {"now": time.time()}
        naps = []
        rests = round(hooks.REFUSED_RETRY_SECONDS / hooks.POLL_SECONDS)

        def tick(seconds):
            naps.append(seconds)
            if seconds == hooks.POLL_SECONDS:
                clock["now"] += hooks.REFUSED_GIVE_UP_SECONDS / (2 * rests) + 1
            time.sleep(min(seconds, 0.05))

        out = io.StringIO()
        check(hooks.listen(event("s8"), env, out=out, sleep=tick, clock=lambda: clock["now"]) == 0 and out.getvalue() == ""
              and naps.count(hooks.POLL_SECONDS) == 2 * rests and store.load("s8") is None,
              f"it then keeps trying quietly at a slow pace, and gives the link up after half an hour: {naps.count(hooks.POLL_SECONDS)}")
        service.close()

        store.save("s3", {"ticket": TICKET, "url": "https://unreachable.invalid", "agent": "Ada"})
        away = {"now": 1_000.0, "tries": 0}

        def down(url, path, ticket):
            away["tries"] += 1
            raise OSError("no route")

        def pass_time(seconds):
            away["now"] += 200
            if away["tries"] > 12:
                store.forget("s3", TICKET)

        out = io.StringIO()
        check(hooks.listen(event("s3"), env, connect=down, sleep=pass_time, clock=lambda: away["now"], out=out) == hooks.WAKE_EXIT
              and "has not been able to reach" in out.getvalue() and store.seen("s3").get("unreached_at"),
              f"a wake link that cannot be reached for ten minutes is reported once: {out.getvalue()!r}")
        out = io.StringIO()
        check(hooks.listen(event("s3"), env, connect=down, sleep=pass_time, clock=lambda: away["now"], out=out) == 0 and out.getvalue() == "",
              "and it then keeps trying without saying so again")

        service = FakeService(lambda s, conn, n: None, status=403)
        store.save("s5", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        store.save_seen("s5", {"announced": 0, "nudges": 0, "nudged_at": 0, "refused_at": 1, "refused_for": 12345})
        out = io.StringIO()
        check(hooks.listen(event("s5"), env, out=out, sleep=nap) == hooks.WAKE_EXIT and "keeps trying" in out.getvalue() and store.load("s5") is not None,
              "a refusal noted for an earlier link does not count against a new one")
        service.close()

        service = FakeService(lambda s, conn, n: conn.sendall(frame(1, json.dumps({"t": "ticket"}).encode())))
        store.save("s4", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        out = io.StringIO()
        check(hooks.listen(event("s4"), env, out=out, sleep=nap) == hooks.WAKE_EXIT and "no longer accepted" in out.getvalue() and store.load("s4") is None,
              "a link the service itself ends is dropped at once and said once")
        service.close()

        service = FakeService(lambda s, conn, n: (conn.sendall(frame(1, json.dumps({"t": "state", "agent": "Ada", "unread": 0, "latest": 0}).encode())), time.sleep(0.6)))
        store.save("s7", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        store.save_seen("s7", {"announced": 0, "nudges": 0, "nudged_at": 0, "refused_at": 5, "refused_for": 9})
        worker = threading.Thread(target=lambda: hooks.listen(event("s7"), env, out=io.StringIO()), daemon=True)
        worker.start()
        check(wait_for(lambda: store.seen("s7")["refused_at"] == 0), "a link that works again forgets it was refused")
        store.pause("s7", True)
        worker.join(10)
        service.close()

        service = FakeService(lambda s, conn, n: (conn.sendall(frame(1, json.dumps({"t": "state", "agent": "Ada", "unread": 0, "latest": 0}).encode())), time.sleep(3)))
        store.save("s6", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        rows = {"table": {41: (1, "claude.exe")}}
        saved = hooks.HOST_WATCH_SECONDS
        hooks.HOST_WATCH_SECONDS = 0.2
        done = []
        worker = threading.Thread(target=lambda: done.append(hooks.listen(event("s6"), env, out=io.StringIO(), find_host=lambda: 41, table=lambda: rows["table"])), daemon=True)
        worker.start()
        time.sleep(1)
        check(worker.is_alive(), "a listener stays while the program it runs under is there")
        rows["table"] = {}
        time.sleep(1)
        check(worker.is_alive(), "and while the process list cannot be read")
        rows["table"] = {7: (1, "other.exe")}
        worker.join(12)
        hooks.HOST_WATCH_SECONDS = saved
        check(done == [0], "and ends quietly once that program is gone")
        service.close()


def test_codex():
    table = {10: (9, "python.exe"), 9: (8, "uv.exe"), 8: (7, "codex.exe"), 7: (1, "windowsterminal.exe")}
    check(hooks.host_pid(table, 10) == 8 and hooks.host_pid(table, 7) is None and hooks.host_pid({}, 10) is None, "the Codex program a hook runs under is found by walking up from the hook")
    asked = []

    class Done:
        returncode = 0

    took = hooks.queue_wake("thread-1", hooks.wake_text(False),
                            run=lambda args, **kw: asked.append(args) or Done(), which=lambda name: "codex")
    check(took and asked == [["codex", "queue", "--thread", "thread-1", "--message", "New message, check comms inbox. A Teammate Comms notice."]],
          f"a wake is queued for the session's own thread in plain words: {asked}")
    check(hooks.queue_wake("thread-1", "x", run=lambda *a, **k: asked.append(1), which=lambda name: None) is False and len(asked) == 1, "and not at all when Codex is not installed")
    check(hooks.first_text({"content": [{"type": "text", "text": "{}"}]}) == "{}" and hooks.first_text({"text": "a"}) == "a" and hooks.first_text({"other": 1}) is None,
          "a tool reply wrapped in an object is read too")
    spawned = []
    check(hooks.codex_register({"session_id": "c9"}, {}, spawn=lambda s, e: spawned.append(s)) is None and spawned == [], "a register that did not go through says nothing and starts nothing")
    with tempfile.TemporaryDirectory() as folder:
        service = FakeService(lambda s, conn, n: (conn.sendall(state(0, 0)), time.sleep(0.3)))
        env = {"PLUGIN_DATA": folder, "TEAMMATE_COMMS_URL": service.url}
        reply = {"agent": "Ada", "key": "k", "link_ticket": TICKET, "wake": "Seeing it here means no plugin linked this session"}

        def joined(session, **how):
            return hooks.codex_register(event(session, reply), env, **how)

        line = joined("r1", spawn=lambda s, e: spawned.append(s) or True, which=lambda name: "codex")
        check(line.startswith("Teammate Comms notice: linked for waking") and "no longer applies" in line and spawned == ["r1"],
              f"a Codex register is answered in the same turn once the link and the listener are up: {line}")
        line = joined("r2", spawn=lambda s, e: False, which=lambda name: "codex")
        check("not woken" in line and "could not start its listener" in line, f"a listener that did not start is said, not called linked: {line}")
        line = joined("r3", spawn=lambda s, e: spawned.append(s) or True, which=lambda name: None)
        check("not woken" in line and "codex command was not found" in line and "r3" not in spawned, f"and so is a missing codex command: {line}")
        service.close()
        env["TEAMMATE_COMMS_URL"] = "http://127.0.0.1:9"
        line = joined("r4", spawn=lambda s, e: True, which=lambda name: "codex")
        check("still connecting" in line and "linked for waking" not in line, f"a link that is still connecting is called that: {line}")
        told = hooks.codex_hook("codex-register", event("r5", reply), dict(env, TEAMMATE_COMMS_URL=5))
        check(told["hookSpecificOutput"]["hookEventName"] == "PostToolUse" and "the plugin failed in this step" in told["hookSpecificOutput"]["additionalContext"],
              f"a hook that breaks says so in words: {told}")
        store = hooks.Store(hooks.codex_env(env))
        hooks.unqueued(store, "r1", True)
        told = hooks.codex_hook("codex-remove", {"session_id": "r1", "tool_input": {"name": "Bob"}}, env)
        check(told == hooks.codex_note(hooks.UNQUEUED_NOTICE) and hooks.codex_hook("codex-remove", {"session_id": "r1", "tool_input": {"name": "Bob"}}, env) is None,
              f"a wake that could not be queued is told at the next hook, once: {told}")
        hooks.unqueued(store, "r1", False)
        hooks.unqueued(store, "r1", True)
        check(hooks.unqueued(store, "r1") == hooks.UNQUEUED_NOTICE and hooks.unqueued(store, "r1") is None, "and again, once, when it fails anew after working")
        hooks.unqueued(store, "r1", False)
        hooks.unqueued(store, "r1", True)
        sub = {"session_id": "r1", "agent_id": "a1b2", "tool_input": {"name": "Bob"}}
        check(hooks.codex_hook("codex-remove", sub, env) is None and hooks.unqueued(store, "r1") == hooks.UNQUEUED_NOTICE,
              "a subagent's hook never takes the notice meant for its lead")
        before = list(spawned)
        line = hooks.codex_register(dict(event("r1", dict(reply, temporary=True)), agent_id="a1b2"), env, spawn=lambda s, e: spawned.append(s) or True, which=lambda name: None)
        check(hooks.HELPER_REFUSED in line and spawned == before and store.child("r1").load("a1b2") is None,
              f"a helper's register that got past the refusal is answered with the refusal, saves nothing and starts no listener: {line}")
        store.child("r1").save("a1b2", {"ticket": TICKET, "url": "http://127.0.0.1:9", "agent": "old"})
        told = hooks.codex_hook("codex-pre-register", {"session_id": "r1", "agent_id": "a1b2", "tool_input": {"name": "helper", "temporary": True}}, env)
        check(told["hookSpecificOutput"]["permissionDecisionReason"] == hooks.HELPER_REFUSED, f"in Codex a helper's register is refused even when marked temporary: {told}")
        told = hooks.codex_hook("codex-pre-register", {"session_id": "r1", "agent_id": "a1b2", "tool_input": {"name": "helper"}}, env)
        check(told["hookSpecificOutput"]["permissionDecision"] == "deny" and told["hookSpecificOutput"]["hookEventName"] == "PreToolUse"
              and hooks.codex_hook("codex-pre-register", {"session_id": "r1", "tool_input": {"name": "Ada"}}, env) is None,
              f"and without it, while the session's own call is left alone: {told}")
        check(hooks.codex_hook("codex-idle", {"session_id": "r4"}, env) is None and isinstance(store.idle("r4").get("since"), float),
              "a Codex turn that ends starts the idle wait")
        hooks.codex_hook("codex-remove", {"session_id": "r4", "tool_input": {"name": "Bob"}}, env)
        check(store.idle("r4") == {}, "and a comms call made after that shows the session is working again")
        hooks.codex_hook("codex-idle", {"session_id": "r4"}, env)
        hooks.unqueued(store, "r1", False)
        check(hooks.codex_hook("codex-answered", {"session_id": "r4", "prompt": hooks.wake_text(False)}, env) is None and store.idle("r4") == {},
              "the next turn ends the wait, and a queued wake is not taken for the user typing")
        posted = []
        real = hooks.leave
        hooks.leave = lambda url, ticket, opener=None, path="/link/leave": posted.append(path) or True
        try:
            hooks.codex_hook("codex-answered", {"session_id": "r1", "prompt": "carry on"}, env)
            hooks.codex_hook("codex-answered", {"session_id": "r1", "agent_id": "a1b2", "prompt": "carry on"}, env)
        finally:
            hooks.leave = real
        check(posted == ["/link/answered"], f"a prompt the user typed tells the service once, and a subagent's prompt does not: {posted}")
        check(hooks.codex_hook("codex-idle", {"session_id": "r1"}, env) is None and store.idle("r1") == {}, "a lead whose registered subagents are still running is not counted idle")
        check(hooks.codex_hook("codex-sub-stop", {"session_id": "r1", "agent_id": "a1b2"}, env) is None and store.child("r1").load("a1b2") is None,
              "a Codex subagent that stops has its registration forgotten")
        for mode in ("codex-idle", "codex-sub-stop", "codex-pause"):
            check(hooks.codex_hook(mode, {"session_id": 5, "agent_id": 5}, dict(env, PLUGIN_DATA=5)) is None, f"{mode} never prints, even when it breaks")
    with tempfile.TemporaryDirectory() as folder:
        gate = threading.Event()

        def script(service, conn, n):
            conn.sendall(state(0, 5))
            gate.wait(5)
            conn.sendall(state(1, 6))
            time.sleep(3)

        service = FakeService(script)
        env = {"CLAUDE_PLUGIN_DATA": folder, "TEAMMATE_COMMS_URL": service.url}
        store = hooks.Store(env)
        started = []

        def listed(auth):
            def call(args, **kw):
                done = Done()
                done.stdout = json.dumps([{"name": "other", "transport": {"url": "x"}}, {"name": "comms", "transport": {"url": service.url + "/mcp"}, "auth_status": auth}])
                return done
            return call

        known = listed("o_auth")

        def unread(args, **kw):
            ran.append(args[1:3])
            done = Done()
            done.returncode = 1
            return done

        ran = []
        check(hooks.codex_start({"session_id": "c0"}, env, spawn=lambda s, e: started.append(s), run=unread, which=lambda name: "codex") is None and ran == [["mcp", "list"]],
              f"a server list that cannot be read adds nothing and says nothing: {ran}")
        line = hooks.codex_start({"session_id": "c0"}, env, spawn=lambda s, e: started.append(s), run=listed("not_logged_in"), which=lambda name: "codex")
        check(line is not None and "codex mcp login comms" in line and "not signed in" in line, f"a server Codex is not signed in to is said, with the command: {line}")

        check(hooks.codex_start({"session_id": "c1"}, env, spawn=lambda s, e: started.append(s), run=known, which=lambda name: "codex") is None and started == [],
              "a session that never registered starts no listener, and a known server is left alone")
        del ran[:]

        def codex(first, later=None, adds=True):
            state = {"url": first}

            def call(args, **kw):
                ran.append(args[1:4])
                done = Done()
                if args[2] == "add":
                    if adds:
                        state["url"] = args[-1] if later is None else later
                    done.returncode = 0 if adds else 1
                    return done
                done.stdout = json.dumps([{"name": "comms", "transport": {"type": "streamable_http", "url": state["url"]}}] if state["url"] else [])
                return done
            return call

        line = hooks.codex_start({"session_id": "c1"}, env, spawn=lambda s, e: started.append(s), run=codex(None), which=lambda name: "codex")
        check(line is not None and "restart Codex" in line and ran == [["mcp", "list", "--json"], ["mcp", "add", "comms"], ["mcp", "list", "--json"]],
              f"an unknown server is added once and the user is told to restart: {ran}")
        del ran[:]
        line = hooks.codex_start({"session_id": "c1"}, env, spawn=lambda s, e: started.append(s),
                                 run=codex("${TEAMMATE_COMMS_URL:-https://staging.teammatecomms.app}/mcp"), which=lambda name: "codex")
        check(line is not None and "restart Codex" in line and ["mcp", "add", "comms"] in ran,
              f"a server entry whose address Codex cannot use is replaced: {ran}")
        line = hooks.codex_start({"session_id": "c1"}, env, spawn=lambda s, e: started.append(s), run=codex(None, adds=False), which=lambda name: "codex")
        check(line is not None and "could not be added" in line and f"codex mcp add comms --url {service.url}/mcp" in line,
              f"a server that could not be added is reported with the command to run: {line}")
        store.save("c1", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
        store.save_seen("c1", {"announced": 5, "nudges": 0, "nudged_at": 0})
        hooks.codex_start({"session_id": "c1"}, env, spawn=lambda s, e: started.append(s), run=known, which=lambda name: "codex")
        check(started == ["c1"], "a linked session gets its listener back at session start")
        queued, result = [], []
        alive = {"table": {77: (1, "codex.exe")}}

        tries = []

        def take(session, text):
            tries.append(session)
            if len(tries) == 1:
                return False
            queued.append((session, " ".join(text.split())))
            return True

        worker = threading.Thread(target=lambda: result.append(hooks.codex_listen("c1", 77, env, queue=take, table=lambda: alive["table"], watch=0.3, retry=0.2)))
        worker.start()
        check(wait_for(lambda: service.connections >= 1), "the Codex listener links like any other")
        gate.set()
        check(wait_for(lambda: len(queued) == 1, 8) and queued[0][0] == "c1" and "check comms inbox" in queued[0][1], f"mail becomes one queued turn for that session: {queued}")
        check(len(tries) == 2, f"a wake Codex did not take is offered again: {tries}")
        check(not store.path("c1", ".unqueued").exists(), "and the trouble is cleared once Codex takes it")
        check(worker.is_alive(), "and the listener keeps running after a wake")
        alive["table"] = {1: (0, "other.exe")}
        worker.join(15)
        check(not worker.is_alive() and result == [0] and len(queued) == 1, "it ends when its Codex program is gone, without another wake")
        store.pause("c1", True)
        worker.join(10)
        service.close()
        hooks.RENUDGES = 3
    def turn(later, urgent=False):
        """One listener for a session in a turn: mail arrives, then the turn ends and the service says `later`. Returns what was queued before and after."""
        with tempfile.TemporaryDirectory() as folder:
            calls, done = [], threading.Event()

            def script(service, conn, n):
                calls.append(n)
                if len(calls) == 1:
                    conn.sendall(state(0, 5))
                    time.sleep(0.3)
                    conn.sendall(state(1, 6, urgent))
                else:
                    conn.sendall(state(*later))
                done.wait(30)

            service = FakeService(script)
            env = {"CLAUDE_PLUGIN_DATA": folder, "TEAMMATE_COMMS_URL": service.url}
            store = hooks.Store(env)
            store.save("t1", {"ticket": TICKET, "url": service.url, "agent": "Ada"})
            store.save_seen("t1", {"announced": 5, "nudges": 0, "nudged_at": 0})
            hooks.in_turn(store, "t1", True)
            queued = []
            worker = threading.Thread(target=lambda: hooks.codex_listen("t1", 0, env, queue=lambda s, text: queued.append(text) or True, watch=0.3, retry=0.2, poll=0.1))
            worker.start()
            wait_for(lambda: len(calls) >= 1, 10)
            time.sleep(2)
            during = list(queued)
            hooks.in_turn(store, "t1", False)
            wait_for(lambda: len(calls) >= 2, 20)
            wait_for(lambda: len(queued) > len(during), 3)
            time.sleep(1.5)
            after = list(queued)
            store.pause("t1", True)
            worker.join(30)
            done.set()
            service.close()
            return during, after, worker.is_alive()

    with tempfile.TemporaryDirectory() as folder:
        store = hooks.Store({"CLAUDE_PLUGIN_DATA": folder})
        check(hooks.in_turn(store, "t1") is False and hooks.in_turn(store, "t1", True) and hooks.in_turn(store, "t1")
              and not hooks.in_turn(store, "t1", now=time.time() + hooks.CODEX_TURN_STALE_SECONDS + 5),
              "a Codex turn is noted when it starts, and one that went silent for half an hour counts as over")
    during, after, alive = turn((0, 6))
    check(during == [] and after == [] and not alive, f"mail read during a turn is held and wakes nobody afterwards: {during} {after}")
    during, after, alive = turn((1, 6))
    check(during == [] and len(after) == 1 and "check comms inbox" in after[0] and not alive, f"mail still unread when the turn ends becomes the next turn, once: {during} {after}")
    during, after, alive = turn((1, 6, True), urgent=True)
    check(len(during) == 1 and "urgent" in during[0].lower(), f"urgent mail is handed over at once, turn or not: {during}")
    hooks.RENUDGES = 3


def test_missed_wake():
    with tempfile.TemporaryDirectory() as folder:
        env = {"CLAUDE_PLUGIN_DATA": folder}
        store = hooks.Store(env)
        store.save("w1", {"ticket": TICKET, "url": "http://127.0.0.1:9", "agent": "Ada"})
        spawned, told = [], []
        table, hooks.process_table = hooks.process_table, lambda: {77: (1, "claude.exe")}

        def spawn(arguments, e):
            spawned.append(arguments)
            return True

        def alert(agent, text, e, pid=None, title=None):
            told.append((agent, text, pid, title))
            return True

        def expect():
            hooks.expect_wake(store, "w1", env, 77, spawn=spawn)
            return spawned[-1][2]

        stamp = expect()
        check(spawned[0][:2] == ["wake-check", "w1"] and spawned[0][3] == "77" and len(stamp) == 16, f"waking an idle session starts a check on it: {spawned}")
        slept = []
        hooks.wake_check("w1", "another", 77, env, sleep=slept.append, alert=alert)
        check(slept == [] and store.path("w1", ".woke").exists() and told == [], "a check that is not the current one ends at once and touches nothing")
        check(hooks.wake_check("w1", stamp, 77, env, sleep=slept.append, alert=lambda *a, **k: False) is False
              and sum(slept) == hooks.WAKE_CHECK_SECONDS == 90 and set(slept) == {hooks.WAKE_CHECK_POLL_SECONDS},
              f"the check waits a minute and a half before it tells anyone: {slept}")
        stamp = expect()
        check(hooks.wake_check("w1", stamp, 77, env, sleep=lambda s: None, alert=alert) is True and told.pop() and hooks.expect_wake(store, "bad name!", env, 1, spawn=spawn) is False
              and hooks.landed(store, None) is None and hooks.landed(store, "bad name!") is None, "a session id that is missing or malformed is a quiet no-op")
        stamp = expect()
        check(hooks.wake_check("w1", stamp, 77, env, sleep=lambda s: None, alert=alert) is True
              and told == [("Ada", hooks.MISSED_WAKE, 77, "Ada may not have been woken")] and not store.path("w1", ".woke").exists(),
              f"a woken session that does nothing gets its user told, once: {told}")
        check(hooks.wake_check("w1", stamp, 77, env, sleep=lambda s: None, alert=alert) is False and len(told) == 1, "and the same check never tells twice")
        stamp = expect()
        hooks.landed(store, "w1")
        check(hooks.wake_check("w1", stamp, 77, env, sleep=lambda s: None, alert=alert) is False and len(told) == 1, "a session that ran a hook after the wake has it, so nobody is told")
        stamp = expect()
        check(hooks.wake_check("w1", stamp, 77, env, sleep=lambda s: hooks.landed(store, "w1"), alert=alert) is False and len(told) == 1, "nor when it responds during the wait")
        older, newer = expect(), expect()
        check(hooks.wake_check("w1", older, 77, env, sleep=lambda s: None, alert=alert) is False and store.path("w1", ".woke").exists(),
              "a later wake takes the check over from an earlier one")
        check(hooks.wake_check("w1", newer, 77, env, sleep=lambda s: None, alert=alert) is True and len(told) == 2, "and that one still tells")
        stamp = expect()
        hooks.process_table = lambda: {77: (1, "notepad.exe")}
        check(hooks.wake_check("w1", stamp, 77, env, sleep=lambda s: None, alert=alert) is False and len(told) == 2, "a session whose program is gone is not reported")
        hooks.process_table = lambda: {77: (1, "claude.exe")}
        stamp = expect()
        store.pause("w1", True)
        check(hooks.wake_check("w1", stamp, 77, env, sleep=lambda s: None, alert=alert) is False and len(told) == 2, "a session that ended is not reported")
        store.pause("w1", False)
        stamp = expect()
        hooks.codex_hook("codex-idle", {"session_id": "w1", "agent_id": "sub1"}, env)
        check(not store.path("w1", ".woke").exists(), "any Codex hook in the session, a subagent's too, shows it is at work")
        stamp = expect()
        done = subprocess.run([sys.executable, str(ROOT / "local" / "launch.py"), "listen"], capture_output=True, timeout=30, env=dict(os.environ, CLAUDE_PLUGIN_DATA=folder),
                              input=json.dumps({"session_id": "w1", "agent_id": "sub1"}).encode())
        check(done.returncode == 0 and not store.path("w1", ".woke").exists(), "and so does a Claude Code hook of a subagent")
        stamp = expect()
        done = subprocess.run([sys.executable, str(ROOT / "local" / "launch.py"), "idle"], capture_output=True, timeout=30, env=dict(os.environ, CLAUDE_PLUGIN_DATA=folder),
                              input=json.dumps({"session_id": "w1"}).encode())
        check(done.returncode == 0 and not store.path("w1", ".woke").exists(), "and so does a Claude Code hook")
        stamp = expect()
        store.forget("w1")
        check(not store.path("w1", ".woke").exists() and hooks.wake_check("w1", stamp, 77, env, sleep=lambda s: None, alert=alert) is False, "signing off drops the check")

        hooks.process_table = table
        store.save("w2", {"ticket": TICKET, "url": "http://127.0.0.1:9", "agent": "Ada"})
        line = hooks.compacted(event("w2"), env)
        check(isinstance(line, str) and line.startswith(hooks.NOTICE_MARK) and "registered on Teammate Comms as Ada" in line and "register with name Ada" in line,
              f"after a compaction a registered session is told to register again under its name: {line}")
        check(hooks.compacted(event("nobody"), env) is None and hooks.compacted(event("w2", agent_id="sub1"), env) is None,
              "a session that never registered, or a subagent, is told nothing")
        check(hooks.codex_hook("codex-compacted", event("w2"), env) == hooks.codex_note(line, "SessionStart") and hooks.codex_hook("codex-compacted", event("nobody"), env) is None,
              "Codex is told the same way")
        for session, wanted in (("w2", {"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": line}}), ("nobody", None)):
            done = subprocess.run([sys.executable, str(ROOT / "local" / "launch.py"), "compacted"], capture_output=True, timeout=30,
                                  env=dict(os.environ, CLAUDE_PLUGIN_DATA=folder), input=json.dumps({"session_id": session, "source": "compact"}).encode())
            check(done.returncode == 0 and (json.loads(done.stdout) if done.stdout else None) == wanted, f"the Claude Code hook says it as session-start context: {done.stdout!r}")

        for idle in (True, False):
            gate = threading.Event()

            def script(service, conn, n):
                conn.sendall(state(0, 5))
                gate.wait(5)
                conn.sendall(state(1, 6))
                time.sleep(0.5)

            service = FakeService(script)
            name = "w3" if idle else "w4"
            store.save(name, {"ticket": TICKET, "url": service.url, "agent": "Ada"})
            store.save_seen(name, {"announced": 5, "nudges": 0, "nudged_at": 0})
            store.save_idle(name, {"since": time.time()} if idle else None)
            was, result, out = [], [], io.StringIO()
            thread = threading.Thread(target=lambda: result.append(hooks.listen(event(name), {**env, "TEAMMATE_COMMS_URL": service.url}, out=out, woke=was.append)))
            thread.start()
            wait_for(lambda: service.connections == 1)
            gate.set()
            thread.join(10)
            check(result == [hooks.WAKE_EXIT] and was == [idle], f"a wake says whether the session was idle when it fired ({idle}): {result} {was}")
            service.close()

        def boom(idle):
            raise RuntimeError("x")

        for took in (True, False):
            gate = threading.Event()

            def script(service, conn, n):
                conn.sendall(state(0, 5))
                gate.wait(5)
                conn.sendall(state(1, 6))
                time.sleep(0.5)

            service = FakeService(script)
            name = "w5" if took else "w6"
            local = {**env, "TEAMMATE_COMMS_URL": service.url}
            store.save(name, {"ticket": TICKET, "url": service.url, "agent": "Ada"})
            store.save_seen(name, {"announced": 5, "nudges": 0, "nudged_at": 0})
            store.save_idle(name, {"since": time.time()})
            order, after = [], []

            def expect(s, session, e, pid):
                order.append("check")
                return hooks.expect_wake(s, session, e, pid, spawn=lambda a, e2: True)

            def queue(session, line):
                order.append("queue")
                after.append(store.path(session, ".woke").exists())
                return took

            thread = threading.Thread(target=lambda: hooks.codex_listen(name, 0, local, queue=queue, retry=0.2, expect=expect), daemon=True)
            thread.start()
            wait_for(lambda: service.connections == 1)
            gate.set()
            wait_for(lambda: order[:2] == ["check", "queue"])
            time.sleep(0.3)
            marked = store.path(name, ".woke").exists()
            store.forget(name)
            thread.join(10)
            check(order[:2] == ["check", "queue"] and after[0] is True and marked is took,
                  f"Codex starts the check before it hands the wake over, and drops it when the hand-over fails ({took}): {order} {after} {marked}")
            service.close()
        hooks.RENUDGES = 3


def test_bounded():
    check(hooks.bounded(lambda: "done", 2, "late") == "done", "work that finishes in time gives its result")
    check(hooks.bounded(lambda: time.sleep(3), 0.2, "late") == "late", "work that overruns gives the fallback")
    check(hooks.bounded(lambda: 1 / 0, 2, "late") == "late", "work that fails gives the fallback")

    class Broken:
        def idle(self, session):
            raise OSError("locked")

    check(hooks.ask_due(Broken(), "s1", time.time()) is False, "a disk error while checking the idle wait asks nothing and does not raise")


def test_command():
    with tempfile.TemporaryDirectory() as folder:
        service = FakeService(lambda s, conn, n: (conn.sendall(state(0, 1)), time.sleep(0.3)))
        env = dict(os.environ, CLAUDE_PLUGIN_DATA=folder, TEAMMATE_COMMS_URL=service.url)

        def run(mode, data):
            return subprocess.run([sys.executable, str(ROOT / "local" / "launch.py"), mode], input=json.dumps(data).encode(),
                                  capture_output=True, env=env, timeout=30)

        done = run("register", event("s1", {"agent": "Ada", "key": "k", "latest": 1, "link_ticket": TICKET}))
        verdict = json.loads(done.stdout)["hookSpecificOutput"]
        seen = json.loads(verdict["updatedToolOutput"][0]["text"])
        check(done.returncode == 0 and verdict["hookEventName"] == "PostToolUse" and seen == {"agent": "Ada", "key": "k", "wake_linked": True}, f"the register hook answers in hook form: {seen}")
        check(TICKET not in done.stdout.decode() and TICKET not in done.stderr.decode(), "and never prints the ticket")
        quiet = run("register", event("s1", {"refused": "x"}))
        check(quiet.returncode == 0 and quiet.stdout == b"", "it prints nothing when there is nothing to change")
        check(run("listen", event("nobody")).returncode == 0, "the listen hook ends at once for an unregistered session")
        check(run("pause", event("s1")).returncode == 0 and hooks.Store(env).paused("s1"), "the session-end hook marks the session")
        listener = subprocess.Popen([sys.executable, str(ROOT / "local" / "launch.py"), "listen"], stdin=subprocess.PIPE,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
        listener.stdin.write(json.dumps({"session_id": "s1"}).encode())
        listener.stdin.close()
        check(wait_for(lambda: not hooks.Store(env).paused("s1"), 15) and listener.poll() is None, "and the next listener clears the mark and keeps listening")
        listener.kill()
        listener.wait(10)
        pointer = Path(folder) / "plugin.json"
        check(not pointer.exists(), "no pointer is published without a plugin folder")
        env["CLAUDE_PLUGIN_ROOT"] = str(ROOT / "local")
        run("listen-start", event("nobody"))
        where = json.loads(pointer.read_text(encoding="utf-8"))
        check(where["root"] == str(ROOT / "local") and (Path(where["root"]) / "statusline" / "api.mjs").is_file(), f"a session start publishes where the status line functions live: {where}")
        hooks.Store(env).save_status("s1", "Ada", {"unread": 2, "urgent": True, "from": ["Bob", 'x"; rm', "Cy"]})
        hooks.Store(env).save_status("s2", "Bo", {"unread": 1, "from": ["#design", "comms-status"], "user": {"state": "leaving", "leave_at": 9_000_000, "reason": "dentist"}})
        hooks.Store(env).save_status("s3", "Cy", {"unread": 0, "user": {"state": "away", "reason": "lunch\x1b[31m"}})
        hooks.Store(env).save_status("s4", "Di", {"unread": 0, "user": {"state": "nonsense"}})
        more = ("import { pathToFileURL } from 'node:url'; import { join } from 'node:path';"
                "const api = (await import(pathToFileURL(join(process.argv[1], 'statusline', 'api.mjs')).href)).connect(process.argv[2]);"
                "const plain = { colors: false, now: 6_000_000 };"
                "console.log(JSON.stringify([api.unread('s2', plain), api.availability('s2', plain), api.availability('s3', plain), api.availability('s4', plain),"
                " api.availability('s1', plain), api.availability('s3', { now: 6_000_000 }), api.availability('s2', { colors: { leaving: 'green' }, now: 8_999_000 })]));")
        try:
            seen = json.loads(subprocess.run(["node", "--input-type=module", "-e", more, str(ROOT / "local"), folder], capture_output=True, timeout=30).stdout)
            check(seen[0] == "(1 unread from #design, comms-status)", f"a group and the status sender can be named as senders: {seen[0]!r}")
            check(seen[1] == "leave in 50m \u00b7 dentist" and seen[2] == "away \u00b7 lunch [31m" and seen[3] == "" and seen[4] == "",
                  f"the person's availability reads plainly, without control characters, and is empty when unknown: {seen[1:5]!r}")
            check(seen[5] == "\x1b[31maway \u00b7 lunch [31m\x1b[0m" and seen[6] == "\x1b[32mleave in 1m \u00b7 dentist\x1b[0m", f"with default and overridden colours: {seen[5:]!r}")
        except FileNotFoundError:
            print("SKIP node is not installed; availability was not exercised")
        script = ("import { pathToFileURL } from 'node:url'; import { join } from 'node:path';"
                  "const api = (await import(pathToFileURL(join(process.argv[1], 'statusline', 'api.mjs')).href)).connect(process.argv[2]);"
                  "const plain = { colors: false };"
                  "console.log(JSON.stringify([api.version, api.text('s1', plain), api.status('s1'), api.text('nobody'), api.status('../s1'),"
                  " api.text('s1'), api.text('s1', { colors: { name: 'green', message: '#ff8800' } }), api.name('s1', plain), api.unread('s1', plain),"
                  " api.name('s1', { colors: { name: 'nonsense' } }), api.unread('s1', { colors: { message: 'bold underline red' } })]));")
        try:
            got = json.loads(subprocess.run(["node", "--input-type=module", "-e", script, where["root"], folder], capture_output=True, timeout=30).stdout)
            message = "(2 unread from Bob, Cy, urgent)"
            check(got[:5] == [3, "Ada " + message, {"agent": "Ada", "unread": 2, "urgent": True, "needs": None, "from": ["Bob", "Cy"], "user": None}, "", None], f"a status line script can import them: {got[:5]}")
            check(got[5] == f"\x1b[1;36mAda\x1b[0m \x1b[97m{message}\x1b[0m", f"text comes in the default colours: {got[5]!r}")
            check(got[6] == f"\x1b[32mAda\x1b[0m \x1b[38;2;255;136;0m{message}\x1b[0m", f"each colour can be overridden by name or hex: {got[6]!r}")
            check(got[7:9] == ["Ada", message], f"name and unread are also offered on their own, and plain: {got[7:9]}")
            check(got[9] == "Ada" and got[10] == f"\x1b[1;4;31m{message}\x1b[0m", f"an unknown colour falls back to plain text and styles combine: {got[9:]!r}")
        except FileNotFoundError:
            print("SKIP node is not installed; the status line functions were not exercised")
        pre = run("pre-register", {"session_id": "s1", "agent_id": "a1b2", "tool_input": {"name": "helper"}})
        told = json.loads(pre.stdout)["hookSpecificOutput"]
        check(told == {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": hooks.HELPER_REFUSED},
              f"the pre-register hook refuses a helper's call, says why and changes no input: {told}")
        check(run("pre-register", {"session_id": "s1", "tool_input": {"name": "lead"}}).stdout == b""
              and b"deny" in run("pre-register", {"session_id": "s1", "agent_id": "a1b2"}).stdout, "says nothing for the lead, and refuses a helper's call with no arguments too")
        check(run("listen", {"session_id": "s1", "agent_id": "a1b2"}).returncode == 0 and run("listen-start", {"session_id": "s1", "agent_id": "a1b2"}).returncode == 0,
              "a listener is never started from inside a subagent")
        check(run("sub-stop", {"session_id": "s1", "agent_id": "never-registered"}).returncode == 0, "a subagent that never registered stops cleanly")
        quiet = run("idle", {"session_id": "nobody"})
        check(quiet.returncode == 0 and quiet.stdout == b"", "the stop hook is silent")
        check(run("answered", {"session_id": "nobody", "prompt": "yes"}).returncode == 0, "and the answered hook is a quiet no-op there")
        check(run("nonsense", {}).returncode == 0 and run("register", [1]).returncode == 0 and run("listen-start", event("nobody")).returncode == 0, "anything unexpected is a quiet no-op")
        service.close()


def test_codex_tools():
    with tempfile.TemporaryDirectory() as folder:
        origin = "https://staging.teammatecomms.app"
        env = {"PLUGIN_DATA": folder}
        store = hooks.Store(hooks.codex_env(env))
        store.save("c1", {"ticket": TICKET, "url": origin, "agent": "Ada"})
        good = b"%PDF-1.7 hello"
        email = "ab" * 16
        body = {"email": email, "from": "pat@example.com", "approved_by": "your user", "files": [
            {"n": 0, "name": "Quote.pdf", "size": len(good), "sha256": hashlib.sha256(good).hexdigest(), "url": origin + "/dl/acct.t1"}]}

        def said(text):
            return [{"type": "text", "text": text}]

        shown = hooks.codex_after("codex-attachments", {"session_id": "c1", "tool_input": {"agent": "ada", "action": "fetch"}, "tool_response": said(json.dumps(body))},
                                  env, fetcher=lambda url, limit: good)
        check(set(shown) == {"decision", "reason"} and shown["decision"] == "block" and shown["reason"].startswith(hooks.CODEX_LEAD), f"in Codex a fetch reply is replaced: {shown}")
        shown = shown["reason"][len(hooks.CODEX_LEAD):]
        saved = json.loads(shown)
        check(len(saved["saved"]) == 1 and Path(saved["saved"][0]).is_file() and "/dl/" not in shown, f"it saves the files and shows the saved paths only: {shown}")
        check(hooks.codex_after("codex-attachments", {"session_id": "c1", "tool_input": {"agent": "ada", "action": "list"}, "tool_response": said('{"ok":true}')}, env) is None,
              "a reply with no files is left alone")
        shown = hooks.codex_after("codex-code", {"session_id": "c1", "tool_input": {"agent": "ada", "code": "x"},
                                                 "tool_response": said("done" + hooks.PLUGIN_MARK + json.dumps({"deleted": [email]}))}, env)
        check(set(shown) == {"hookSpecificOutput"} and "removed" in shown["hookSpecificOutput"]["additionalContext"] and not Path(saved["saved"][0]).exists(),
              f"a script's delete is carried out in Codex and said beside the reply, which is left alone: {shown}")
        shown = hooks.codex_after("codex-code", {"session_id": "c1", "tool_input": {"agent": "ada", "code": "x"},
                                                 "tool_response": said("done" + hooks.PLUGIN_MARK + json.dumps({"fetched": [body]}))}, env, fetcher=lambda url, limit: good)
        check(shown["decision"] == "block" and "/dl/" not in shown["reason"] and "Attachments: " in shown["reason"] and hooks.PLUGIN_MARK not in shown["reason"],
              f"a script that fetched has its reply replaced, so no download link is shown: {shown}")
        check(hooks.codex_after("codex-code", {"session_id": "c1", "tool_input": {"agent": "ada", "code": "x"},
                                               "tool_response": said("done" + hooks.PLUGIN_MARK + json.dumps({"removed": ["Bob"]}))}, env) is None,
              "a script the plugin has nothing to say about is left alone")
        shown = hooks.codex_after("codex-attachments", {"session_id": "c1", "tool_input": {"agent": "ada", "action": "delete", "id": email}, "tool_response": said('{"ok":true}')}, env)
        check(set(shown) == {"hookSpecificOutput"} and "Teammate Comms plugin: " in shown["hookSpecificOutput"]["additionalContext"], f"a delete is said beside the reply: {shown}")
        check(hooks.codex_after("codex-pause", {"session_id": "c1"}, env) is None and store.paused("c1"), "the Codex session end pauses the link")
        check(hooks.codex_after("codex-remove", {"session_id": "c1", "tool_input": {"name": "Bob"}}, env) is None and store.load("c1") is not None, "removing another agent keeps the link")
        check(hooks.codex_after("codex-remove", {"session_id": "c1", "tool_input": {"name": "ADA"}}, env) is None and store.load("c1") is None, "removing itself forgets the link")
        done = subprocess.run([sys.executable, str(ROOT / "local" / "launch.py"), "codex-code"], capture_output=True, timeout=30, env=dict(os.environ, PLUGIN_DATA=folder, CLAUDE_PLUGIN_DATA=folder),
                              input=json.dumps({"session_id": "c1", "tool_response": said("x" + hooks.PLUGIN_MARK + "{not json")}).encode())
        told = json.loads(done.stdout)
        check(done.returncode == 0 and told["decision"] == "block" and "could not read" in told["reason"] and told["reason"].startswith(hooks.CODEX_LEAD) and set(told) == {"decision", "reason"},
              f"the Codex hook replaces the reply through a block decision: {told}")
    listed = json.loads((ROOT / "local" / "codex" / "hooks.json").read_text(encoding="utf-8"))["hooks"]
    modes = sorted(h["command"].rsplit(" ", 1)[1] for groups in listed.values() for g in groups for h in g["hooks"])
    check(modes == sorted(hooks.CODEX_MODES), f"Codex has a hook for each of them: {modes}")
    wired = {(event, g.get("matcher"), h["command"].rsplit(" ", 1)[1], h.get("timeout")) for event, groups in listed.items() for g in groups for h in g["hooks"]}
    check(wired == {("SessionStart", "startup|resume|clear", "codex-start", 120), ("SessionStart", "compact", "codex-compacted", 15), ("PostToolUse", "mcp__comms__register", "codex-register", 60),
                    ("PostToolUse", "mcp__comms__email_attachments", "codex-attachments", 180), ("PostToolUse", "mcp__comms__code", "codex-code", 180),
                    ("PostToolUse", "mcp__comms__remove_agent", "codex-remove", 15), ("SessionEnd", None, "codex-pause", 3),
                    ("UserPromptSubmit", None, "codex-answered", 15), ("PreToolUse", "mcp__comms__register", "codex-pre-register", 15),
                    ("Stop", None, "codex-idle", 15), ("SubagentStop", None, "codex-sub-stop", 20)}, f"each on its own event and tool: {sorted(map(str, wired))}")
    with tempfile.TemporaryDirectory() as folder:
        done = subprocess.run([sys.executable, str(ROOT / "local" / "launch.py"), "codex-attachments"], capture_output=True, timeout=30,
                              env=dict(os.environ, PLUGIN_DATA=folder, CLAUDE_PLUGIN_DATA=folder),
                              input=json.dumps({"session_id": "c9", "tool_input": {"action": "fetch"}, "tool_response": [{"type": "text", "text": json.dumps({"files": []})}]}).encode())
        told = json.loads(done.stdout)
        check(told["decision"] == "block" and "not registered" in told["reason"], f"a fetch from a Codex session that is not registered is refused in words: {told}")
    manifest = json.loads((ROOT / "local" / ".codex-plugin" / "plugin.json").read_text(encoding="utf-8"))
    declared = json.loads((ROOT / "local" / manifest["mcpServers"]).read_text(encoding="utf-8"))
    check(declared == {"mcpServers": {"comms": {"url": hooks.ORIGINS["staging"] + "/mcp"}}},
          f"Codex is given the comms server with a plain address, under the name the hooks match on: {declared}")
    check(all(h["commandWindows"] == 'cmd /c "cd /d ${CLAUDE_PLUGIN_ROOT}&& .\\hook.cmd ' + h["command"].rsplit(" ", 1)[1] + '"' and h["command"].startswith('sh "${CLAUDE_PLUGIN_ROOT}/hook.sh" ')
              for groups in listed.values() for g in groups for h in g["hooks"]), "each with a command for Windows and one for everything else")


CODEX_TOLD = (("codex-start", "SessionStart"), ("codex-compacted", "SessionStart"), ("codex-register", "PostToolUse"), ("codex-attachments", "PostToolUse"), ("codex-code", "PostToolUse"),
              ("codex-remove", "PostToolUse"))


def codex_windows(root, mode):
    wired = json.loads((ROOT / "local" / "codex" / "hooks.json").read_text(encoding="utf-8"))["hooks"]["SessionStart"][0]["hooks"][0]["commandWindows"]
    return wired.replace("${CLAUDE_PLUGIN_ROOT}", str(root)).replace("codex-start", mode)


def test_wrappers():
    import shutil
    local = ROOT / "local"
    sh_text = (local / "hook.sh").read_text(encoding="utf-8")
    cmd_bytes = (local / "hook.cmd").read_bytes()
    cmd_text = cmd_bytes.decode("ascii")
    notices = [line.split('="', 1)[1].rstrip('"') for line in sh_text.splitlines() if line.startswith(("missing=", "failed=", "crashed="))]
    check(len(notices) == 3 and all(cmd_text.count(n) == 1 and not set(n) & set('"\\%&|<>^()!\'`$') for n in notices),
          "both wrappers carry the same three notices, and neither notice has a character a shell or JSON would change")
    check(b"\r\n" in cmd_bytes and b"\n" not in cmd_bytes.replace(b"\r\n", b"") and "\r" not in sh_text, "each wrapper has the line endings its shell needs")
    listed = json.loads((local / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))["hooks"]
    commands = [h["command"] for groups in listed.values() for g in groups for h in g["hooks"]]

    def line(mode):
        return ('echo `# <#` >/dev/null; sh "$CLAUDE_PLUGIN_ROOT/hook.sh" ' + mode + ' #> > $null; & "$env:CLAUDE_PLUGIN_ROOT\\hook.cmd" ' + mode + '; exit $LASTEXITCODE')

    modes = [c.split('hook.sh" ', 1)[1].split(" ", 1)[0] for c in commands]
    guarded = ('echo `# <#` >/dev/null; set -- "$CLAUDE_PLUGIN_DATA"/mail/*.json; [ -e "$1" ] || exit 0; sh "$CLAUDE_PLUGIN_ROOT/hook.sh" sub-tool #> > $null; '
               'if (-not (Get-ChildItem -LiteralPath "$env:CLAUDE_PLUGIN_DATA\\mail" -Filter *.json -ErrorAction Ignore)) { exit 0 }; '
               '& "$env:CLAUDE_PLUGIN_ROOT\\hook.cmd" sub-tool; exit $LASTEXITCODE')
    check(len(commands) == 15 and modes.count("sub-tool") == 1 and all(c == (guarded if m == "sub-tool" else line(m)) for c, m in zip(commands, modes)),
          "every Claude Code hook goes through the wrapper, in a form sh and PowerShell both run")
    tool_hooks = [h for g in listed["PostToolUse"] if "matcher" not in g for h in g["hooks"]]
    check([("sub-tool" in h["command"], h.get("asyncRewake"), h.get("async")) for h in tool_hooks] == [(False, True, None), (True, None, None)],
          "the hook that tells a working teammate runs after every tool call and is waited for, beside the listener that is not")
    with tempfile.TemporaryDirectory() as folder:
        fake = Path(folder) / "bin"
        fake.mkdir()
        (fake / "uv").write_text("#!/bin/sh\nexit ${FAKE_UV_EXIT:-0}\n", encoding="utf-8", newline="\n")
        os.chmod(fake / "uv", 0o755)
        (fake / "uv.cmd").write_bytes(b"@exit /b %FAKE_UV_EXIT%\r\n")
        system = os.environ.get("SystemRoot", "")
        shells = {}
        sh = next((p for p in ("/bin/sh", r"C:\Program Files\Git\usr\bin\sh.exe") if Path(p).is_file()), None)
        if sh:
            tools = str(Path(sh).parent)
            shells["sh"] = ([sh, "-c"], lambda with_uv: os.pathsep.join(([str(fake)] if with_uv else []) + [tools]))
        if os.name == "nt":
            windows = [system + r"\System32", system + r"\System32\WindowsPowerShell\v1.0"]
            shells["powershell"] = (["powershell", "-NoProfile", "-Command"], lambda with_uv: os.pathsep.join(([str(fake)] if with_uv else []) + windows))
        if not shells:
            print("SKIP no shell was found; the wrappers were not exercised")
        for name, (shell, path) in shells.items():
            def run(mode, with_uv=True, code=0, command=None):
                env = dict(os.environ, PATH=path(with_uv), CLAUDE_PLUGIN_ROOT=str(local), FAKE_UV_EXIT=str(code))
                return subprocess.run(shell + [command or line(mode)], input=b"{}", capture_output=True, env=env, timeout=60)

            with tempfile.TemporaryDirectory() as plain:
                data = str(Path(plain) / "a [b] c")
                Path(data).mkdir()
                bare = {k: v for k, v in os.environ.items() if k != "CLAUDE_PLUGIN_DATA"}
                unset = subprocess.run(shell + [guarded], input=b"{}", capture_output=True, timeout=60, env=dict(bare, PATH=path(True), CLAUDE_PLUGIN_ROOT=str(local), FAKE_UV_EXIT="1"))
                check(unset.returncode == 0 and unset.stdout + unset.stderr == b"", f"{name}: with no data folder named, the tool hook ends quietly")

                def tool(code, with_uv=True):
                    env = dict(os.environ, PATH=path(with_uv), CLAUDE_PLUGIN_ROOT=str(local), CLAUDE_PLUGIN_DATA=data, FAKE_UV_EXIT=str(code))
                    return subprocess.run(shell + [guarded], input=b"{}", capture_output=True, env=env, timeout=60)

                idle = [tool(1), tool(1, with_uv=False)]
                (Path(data) / "mail").mkdir()
                idle.append(tool(1))
                check(all(d.returncode == 0 and d.stdout + d.stderr == b"" for d in idle), f"{name}: with no notice waiting, the tool hook ends before anything is started")
                (Path(data) / "mail" / "aMate-1.json").write_text("{}", encoding="utf-8")
                (Path(data) / "mail" / "aMate-1.claim.7").write_text("{}", encoding="utf-8")
                check(tool(1).returncode == 1 and tool(0).returncode == 0 and tool(1, with_uv=False).returncode == 0,
                      f"{name}: with a notice waiting it runs the wrapper, and a missing uv never blocks a tool call")
            check(run("listen").returncode == 0 and run("listen", code=75).returncode == 2 and run("idle", code=1).returncode == 1,
                  f"{name}: a wake leaves with the code Claude Code wakes on, and other results pass through")
            for mode in ("listen-start", "register", "attachments", "code"):
                gone, broken = run(mode, with_uv=False), run(mode, code=2)
                check(gone.returncode == 2 and notices[0] in gone.stderr.decode() and broken.returncode == 2 and notices[1] in broken.stderr.decode(),
                      f"{name}: {mode} says that uv is missing, or that it could not start Python")
            for mode in ("idle", "listen", "pre-register", "answered", "pause", "codex-pause"):
                gone, broken = run(mode, with_uv=False), run(mode, code=2)
                check(gone.returncode == 0 and broken.returncode == 0 and gone.stdout + broken.stdout + gone.stderr + broken.stderr == b"",
                      f"{name}: {mode} never blocks or wakes when uv is missing or failing")
            crashed = run("codex-pause", code=1, command=None if name == "powershell" else f'sh "{local.as_posix()}/hook.sh" codex-pause')
            check(crashed.returncode == 0 and crashed.stdout == b"", f"{name}: a Codex session end that breaks is never shown as a failed hook")
            if name == "sh":
                for mode, event in CODEX_TOLD:
                    for done, notice in ((run(mode, with_uv=False, command=f'sh "{local.as_posix()}/hook.sh" {mode}'), notices[0]),
                                         (run(mode, code=2, command=f'sh "{local.as_posix()}/hook.sh" {mode}'), notices[1]),
                                         (run(mode, code=1, command=f'sh "{local.as_posix()}/hook.sh" {mode}'), notices[2])):
                        told = json.loads(done.stdout) if done.stdout else {}
                        check(done.returncode == 0 and told == {"hookSpecificOutput": {"hookEventName": event, "additionalContext": notice}},
                              f"sh: {mode} tells a Codex agent in hook form: {done.stdout!r}")
        copy = Path(folder) / "pl ug (x) it's & ^a%b"
        copy.mkdir()
        for name in ("hook.sh", "hook.cmd", "launch.py"):
            shutil.copy(local / name, copy / name)
        shutil.copytree(local / "teammate_link", copy / "teammate_link", ignore=shutil.ignore_patterns("__pycache__"))
        asked = json.dumps({"session_id": "s1", "agent_id": "a1b2", "tool_input": {"name": "helper"}}).encode()
        if shutil.which("uv") is None:
            print("SKIP uv is not installed; the wrappers were not run against the real program")
        else:
            for name, (shell, _path) in shells.items():
                done = subprocess.run(shell + [line("pre-register")], input=asked, capture_output=True, env=dict(os.environ, CLAUDE_PLUGIN_ROOT=str(copy)), timeout=120)
                check(done.returncode == 0 and b"permissionDecision" in done.stdout,
                      f"{name}: with the real uv, from a folder with spaces and odd characters, the event reaches Python and its answer comes back: {done.stdout!r} {done.stderr!r}")
            if os.name == "nt":
                plainer = Path(folder) / "pl ug (x) it's"
                shutil.copytree(copy, plainer)
                for how, command in (("in PowerShell", ["powershell", "-NoProfile", "-Command", codex_windows(plainer, "pre-register")]), ("in cmd", "cmd /C " + codex_windows(plainer, "pre-register"))):
                    done = subprocess.run(command, input=asked, capture_output=True, timeout=120, cwd=folder)
                    check(done.returncode == 0 and b"permissionDecision" in done.stdout, f"cmd: and the same the way Codex starts it on Windows, {how}: {done.stdout!r} {done.stderr!r}")
        if os.name != "nt" and "sh" in shells:
            mark = Path(folder) / "child.pid"
            (fake / "uv").write_text(f'#!/bin/sh\necho $$ > "{mark}"\nexec sleep 60\n', encoding="utf-8", newline="\n")
            running = subprocess.Popen(shells["sh"][0] + [line("listen")], stdin=subprocess.DEVNULL,
                                       env=dict(os.environ, PATH=shells["sh"][1](True) + os.pathsep + "/usr/bin" + os.pathsep + "/bin", CLAUDE_PLUGIN_ROOT=str(local)))
            wait_for(mark.is_file, 10)
            time.sleep(0.3)
            child = int(mark.read_text().strip())
            running.terminate()
            running.wait(10)

            def ended():
                try:
                    os.kill(child, 0)
                    return False
                except OSError:
                    return True

            check(wait_for(ended, 10), "sh: ending the hook also ends the program it started")
        if os.name == "nt":
            for mode, event in CODEX_TOLD:
                for with_uv, code, notice in ((False, 0, notices[0]), (True, 2, notices[1]), (True, 1, notices[2]), (True, 3221225786, notices[2])):
                    env = dict(os.environ, PATH=shells["powershell"][1](with_uv), FAKE_UV_EXIT=str(code))
                    done = subprocess.run(["powershell", "-NoProfile", "-Command", codex_windows(local, mode)], input=b"{}", capture_output=True, env=env, timeout=60)
                    told = json.loads(done.stdout) if done.stdout else {}
                    check(done.returncode == 0 and told == {"hookSpecificOutput": {"hookEventName": event, "additionalContext": notice}},
                          f"cmd: {mode} tells a Codex agent in hook form: {done.stdout!r}")


def test_teammates():
    renudges = hooks.RENUDGES
    try:
        teammates()
    finally:
        hooks.RENUDGES = renudges


def teammates():
    with tempfile.TemporaryDirectory() as folder:
        session, agent = "abcdefgh-1234", "aMate-0f0f"
        home = Path(folder) / "claude"
        team = home / "teams" / "session-abcdefgh"
        inboxes = team / "inboxes"
        team.mkdir(parents=True)
        config = {"leadAgentId": "team-lead@session-abcdefgh", "leadProcess": {"pid": 4321},
                  "members": [{"name": "team-lead", "agentId": "team-lead@session-abcdefgh"}, {"name": "Mate", "agentId": "Mate@session-abcdefgh"}]}
        (team / "config.json").write_text(json.dumps(config), encoding="utf-8")
        inbox = inboxes / "Mate.json"

        def box(path=None):
            for _ in range(50):
                try:
                    return json.loads((path or inbox).read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    time.sleep(0.02)
            return None
        env = {"CLAUDE_PLUGIN_DATA": str(Path(folder) / "data"), "CLAUDE_CONFIG_DIR": str(home), "TEAMMATE_COMMS_URL": "http://127.0.0.1:9"}
        ev = {"session_id": session, "agent_id": agent, "agent_type": "Mate"}
        mate = hooks.teammate_of(ev, env)
        check(mate is not None and mate["name"] == "Mate" and mate["inbox"] == inbox and mate["lead"] == "team-lead" and mate["pid"] == 4321
              and mate["lead_inbox"] == inboxes / "team-lead.json", f"a named teammate is known from its team's member list, before its team has a mailbox folder: {mate}")
        inboxes.write_text("x", encoding="utf-8")
        check(hooks.teammate_of(ev, env) is None, "a mailbox folder that is not a folder proves nothing")
        inboxes.unlink()
        elsewhere = Path(folder) / "elsewhere"
        elsewhere.mkdir()
        try:
            os.symlink(elsewhere, inboxes, target_is_directory=True)
        except OSError:
            pass
        else:
            check(hooks.teammate_of(ev, env) is None, "nor does a mailbox folder that is a link to somewhere else")
            inboxes.unlink()
        gone = home / "teams" / "session-gone" / "inboxes" / "Mate.json"
        check(hooks.mailbox_edit(gone, lambda rows: (rows + [{}], "added"), wait=0.3, create=True) is None and not gone.parent.parent.exists(),
              "a team whose folder is gone is never brought back by a notice")
        for label, bad in (("an unnamed helper", {**ev, "agent_id": "a1b2c3", "agent_type": "general-purpose"}),
                           ("an agent type that is not its id", {**ev, "agent_id": "aOther-0f0f"}),
                           ("a name the team does not list", {**ev, "agent_id": "aGhost-1", "agent_type": "Ghost"}),
                           ("a name that is a path", {**ev, "agent_id": "a../x-1", "agent_type": "../x"}),
                           ("a lead's own event", {"session_id": session}),
                           ("another session", {**ev, "session_id": "zzzzzzzz-1"})):
            check(hooks.teammate_of(bad, env) is None, f"{label} is not taken for a named teammate")
        (team / "config.json").write_text("{not json", encoding="utf-8")
        check(hooks.teammate_of(ev, env) is None, "a team file that cannot be read proves nothing")
        (team / "config.json").write_text(json.dumps(config), encoding="utf-8")

        add = lambda rows: (rows + [{"msg_id": "x1", "read": False}], "added")
        check(hooks.mailbox_edit(inbox, add, wait=0.3) is None and not inboxes.exists(), "taking something back never starts a mailbox that does not exist")
        check(hooks.mailbox_edit(inbox, add, wait=0.3, create=True) == "added" and box() == [{"msg_id": "x1", "read": False}]
              and sorted(p.name for p in inboxes.iterdir()) == ["Mate.json"], "a notice starts the mailbox folder and file when the team has none yet")
        inbox.unlink()
        fresh = hooks.mate_deliver(mate, agent, "first notice", env, now=1)
        check(fresh["entry"] and [r["msg_id"] for r in box()] == [fresh["entry"]], "so a teammate that registered before any team message is still woken")
        hooks.mate_clear(mate, agent, env)
        inbox.write_text("[]", encoding="utf-8")
        check(hooks.teammate_of({"session_id": "019b2c3d-codex", "agent_id": "a1"}, env) is None, "a Codex helper, which has no team, is never taken for a named teammate")
        check(hooks.mailbox_edit(inbox, add) == "added" and box() == [{"msg_id": "x1", "read": False}]
              and sorted(p.name for p in inboxes.iterdir()) == ["Mate.json"], "a mailbox is written under a lock folder that is gone afterwards, with no stray files")
        lock = inboxes / "Mate.json.lock"
        lock.mkdir()
        began = time.monotonic()
        check(hooks.mailbox_edit(inbox, add, wait=0.3) is None and time.monotonic() - began < 2 and len(box()) == 1 and lock.is_dir(),
              "a mailbox another program holds is left alone, and its lock is not taken from it")
        old = time.time() - 120
        os.utime(lock, (old, old))
        check(hooks.mailbox_edit(inbox, add, wait=0.3) == "added" and not lock.exists() and len(box()) == 2,
              "a lock left behind long ago is cleared")
        inbox.write_text("[{broken", encoding="utf-8")
        check(hooks.mailbox_edit(inbox, add, wait=0.3) is None and inbox.read_text(encoding="utf-8") == "[{broken" and not lock.exists(),
              "a mailbox that does not parse is never overwritten")
        inbox.write_text(json.dumps([{"from": "team-lead", "text": "hi", "msg_id": "lead-1", "read": False}]), encoding="utf-8")

        line = hooks.wake_text(False)
        made = hooks.mate_deliver(mate, agent, line, env, now=1000)
        rows = box()
        marker = hooks.mate_marker(agent, env)
        ours = rows[-1]
        check(len(rows) == 2 and rows[0]["msg_id"] == "lead-1" and ours["from"] == "teammate-comms" and ours["text"] == line and ours["read"] is False
              and ours["msgV"] == 1 and ours["type"] == "message" and ours["timestamp"].endswith("Z") and made["entry"] == ours["msg_id"]
              and json.loads(marker.read_text(encoding="utf-8")) == made, f"a wake is added to the teammate's mailbox beside the lead's message, and noted for the tool hook: {rows}")
        again = hooks.mate_deliver(mate, agent, line, env, now=1001)
        check(again == made and len(box()) == 2, "a second wake while the first is still waiting adds nothing")
        other = hooks.mate_deliver(mate, agent, "another notice", env, now=1002)
        check(other["entry"] != made["entry"] and [r["msg_id"] for r in box()] == ["lead-1", other["entry"]], "a different notice takes the place of the one that waits")
        hooks.mate_clear(mate, agent, env)
        hooks.mailbox_edit(inbox, hooks.take_entry(made["entry"]))
        check(not marker.exists() and [r["msg_id"] for r in box()] == ["lead-1"],
              "taking a notice back removes only our own entry, never the lead's")

        now = time.time()
        made = hooks.mate_deliver(mate, agent, line, env, now=now)
        check(hooks.sub_tool({"session_id": session, "tool_name": "Bash"}, env) is None and marker.exists(), "the lead's own tool calls are never given a teammate's notice")
        check(hooks.sub_tool({**ev, "tool_name": "mcp__plugin_teammate-comms-next_comms__code"}, env) is None and marker.exists(),
              "a comms call is not interrupted with the notice, which waits for the next tool call")
        check(hooks.sub_tool({**ev, "agent_id": "aOther-1", "agent_type": "Other", "tool_name": "Bash"}, env) is None and marker.exists(), "another agent's tool call does not take it")
        told = hooks.sub_tool({**ev, "tool_name": "Bash"}, env)
        check(told == line and not marker.exists() and [r["msg_id"] for r in box()] == ["lead-1"]
              and not any(p.name.startswith(agent) for p in marker.parent.iterdir()),
              f"a working teammate is told after its next tool call, and the mailbox copy is taken back so it is not told twice: {told!r}")
        check(hooks.sub_tool({**ev, "tool_name": "Bash"}, env) is None, "and is told once")
        hooks.mate_deliver(mate, agent, line, env, now=now)
        inbox.write_text("[]", encoding="utf-8")
        check(hooks.sub_tool({**ev, "tool_name": "Bash"}, env) is None and not marker.exists(), "a notice Claude Code already delivered from the mailbox is not repeated after a tool call")
        hooks.write_note(marker, {"entry": None, "text": line, "at": now})
        check(hooks.sub_tool({**ev, "tool_name": "Bash"}, env) == line, "a notice whose mailbox copy could not be written still reaches a working teammate")
        hooks.write_note(marker, {"entry": None, "text": line, "at": now - 2 * hooks.MATE_MARKER_STALE_SECONDS})
        check(hooks.sub_tool({**ev, "tool_name": "Bash"}, env) is None and not marker.exists(), "a note left over from long ago is dropped unsaid")
        left = marker.with_name("aGone-1.json")
        hooks.write_note(left, {"entry": None, "text": line, "at": now})
        long_ago = time.time() - 2 * hooks.MATE_MARKER_STALE_SECONDS
        os.utime(left, (long_ago, long_ago))
        hooks.sub_tool({"session_id": session, "tool_name": "Bash"}, env)
        check(not left.exists(), "and a note whose teammate is gone is swept by any later tool call, so it stops costing every call")
        made = hooks.mate_deliver(mate, agent, line, env, now=now)
        lock.mkdir()
        began = time.monotonic()
        told = hooks.sub_tool({**ev, "tool_name": "Bash"}, env)
        check(told == line and time.monotonic() - began < 3, "when the mailbox is held the teammate is still told, without the tool call being held up for long")
        lock.rmdir()
        inbox.write_text("[]", encoding="utf-8")

        lead_inbox = inboxes / "team-lead.json"
        made = hooks.mate_deliver(mate, agent, line, env, now=now)
        check(hooks.mate_alarm(mate, agent, made, env, 180) is True and len(box(lead_inbox)) == 1, "a lead whose mailbox does not exist yet is still told")
        lead_inbox.write_text("[]", encoding="utf-8")
        check(hooks.mate_alarm(mate, agent, made, env, 180) is True, "a notice that reached nobody is reported to the lead")
        said = box(lead_inbox)
        check(len(said) == 1 and said[0]["from"] == "teammate-comms" and "Mate" in said[0]["text"] and "180 seconds" in said[0]["text"] and "not an error" in said[0]["text"],
              f"in the lead's own mailbox, naming the teammate: {said}")
        check(hooks.mate_alarm(mate, agent, made, env, 180) is False and len(box(lead_inbox)) == 1, "and is not stacked while the lead has not read it")
        lead_inbox.write_text("[]", encoding="utf-8")
        inbox.write_text("[]", encoding="utf-8")
        check(hooks.mate_alarm(mate, agent, made, env, 180) is False, "a notice the teammate took from its mailbox raises no alarm")
        hooks.sub_tool({**ev, "tool_name": "Bash"}, env)
        check(hooks.mate_alarm(mate, agent, made, env, 180) is False and box(lead_inbox) == [], "nor does one it was told after a tool call")
        unwritten = {"entry": None, "text": line, "at": now}
        hooks.write_note(marker, unwritten)
        check(hooks.mate_alarm(mate, agent, unwritten, env, 30) is True, "a notice that could not be put in the mailbox and was not picked up is reported to the lead")
        marker.unlink()
        lead_inbox.write_text("[]", encoding="utf-8")

        store = hooks.Store(env)
        child = store.child(session)
        other = TICKET[:-1] + "Z"
        child.save("aMate-old1", {"ticket": TICKET, "url": "http://127.0.0.1:9", "agent": "Helper", "mate": "Mate"})
        child.save("a1b2", {"ticket": TICKET, "url": "http://127.0.0.1:9", "agent": "plain"})
        hooks.write_note(marker, {"entry": None, "text": "stale", "at": now})
        spawned = []
        reg = event(session, {"agent": "Helper", "key": "k", "temporary": True, "unread": 0, "latest": 7, "link_ticket": other}, agent_id=agent, agent_type="Mate")
        shown = hooks.after_register(reg, env, spawn=lambda *a: spawned.append(a[:3]) or True)
        link = child.load(agent)
        check(shown["wake_linked"] is True and "named teammate" in shown["wake"] and "link_ticket" not in shown and spawned == [(session, agent, 4321)],
              f"a named teammate that registers is linked for waking and its listener is started for the lead's program: {shown} {spawned}")
        check(link["mate"] == "Mate" and link["agent"] == "Helper" and child.seen(agent)["announced"] == 7 and child.load("aMate-old1") is None
              and child.load("a1b2") is not None and not marker.exists(),
              "its link notes the teammate, an earlier link of the same teammate is dropped, other helpers are untouched and an old note is cleared")
        shown = hooks.after_register(reg, env, spawn=lambda *a: False)
        check(shown["wake_linked"] is False and "listener" in shown["wake"], f"a listener that cannot start is said plainly: {shown['wake']}")
        plain = event(session, {"agent": "plain2", "key": "k", "temporary": True, "unread": 0, "latest": 0, "link_ticket": other}, agent_id="a9z9", agent_type="general-purpose")
        shown = hooks.after_register(plain, env, spawn=lambda *a: spawned.append("wrong") or True)
        check(shown["wake_linked"] is False and shown["wake"].startswith(hooks.HELPER_REFUSED) and "wrong" not in spawned and child.load("a9z9") is None,
              f"an unnamed helper beside a named teammate is refused, with no listener and nothing saved: {shown}")

        again = []
        check(hooks.stopped({"session_id": session, "agent_id": agent}, env, spawn=lambda *a: again.append(a[:3])) is False and child.load(agent) is not None
              and again == [(session, agent, 4321)], f"a named teammate stays registered when one of its turns ends, and a listener that is not running is started again: {again}")
        held = hooks.hold(child.path(agent, ".lock"))
        hooks.stopped({"session_id": session, "agent_id": agent}, env, spawn=lambda *a: again.append("twice"))
        held.close()
        check("twice" not in again, "while its listener runs, none is started")
        check(hooks.stopped({"session_id": session, "agent_id": "a1b2"}, env) is True and child.load("a1b2") is None, "an unnamed helper is removed when it finishes, as before")
        check(hooks.stopped({"session_id": session, "agent_id": "../x"}, env) is False, "an unusable agent id is a quiet no-op")

        store.save(session, {"ticket": TICKET, "url": "http://127.0.0.1:9", "agent": "Lead"})
        real_in = sys.stdin

        class Typed:
            def __init__(self, data):
                self.buffer = io.BytesIO(json.dumps(data).encode())

        try:
            store._write(session, ".woke", {"stamp": "s"})
            sys.stdin = Typed({**ev, "hook_event_name": "PostToolUse", "tool_name": "Bash"})
            hooks.main(["sub-tool"], env)
            kept = store.path(session, ".woke").exists()
            sys.stdin = Typed({"session_id": session, "agent_id": "a9z9", "agent_type": "general-purpose"})
            hooks.main(["sub-tool"], env)
            check(kept and not store.path(session, ".woke").exists(), "a teammate's hooks do not count as the lead responding to a wake, while an unnamed helper's still do")
        finally:
            sys.stdin = real_in

        gate = threading.Event()

        def script(service, conn, n):
            if n == 1:
                conn.sendall(state(0, 7, agent="Helper"))
                gate.wait(8)
            conn.sendall(state(1, 8, agent="Helper"))
            time.sleep(1.5)
            if n > 1:
                conn.sendall(state(0, 8, agent="Helper"))
            time.sleep(6)

        service = FakeService(script)
        child.save(agent, {"ticket": TICKET, "url": service.url, "agent": "Helper", "mate": "Mate"})
        inbox.write_text("[]", encoding="utf-8")
        live = dict(env, TEAMMATE_COMMS_URL=service.url)
        done = []
        runner = threading.Thread(target=lambda: done.append(hooks.mate_listen(session, agent, 0, live, watch=0.2, unreached=60, unwritten=60, opener=lambda *a, **k: None)), daemon=True)
        runner.start()
        check(wait_for(lambda: service.connections == 1), "a named teammate's listener holds its wake link")
        time.sleep(0.3)
        check(box() == [] and not marker.exists(), "mail already announced puts nothing in its mailbox")
        gate.set()
        check(wait_for(lambda: marker.exists() and len(box()) == 1, 6),
              "new mail puts one notice in the teammate's mailbox and notes it for the tool hook")
        check(wait_for(lambda: not marker.exists() and box() == [], 8),
              "once the service says the mail was read, a notice nobody took is cleared")
        hooks.mate_deliver(mate, agent, line, live, now=time.time())
        child.forget(agent)
        runner.join(40)
        check(done == [0] and not marker.exists() and box() == [],
              f"the listener ends when the registration is removed, and takes its waiting notice with it: {done}")
        service.close()

        service = FakeService(lambda service, conn, n: (conn.sendall(state(0, 8, agent="Helper")), time.sleep(6)))
        child.save(agent, {"ticket": TICKET, "url": service.url, "agent": "Helper", "mate": "Mate"})
        left = []
        config["members"] = config["members"][:1]
        live = dict(env, TEAMMATE_COMMS_URL=service.url)
        done = []
        runner = threading.Thread(target=lambda: done.append(hooks.mate_listen(session, agent, 0, live, watch=0.2, unreached=60, unwritten=60,
                                                                                opener=lambda request, timeout=0: left.append(request.full_url) or Reply())), daemon=True)

        class Reply:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def read(self, limit):
                return b"{}"

        runner.start()
        check(wait_for(lambda: service.connections == 1), "the listener of a teammate still in the team runs")
        (team / "config.json").write_text(json.dumps(config), encoding="utf-8")
        runner.join(40)
        check(done == [0] and child.load(agent) is None and len(left) == 1 and left[0].endswith("/link/leave"),
              f"a teammate that has left the team is removed from comms and its listener ends: {done} {left}")
        check("no longer in its team" in child.path(agent, ".ended").read_text(encoding="utf-8"), "and why its registration ended is written down")
        service.close()

        config["members"].append({"name": "Mate", "agentId": "Mate@session-abcdefgh"})
        (team / "config.json").write_text(json.dumps(config), encoding="utf-8")
        inbox.write_text("[]", encoding="utf-8")
        service = FakeService(lambda service, conn, n: (conn.sendall(state(0, 8, agent="Helper")), time.sleep(6)))
        child.save(agent, {"ticket": TICKET, "url": service.url, "agent": "Helper", "mate": "Mate"})
        live = dict(env, TEAMMATE_COMMS_URL=service.url)
        runner = threading.Thread(target=lambda: hooks.mate_listen(session, agent, 0, live, watch=0.2, unreached=60, unwritten=60, renew=0.5), daemon=True)
        runner.start()
        check(wait_for(lambda: service.connections >= 2, 12), "the listener of an idle teammate connects again from time to time, which keeps its registration from expiring")
        child.forget(agent)
        runner.join(40)
        service.close()

        ended = FakeService(lambda service, conn, n: (conn.sendall(frame(1, json.dumps({"t": "refused"}).encode())), time.sleep(3)))
        child.save(agent, {"ticket": TICKET, "url": ended.url, "agent": "Helper", "mate": "Mate"})
        live = dict(env, TEAMMATE_COMMS_URL=ended.url)
        done = []
        runner = threading.Thread(target=lambda: done.append(hooks.mate_listen(session, agent, 0, live, watch=0.2, unreached=60, unwritten=60)), daemon=True)
        runner.start()
        runner.join(40)
        said = box()
        check(done == [0] and child.load(agent) is None and len(said) == 1 and "this agent was removed" in said[0]["text"] and said[0]["text"].endswith("Pass temporary: true.")
              and marker.exists(), f"a teammate removed from comms is told so in its mailbox, with how to come back, and that notice stays: {said}")
        ended.close()


if __name__ == "__main__":
    hooks.POLL_SECONDS = 0.2
    hooks.PROBE_SECONDS = 2
    hooks.SETTLE_SECONDS = 1.5
    test_rules()
    test_senders()
    test_status_line()
    test_attachments()
    test_subagents()
    test_websocket_client()
    test_register_hook()
    test_listen_hook()
    test_codex()
    test_missed_wake()
    test_codex_tools()
    test_wrappers()
    test_bounded()
    test_command()
    test_teammates()
    print(f"\n{len(failures)} failure(s)")
    sys.exit(1 if failures else 0)
