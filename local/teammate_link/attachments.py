"""Saves approved email attachments to this computer, with the protections the old relay applied."""
import hashlib
import http.client
import json
import os
import re
import shutil
import stat
import time
import unicodedata
import urllib.error
import urllib.request
from pathlib import Path

KEEP_SECONDS = 14 * 86400
PARTIAL_SECONDS = 3600
FILE_BYTES = 20 * 1024 * 1024
TOTAL_BYTES = 20 * 1024 * 1024
MAX_FILES = 10
PATH_CHARS = 240
STEM_CHARS = 60
RAW_NAME_CHARS = 400
DOWNLOAD_SECONDS = 30
TOTAL_SECONDS = 150
META = ".teammate-meta.json"
EMAIL_ID_RE = re.compile(r"^[0-9a-f]{32}$")
SHA_RE = re.compile(r"^[0-9a-f]{64}$")
AGENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$")
APPROVED = ("trusted sender", "your user")
DEVICE_NAMES = frozenset(
    ["CON", "PRN", "AUX", "NUL", "CONIN", "CONOUT"] + [f"COM{i}" for i in range(10)] + [f"LPT{i}" for i in range(10)])
ALLOWED_EXTENSIONS = frozenset("""
    pdf txt csv tsv md log json yaml yml
    png jpg jpeg gif webp bmp tif tiff heic
    docx xlsx pptx odt ods odp
    zip gz tar
    mp3 wav m4a mp4 mov ics vcf
""".split())
KEEP_NOTE = ("Delete these when you have read them (email_attachments with action delete), unless your user told you "
             "to keep one: then copy it to where your user wants it. This folder is cleared 14 days after download. "
             "Do not run these files.")


def safe_file_name(raw, taken=()):
    """A file name safe to create on Windows from a name the sender chose."""
    text = unicodedata.normalize("NFKC", raw[:RAW_NAME_CHARS]) if isinstance(raw, str) else ""
    text = re.sub(r"[^A-Za-z0-9._ -]", "_", text).strip(" .")
    stem, dot, ext = text.rpartition(".")
    if not dot or not re.fullmatch(r"[A-Za-z0-9]{1,10}", ext):
        stem, ext = text, ""
    stem = stem.replace(".", "_").strip(" _")[:STEM_CHARS].rstrip(" _") or "file"
    if stem.upper() in DEVICE_NAMES:
        stem = "_" + stem
    suffix = f".{ext}" if ext else ""
    if ext and ext.lower() not in ALLOWED_EXTENSIONS:
        suffix += ".blocked"
    used = {name.lower() for name in ([] if isinstance(taken, str) else taken)}
    name, n = stem + suffix, 2
    while name.lower() in used:
        name = f"{stem} ({n}){suffix}"
        n += 1
    return name


def is_link(path):
    try:
        info = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & 0x400)


def mark_downloaded(path):
    if os.name == "nt":
        try:
            with open(f"{path}:Zone.Identifier", "wb") as f:
                f.write(b"[ZoneTransfer]\r\nZoneId=3\r\n")
        except OSError:
            pass
    try:
        os.chmod(path, stat.S_IREAD)
    except OSError:
        pass


def base_folder(env):
    root = env.get("CLAUDE_PLUGIN_DATA")
    return Path(root) / "attachments" if root else None


def folder_for(env, agent, email_id):
    """The folder for one email's files, or None when it cannot be used safely."""
    base = base_folder(env)
    if base is None or not isinstance(agent, str) or not AGENT_RE.match(agent) or not isinstance(email_id, str) or not EMAIL_ID_RE.match(email_id):
        return None
    owner = f"_{agent}" if agent.upper() in DEVICE_NAMES else agent
    folder = base / owner / email_id
    for part in (base, base / owner, folder):
        if is_link(part):
            return None
    try:
        if base.resolve() not in folder.resolve().parents:
            return None
    except OSError:
        return None
    return folder


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def fetch(url, limit):
    """The bytes at a one-time address. Never follows a redirect and never reads more than the limit."""
    opener = urllib.request.build_opener(NoRedirect)
    with opener.open(urllib.request.Request(url, method="GET", headers={"user-agent": "teammate-link"}), timeout=DOWNLOAD_SECONDS) as response:
        if response.status != 200:
            raise OSError("not available")
        data = response.read(limit + 1)
    if len(data) > limit:
        raise OSError("larger than declared")
    return data


def allowed_url(url, origin):
    if not isinstance(url, str) or not isinstance(origin, str) or not origin:
        return False
    secure = origin.startswith("https://") or origin.startswith("http://127.0.0.1:")
    return secure and url.startswith(origin.rstrip("/") + "/dl/") and "\n" not in url and " " not in url and len(url) < 400


