# The packaged server against a real ClickHouse: it migrates the schema, answers `/api/query` as the read-only
# user its migrations create, refuses unauthenticated queries and dashboards, and finds the schema current on restart.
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
    clickhouse server --config-file=$dir/config.yaml > clickhouse.log 2>&1 &
    clickhouse=$!
    server=
    trap 'kill $clickhouse $server 2>/dev/null || true' EXIT
    # Every failing step names itself and shows both logs, as a silent exit would not.
    trap 'echo "failed at line $LINENO" >&2; tail -n 40 clickhouse.log server.log >&2' ERR
    for _ in $(seq 120); do
      curl -sf http://127.0.0.1:18123/ping >/dev/null && break
      sleep 0.5
    done
    curl -sf http://127.0.0.1:18123/ping >/dev/null || { cat clickhouse.log; exit 1; }

    sha() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
    export CLICKHOUSE_URL=http://127.0.0.1:18123
    export CLICKHOUSE_RO_PASSWORD=readonly
    export QUEST_QUERY_TOKEN_SHA256=$(sha query-token)
    export QUEST_INGEST_TOKEN_SHA256="tester:1@host=$(sha ingest-token)"
    export CF_ACCESS_TEAM=team CF_ACCESS_AUD=audience
    export PORT=18080

    start() {
      kixel-quest-server > server.log 2>&1 &
      server=$!
      for _ in $(seq 120); do
        grep -q "^listening on" server.log && return
        kill -0 $server 2>/dev/null || break
        sleep 0.5
      done
      cat server.log
      exit 1
    }
    status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
    expect() {
      local want=$1
      shift
      local got
      got=$(status "$@")
      [ "$got" = "$want" ] || { echo "$* answered $got, not $want" >&2; cat server.log; exit 1; }
    }

    start
    # Push webhooks snapshot quest trees with git, which neither this sandbox's PATH nor a service's has.
    if command -v git; then exit 1; fi
    PATH=$(tr '\0' '\n' < /proc/$server/environ | sed -n 's/^PATH=//p') command -v git
    grep -q "^applied migrations" server.log || { cat server.log; exit 1; }
    who=$(curl -sf -H 'Authorization: Bearer query-token' --data 'SELECT currentUser() AS user' \
      'http://127.0.0.1:18080/api/query?format=json')
    [ "$who" = '{"user":"quest_ro"}' ] || { echo "the query ran as $who" >&2; exit 1; }
    expect 401 --data 'SELECT 1' http://127.0.0.1:18080/api/query
    expect 401 http://127.0.0.1:18080/
    expect 401 http://127.0.0.1:18080/ui/uplot.js
    # No App credentials, so no webhook route.
    expect 404 --data '{}' http://127.0.0.1:18080/webhooks/github

    kill $server
    wait $server || true
    start
    grep -q "^schema is current" server.log || { cat server.log; exit 1; }
    # The backfill's entry point loads and parses its arguments.
    refused=$(kixel-quest-backfill --bogus 2>&1 || true)
    [[ $refused == *"usage: backfill"* ]] || { echo "$refused"; exit 1; }
    touch $out
  ''
