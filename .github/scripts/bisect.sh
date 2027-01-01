#!/usr/bin/env bash
set -euo pipefail

: "${SUITE:?suite is required}"
: "${GOOD_SHA:?good_sha is required}"
: "${BAD_SHA:?bad_sha is required}"
: "${BASE_REF:?base_ref is required}"
: "${MAX_STEPS:=10}"
: "${QUEST:?quest executable is required}"

# A linked worktree's .git is a file.
step_file=${BISECT_STEP_FILE:-$(git rev-parse --absolute-git-dir)/quest-bisect-steps}

# What one commit's suite leaves behind could fail the next checkout or change its verdict.
clean_tree() {
    git reset --quiet --hard && git clean -ffdxq
}

run_suite() {
    local output status
    if output=$("$QUEST" test --all --only "$SUITE" --no-cache 2>&1); then
        status=0
    else
        status=$?
    fi
    printf '%s\n' "$output"
    clean_tree || return 2
    return "$status"
}

if [[ "${BISECT_RUN:-}" == "1" ]]; then
    steps=0
    if [[ -f "$step_file" ]]; then steps=$(<"$step_file"); fi
    steps=$((steps + 1))
    printf '%s' "$steps" >"$step_file"
    if ((steps > MAX_STEPS)); then
        echo "bisect exceeded max_steps=$MAX_STEPS" >&2
        exit 128
    fi
    set +e
    run_suite
    status=$?
    set -e
    case "$status" in
        0) exit 0 ;;
        1) exit 1 ;;
        *)
            echo "quest test could not run natively for $SUITE" >&2; exit 128
            ;;
    esac
fi

if ! [[ "$MAX_STEPS" =~ ^[1-9][0-9]*$ ]]; then
    echo "max_steps must be a positive integer" >&2
    exit 2
fi

# The workflow requires base_ref to be protected, so a commit it holds has landed.
base=refs/remotes/origin/$BASE_REF
for sha in "$GOOD_SHA" "$BAD_SHA"; do
    if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
        echo "expected a full commit SHA, not: $sha" >&2
        exit 2
    fi
done
if ! git merge-base --is-ancestor "$BAD_SHA" "$base"; then
    echo "bad_sha $BAD_SHA is not on $BASE_REF" >&2
    exit 2
fi
if ! git merge-base --is-ancestor "$GOOD_SHA" "$BAD_SHA"; then
    echo "good_sha $GOOD_SHA is not an ancestor of bad_sha $BAD_SHA" >&2
    exit 2
fi

clean_tree
echo "Verifying bad SHA $BAD_SHA"
git checkout --detach "$BAD_SHA"
set +e
run_suite
bad_status=$?
set -e
if ((bad_status >= 2)); then
    echo "platform mismatch or quest test error at bad_sha" >&2
    printf '%s\n' 'outcome=platform-error' >>"${GITHUB_OUTPUT:-/dev/null}"
    exit 1
fi
if ((bad_status == 0)); then
    echo "flake / non-reproducible in bisect: bad_sha passes $SUITE" >&2
    printf '%s\n' 'outcome=flake' >>"${GITHUB_OUTPUT:-/dev/null}"
    exit 0
fi

echo "Verifying good SHA $GOOD_SHA"
git checkout --detach "$GOOD_SHA"
set +e
run_suite
good_status=$?
set -e
if ((good_status >= 2)); then
    echo "platform mismatch or quest test error at good_sha" >&2
    printf '%s\n' 'outcome=platform-error' >>"${GITHUB_OUTPUT:-/dev/null}"
    exit 1
fi
if ((good_status != 0)); then
    echo "flake / non-reproducible in bisect: good_sha fails $SUITE" >&2
    printf '%s\n' 'outcome=flake' >>"${GITHUB_OUTPUT:-/dev/null}"
    exit 0
fi

rm -f "$step_file"
git bisect start --first-parent "$BAD_SHA" "$GOOD_SHA"
set +e
BISECT_RUN=1 BISECT_STEP_FILE="$step_file" git bisect run "$0"
bisect_status=$?
set -e
if ((bisect_status != 0)); then
    git bisect reset || true
    echo "bisect did not isolate a culprit within max_steps=$MAX_STEPS" >&2
    printf '%s\n' 'outcome=bisect-error' >>"${GITHUB_OUTPUT:-/dev/null}"
    exit 1
fi
culprit=$(git rev-parse refs/bisect/bad)
git bisect reset
printf 'culprit=%s\noutcome=culprit\n' "$culprit" >>"${GITHUB_OUTPUT:-/dev/null}"
echo "isolated culprit $culprit"
