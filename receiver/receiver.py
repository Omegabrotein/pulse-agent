#!/usr/bin/env python3
"""Pulse receiver: takes the app's daily health export and files it one JSON per day.

The fork posts, after each background sync (or from Settings > Send now),
    POST /pulse   Authorization: Bearer <token>   Content-Type: application/json
    {"source":"pulse-mobile","version":"…","exportedAt":"…","timeZone":"…",
     "days":[{"day":"2026-01-17","recovery_pct":67,"sleep_min":412,…}, …]}     # oldest first, last 14 days

Files are written to OUT_DIR:
    YYYY-MM-DD.json   one per day, replaced on every upload that carries that day (upsert)
    latest.json       the newest request as it arrived, with receivedAt and the days it carried

The directory is created 0700 and the files 0600: they hold health data. Pass --group-readable when the reader is an
agent running as another account (a container, a different user): the directory is then 0750 and the files 0640.

Standard library only. It listens on HOST:PORT (127.0.0.1 until you pass --host: put it behind your
private network or a reverse proxy). The token is read from TOKEN_FILE (one line, chmod 600) and compared
in constant time. A request is refused when its body is over MAX_BODY, is not JSON, or carries a day it
cannot name. Writes are atomic (temp file + rename in OUT_DIR), so a reader never sees half a file.

Run:
    python3 receiver.py --out ./pulse-data --token-file ./.token          # 127.0.0.1:8787
    python3 receiver.py --host 0.0.0.0 --port 8787 --out /srv/pulse-data
    python3 receiver.py --group-readable --out /srv/pulse-data            # read by an agent as another user

Every setting has an environment variable too (PULSE_HOST, PULSE_PORT, PULSE_OUT, PULSE_TOKEN_FILE,
PULSE_GROUP_READABLE), and `--help` lists both.
"""

from __future__ import annotations

import argparse
import hmac
import json
import os
import re
import sys
import tempfile
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MAX_BODY = 2 * 1024 * 1024  # the 14-day export is a few KB; 2 MB is already generous
MAX_DAYS = 400  # ~13 months: more than a window, less than a flood
DAY_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
FILE_MODE = 0o600  # only the account that runs the receiver writes and reads the day files
DIR_MODE = 0o700
# --group-readable: for an agent that runs as another account (a Docker container, say) and has to read the files.
GROUP_FILE_MODE = 0o640
GROUP_DIR_MODE = 0o750

# Filled from the command line in main(), before the server starts.
HOST = "127.0.0.1"
PORT = 8787
OUT_DIR = Path("./pulse-data")
TOKEN_PATH = Path("./.token")


def log(msg: str) -> None:
    print(f"{datetime.now(timezone.utc).isoformat(timespec='seconds')} {msg}", flush=True)


def load_token(path: Path) -> bytes:
    try:
        raw = path.read_text(encoding="utf-8").strip()
    except OSError as e:
        sys.exit(f"receiver: cannot read the token file {path}: {e}")
    if len(raw) < 16:
        sys.exit(f"receiver: the token in {path} is missing or too short (16 characters at least)")
    return raw.encode()


def ensure_out_dir() -> None:
    """Creates OUT_DIR on first write as 0700 (0750 with --group-readable); an existing directory keeps its mode."""
    if OUT_DIR.is_dir():
        return
    OUT_DIR.mkdir(mode=DIR_MODE, parents=True, exist_ok=True)
    try:
        # mkdir's mode is cut by the umask; set it explicitly so the directory is private whatever the shell's umask.
        os.chmod(OUT_DIR, DIR_MODE)
    except OSError:
        pass


def atomic_write(path: Path, text: str) -> None:
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".tmp-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, FILE_MODE)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def valid_day(value: object) -> str | None:
    """The day as YYYY-MM-DD when it is a real date, else None."""
    if not isinstance(value, str):
        return None
    m = DAY_RE.match(value)
    if not m:
        return None
    try:
        datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None
    return value


def parse_body(raw: bytes) -> tuple[dict, list[dict]]:
    """The payload and its rows, or ValueError with the reason it cannot be filed."""
    try:
        body = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise ValueError(f"not json: {e}") from None
    if not isinstance(body, dict):
        raise ValueError("not an object")
    days = body.get("days")
    if not isinstance(days, list) or not days:
        raise ValueError("days must be a non-empty list")
    if len(days) > MAX_DAYS:
        raise ValueError(f"too many days: {len(days)} > {MAX_DAYS}")
    rows: list[dict] = []
    for i, row in enumerate(days):
        if not isinstance(row, dict):
            raise ValueError(f"days[{i}] is not an object")
        day = valid_day(row.get("day"))
        if day is None:
            raise ValueError(f"days[{i}].day is not a YYYY-MM-DD date")
        rows.append(row)
    for key in ("source", "version", "timeZone", "exportedAt"):
        if key in body and not isinstance(body[key], str):
            raise ValueError(f"{key} must be a string")
    return body, rows


