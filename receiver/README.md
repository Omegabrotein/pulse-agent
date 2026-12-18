# Pulse receiver

A small HTTP endpoint that accepts the daily health export from this fork of Pulse and writes it as one JSON file
per day, in a directory you choose. Point that directory at your agent's data folder (or at any script you write)
and the numbers are there.

    POST http://<computer-ip>:8787/pulse        Authorization: Bearer <token>

Standard library only (Python 3.9+). No dependencies, no cloud, no account.

## What it writes

    <OUT_DIR>/YYYY-MM-DD.json   one file per day, replaced on every upload that carries that day (upsert by day)
    <OUT_DIR>/latest.json       the newest request exactly as it arrived

Each day file is `{day, source, version, timeZone, exportedAt, receivedAt, row}`, where `row` is the phone's own
export row (`day`, `recovery_pct`, `sleep_minutes`, `hrv_ms`, `resting_hr_bpm`, `steps`, … — the columns come from
`src/queries/trends.ts`). These are health numbers, so the directory is created **0700** and the files **0600**: only
the account that runs the receiver can read them. Writes are atomic (temp file + rename), so a reader never sees half
a file.

When the reader is an agent running as **another account** — a container, a `services` user — pass `--group-readable`
and the directory becomes **0750** and the files **0640**, so that account's group can read them while everyone else
still cannot.

## Run it

    cd receiver
    openssl rand -hex 32 > .token && chmod 600 .token      # the key: 64 hex characters
    python3 receiver.py                                    # 127.0.0.1:8787, writes ./pulse-data

`python3 receiver.py` works from a fresh checkout on any system, even one that does not keep the file's executable bit
(`./receiver.py` works too where it does).

**A receiver on `127.0.0.1` answers only this computer, so your phone cannot reach it.** To take uploads from the
phone, listen on an address the phone can reach:

    python3 receiver.py --host 0.0.0.0 --port 8787 --out /srv/pulse-data

and let the port through your firewall (`sudo ufw allow 8787/tcp`, or
`sudo firewall-cmd --add-port=8787/tcp`). `--host 0.0.0.0` means "every network this computer is on", and the token is
the only thing in front of it, so a private network is the better answer:

- **Tailscale (recommended).** Install it on the computer and the phone, then
  `python3 receiver.py --host <this computer's 100.x.y.z address>` (or `0.0.0.0` and let the firewall close the rest). The
  address you type in the app is `http://100.x.y.z:8787/pulse`, and it works from anywhere, not just at home.
- **Home Wi-Fi.** `--host 0.0.0.0` and the address `http://192.168.1.10:8787/pulse` (your computer's LAN address —
  `ip addr` or `ipconfig`), as long as the phone is on the same network.

    python3 receiver.py --group-readable --out /srv/pulse-data    # 0750/0640, for an agent as another user
    python3 receiver.py --help                                    # every flag, and its environment variable

| flag | environment | default |
| --- | --- | --- |
| `--host` | `PULSE_HOST` | `127.0.0.1` |
| `--port` | `PULSE_PORT` | `8787` |
| `--out` | `PULSE_OUT` | `./pulse-data` |
| `--token-file` | `PULSE_TOKEN_FILE` | `./.token` |
| `--group-readable` | `PULSE_GROUP_READABLE` | off (0700/0600) |

`bash test-receiver.sh` (or `./test-receiver.sh`) is a self-check: it starts a receiver on a free port in a temp
directory, asserts every status code (200, 401, 400, 413, 404) and the mode of what was written (0700/0600, and
0750/0640 with `--group-readable`), then stops it and removes the directory — including when a check fails. It exits
non-zero if any check fails, so it can gate a release. It prints status codes, never the token, and never touches a
receiver you already have running.

## In the app

Settings › Send to my agent:

1. **Receiver address** — `http://<computer-ip>:8787/pulse`, for example `http://192.168.1.10:8787/pulse`, or
   `https://agent.example.com/pulse` if you put it behind HTTPS. It must be reachable *from the phone*: a LAN
   address, a private-network address (Tailscale, WireGuard, an SSH tunnel), or a public one behind HTTPS.
   `127.0.0.1` means the phone itself, so it is never the address you type there. Plain `http://` is accepted only
   for `localhost`, private LAN addresses (10/8, 172.16/12, 192.168/16), Tailscale's 100.64/10 range, IPv6 loopback
   and private ranges (`::1`, `fc00::/7`, `fe80::/10`), and names ending in `.local` or `.ts.net`; anything else on
   the internet needs `https://`, and the field says so. The address is read by the URL parser, so a written-out form
   such as `http://010.010.010.010/pulse` is judged — and refused — as the public address it really is, and an address
   with a username in it is refused.
2. **Token** — the contents of your token file. It is kept in the phone's keystore (Android Keystore via
   `expo-secure-store`) and never shown again.
3. **Send to my agent automatically** — sends each time Pulse syncs in the background (as often as every 15–30
   minutes; Android decides the moment and is later when the phone is asleep or offline). Turn on Background sync too
   (Settings › Notifications & background).
4. **Send now** — the same upload in the foreground, and the outcome on screen.

Each upload carries the last 14 days, oldest first. The receiver upserts by day, so a missed night repairs itself
on the next run.

## Where the data goes

Only to the address you typed. There is no default server, no telemetry, and no third party in the path: the app
posts straight from the phone to your receiver over whatever network you gave it. If you want the receiver on a
laptop that sleeps, or reached through a tunnel, that is the whole setup — nothing else to configure.

## Next to an agent

The receiver does not know what an agent is. It writes files. To have an agent read them, point `--out` at a folder
the agent already watches:

    python3 receiver.py --out ~/agent/data/health/pulse --token-file ./.token

Any agent works the same way: a folder it can read, and a small loader that reads `latest.json` (everything from the
last request) or `YYYY-MM-DD.json` (one day, already upserted). If that agent runs as a different user or inside a
container, add `--group-readable` and make sure both accounts share a group.

## As a service

`pulse-receiver.service` is a template user unit. Replace `%h` / the paths if you run it as a system service:

    mkdir -p ~/.config/systemd/user
    cp pulse-receiver.service ~/.config/systemd/user/pulse-receiver.service
    # edit ExecStart's --host, --out and --token-file to your own paths
    systemctl --user daemon-reload && systemctl --user enable --now pulse-receiver
    systemctl --user status pulse-receiver
    loginctl enable-linger "$USER"        # so it keeps running after logout (optional)

The unit listens on `127.0.0.1` like the default, so a phone cannot reach it until you add `--host` there too (with
`--group-readable` if the agent is another account).

## Limits on purpose

- Listens on `127.0.0.1` unless you pass `--host`. The token is the only gate on what you expose: use a private
  network (Tailscale), or a reverse proxy that terminates TLS.
- The directory is created 0700 and the files 0600 (`--group-readable`: 0750/0640).
- The token is compared with `hmac.compare_digest` over the whole header, and the body of an unauthorised request is
  never read.
- Bodies over 2 MB are refused (413), as are more than 400 days in one request. A 14-day export is a few KB.
- A redirect is not followed. The app sends with `redirect: "manual"` and treats any 3xx answer, and anything that
  looks like one, as a failed upload with nothing more sent, so a 307/308 can never carry the data or the token to a
  second host.
- `GET /healthz` answers `{"ok":true,"days":N,"newest":"YYYY-MM-DD"}` and carries no health data.
- Old day files are kept; pruning is a decision for later, not a default.