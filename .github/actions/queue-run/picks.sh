#!/usr/bin/env bash
# Write the candidate's `base` and `picks` to $GITHUB_OUTPUT: its merge base with $BASE_BRANCH and, for each pick, its
# commit, the commit before it, and its head branch. A candidate holds one squash commit per pick, each titled
# `<title> (#<number>)`, or alone the merge commit of the sync branch into $BASE_BRANCH, whose second parent brings in
# commits that are no picks, so this follows first parents. The base stays the merge base: only the queue moves the
# branch, by fast-forwarding it to a tested candidate. Self-hosted runners may lack jq, so gh's parses.
set -euo pipefail

refuse() {
    echo "::error::$1" >&2
    exit 1
}
case "$BASE_BRANCH" in
    main) sync=quest-sync/stable-to-main ;;
    stable) sync=quest-sync/main-to-stable ;;
    nightly) sync= ;;
    *) refuse "base must be main, nightly, or stable, got '$BASE_BRANCH'" ;;
esac
base=$(gh api "repos/$REPO/compare/$BASE_BRANCH...$SHA?per_page=1" --jq .merge_base_commit.sha)
[[ "$base" =~ ^[0-9a-f]{40}$ ]] || refuse "the candidate has no merge base with $BASE_BRANCH"
picks=()
commit=$SHA
while [[ "$commit" != "$base" ]]; do
    # No batch is near this long, so a longer walk missed the base.
    ((${#picks[@]} < 32)) || refuse "the candidate is not a short run of picks on $BASE_BRANCH"
    # `<parents> <first> <second> <number>`, `-` for any the commit lacks.
    line=$(gh api "repos/$REPO/commits/$commit" --jq '"\(.parents | length) \(.parents[0].sha // "-") \(.parents[1].sha // "-") \(
		(.commit.message | split("\n")[0] | capture(" \\(#(?<n>[0-9]+)\\)$").n) // "-")"')
    # Anything but the queue's own commits would build a tree no pick names.
    [[ "$line" =~ ^(1\ [0-9a-f]{40}\ -|2\ [0-9a-f]{40}\ [0-9a-f]{40})\ [0-9]+$ ]] ||
        refuse "candidate commit $commit is not one pick's commit"
    read -r parents parent merged number <<<"$line"
    pull=$(gh api "repos/$REPO/pulls/$number" --jq '"\(.head.ref) \(.head.sha) \(.base.ref) \(.head.repo.full_name // "-")"')
    read -r head_ref head_sha base_ref head_repo <<<"$pull"
    if [[ "$parents" == 2 ]]; then
        [[ -n "$sync" ]] || refuse "merge commit $commit is on $BASE_BRANCH, which takes no sync"
        [[ "$commit" == "$SHA" && "$parent" == "$base" ]] || refuse "merge commit $commit is not alone in its candidate"
        [[ "${head_repo,,}" == "${REPO,,}" && "$head_ref" == "$sync" && "$base_ref" == "$BASE_BRANCH" && "$head_sha" == "$merged" ]] ||
            refuse "merge commit $commit does not merge the head of a $sync pull request into $BASE_BRANCH"
    fi
    # Walked newest first, listed in pick order.
    picks=("$commit $parent $head_ref" "${picks[@]}")
    commit=$parent
done
((${#picks[@]} > 0)) || refuse "the candidate holds no picks"
# A branch name holds no whitespace, so one pick per line keeps each whole, and a fork's branch name cannot guess the
# delimiter to end the list early.
delimiter=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
{
    echo "base=$base"
    echo "picks<<$delimiter"
    printf '%s\n' "${picks[@]}"
    echo "$delimiter"
} >>"$GITHUB_OUTPUT"
