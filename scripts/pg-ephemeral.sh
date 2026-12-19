#!/usr/bin/env bash
# Throwaway Postgres cluster for the tests, without docker.
#
#   scripts/pg-ephemeral.sh start   # initdb + start, prints the connection URL
#   scripts/pg-ephemeral.sh url     # prints the connection URL
#   scripts/pg-ephemeral.sh stop    # stops the server and deletes the cluster
#
#   TEST_DATABASE_URL=$(scripts/pg-ephemeral.sh url) npm test
#
# The cluster lives in a temporary directory, trusts local connections, and
# listens only on a unix socket inside that directory (no TCP). Binaries come
# from PG_BIN, else from `pg_config --bindir`, else from the newest
# /usr/lib/postgresql/<version>/bin that has initdb. The state file that points
# to the cluster is kept in .pg-ephemeral/ (git-ignored).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE="$ROOT/.pg-ephemeral"
PORT="${PG_EPHEMERAL_PORT:-54329}"

find_bin() {
  if [[ -n "${PG_BIN:-}" ]]; then
    echo "$PG_BIN"
    return
  fi
  if command -v pg_config >/dev/null 2>&1; then
    local dir
    dir="$(pg_config --bindir)"
    if [[ -x "$dir/initdb" ]]; then
      echo "$dir"
      return
    fi
  fi
  local candidate
  candidate="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | while read -r d; do [[ -x "$d/initdb" ]] && echo "$d"; done | tail -n 1)"
  if [[ -z "$candidate" ]]; then
    echo "no initdb found; set PG_BIN to the Postgres bin directory" >&2
    exit 1
  fi
  echo "$candidate"
}

cluster_dir() {
  [[ -f "$STATE/dir" ]] && cat "$STATE/dir"
}

url() {
  local dir
  dir="$(cluster_dir)" || { echo "no cluster running; run: $0 start" >&2; exit 1; }
  echo "postgres://postgres@localhost:$PORT/postgres?host=$dir/socket"
}

start() {
  if [[ -n "$(cluster_dir || true)" ]]; then
    echo "cluster already started at $(cluster_dir)" >&2
    url
    return
  fi
  local bin dir
  bin="$(find_bin)"
  dir="$(mktemp -d -t pg-ephemeral-XXXXXX)"
  mkdir -p "$dir/socket" "$STATE"
  "$bin/initdb" --pgdata="$dir/data" --auth=trust --username=postgres --encoding=UTF8 --locale=C >"$dir/initdb.log"
  "$bin/pg_ctl" --pgdata="$dir/data" --log="$dir/server.log" --wait \
    --options="-c listen_addresses='' -c unix_socket_directories='$dir/socket' -c port=$PORT -c fsync=off -c synchronous_commit=off -c full_page_writes=off" \
    start >/dev/null
  echo "$dir" >"$STATE/dir"
  echo "$bin" >"$STATE/bin"
  url
}

stop() {
  local dir bin
  dir="$(cluster_dir || true)"
  if [[ -z "$dir" ]]; then
    echo "no cluster running" >&2
    return
  fi
  bin="$(cat "$STATE/bin")"
  "$bin/pg_ctl" --pgdata="$dir/data" --mode=fast --wait stop >/dev/null || true
  rm -rf "$dir" "$STATE"
  echo "stopped and removed $dir"
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  url) url ;;
  *) echo "usage: $0 start|stop|url" >&2; exit 2 ;;
esac
