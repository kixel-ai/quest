#!/usr/bin/env bash
# setup-mbx's configuration step: checks the inputs, resolves the cache's credentials by AUTH, and exports mbx's
# environment to GITHUB_ENV and the remote to GITHUB_OUTPUT. A run file, not inline YAML, so
# scripts/setup-mbx.test.ts can exercise both modes offline.
set -euo pipefail

# packages/cache/src/mbx.ts mints a key scoped to the shared public bucket for a job its OIDC token names.
url=https://kixel.quest/mbx/credentials

# Windows runners' native jq.exe ends lines in CRLF, and $(...) strips only the LF; jq 1.6 has no --binary to stop it.
field() {
    jq -er "$1" <<<"$creds" | tr -d '\r'
}

fail() {
    echo "::error::$*" >&2
    exit 1
}

# A self-hosted runner keeps its own cache and its own credentials.
if [ "${RUNNER_ENVIRONMENT:-}" = self-hosted ]; then
    fail "setup-mbx is for GitHub-hosted runners; a self-hosted runner keeps its own cache"
fi
case "$WRITE" in "" | true | false) ;; *) fail "mbx-write must be true or false, not '$WRITE'" ;; esac

session_token=
case "$AUTH" in
    oidc)
        if [ -n "$REMOTE$ENDPOINT$REGION$KEY_ID$SECRET" ]; then
            fail "auth: oidc takes no mbx-remote, mbx-endpoint, mbx-region, or keys"
        fi
        [ "$WRITE" != true ] || fail "auth: oidc refuses mbx-write: true; Kixel Quest decides who can write"
        if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || [ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]; then
            fail "auth: oidc needs the job to grant id-token: write"
        fi
        token=$(curl -sS --fail-with-body --retry 2 \
            -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
            "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=kixel.quest" | jq -er .value | tr -d '\r') ||
            fail "GitHub minted no OIDC token for kixel.quest"
        echo "::add-mask::$token"
        post=(-X POST)
        if [ "$WRITE" = false ]; then
            post+=(-H 'Content-Type: application/json' --data '{"mode":"read-only"}')
        fi
        creds=$(curl -sS --fail-with-body "${post[@]}" \
            -H "Authorization: Bearer $token" "$url") ||
            fail "$url refused the job: $creds"
        # Masked before anything else can print it.
        session_token=$(field '.sessionToken // ""') || fail "$url answered an invalid sessionToken"
        if [ -n "$session_token" ]; then echo "::add-mask::$session_token"; fi
        SECRET=$(field .secretAccessKey) || fail "$url answered no secretAccessKey"
        echo "::add-mask::$SECRET"
        KEY_ID=$(field .accessKeyId) || fail "$url answered no accessKeyId"
        REMOTE=s3://$(field .bucket) || fail "$url answered no bucket"
        ENDPOINT=$(field .endpoint) || fail "$url answered no endpoint"
        REGION=$(field .region) || fail "$url answered no region"
        mode=$(field .mode) || fail "$url answered no mode"
        case "$mode" in
            read-write)
                [ "$WRITE" != false ] || fail "$url returned a write key when a read-only key was requested"
                WRITE=true
                ;;
            read-only) WRITE=false ;;
            *) fail "$url answered an unknown mode '$mode'" ;;
        esac
        ;;
    static)
        # A remote without credentials would build every job cold with nothing to say why, so refuse instead.
        [ -n "$REMOTE" ] || fail "auth: static needs mbx-remote"
        if [ -z "$KEY_ID" ] || [ -z "$SECRET" ]; then
            fail "auth: static needs both mbx-access-key-id and mbx-secret-access-key"
        fi
        ;;
    *) fail "auth must be oidc or static, not '$AUTH'" ;;
esac

# mbx seeds a new manifest from earlier Cargo.lock revisions only before the first writer publishes it.
if [ "$WRITE" = true ]; then
    if [ -z "$CHECKOUT_PATH" ] || ! shallow=$(git -C "$CHECKOUT_PATH" rev-parse --is-shallow-repository) || [ "$shallow" != false ]; then
        fail "mbx writers need full Git history at '$CHECKOUT_PATH'; use actions/checkout with fetch-depth: 0"
    fi
fi

{
    echo "AWS_ACCESS_KEY_ID=$KEY_ID"
    echo "AWS_SECRET_ACCESS_KEY=$SECRET"
    if [ -n "$session_token" ]; then echo "AWS_SESSION_TOKEN=$session_token"; fi
    if [ -n "$ENDPOINT" ]; then echo "MBX_REMOTE_S3_ENDPOINT=$ENDPOINT"; fi
    if [ -n "$REGION" ]; then echo "MBX_REMOTE_S3_REGION=$REGION"; fi
    # B2 answers conditional writes with 501, which mbx's `auto` learns only after the first refusal; only the task
    # manifest's compare-and-swap is lost.
    if [[ "$ENDPOINT" == *.backblazeb2.com ]]; then echo "MBX_REMOTE_S3_CONDITIONAL_WRITES=off"; fi
    # The store's size budget also caps what one build restores, which a hosted disk would otherwise scale down to 5 GiB.
    echo "MBX_GC_MAX_SIZE=20GiB"
    # As the agents build (kixel-ai/dotfiles' mbx/config.toml): mbx 2.0's CI default packs rustc's incremental state
    # into each workspace crate's result under other keys, so a fresh runner would miss what the bucket already holds.
    echo "MBX_SHARED_INCREMENTAL=false"
    if [ "$WRITE" = true ]; then
        echo "MBX_REMOTE_MODE=read-write"
        # mbx trusts only a push to a protected branch; the caller's Environment, or Kixel Quest's claims check, already
        # decided who holds a write key.
        echo "MBX_REMOTE_TRUST_WRITES=true"
    else
        echo "MBX_REMOTE_MODE=read-only"
    fi
} >>"$GITHUB_ENV"
echo "remote=$REMOTE" >>"$GITHUB_OUTPUT"
