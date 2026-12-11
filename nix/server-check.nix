# The packaged server against a real ClickHouse: it migrates the schema, answers `/api/query` as the read-only
# user its migrations create, answers its health endpoints, refuses unauthenticated queries and Grafana routes, ships
# its Grafana dashboards, and finds the schema current on restart.
{
  runCommand,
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
    user_directories:
      users_xml: { path: users.yaml }
      local_directory: { path: $dir/access/ }
    EOF
    cat > users.yaml <<EOF
    profiles: { default: {} }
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
    # Nothing listens there: Access refuses every request before the proxy would reach it.
    export GRAFANA_URL=http://127.0.0.1:18300
    export CLICKHOUSE_GRAFANA_PASSWORD=grafana
    export PORT=18080

    start() {
      runs=$((runs + 1))
      log=server-$runs.log
      kixel-quest-server > $log 2>&1 &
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

    start
    # Push webhooks snapshot quest trees with git, which neither this sandbox's PATH nor a service's has.
    if command -v git >/dev/null; then fail "git is on the sandbox's PATH, so the server's own PATH goes untested"; fi
    PATH=$(tr '\0' '\n' < /proc/$server/environ | sed -n 's/^PATH=//p') command -v git >/dev/null ||
      fail "the server's PATH lacks git"
    grep -q "^applied migrations" $log || fail "the first start applied no migrations"
    who=$(curl -sf -H 'Authorization: Bearer query-token' --data 'SELECT currentUser() AS user' \
      'http://127.0.0.1:18080/api/query?format=json') || fail "the authenticated query failed"
    [ "$who" = '{"user":"quest_ro"}' ] || fail "the query ran as $who"
    expect 401 --data 'SELECT 1' http://127.0.0.1:18080/api/query
    [ "$(curl -sf http://127.0.0.1:18080/healthz)" = ok ] || fail "/healthz is not ok"
    expect 401 http://127.0.0.1:18080/api/health
    # No expected hosts, App, or cache traffic, so every check passes.
    health=$(curl -sf -H 'Authorization: Bearer query-token' http://127.0.0.1:18080/api/health) ||
      fail "the authenticated health check failed"
    [[ $health == '{"ok":true,'* ]] || fail "the health check answered $health"
    expect 401 http://127.0.0.1:18080/
    expect 401 --data '{}' http://127.0.0.1:18080/api/ds/query
    expect 401 -H 'X-WEBAUTH-USER: admin' http://127.0.0.1:18080/api/dashboards/uid/quest-overview
    grafana=$(curl -sf -u quest_grafana:grafana --data 'SELECT currentUser()' http://127.0.0.1:18123/) ||
      fail "Grafana's ClickHouse user could not sign in"
    [ "$grafana" = quest_grafana ] || fail "Grafana's query ran as $grafana"
    # Every dashboard the generator writes ships beside the server, where the host provisions it from.
    dashboards=${server}/share/kixel-quest/dashboards
    for uid in quest-overview quest-cost quest-quality quest-ops-ci quest-ops-hosts quest-ops-caches quest-pr; do
      grep -q "\"uid\": \"$uid\"" $dashboards/$uid.json || fail "$dashboards/$uid.json is missing or names another UID"
    done
    # No App credentials, so no webhook route.
    expect 404 --data '{}' http://127.0.0.1:18080/webhooks/github

    kill $server
    wait $server || true
    start
    grep -q "^schema is current" $log || fail "the restart found the schema out of date"
    # The backfill's entry point loads and parses its arguments.
    refused=$(kixel-quest-backfill --bogus 2>&1 || true)
    [[ $refused == *"usage: backfill"* ]] || fail "the backfill accepted --bogus: $refused"
    # As does the breakage override's, so every entry point's imports resolve in the package.
    override=$(kixel-quest-breakage-override 2>&1 || true)
    [[ $override == *"Usage: kixel-quest-breakage-override"* ]] || fail "the breakage override did not load: $override"
    touch $out
  ''
