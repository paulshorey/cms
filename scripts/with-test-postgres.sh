#!/usr/bin/env bash
# Run the requested test command against a local server. CI provides its own.
set -euo pipefail

if [[ -n "${CMS_TEST_ADMIN_URL:-}" ]]; then
  exec "$@"
fi
if [[ "${CMS_TEST_ISOLATED:-}" != 1 ]] && pg_isready -q -h 127.0.0.1 -p 5432 -d postgres -t 1; then
  exec "$@"
fi

for tool in initdb pg_ctl pg_dump pg_restore; do
  if ! command -v "$tool" >/dev/null; then
    printf 'Missing %s. Add PostgreSQL 18 tools to PATH or use pnpm quick for database-free checks.\n' "$tool" >&2
    exit 1
  fi
done

# No running server required. Only this invocation owns the private cluster.
umask 077
root=$(mktemp -d "${TMPDIR:-/tmp}/cms-pg.XXXXXXXX")
cleanup() {
  if [[ -f "$root/data/postmaster.pid" ]]; then
    pg_ctl -D "$root/data" -m fast -w stop || return 1
  fi
  rm -rf -- "$root"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

port=$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')
PGPASSWORD=$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')
export PGPASSWORD PGUSER=cms_test
export CMS_TEST_ADMIN_URL="postgresql://cms_test@127.0.0.1:$port/postgres"
printf '%s\n' "$PGPASSWORD" > "$root/password"
initdb -D "$root/data" -U "$PGUSER" -A scram-sha-256 --pwfile="$root/password" --encoding=UTF8 --no-locale --no-sync >/dev/null
rm "$root/password"
printf "listen_addresses = '127.0.0.1'\nport = %s\nunix_socket_directories = ''\n" "$port" >> "$root/data/postgresql.conf"
pg_ctl -D "$root/data" -l "$root/server.log" -w start
"$@"