def store(body: dict, rows: list[dict]) -> int:
    """Writes one file per day (upsert) and latest.json; returns how many days were written."""
    received = datetime.now(timezone.utc).isoformat(timespec="seconds")
    ensure_out_dir()
    for row in rows:
        doc = {
            "day": row["day"],
            "source": body.get("source", "pulse-mobile"),
            "version": body.get("version", ""),
            "timeZone": body.get("timeZone", ""),
            "exportedAt": body.get("exportedAt", ""),
            "receivedAt": received,
            "row": row,
        }
        atomic_write(OUT_DIR / f"{row['day']}.json", json.dumps(doc, indent=1, sort_keys=True) + "\n")
    latest = dict(body)
    latest["receivedAt"] = received
    latest["days"] = rows
    atomic_write(OUT_DIR / "latest.json", json.dumps(latest, indent=1, sort_keys=True) + "\n")
    return len(rows)


class Handler(BaseHTTPRequestHandler):
    server_version = "pulse-receiver/1"
    sys_version = ""
    token: bytes = b""

    def log_message(self, fmt: str, *args) -> None:  # noqa: A002 - the base class's signature
        log(f"{self.address_string()} {fmt % args}")

    def reply(self, code: int, payload: dict) -> None:
        raw = (json.dumps(payload) + "\n").encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(raw)
        except OSError:
            pass

    def refused(self, code: int, reason: str, auth: bool = True) -> None:
        # One shape for every refusal: the app shows the code, the log keeps the reason.
        if auth:
            self.close_connection = True
        log(f"refused {code} {reason}")
        self.reply(code, {"ok": False, "error": reason})

    def authorised(self) -> bool:
        header = self.headers.get("Authorization", "")
        expected = f"Bearer {self.token.decode()}"
        # Constant time over the whole header: no early exit to time against.
        return hmac.compare_digest(header.encode(), expected.encode())

    def do_GET(self) -> None:  # noqa: N802 - http.server's naming
        if self.path.split("?")[0] != "/healthz":
            return self.refused(404, "not found", auth=False)
        files = 0
        newest = ""
        try:
            days = [p.stem for p in OUT_DIR.glob("*.json") if p.name != "latest.json"]
            files = len(days)
            newest = max(days, default="")
        except OSError:
            pass
        self.reply(200, {"ok": True, "days": files, "newest": newest})

    def do_POST(self) -> None:  # noqa: N802 - http.server's naming
        if self.path.split("?")[0] not in ("/pulse", "/"):
            return self.refused(404, "not found", auth=False)
        if not self.authorised():
            # Do not read the body of a request that cannot be trusted.
            return self.refused(401, "unauthorised")
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.refused(411, "content-length required")
        if length < 0:
            return self.refused(411, "content-length required")
        if length > MAX_BODY:
            return self.refused(413, f"body too large: {length} > {MAX_BODY}")
        raw = self.rfile.read(length)
        if len(raw) != length:
            return self.refused(400, "short body")
        try:
            body, rows = parse_body(raw)
        except ValueError as e:
            return self.refused(400, str(e))
        try:
            written = store(body, rows)
        except OSError as e:
            return self.refused(500, f"write failed: {e}")
        log(f"stored {written} days ({rows[0]['day']}..{rows[-1]['day']}) in {OUT_DIR}")
        self.reply(200, {"ok": True, "written": written, "dir": str(OUT_DIR)})


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Receive Pulse's daily export and write one JSON file per day.",
        epilog="Every option has an environment variable too: PULSE_HOST, PULSE_PORT, PULSE_OUT, PULSE_TOKEN_FILE.",
    )
    p.add_argument("--host", default=os.environ.get("PULSE_HOST", HOST), help="address to listen on (default: %(default)s)")
    p.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("PULSE_PORT", PORT)),
        help="port to listen on (default: %(default)s)",
    )
    p.add_argument(
        "--out",
        type=Path,
        default=Path(os.environ.get("PULSE_OUT", OUT_DIR)),
        help="directory for the day files (default: %(default)s)",
    )
    p.add_argument(
        "--token-file",
        type=Path,
        default=Path(os.environ.get("PULSE_TOKEN_FILE", TOKEN_PATH)),
        help="file holding the bearer token, one line (default: %(default)s)",
    )
    p.add_argument(
        "--group-readable",
        action="store_true",
        default=os.environ.get("PULSE_GROUP_READABLE", "").lower() in ("1", "true", "yes"),
        help="write 0750/0640 instead of 0700/0600, for an agent that runs as another user (e.g. in Docker)",
    )
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    global HOST, PORT, OUT_DIR, TOKEN_PATH, FILE_MODE, DIR_MODE
    HOST, PORT, OUT_DIR, TOKEN_PATH = args.host, args.port, args.out, args.token_file
    if args.group_readable:
        FILE_MODE, DIR_MODE = GROUP_FILE_MODE, GROUP_DIR_MODE
    Handler.token = load_token(TOKEN_PATH)
    try:
        server = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError as e:
        sys.exit(f"receiver: cannot listen on {HOST}:{PORT}: {e}")
    log(f"listening on {HOST}:{PORT}, writing to {OUT_DIR.resolve()} ({DIR_MODE:04o} dir, {FILE_MODE:04o} files)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        log("stopped")


if __name__ == "__main__":
    main()