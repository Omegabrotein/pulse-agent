#!/usr/bin/env bash
# End-to-end check of the receiver against itself. It starts a receiver in a temp directory on a free port, asserts every
# status code and the mode of what the receiver wrote, then stops the receiver and removes the directory — also when a
# check fails. It exits non-zero if any check fails, so it can gate a release. It never prints the token, and it never
# touches a receiver you already have running: its own copy listens on a port it picked and writes only under $WORK.
#
#   ./test-receiver.sh              # a free port is picked for you
#   PORT=9000 ./test-receiver.sh    # or use a port you choose
set -euo pipefail
cd "$(dirname "$0")"

WORK="$(mktemp -d)"
PIDS=""
FAILS=0
CHECKS=0
TOKEN="$(openssl rand -hex 32)"

cleanup() {
  local pid
  for pid in $PIDS; do
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  rm -rf "$WORK"
}
trap cleanup EXIT

# ── helpers ─────────────────────────────────────────────────────────────────

free_port() {
  python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
}

mode_of() {
  stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"
}

ok() { CHECKS=$((CHECKS + 1)); printf 'ok   %-48s %s\n' "$1" "$2"; }

bad() {
  CHECKS=$((CHECKS + 1))
  FAILS=$((FAILS + 1))
  printf 'FAIL %-48s want %s, got %s\n' "$1" "$2" "$3" >&2
}

expect() { # expect <label> <want> <got>
  if [ "$2" = "$3" ]; then ok "$1" "$3"; else bad "$1" "$2" "$3"; fi
}

expect_file() { # expect_file <path> <label>
  if [ -f "$1" ]; then ok "$2" "written"; else bad "$2" "a file" "missing $1"; fi
}

expect_mode() { # expect_mode <path> <want> <label>
  if [ -e "$1" ]; then expect "$3" "$2" "$(mode_of "$1")"; else bad "$3" "$2" "missing $1"; fi
}

expect_in() { # expect_in <needle> <label>  (looks in the body of the last request)
  if grep -qF -- "$1" "$WORK/body"; then ok "$2" "$1"; else bad "$2" "$1" "$(head -c 200 "$WORK/body")"; fi
}

# call <port> <curl args...>: runs curl, leaves the body in $WORK/body, prints the status code.
call() {
  local port="$1"
  shift
  curl -sS -o "$WORK/body" -w '%{http_code}' -m 10 "$@" > "$WORK/status" || true
  cat "$WORK/status"
}

start() { # start <port> <out dir> [extra receiver args...]
  local port="$1" out="$2"
  shift 2
  python3 receiver.py --port "$port" --out "$out" --token-file "$WORK/token" "$@" > "$WORK/log-$port" 2>&1 &
  PIDS="$PIDS $!"
  local i
  for i in $(seq 1 100); do
    if curl -sf -m 1 "http://127.0.0.1:$port/healthz" > /dev/null 2>&1; then return 0; fi
    sleep 0.1
  done
  echo "receiver on $port did not start; its log:" >&2
  cat "$WORK/log-$port" >&2
  return 1
}

# ── a receiver as it runs by default: private directory and files ────────────

printf '%s\n' "$TOKEN" > "$WORK/token"
chmod 600 "$WORK/token"

PORT="${PORT:-$(free_port)}"
printf 'port %s, temp dir %s\n\n' "$PORT" "$WORK"
start "$PORT" "$WORK/data"

expect "GET /healthz" "200" "$(call "$PORT" "http://127.0.0.1:$PORT/healthz")"
expect_in '"days": 0' "healthz says nothing is stored yet"

expect "POST /pulse, right token" "200" "$(call "$PORT" -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @sample-payload.json "http://127.0.0.1:$PORT/pulse")"
expect_in '"written": 3' "three days written"

expect "POST /pulse again (upsert)" "200" "$(call "$PORT" -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary '{"days":[{"day":"2026-01-17","recovery_pct":41}]}' "http://127.0.0.1:$PORT/pulse")"
expect_in '"written": 1' "one day replaced"

expect "POST /pulse, wrong token" "401" "$(call "$PORT" -X POST -H 'Authorization: Bearer not-the-token' -H 'Content-Type: application/json' --data-binary '{"days":[{"day":"2026-01-17"}]}' "http://127.0.0.1:$PORT/pulse")"
expect "POST /pulse, no token" "401" "$(call "$PORT" -X POST -H 'Content-Type: application/json' --data-binary '{"days":[{"day":"2026-01-17"}]}' "http://127.0.0.1:$PORT/pulse")"
expect "POST /pulse, not JSON" "400" "$(call "$PORT" -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary 'not json at all' "http://127.0.0.1:$PORT/pulse")"
expect "POST /pulse, impossible day" "400" "$(call "$PORT" -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary '{"days":[{"day":"2026-02-30"}]}' "http://127.0.0.1:$PORT/pulse")"
expect "POST /pulse, empty day list" "400" "$(call "$PORT" -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary '{"days":[]}' "http://127.0.0.1:$PORT/pulse")"

python3 -c 'import json; print(json.dumps({"days": [{"day": "2026-01-17", "pad": "x" * 2500000}]}))' > "$WORK/big.json"
expect "POST /pulse, 2.5 MB body" "413" "$(call "$PORT" -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @"$WORK/big.json" "http://127.0.0.1:$PORT/pulse")"

expect "GET /nope" "404" "$(call "$PORT" "http://127.0.0.1:$PORT/nope")"
expect "POST /nope" "404" "$(call "$PORT" -X POST -H "Authorization: Bearer $TOKEN" --data '{}' "http://127.0.0.1:$PORT/nope")"

printf '\nwhat it wrote (health data: 0600 files in a 0700 directory)\n'
ls -l "$WORK/data"
expect_mode "$WORK/data" "700" "output directory mode"
expect_file "$WORK/data/2026-01-17.json" "day file 2026-01-17.json"
expect_mode "$WORK/data/2026-01-17.json" "600" "day file mode"
expect_mode "$WORK/data/latest.json" "600" "latest.json mode"
if python3 -c 'import json, sys; d = json.load(open(sys.argv[1])); sys.exit(0 if d["row"]["recovery_pct"] == 41 else 1)' "$WORK/data/2026-01-17.json"
then ok "day file holds the upserted value" "recovery_pct 41"
else bad "day file holds the upserted value" "recovery_pct 41" "$(head -c 200 "$WORK/data/2026-01-17.json")"; fi

# ── the same receiver with --group-readable, for an agent as another user ───

PORT2="$(free_port)"
start "$PORT2" "$WORK/data-group" --group-readable
expect "POST /pulse (--group-readable)" "200" "$(call "$PORT2" -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @sample-payload.json "http://127.0.0.1:$PORT2/pulse")"
expect_mode "$WORK/data-group" "750" "group-readable directory mode"
expect_mode "$WORK/data-group/2026-01-17.json" "640" "group-readable file mode"

# ── verdict ─────────────────────────────────────────────────────────────────

printf '\n'
if [ "$FAILS" -ne 0 ]; then
  printf '%s of %s checks failed\n' "$FAILS" "$CHECKS" >&2
  exit 1
fi
printf 'all %s checks passed\n' "$CHECKS"