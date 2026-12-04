#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

export project=ts-test-release-$$ pg=ts-test-release-pg-$$ tls_project=ts-test-release-tls-$$
image=token-splitwise-test:release-$$
logs=$(mktemp -d) && secrets=$(mktemp -d) || exit 1
export logs secrets
failed=0
running=

compose() {
  docker compose -p "$project" --env-file "$secrets/env" \
    -f deploy/compose.yaml -f "$secrets/override.yaml" "$@"
}

stop_containers() {
  docker rm -f -v "$pg" >/dev/null 2>&1
  compose down --volumes >/dev/null 2>&1
}

cleanup() {
  [ -n "$running" ] && kill "$running" 2>/dev/null && wait "$running"
  stop_containers
  tls_down >/dev/null 2>&1
  docker image rm "$image" >/dev/null 2>&1
  rm -rf "$secrets"
  if [ "$failed" = 0 ]; then rm -rf "$logs"; else echo "logs kept in $logs"; fi
}
trap cleanup EXIT
trap 'failed=1; exit 130' INT TERM

# Run in the background so a trapped Ctrl-C interrupts `wait` instead of waiting for the gate.
gate() {
  local name=$1 secs=$2 status
  shift 2
  timeout "$secs" bash -c '"$@"' "$name" "$@" >"$logs/$name.log" 2>&1 &
  running=$!
  wait "$running"
  status=$?
  running=
  [ "$status" = 124 ] && echo "timed out after ${secs}s" >>"$logs/$name.log"
  if [ "$status" = 0 ]; then echo "PASS $name"; return 0; fi
  echo "FAIL $name: $logs/$name.log"
  failed=1
  return 1
}

skip() { for name; do echo "SKIP $name"; done; }

prints_nothing() {
  local out
  out=$("$@") || return
  printf '%s' "$out"
  [ -z "$out" ]
}

go_test_race() {
  local pw addr
  pw=$(openssl rand -hex 16) &&
    POSTGRES_PASSWORD=$pw docker run -d --name "$pg" --tmpfs /var/lib/postgresql \
      -e POSTGRES_PASSWORD -p 127.0.0.1::5432 postgres:18-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71 || return
  for _ in $(seq 30); do
    docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres && break
    sleep 1
  done
  addr=$(docker port "$pg" 5432/tcp) || return
  TS_TEST_DATABASE_URL="postgres://postgres:$pw@$addr/postgres?sslmode=disable" \
    go -C src/server test -p 4 -race -v ./... || return
  ! grep -q -- '--- SKIP' "$logs/go-test-race.log"
}

compose_smoke() {
  compose up -d --no-build --wait --wait-timeout 120 || return
  curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "http://$(compose port server 8080)/healthz"
}

# Prints the body of $1 once its status is $2 and its Content-Type matches the regex $3.
fetch() {
  local out meta
  out=$(curl -sS -w '\n%{http_code} %{content_type}' "$1") || return
  meta=${out##*$'\n'}
  [[ $meta =~ ^$2\ ($3)(;|$) ]] || { echo "$1: got $meta, want $2 $3" >&2; return 1; }
  printf '%s\n' "${out%$'\n'*}"
}

dashboard() {
  local base index asset type n=0
  base=http://$(compose port server 8080) || return
  index=$(fetch "$base/" 200 text/html) && grep -q '<div id="root">' <<<"$index" || return
  [ "$(fetch "$base/borrow" 200 text/html)" = "$index" ] ||
    { echo "/borrow is not index.html" >&2; return 1; }
  while read -r asset; do
    case $asset in
      *.js) type='(application|text)/javascript' ;;
      *.css) type=text/css ;;
      *) type='[^;]+' ;;
    esac
    fetch "$base$asset" 200 "$type" >/dev/null || return
    n=$((n + 1))
  done < <(grep -o '/assets/[^"]*' <<<"$index" | sort -u)
  [ "$n" -gt 0 ] || { echo "index.html references no /assets/ files" >&2; return 1; }
  fetch "$base/api/does-not-exist" 404 application/json |
    jq -e '.error | (.code | type == "string") and (.message | type == "string")'
}

