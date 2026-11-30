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

    def _exact(self, n):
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
        out, self.buffer = self.buffer[:n], self.buffer[n:]
        return out

    def _frame(self):
        first, second = self._exact(2)
        if first & 0x70 or second & 0x80:
            raise WsError("a frame used an extension or was masked")
        size = second & 0x7F
        if size == 126:
            size = struct.unpack(">H", self._exact(2))[0]
        elif size == 127:
            size = struct.unpack(">Q", self._exact(8))[0]
        opcode = first & 0x0F
        if size > MAX_MESSAGE_BYTES or (opcode >= 8 and (size > 125 or not first & 0x80)):
            raise WsError("a frame was too large")
        return bool(first & 0x80), opcode, self._exact(size)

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
        parts = None
        total = 0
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
            if opcode == 1 and parts is None:
                parts = [payload]
            elif opcode == 0 and parts is not None:
                parts.append(payload)
            else:
                raise WsError("an unexpected frame arrived")
            total += len(payload)
            if total > MAX_MESSAGE_BYTES:
                raise WsError("a message was too large")
            if final:
                try:
                    return b"".join(parts).decode("utf-8")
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
        sock = socket.create_connection((host, port), timeout=CONNECT_SECONDS)
        if secure:
            sock = ssl.create_default_context().wrap_socket(sock, server_hostname=host)
    except OSError as e:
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
    if headers.get("upgrade", "").lower() != "websocket" or headers.get("sec-websocket-accept") != accept:
        sock.close()
        raise WsError("the server did not complete the handshake")
    return Connection(sock, leftover)
