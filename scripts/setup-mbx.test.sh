#!/usr/bin/env bash
# Offline regressions for .github/actions/setup-mbx/configure.sh in both auth modes, with curl mocked.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
configure="$script_dir/../.github/actions/setup-mbx/configure.sh"
work=$(mktemp -d "${TMPDIR:-/tmp}/quest-setup-mbx-test.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"
export PATH="$work/bin:$PATH"
export SETUP_MBX_TEST_LOG="$work/curl.log"

# Answers GitHub's token endpoint and kixel.quest's credentials endpoint from SETUP_MBX_TEST_CREDS.
cat >"$work/bin/curl" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$SETUP_MBX_TEST_LOG"
for arg in "$@"; do
  case "$arg" in
    https://token.example/*audience=kixel.quest) echo '{"value":"a.b.c"}'; exit 0 ;;
    https://kixel.quest/mbx/credentials)
      [[ " $* " == *" Authorization: Bearer a.b.c "* ]] || exit 22
      printf '%s\n' "$SETUP_MBX_TEST_CREDS"
      [[ -z ${SETUP_MBX_TEST_STATUS:-} ]] || exit 22
      exit 0 ;;
  esac
done
exit 7
MOCK
chmod +x "$work/bin/curl"

# Runs configure.sh with defaults overridden by the arguments, leaving its env, output, and stdio in $work.
run() {
    : >"$work/env"
    : >"$work/output"
    env -i PATH="$PATH" SETUP_MBX_TEST_LOG="$SETUP_MBX_TEST_LOG" GITHUB_ENV="$work/env" GITHUB_OUTPUT="$work/output" \
        AUTH= REMOTE= ENDPOINT= REGION= KEY_ID= SECRET= WRITE=false VERSION=2.0.0 RUNNER_ENVIRONMENT=github-hosted \
        "$@" bash "$configure" >"$work/stdout" 2>"$work/stderr"
}

passes() {
    run "$@" || {
        echo "configure.sh failed:" >&2
        cat "$work/stderr" >&2
        exit 1
    }
}

fails() {
    local want=$1
    shift
    if run "$@"; then
        echo "expected failure ($want) for: $*" >&2
        exit 1
    fi
    grep -qF -- "$want" "$work/stderr" || {
        echo "missing '$want' in:" >&2
        cat "$work/stderr" >&2
        exit 1
    }
}

has() {
    grep -qxF -- "$2" "$work/$1" || {
        echo "missing '$2' in $1:" >&2
        cat "$work/$1" >&2
        exit 1
    }
}

lacks() {
    if grep -q -- "$2" "$work/$1"; then
        echo "unexpected '$2' in $1" >&2
        exit 1
    fi
}

static=(AUTH=static REMOTE=s3://mbx-moq-dev ENDPOINT=https://s3.us-east-005.backblazeb2.com REGION=us-east-005
    KEY_ID=id SECRET=secret)

# Static keys read by default.
passes "${static[@]}"
has env AWS_ACCESS_KEY_ID=id
has env AWS_SECRET_ACCESS_KEY=secret
has env MBX_REMOTE_S3_ENDPOINT=https://s3.us-east-005.backblazeb2.com
has env MBX_REMOTE_S3_REGION=us-east-005
has env MBX_REMOTE_S3_CONDITIONAL_WRITES=off
has env MBX_GC_MAX_SIZE=20GiB
has env MBX_SHARED_INCREMENTAL=false
has env MBX_REMOTE_MODE=read-only
lacks env MBX_REMOTE_TRUST_WRITES
has output remote=s3://mbx-moq-dev
has output version=2.0.0
[[ ! -e $SETUP_MBX_TEST_LOG ]] || {
    echo "static auth called curl" >&2
    exit 1
}

# A static writer trusts its own writes, and a non-B2 endpoint keeps conditional writes; the version passes through.
passes "${static[@]}" WRITE=true ENDPOINT=https://s3.example.com VERSION=2.1.0
has env MBX_REMOTE_MODE=read-write
has env MBX_REMOTE_TRUST_WRITES=true
lacks env CONDITIONAL_WRITES
has output version=2.1.0

fails "needs mbx-remote" "${static[@]}" REMOTE=
fails "needs both mbx-access-key-id and mbx-secret-access-key" "${static[@]}" SECRET=
fails "mbx-write must be true or false" "${static[@]}" WRITE=yes
fails "for GitHub-hosted runners" "${static[@]}" RUNNER_ENVIRONMENT=self-hosted
fails "auth must be oidc or static" "${static[@]}" AUTH=
fails "needs an mbx-version" "${static[@]}" VERSION=

oidc=(AUTH=oidc ACTIONS_ID_TOKEN_REQUEST_URL='https://token.example/?x=1' ACTIONS_ID_TOKEN_REQUEST_TOKEN=request)
creds() {
    printf '{"bucket":"mbx-public","endpoint":"https://s3.us-west-004.backblazeb2.com","region":"us-west-004","mode":"%s","accessKeyId":"minted-id","secretAccessKey":"minted-secret","expires":"2026-12-07T06:00:00Z"}' "$1"
}

# OIDC trades the job's token for a minted key, masking both before writing anything.
passes "${oidc[@]}" SETUP_MBX_TEST_CREDS="$(creds read-only)"
has stdout "::add-mask::a.b.c"
has stdout "::add-mask::minted-secret"
has env AWS_ACCESS_KEY_ID=minted-id
has env AWS_SECRET_ACCESS_KEY=minted-secret
has env MBX_REMOTE_S3_ENDPOINT=https://s3.us-west-004.backblazeb2.com
has env MBX_REMOTE_S3_REGION=us-west-004
has env MBX_REMOTE_S3_CONDITIONAL_WRITES=off
has env MBX_REMOTE_MODE=read-only
lacks env MBX_REMOTE_TRUST_WRITES
has output remote=s3://mbx-public
grep -qF -- "-X POST" "$SETUP_MBX_TEST_LOG" || {
    echo "credentials were not POSTed" >&2
    exit 1
}

# Windows' jq.exe ends each line in CRLF, which must not reach the token, the mode, or GITHUB_ENV.
mkdir -p "$work/crlf"
printf '#!/usr/bin/env bash\nset -o pipefail\n"%s" "$@" | sed "s/\\$/\\r/"\n' "$(command -v jq)" >"$work/crlf/jq"
chmod +x "$work/crlf/jq"
passes "${oidc[@]}" SETUP_MBX_TEST_CREDS="$(creds read-write)" PATH="$work/crlf:$PATH"
has env AWS_SECRET_ACCESS_KEY=minted-secret
has env MBX_REMOTE_MODE=read-write
if grep -q $'\r' "$work/env" "$work/output"; then
    echo "a carriage return reached GITHUB_ENV or GITHUB_OUTPUT" >&2
    exit 1
fi

# Kixel Quest, not the job, decides it writes.
passes "${oidc[@]}" SETUP_MBX_TEST_CREDS="$(creds read-write)"
has env MBX_REMOTE_MODE=read-write
has env MBX_REMOTE_TRUST_WRITES=true

fails "needs the job to grant id-token: write" AUTH=oidc
fails "takes no mbx-remote" "${oidc[@]}" REMOTE=s3://mbx-moq-dev
fails "takes no mbx-remote" "${oidc[@]}" WRITE=true
fails "refused the job: {\"error\":\"Only public" "${oidc[@]}" SETUP_MBX_TEST_STATUS=403 \
    SETUP_MBX_TEST_CREDS='{"error":"Only public repositories read the shared mbx cache."}'
fails "unknown mode 'admin'" "${oidc[@]}" SETUP_MBX_TEST_CREDS="$(creds admin)"
fails "answered no secretAccessKey" "${oidc[@]}" SETUP_MBX_TEST_CREDS='{}'
fails "GitHub minted no OIDC token" "${oidc[@]}" ACTIONS_ID_TOKEN_REQUEST_URL=https://other.example/
[[ ! -s $work/env ]] || {
    echo "a refused job still wrote GITHUB_ENV" >&2
    exit 1
}

echo "setup-mbx tests passed"
