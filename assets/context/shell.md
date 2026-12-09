# Shell

- Start Bash scripts with `set -euo pipefail` (and POSIX `sh` scripts with `set -e`), format with `shfmt`, and lint with `shellcheck -x`.
- Iterate over repository files with `git ls-files -z` and `while IFS= read -r -d ''` so filenames with spaces never break and untracked/build directories stay out of scope.
- Clean up temporary files with `trap`, and keep scratch under the checkout's `.tmp/`, never `/tmp`.
- Quote expansions and avoid pipelines that mask non-zero exit statuses.