backup_sh() {
  COMPOSE_PROJECT_NAME=$project COMPOSE_FILE=deploy/compose.yaml:$secrets/override.yaml \
    COMPOSE_ENV_FILES=$secrets/env deploy/backup.sh "$@"
}

# The marker user must survive a dump, a volume wipe and a restore.
backup_restore() {
  local pw dump creds
  pw=$(openssl rand -hex 16) || return
  creds="\"handle\":\"restore_$$\",\"password\":\"$pw\""
  compose_smoke || return
  curl -fsS -H 'Content-Type: application/json' -d "{$creds,\"display_name\":\"restore\"}" \
    "http://$(compose port server 8080)/api/auth/register" || return
  dump=$(backup_sh backup "$secrets") || return
  compose down --volumes || return
  backup_sh restore "$dump" || return
  compose_smoke || return
  curl -fsS -H 'Content-Type: application/json' -d "{$creds}" \
    "http://$(compose port server 8080)/api/auth/login"
}

# Runs the jq check $1 on the resolved config, with and without the TLS overlay.
both_configs() {
  compose config --format json | jq -e "$1" &&
    TS_TLS_CERT_FILE=/run/tls/cert.pem TS_TLS_KEY_FILE=/run/tls/key.pem TS_TLS_DIR=$secrets \
      compose -f deploy/compose.tls.yaml config --format json | jq -e "$1"
}

# Postgres must stay unreachable from the host.
db_private() {
  both_configs '. as $c | (.services.db.ports // []) == []
    and all($c.services.db.networks | keys[]; $c.networks[.].internal == true)'
}

compose_services() { both_configs '.services | keys == ["db", "server"]'; }

# Pinned by digest, a build or pull fetches only what this checkout names, including CI's
# actionlint and gitleaks and the postgres that compose, go_test_race, CI, the e2e script and
# install.md run, which must be one tag and digest so tests run against the production postgres.
pinned_images() {
  local refs from setup go bun pm
  ! grep -iE '^(# *syntax=|FROM )' deploy/Dockerfile | grep -v '@sha256:' &&
    both_configs '[.services[] | select(.build == null) | .image] | all(contains("@sha256:"))' ||
    return
  # A tag starts with a digit or v, which skips postgres:// URLs and the ci.yml `postgres:` key.
  refs=$(grep -nE '(postgres|actionlint|gitleaks):v?[0-9]' deploy/release-check.sh \
    deploy/compose.yaml .github/workflows/ci.yml tests/scripts/e2e-env.sh docs/install.md) ||
    return
  ! grep -v '@sha256:' <<<"$refs" >&2 || return
  [ "$(grep -oE 'postgres:[^@[:space:]]+@sha256:[0-9a-f]+' <<<"$refs" | sort -u | wc -l)" = 1 ] ||
    { grep 'postgres:[0-9]' <<<"$refs" >&2; return 1; }
  # CI's setup-go must build with the golang tag's exact x.y.z, so it tests the stdlib that ships.
  from=$(grep -Hn '^FROM golang:' deploy/Dockerfile)
  setup=$(grep -HnE 'go-version(-file)?:' .github/workflows/ci.yml)
  go=$(grep -oE 'golang:[0-9]+\.[0-9]+\.[0-9]+@' <<<"$from") && go=${go:7:-1} && [ -n "$setup" ] &&
    ! grep -qvE "go-version: *[\"']?${go//./\\.}[\"']? *\$" <<<"$setup" ||
    { printf '%s\n' "$from" "$setup" >&2; return 1; }
  # CI and packageManager must run the bun tag's exact x.y.z, which builds the shipped dashboard.
  from=$(grep -Hn '^FROM oven/bun:' deploy/Dockerfile)
  setup=$(grep -HnE 'bun-version(-file)?:' .github/workflows/ci.yml)
  pm=$(grep -Hn '"packageManager":' package.json)
  bun=$(grep -oE 'oven/bun:[0-9]+\.[0-9]+\.[0-9]+@' <<<"$from") && bun=${bun:9:-1} &&
    [ -n "$setup" ] && ! grep -qvE "bun-version: *[\"']?${bun//./\\.}[\"']? *\$" <<<"$setup" &&
    grep -qE "\"packageManager\": *\"bun@${bun//./\\.}\"" <<<"$pm" ||
    { printf '%s\n' "$from" "$setup" "$pm" >&2; return 1; }
}

