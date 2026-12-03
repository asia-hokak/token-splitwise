#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
export COMPOSE_FILE=${COMPOSE_FILE:-$root/deploy/compose.yaml}
export COMPOSE_ENV_FILES=${COMPOSE_ENV_FILES:-$root/.env}

die() { echo "backup.sh: $*" >&2; exit 1; }
usage() { die "usage: backup.sh backup <dir> | backup.sh restore <file.dump>"; }

partial=
trap '[ -z "$partial" ] || rm -f "$partial"' EXIT
trap 'exit 130' INT TERM

backup() {
  local dir=$1 name
  umask 077
  mkdir -p "$dir"
  name="$dir/token-splitwise-$(date -u +%Y%m%dT%H%M%SZ).dump"
  partial=$(mktemp "$dir/.token-splitwise-XXXXXX")
  docker compose exec -T db \
    sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' >"$partial"
  docker compose exec -T db pg_restore --list <"$partial" >/dev/null ||
    die "pg_dump produced an invalid archive; nothing was kept"
  mv "$partial" "$name"
  partial=
  echo "$name"
}

restore() {
  local file=$1 server
  [ -f "$file" ] || die "no such file: $file"
  server=$(docker compose ps -q server)
  [ -z "$server" ] ||
    die "the server is running; stop it first (docker compose ... stop server)"
  docker compose up -d --wait db
  docker compose exec -T db sh -c \
    'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner --single-transaction' \
    <"$file"
  echo "Restored $file. Start the server with the same TS_CREDENTIAL_ENCRYPTION_KEY as the backup:"
  echo "  docker compose -f deploy/compose.yaml --env-file .env up -d --wait"
}

[ $# = 2 ] || usage
case $1 in
  backup) backup "$2" ;;
  restore) restore "$2" ;;
  *) usage ;;
esac
