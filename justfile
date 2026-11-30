set shell := ["bash", "-euo", "pipefail", "-c"]

# List the available development commands.
default:
    @just --list

# Install the locked dependencies.
install:
    bun install --frozen-lockfile

# Expensive recipes wait for host room through `quest gate`; nested calls run at once.
gate := "bun --no-env-file packages/cli/src/bin.ts gate just"
wrangler := "node ../../node_modules/wrangler/bin/wrangler.js"

# Check code, repository tooling, and the quest tree.
check:
    {{gate}} _check

_check:
    bun run check
    bun run --silent quest check
    bun run --silent quest --root examples/export check
    actionlint
    zizmor --offline .github
    shellcheck scripts/*.sh
    shfmt -d scripts/*.sh
    nixfmt --check flake.nix nix/*.nix
    just web-check --no-tests

# Run tests, including the install scripts and the lifecycle of both builds.
test:
    {{gate}} _test

_test: _cli-test _web-test

_cli-test:
    bun run test
    bash scripts/install-check.test.sh
    bash scripts/installer.test.sh
    bash scripts/release-plan.test.sh
    bun run build
    bash scripts/lifecycle-check.sh "$PWD/dist/quest.js" dev
    bun run compile
    bash scripts/lifecycle-check.sh "$PWD/dist/quest" dev

# Check that `quest review` and `quest advise` run nothing a reviewed head
# plants, with the real Codex and Claude Code CLIs, Grok Build's for
# `quest review`, and Antigravity's for `quest advise`. Uses each CLI's login
# and spends its usage; run it after upgrading any of them. Arguments go to
# `bun test`, such as `-t codex`.
review-sandbox *args:
    QUEST_LIVE=1 bun run test {{args}}

# Apply formatters without changing program behavior.
fix:
    bun run fix
    just _web-fix
    shfmt -w scripts/*.sh
    nixfmt flake.nix nix/*.nix

# Build the bundled CLI into dist/quest.js.
build:
    bun run build

# Compile a standalone binary for this machine into dist/quest.
compile:
    bun run compile

# Run the local CLI, for example `just run ready`.
run *args:
    bun run --silent quest {{args}}

# Typecheck the Worker, check its Durable Object RPC against the base, and run affected tests.
[working-directory: "packages/web"]
web-check *args:
    bun scripts/assets.ts
    {{wrangler}} types --strict-vars=false
    bun scripts/check.ts {{args}}

[working-directory: "packages/web"]
_web-test:
    bun scripts/assets.ts
    node ../../node_modules/vitest/vitest.mjs run

[working-directory: "packages/web"]
_web-fix:
    bun biome check --write .

# Serve the Worker against local D1.
[working-directory: "packages/web"]
dev *args:
    {{wrangler}} d1 migrations apply DB --local
    {{wrangler}} dev {{args}}

# Serve the Worker with seeded test data and a fake GitHub.
[working-directory: "packages/web"]
preview port="8799":
    bun scripts/preview.ts {{port}}

# Deploy from the repository root, where the script can verify the commit history.
deploy:
    bun packages/web/scripts/deploy.ts

# Replay the raw log into fresh views with an administrator's token in KIXEL_TOKEN.
rebuild origin="https://kixel.quest":
	@case {{quote(origin)}} in *@*) echo "an origin names no user" >&2; exit 1 ;; https://* | http://localhost:* | http://127.0.0.1:*) ;; *) echo "the token goes only over HTTPS, or to a local Worker" >&2; exit 1 ;; esac
	curl --fail-with-body --no-buffer --silent --show-error -X POST -H "Authorization: Bearer $KIXEL_TOKEN" {{quote(origin)}}/rebuild | awk '{ print; last = $1 } END { exit last != "rebuilt" }'