def manifest(reply, link, tool_input):
    """The files to save when everything about the reply checks out, or the reason it does not."""
    if not isinstance(reply, dict) or not isinstance(reply.get("files"), list):
        return None, None
    agent = link.get("agent") if isinstance(link, dict) else None
    asked_as = tool_input.get("agent") if isinstance(tool_input, dict) else None
    if not agent or not isinstance(asked_as, str) or asked_as.lower() != agent.lower():
        return None, "this session is not registered as the agent that asked"
    if reply.get("approved_by") not in APPROVED or not EMAIL_ID_RE.match(str(reply.get("email", ""))):
        return None, "the reply does not say these files were approved"
    files = reply["files"]
    if not 1 <= len(files) <= MAX_FILES:
        return None, "the reply lists no files, or too many"
    total = 0
    for f in files:
        if not isinstance(f, dict) or not isinstance(f.get("size"), int) or not 1 <= f["size"] <= FILE_BYTES:
            return None, "a file's size is missing or too large"
        if not SHA_RE.match(str(f.get("sha256", ""))) or not allowed_url(f.get("url"), link.get("url")):
            return None, "a file's address or checksum is not acceptable"
        total += f["size"]
    if total > TOTAL_BYTES:
        return None, "the files are larger than may be saved at once"
    return files, None


def save_all(reply, link, tool_input, env, fetcher=fetch, now=None):
    """Downloads and saves the files a fetch reply lists. Returns the reply the agent should see, or None to leave it."""
    files, problem = manifest(reply, link, tool_input)
    if files is None and problem is None:
        return None
    shown = {}
    if problem:
        return {**shown, "saved": [], "refused": f"the attachments were not saved: {problem}. Tell your user"}
    folder = folder_for(env, link["agent"], reply["email"])
    if folder is None:
        return {**shown, "saved": [], "refused": "the attachments were not saved: the attachments folder cannot be used. Tell your user"}
    folder.mkdir(parents=True, exist_ok=True)
    saved, failed, taken = [], [], [p.name for p in folder.iterdir() if p.name != META]
    deadline = time.monotonic() + TOTAL_SECONDS
    for f in files:
        name = safe_file_name(f.get("name"), taken)
        path = folder / name
        partial = folder / (name + ".partial")
        if len(str(path)) > PATH_CHARS or is_link(folder) or time.monotonic() > deadline:
            failed.append(name)
            continue
        try:
            data = fetcher(f["url"], f["size"])
            if len(data) != f["size"] or hashlib.sha256(data).hexdigest() != f["sha256"]:
                raise OSError("does not match what was declared")
            with os.fdopen(os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_BINARY", 0), 0o600), "wb") as out:
                out.write(data)
            os.replace(partial, path)
            mark_downloaded(path)
            taken.append(name)
            saved.append(str(path))
        except (OSError, ValueError, urllib.error.URLError, http.client.HTTPException):
            partial.unlink(missing_ok=True)
            failed.append(name)
    try:
        (folder / META).write_text(json.dumps({"downloaded_epoch": (now or time.time)()}), encoding="utf-8")
    except OSError:
        pass
    result = {"saved": saved}
    if failed:
        result["not_saved"] = failed
    if saved:
        result["next"] = "Once you have read these, discard them: email_attachments with action delete, unless your user told you to keep one."
    return result


def remove_tree(path):
    def writable(func, target, _info):
        try:
            os.chmod(target, stat.S_IWRITE)
            func(target)
        except OSError:
            pass
    shutil.rmtree(path, onerror=writable)


def delete_saved(reply, link, env):
    """Removes this agent's saved copies after the service deleted the held files. Returns what happened, in words."""
    if not isinstance(reply, dict) or not isinstance(reply.get("deleted"), str):
        return None
    if not isinstance(link, dict):
        return "this session is not registered on comms, so saved copies on this computer were not looked for"
    folder = folder_for(env, link.get("agent"), reply["deleted"])
    if folder is None or not folder.is_dir():
        return "no saved copies were found on this computer"
    remove_tree(folder)
    if folder.exists():
        return f"the saved copies could not all be removed from {folder}. Tell your user"
    return "the saved copies on this computer were removed"


def sweep(env, now=None):
    """Deletes download folders older than 14 days and partial files older than an hour."""
    base = base_folder(env)
    if base is None or not base.is_dir() or is_link(base):
        return
    current = (now or time.time)()
    for agent in base.iterdir():
        if not agent.is_dir() or is_link(agent):
            continue
        for folder in agent.iterdir():
            if not folder.is_dir() or is_link(folder):
                continue
            try:
                stamp = json.loads((folder / META).read_text(encoding="utf-8")).get("downloaded_epoch")
            except (OSError, ValueError, AttributeError):
                stamp = None
            if not isinstance(stamp, (int, float)):
                try:
                    stamp = folder.stat().st_mtime
                except OSError:
                    continue
            if current - stamp > KEEP_SECONDS:
                remove_tree(folder)
                continue
            for partial in folder.glob("*.partial"):
                try:
                    if current - partial.stat().st_mtime > PARTIAL_SECONDS:
                        partial.unlink()
                except OSError:
                    pass
