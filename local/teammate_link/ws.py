"""A small WebSocket client: text frames in, text frames out. No extensions, no proxies."""
import base64
import hashlib
import os
import socket
import ssl
import struct
import threading
from urllib.parse import urlsplit

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_HEADER_BYTES = 8192
MAX_MESSAGE_BYTES = 65536
CONNECT_SECONDS = 15


class WsError(Exception):
    pass


class Refused(WsError):
    def __init__(self, status):
        super().__init__(f"the server answered {status}")
        self.status = status


class Closed(WsError):
    pass


class Idle(WsError):
    pass


def endpoint(url):
    parts = urlsplit(url)
    host = parts.hostname or ""
    if parts.scheme == "https" and host:
        return host, parts.port or 443, True
    if parts.scheme == "http" and host == "127.0.0.1":
        return host, parts.port or 80, False
    raise WsError("the server address must be https")


class Connection:
    def __init__(self, sock, leftover=b""):
        self.sock = sock
        self.buffer = leftover
        self.send_lock = threading.Lock()
        self.closed = False
        self.parts = None
        self.total = 0

    # Nothing is consumed until a whole frame is buffered, so a timeout can never split one.
    def _fill(self, n):
        while len(self.buffer) < n:
            try:
                chunk = self.sock.recv(4096)
            except (socket.timeout, TimeoutError):
                raise Idle()
            except OSError as e:
                raise Closed(str(e))
            if not chunk:
                raise Closed("the connection ended")
            self.buffer += chunk

    def _frame(self):
        self._fill(2)
        first, second = self.buffer[0], self.buffer[1]
        if first & 0x70 or second & 0x80:
            raise WsError("a frame used an extension or was masked")
        size = second & 0x7F
        start = 2
        if size == 126:
            self._fill(4)
            size = struct.unpack(">H", self.buffer[2:4])[0]
            start = 4
        elif size == 127:
            self._fill(10)
            size = struct.unpack(">Q", self.buffer[2:10])[0]
            start = 10
        opcode = first & 0x0F
        if size > MAX_MESSAGE_BYTES or (opcode >= 8 and (size > 125 or not first & 0x80)):
            raise WsError("a frame was too large")
        self._fill(start + size)
        payload = self.buffer[start:start + size]
        self.buffer = self.buffer[start + size:]
        return bool(first & 0x80), opcode, payload

    def _send(self, opcode, payload):
        mask = os.urandom(4)
        size = len(payload)
        if size < 126:
            head = struct.pack(">BB", 0x80 | opcode, 0x80 | size)
        elif size < 65536:
            head = struct.pack(">BBH", 0x80 | opcode, 0x80 | 126, size)
        else:
            head = struct.pack(">BBQ", 0x80 | opcode, 0x80 | 127, size)
        body = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        with self.send_lock:
            try:
                self.sock.sendall(head + mask + body)
            except OSError as e:
                raise Closed(str(e))

    def send_text(self, text):
        self._send(1, text.encode("utf-8"))

    def receive(self, timeout):
        """The next text message. Raises Idle when nothing arrived in time, Closed when it ended."""
        self.sock.settimeout(timeout)
        while True:
            final, opcode, payload = self._frame()
            if opcode == 9:
                self._send(10, payload)
                continue
            if opcode == 10:
                continue
            if opcode == 8:
                try:
                    self._send(8, payload[:2])
                except Closed:
                    pass
                raise Closed("the server closed the connection")
            if opcode == 1 and self.parts is None:
                self.parts = [payload]
                self.total = 0
            elif opcode == 0 and self.parts is not None:
                self.parts.append(payload)
            else:
                raise WsError("an unexpected frame arrived")
            self.total += len(payload)
            if self.total > MAX_MESSAGE_BYTES:
                raise WsError("a message was too large")
            if final:
                whole, self.parts = b"".join(self.parts), None
                try:
                    return whole.decode("utf-8")
                except UnicodeDecodeError:
                    raise WsError("a message was not valid text")

    def close(self):
        if self.closed:
            return
        self.closed = True
        try:
            self._send(8, struct.pack(">H", 1000))
        except WsError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


def connect(url, path, token):
    host, port, secure = endpoint(url)
    try:
        raw = socket.create_connection((host, port), timeout=CONNECT_SECONDS)
    except OSError as e:
        raise Closed(str(e))
    sock = raw
    if secure:
        try:
            sock = ssl.create_default_context().wrap_socket(raw, server_hostname=host)
        except (OSError, ValueError) as e:
            raw.close()
            raise Closed(str(e))
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    name = host if port in (80, 443) else f"{host}:{port}"
    request = (
        f"GET {path} HTTP/1.1\r\nHost: {name}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n"
        f"Authorization: Bearer {token}\r\nUser-Agent: teammate-link\r\n\r\n"
    )
    try:
        sock.sendall(request.encode("ascii"))
        data = b""
        while b"\r\n\r\n" not in data:
            if len(data) > MAX_HEADER_BYTES:
                raise WsError("the server's answer was too long")
            chunk = sock.recv(1024)
            if not chunk:
                raise Closed("the connection ended during the handshake")
            data += chunk
    except (OSError, WsError) as e:
        sock.close()
        raise e if isinstance(e, WsError) else Closed(str(e))
    head, leftover = data.split(b"\r\n\r\n", 1)
    lines = head.decode("latin-1").split("\r\n")
    status = lines[0].split(" ")
    code = int(status[1]) if len(status) > 1 and status[1].isdigit() else 0
    if code != 101:
        sock.close()
        raise Refused(code)
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    accept = base64.b64encode(hashlib.sha1((key + GUID).encode("ascii")).digest()).decode("ascii")
    if (headers.get("upgrade", "").lower() != "websocket" or "upgrade" not in headers.get("connection", "").lower()
            or headers.get("sec-websocket-accept") != accept or "sec-websocket-extensions" in headers):
        sock.close()
        raise WsError("the server did not complete the handshake")
    return Connection(sock, leftover)
