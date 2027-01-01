# The packaged server against a real ClickHouse: it migrates the schema, answers `/api/query` as the read-only
# user its migrations create, answers its health endpoints, refuses unauthenticated queries and dashboard requests, ships
# the dashboard, and finds the schema current on restart.
{
  lib,
  runCommand,
  git,
  clickhouse,
  curl,
  tzdata,
  server,
}:
runCommand "kixel-quest-server-check"
  {
    nativeBuildInputs = [
      clickhouse
      curl
      server
    ];
    TZDIR = "${tzdata}/share/zoneinfo";
  }
  ''
    dir=$PWD
    mkdir -p data tmp files access
    cat > config.yaml <<EOF
    logger: { level: warning, console: true }
    path: $dir/data/
    tmp_path: $dir/tmp/
    user_files_path: $dir/files/
    listen_host: 127.0.0.1
    http_port: 18123
    mark_cache_size: 67108864
    # Measured 2026-12-28: the parallel=6 package suite peaked at 2,540 MiB RSS per server and volume.test.ts at
    # 2,750 MiB RSS in isolation. Three concurrent servers peaked at 5,180 MiB RSS total, and a 4 GiB cap failed
    # during volume migration because ClickHouse tracked more memory than RSS, so eight GiB bounds that overhead.
    max_server_memory_usage: 8589934592
    background_schedule_pool_size: 4
    background_fetches_pool_size: 1
    background_move_pool_size: 1
    user_directories:
      users_xml: { path: users.yaml }
      local_directory: { path: $dir/access/ }
    EOF
    cat > users.yaml <<EOF
    profiles:
      default:
        fsync_metadata: 0
        async_insert: 0
        max_threads: 1
    users:
      default: { password: "", networks: { ip: "127.0.0.1" }, profile: default, quota: default, access_management: 1 }
    quotas: { default: {} }
    EOF
    # Inherited by functions and subshells, so no failing command exits without naming itself.
    set -E
    # Each start of the server writes its own log, so a restart keeps the first run's output.
    runs=0
    fail() {
      trap - ERR
      for log in clickhouse.log $(seq -f server-%g.log 1 $runs); do
        if [ ! -e $log ]; then
          echo "== $log is missing" >&2
        elif [ ! -s $log ]; then
          echo "== $log is empty" >&2
        else
          echo "== $log (last 60 lines)" >&2
          tail -n 60 $log >&2
        fi
      done
      # Last, so the reason stays within the log tail a failed `nix flake check` shows.
      echo "server check failed: $*" >&2
      exit 1
    }
    trap 'fail "line $LINENO exited $?"' ERR
    clickhouse server --config-file=$dir/config.yaml > clickhouse.log 2>&1 &
    clickhouse=$!
    server=
    trap 'kill $clickhouse $server 2>/dev/null || true' EXIT
    # Waits until `$1` succeeds, failing once process `$2` exits. A loaded host stretches ClickHouse's start and a
    # fresh schema's migrations far past an idle one's, so only a hang, not a slow start, hits the bound.
    await() {
      local deadline=$((SECONDS + 600))
      until eval "$1"; do
        kill -0 $2 2>/dev/null || fail "$3 exited before \`$1\` held"
        ((SECONDS < deadline)) || fail "$3 hung for 600 s before \`$1\` held"
        sleep 0.5
      done
    }
    await "curl -sf http://127.0.0.1:18123/ping >/dev/null" $clickhouse ClickHouse

    sha() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
    export CLICKHOUSE_URL=http://127.0.0.1:18123
    export CLICKHOUSE_RO_PASSWORD=readonly
    export QUEST_QUERY_TOKEN_SHA256=$(sha query-token)
    export QUEST_INGEST_TOKEN_SHA256="tester:1@host=$(sha ingest-token)"
    export CF_ACCESS_TEAM=team CF_ACCESS_AUD=audience
    export PORT=18080

    # Starts the server on PATH `$1`.
    start() {
      runs=$((runs + 1))
      log=server-$runs.log
      env PATH="$1" ${server}/bin/kixel-quest-server > $log 2>&1 &
      server=$!
      await "grep -qs '^listening on' $log" $server "the server (start $runs)"
    }
    expect() {
      local want=$1
      shift
      local got
      got=$(curl -s -o /dev/null -w '%{http_code}' "$@") || fail "curl $* exited $? after status $got"
      [ "$got" = "$want" ] || fail "$* answered $got, not $want"
    }

    server_path() { tr '\0' '\n' < /proc/$server/environ | sed -n 's/^PATH=//p'; }
    start "$PATH"
    # Push webhooks snapshot quest trees with git, which neither this sandbox's PATH nor a service's has.
    if command -v git >/dev/null; then fail "git is on the sandbox's PATH, so the server's own PATH goes untested"; fi
    PATH=$(server_path) command -v git >/dev/null ||
      fail "the server's PATH lacks git"
    grep -q "^applied migrations" $log || fail "the first start applied no migrations"
    who=$(curl -sf -H 'Authorization: Bearer query-token' --data 'SELECT currentUser() AS user' \
      'http://127.0.0.1:18080/api/query?format=json') || fail "the authenticated query failed"
    [ "$who" = '{"user":"quest_ro"}' ] || fail "the query ran as $who"
    expect 401 --data 'SELECT 1' http://127.0.0.1:18080/api/query
    [ "$(curl -sf http://127.0.0.1:18080/healthz)" = ok ] || fail "/healthz is not ok"
    expect 401 http://127.0.0.1:18080/api/health
    expect 401 http://127.0.0.1:18080/api/runaways
    # No expected hosts, App, or cache traffic, so every check passes.
    health=$(curl -sf -H 'Authorization: Bearer query-token' http://127.0.0.1:18080/api/health) ||
      fail "the authenticated health check failed"
    [[ $health == '{"ok":true,'* ]] || fail "the health check answered $health"
    runaways=$(curl -sf -H 'Authorization: Bearer query-token' http://127.0.0.1:18080/api/runaways) ||
      fail "the authenticated runaway sessions read failed"
    [ "$runaways" = '{"count":0,"sessions":[]}' ] || fail "the runaway sessions read answered $runaways"
    # The price catalog is read from the package's assets.
    expect 401 http://127.0.0.1:18080/ingest/prices
    expect 200 -H 'Authorization: Bearer ingest-token' http://127.0.0.1:18080/ingest/prices
    expect 401 http://127.0.0.1:18080/
    expect 401 http://127.0.0.1:18080/dashboard.js
    expect 401 http://127.0.0.1:18080/dashboard/attention
    test -s ${server}/share/kixel-quest/packages/server/dashboards/ui/index.html || fail "missing dashboard"
    # No App credentials, so no webhook route.
    expect 404 --data '{}' http://127.0.0.1:18080/webhooks/github

    kill $server
    wait $server || fail "SIGTERM did not stop the server cleanly: exit $?"
    start ""
    # An empty entry would search the working directory.
    [ "$(server_path)" = ${lib.getBin git}/bin ] || fail "an empty PATH became '$(server_path)'"
    grep -q "^schema is current" $log || fail "the restart found the schema out of date"
    refused=$(kixel-quest-sync-tree --bogus 2>&1 || true)
    [[ $refused == *"Usage: kixel-quest-sync-tree"* ]] || fail "sync-tree accepted --bogus: $refused"
    # As does the breakage override's, so every entry point's imports resolve in the package.
    override=$(kixel-quest-breakage-override 2>&1 || true)
    [[ $override == *"Usage: kixel-quest-breakage-override"* ]] || fail "the breakage override did not load: $override"
    touch $out
  ''