# The same stack plus compose.tls.yaml, as its own project with its own volume.
tls_compose() {
  project=$tls_project TS_TLS_DIR=$secrets/tls TS_TLS_CERT_FILE=/run/tls/cert.pem \
    TS_TLS_KEY_FILE=/run/tls/key.pem compose -f deploy/compose.tls.yaml "$@"
}

# down --volumes deletes a database: refuse any project this script did not name.
tls_down() {
  case $tls_project in
    ts-test-release-tls-*) tls_compose down --volumes ;;
    *) echo "refusing to remove $tls_project" >&2; return 1 ;;
  esac
}

tls() {
  local dir=$secrets/tls port out
  mkdir -m 700 "$dir" &&
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 \
      -subj /CN=localhost -addext subjectAltName=DNS:localhost,IP:127.0.0.1 \
      -keyout "$dir/key.pem" -out "$dir/cert.pem" || return
  # The server runs as uid 65532 and must read the key; $secrets (mode 700) still hides it.
  chmod 755 "$dir" && chmod 644 "$dir/key.pem" || return
  tls_compose up -d --no-build --wait --wait-timeout 120 || return
  port=$(tls_compose port server 8080) || return
  out=$(curl -fsS -D - --cacert "$dir/cert.pem" "https://localhost:${port##*:}/healthz") || return
  printf '%s\n' "$out"
  grep -qi '^strict-transport-security:' <<<"$out" && [ "${out##*$'\n'}" = '{"status":"ok"}' ]
}

export -f compose prints_nothing go_test_race compose_smoke fetch dashboard backup_sh \
  backup_restore both_configs db_private compose_services pinned_images tls_compose tls_down tls

db_password=$(openssl rand -hex 16) && key=$(openssl rand -base64 32) || exit 1
(
  umask 077
  cat >"$secrets/env" <<EOF
POSTGRES_USER=release
POSTGRES_DB=release
POSTGRES_PASSWORD=$db_password
TS_DATABASE_URL=postgres://release:$db_password@db:5432/release?sslmode=disable
TS_CREDENTIAL_ENCRYPTION_KEY=$key
TS_PUBLIC_URL=http://127.0.0.1
TS_PUBLISH_ADDR=127.0.0.1:0
EOF
  printf 'services:\n  server:\n    image: %s\n' "$image" >"$secrets/override.yaml"
)

gate clean-checkout 60 prints_nothing git status --porcelain

if gate bun-install 600 bun install --frozen-lockfile; then
  gate bun-lint 600 bun run lint
  gate bun-typecheck 600 bun run typecheck
  gate bun-test 600 bun run test
  gate bun-build 600 bun run build
  gate bun-format-check 600 bun run format:check
  gate sdk-check-generated 600 bun run --cwd src/sdk check:generated
  gate black-box 1500 env GATE_RUN_TIMEOUT=600 tests/scripts/gate.sh "$PWD"
else
  skip bun-lint bun-typecheck bun-test bun-build bun-format-check sdk-check-generated black-box
fi

gate go-fmt 600 prints_nothing gofmt -l src/server
gate go-vet 600 go -C src/server vet ./...
gate go-build 600 go -C src/server build -o /dev/null ./...
gate go-test-race 900 go_test_race
stop_containers

gate db-private 60 db_private
gate compose-services 60 compose_services
gate pinned-images 60 pinned_images

if gate image 1200 docker build -f deploy/Dockerfile -t "$image" .; then
  gate compose 300 compose_smoke
  gate dashboard 60 dashboard
  gate backup-restore 600 backup_restore
  stop_containers
  # After stop_containers, so this script never runs two Postgres containers at once.
  gate tls 300 tls
  tls_down >/dev/null 2>&1
else
  skip compose dashboard backup-restore tls
fi

exit "$failed"
