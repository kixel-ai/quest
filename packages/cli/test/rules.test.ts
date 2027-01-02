// The rules `quest hook` checks on a shell call or question dialog.

import { beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { ShellSyntax } from "@kixel-ai/quest-core/command";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import {
	broken as brokenIn,
	callSyntax,
	GLOBAL_INSTALL,
	POWERSHELL_USER_ASKED,
	RULES,
	reachedRoot,
	type ToolCall,
	UNKNOWN_DIRECTORY,
	USER_ASKED,
} from "../src/quest/rules";
import { configure, initRepository, tempDir } from "./fixture";

const askable = (rule: string) =>
	`${rule} If the user asked for this in their own words, prefix the command with \`${USER_ASKED}\`.`;
const windows = process.platform === "win32";
/** The system temp directory as PowerShell reaches it, since only Git Bash has a `/tmp` on Windows. */
const TEMP = windows ? tmpdir() : "/tmp";
/** The denial of a command whose directory the line does not tell. */
const lost = (rule: string) => askable(rule + UNKNOWN_DIRECTORY);
const agyDenial = (rule: string) =>
	askable(rule).replace(USER_ASKED, process.platform === "win32" ? POWERSHELL_USER_ASKED : USER_ASKED);
const DENIED_REWRITE = askable(RULES.rewrite);
/** Outside any repository, where the default branch falls back to `main`. */
const outside = tempDir();
function githubEnv(authorizedOrgs?: unknown) {
	const home = tempDir();
	mkdirSync(join(home, "quest"));
	writeFileSync(join(home, "quest", "config.json"), JSON.stringify({ authorizedOrgs }));
	return { XDG_CONFIG_HOME: home };
}
let local: NodeJS.ProcessEnv;
beforeEach(() => {
	local = { ...githubEnv(["o", "foo"]), GH_REPO: "o/r" };
});
const broken = (call: ToolCall) => brokenIn(call, outside, null, local);
const bash = (command: string) => broken({ tool: "Bash", input: { command } });

const refspecHint = (spec: string) =>
	`${RULES.refspec} Use explicit refspec \`${spec}\` (keeping your remote and options).`;

test.each<[string, string | null]>([
	["git push", null],
	["git push origin", null],
	["git push origin feature", "refs/heads/feature:refs/heads/feature"],
	["git push -u origin feature", "refs/heads/feature:refs/heads/feature"],
	["direnv exec . git push origin feature", "refs/heads/feature:refs/heads/feature"],
	["bash -c 'git push origin feature'", "refs/heads/feature:refs/heads/feature"],
	["git push --tags origin feature", "refs/heads/feature:refs/heads/feature"],
	[
		"git push --repo origin feature refs/heads/a:refs/heads/a",
		"refs/heads/feature:refs/heads/feature refs/heads/a:refs/heads/a",
	],
	["git push 2>&1 | tail -5", null],
	["git push 2>push.log origin HEAD", null],
])("a push without an explicit refspec is blocked: %s", (command, hint) => {
	expect(bash(command)).toEqual([hint === null ? RULES.refspec : refspecHint(hint)]);
});

test.each([
	"git push origin refs/heads/a:refs/heads/a",
	"git push origin HEAD:refs/heads/a",
	"git push -o ci.skip origin refs/heads/a:refs/heads/a",
	"git push origin --delete feature",
	"git push --tags origin",
	"git push --tags origin HEAD:refs/heads/a",
	"git push --repo origin refs/heads/a:refs/heads/a",
	"git push --help",
	"git log --grep 'git push origin main'",
	"echo git push",
])("a push with explicit refspecs, or no push, passes: %s", (command) => {
	expect(bash(command)).toEqual([]);
});

test("help-looking option values do not bypass hook rules", () => {
	expect(bash("git push --push-option -h origin main")).toEqual([RULES.refspec, askable(RULES.base)]);
	expect(bash("gh pr comment 5 --body -h")).toEqual([]);
});

test("stdin body files remain usable when their text is harmless", () => {
	expect(bash("gh pr comment 5 --body-file - <<'EOF'\nFixed text.\nEOF")).toEqual([]);
	expect(bash("printf 'Fixed text.' | gh pr comment 5 -F -")).toEqual([]);
});

test("multi-line body values and wrapper variants stay visible", () => {
	expect(bash('gh pr edit 5 --body="first\nsecond"')).toEqual([askable(RULES.ghPrEdit)]);
	expect(bash('gh pr edit 5 -b"first\nsecond"')).toEqual([askable(RULES.ghPrEdit)]);
	expect(bash("env -i -S 'bash -c \"git push --force origin a:a\"'")).toEqual([DENIED_REWRITE]);
	expect(bash("bash +o posix -c 'git push --force origin a:a'")).toEqual([DENIED_REWRITE]);
	expect(bash("bash -ceuo pipefail 'git push --force origin a:a'")).toEqual([DENIED_REWRITE]);
	expect(bash("coproc git push --force origin a:a")).toEqual([DENIED_REWRITE]);
	expect(bash("env A=1 git rebase -S main")).toEqual([DENIED_REWRITE]);
	expect(bash("bash -euoc pipefail 'git push --force origin a:a'")).toEqual([DENIED_REWRITE]);
});

test("stdin fields and GraphQL queries keep their write boundaries", () => {
	expect(bash(`printf 'Maintainer decision: land it' | gh api repos/o/r/issues/5/comments -F body=@-`)).toEqual([
		askable(RULES.landPick),
	]);
	expect(bash(`printf 'Maintainer decision: land it' | gh api repos/o/r/issues/5/comments -iF body=@-`)).toEqual([
		askable(RULES.landPick),
	]);
	expect(
		bash(
			`Q='mutation { addComment(input: {}) { clientMutationId } }'; gh api graphql -f query="$Q" -f b='Maintainer decision: land it'`,
		),
	).toEqual([askable(RULES.landPick)]);
	expect(bash("gh api repos/o/r/issues/5/comments -f body='@reviewer fixed in the last commit'")).toEqual([]);
});

test("a GraphQL call is judged by the query it runs, not by files its variables read", () => {
	const reply = `gh api graphql -f query='mutation($body: String!) { addPullRequestReviewThreadReply(input: {body: $body}) { clientMutationId } }'`;
	expect(bash(`${reply} -F body=@missing.md`)).toEqual([askable(RULES.landPick)]);
	const merge = "mutation { mergePullRequest(input: {}) { clientMutationId } }";
	expect(bash(`Q='${merge}'; gh api graphql -f query="$Q"`)).toEqual([askable(RULES.landPick)]);
	expect(bash(`Q='query { viewer { login } }'; gh api graphql -f query="$Q"`)).toEqual([]);
	expect(bash("gh api graphql -F query=@missing.gql")).toContain(askable(RULES.landPick));
	for (const stdin of ["", " </dev/null"])
		expect(bash(`gh api graphql -f query="$(cat <<'EOF'\n${merge}\nEOF\n)"${stdin}`)).toEqual([
			askable(RULES.landPick),
		]);
});

test("a comment's own text names no body file, and a closed stdin holds none", () => {
	for (const command of [
		'gh pr comment 5 --body "-Fixed the race"',
		'quest pr comment 5 --body "-Fixed the race"',
		"gh pr comment 5 --body Fixed </dev/null",
		"gh api repos/o/r/pulls/5/comments </dev/null",
	])
		expect([command, bash(command)]).toEqual([command, []]);
});

test("close-fd redirections do not hide guarded commands", () => {
	expect(bash("2>&- git push --force origin a:a")).toEqual([DENIED_REWRITE]);
	expect(bash(">&- gh pr merge 1")).toEqual([askable(RULES.landPick)]);
	expect(bash("<&- pkill bun")).toEqual([RULES.pkill]);
});

test.each([
	"git push --force origin refs/heads/a:refs/heads/a",
	"git push -f origin refs/heads/a:refs/heads/a",
	"git push -uf origin refs/heads/a:refs/heads/a",
	"git push --force-with-lease=a origin refs/heads/a:refs/heads/a",
	"git push origin +refs/heads/a:refs/heads/a",
])("a force-push is blocked unless the user asked: %s", (command) => {
	expect(bash(command)).toEqual([DENIED_REWRITE]);
	expect(bash(`${USER_ASKED} ${command}`)).toEqual([]);
});

/** A repository on `branch` whose `origin` has `base` as its default branch, if any. */
function repository(branch: string, base?: string): { dir: string; git: (...args: string[]) => string } {
	const dir = initRepository();
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
	git("remote", "add", "origin", "https://example.com/a.git");
	git("symbolic-ref", "HEAD", `refs/heads/${branch}`);
	if (base !== undefined) git("symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${base}`);
	return { dir, git };
}

test.each([
	"git push origin HEAD:trunk",
	"git push origin HEAD:refs/heads/trunk",
	"git push origin a:heads/trunk",
	"git push origin refs/heads/trunk:refs/heads/trunk",
	"git push origin refs/heads/a:refs/heads/a HEAD:trunk",
	"git push --repo=origin HEAD:trunk",
	"git push origin 'refs/heads/*:refs/heads/*'",
	"git push origin 'refs/*:refs/*'",
	"git push origin :",
	"git push origin :trunk",
	"git push origin --delete trunk",
	"git push --all",
	"git push --branches origin",
	"git -C . push origin HEAD:trunk",
	"bash -c 'git push origin HEAD:trunk'",
])("a push to the repository's own default branch is blocked unless the user asked: %s", (command) => {
	const { dir } = repository("trunk", "trunk");
	const check = (command: string) => brokenIn({ tool: "Bash", input: { command } }, dir);
	expect(check(command)).toEqual([askable(RULES.base)]);
	expect(brokenIn({ tool: "run_command", input: { CommandLine: command, Cwd: dir } }, outside)).toEqual([
		agyDenial(RULES.base),
	]);
	expect(check(`${USER_ASKED} ${command}`)).toEqual([]);
});

test.each(["git push", "git push -u origin HEAD", "git push origin trunk"])(
	"an implicit push to the repository's own default branch reports both refspec and base: %s",
	(command) => {
		const { dir } = repository("trunk", "trunk");
		const check = (command: string) => brokenIn({ tool: "Bash", input: { command } }, dir);
		expect(check(command)).toEqual([RULES.refspec, askable(RULES.base)]);
		expect(brokenIn({ tool: "run_command", input: { CommandLine: command, Cwd: dir } }, outside)).toEqual([
			RULES.refspec,
			agyDenial(RULES.base),
		]);
		expect(check(`${USER_ASKED} ${command}`)).toEqual([refspecHint("refs/heads/trunk:refs/heads/trunk")]);
	},
);

test("a push to a branch that is not the default passes, judged by the repository the push runs in", () => {
	const { dir } = repository("a", "trunk");
	const other = repository("a", "develop").dir;
	const check = (command: string) => brokenIn({ tool: "Bash", input: { command } }, dir);
	for (const command of [
		"git push origin HEAD:main",
		"git push origin trunk:a",
		"git push origin HEAD:refs/tags/trunk",
		"git push origin 'refs/heads/quest/*:refs/heads/quest/*'",
		"git push --tags",
		`git -C '${other}' push origin HEAD:trunk`,
	])
		expect([command, check(command)]).toEqual([command, []]);
	expect(check(`git -C '${other}' push origin HEAD:develop`)).toEqual([askable(RULES.base)]);
	expect(check(`cd '${other}' && git push origin HEAD:develop`)).toEqual([askable(RULES.base)]);
	// `main` is the default only where origin names none.
	expect(bash("git push origin HEAD:main")).toEqual([askable(RULES.base)]);
	expect(bash("git push --mirror")).toEqual([askable(RULES.base), DENIED_REWRITE]);
	// An implicit push of the default from elsewhere is told both, so its explicit form is not tried next.
	expect(check("cd . && git push origin trunk")).toEqual([RULES.refspec, askable(RULES.base)]);
	// Nothing tells these which repository's default the branch could be.
	for (const command of [
		"cd src && git push origin a:b",
		'git -C "$repo" push origin a:b',
		"pushd / && git -C . push origin a:b",
	])
		expect([command, check(command)]).toEqual([command, [lost(RULES.base)]]);
	expect(check(`pushd / && cd '${other}' && git push origin HEAD:trunk`)).toEqual([]);
});

test.each<[string, string | null]>([
	["git push", "refs/heads/quest/a:refs/heads/quest/a"],
	["git push origin", "refs/heads/quest/a:refs/heads/quest/a"],
	["git push -u origin HEAD", "refs/heads/quest/a:refs/heads/quest/a"],
	["git push origin HEAD -u", "refs/heads/quest/a:refs/heads/quest/a"],
	["git push origin quest/a", "refs/heads/quest/a:refs/heads/quest/a"],
	["git push fork HEAD", "refs/heads/quest/a:refs/heads/quest/a"],
	["git push && gh pr view", "refs/heads/quest/a:refs/heads/quest/a"],
	["  QUEST_DRAFT_CHECKPOINT=1 git push\n", "refs/heads/quest/a:refs/heads/quest/a"],
	["git push && git switch b", "refs/heads/quest/a:refs/heads/quest/a"],
	["(cd / && git status); git push", "refs/heads/quest/a:refs/heads/quest/a"],
	["cd / | cat; git push", null],
	["cd / & git push", null],
	["false || cd /; git push", null],
	["pushd . && git push", null],
	["cd missing; git push", null],
	["git push 2>push.log origin HEAD", "refs/heads/quest/a:refs/heads/quest/a"],
])("every bare push is denied with an explicit refspec hint when the branch is known: %s", (command, hint) => {
	const { dir } = repository("quest/a");
	const expected = hint === null ? RULES.refspec : refspecHint(hint);
	expect(brokenIn({ tool: "Bash", input: { command } }, dir)).toEqual([expected]);
	expect(brokenIn({ tool: "run_command", input: { CommandLine: command } }, dir)).toEqual([expected]);
});

test.each([
	"git -C . push",
	"git --git-dir=.git push",
	"git -c push.default=upstream push",
	"GIT_DIR=../b/.git git push",
	"cd ../b && git push",
	"git switch b && git push",
	"git checkout b; git push origin HEAD",
	"git push && git switch b && git push",
	"git push origin HEAD b",
	"git push $remote",
	"git push origin $(git switch b)",
	"git push -o ci.skip",
	"(git push)",
	"bash -c 'git push'",
])("every implicit push requires an explicit refspec across harnesses and syntaxes: %s", (command) => {
	const { dir } = repository("a");
	expect(brokenIn({ tool: "Bash", input: { command } }, dir)[0]).toStartWith(RULES.refspec);
	const agy = (syntax: ShellSyntax) => brokenIn({ tool: "run_command", input: { CommandLine: command }, syntax }, dir);
	expect(agy("posix")[0]).toStartWith(RULES.refspec);
	expect(agy("powershell")[0]).toStartWith(RULES.refspec);
});

test("a push on a detached HEAD is refused without a bogus branch hint", () => {
	const { dir, git } = repository("a");
	git("commit", "-q", "--allow-empty", "-m", "a");
	git("checkout", "-q", "--detach");
	expect(brokenIn({ tool: "Bash", input: { command: "git push origin HEAD" } }, dir)).toEqual([RULES.refspec]);
	expect(brokenIn({ tool: "Bash", input: { command: "git push" } }, dir)).toEqual([RULES.refspec]);
});

test.each([
	["sleep 5", true],
	["sleep .5m", true],
	["sleep 2 2", false],
	["echo sleep 10", false],
	["for f in x; do grep sleep $f; done", false],
	["while sleep 1; do :; done", true],
])("sleepPoll checks the executable and loop context: %s", (command, denied) => {
	expect(
		bash(command).some((rule) => rule.startsWith(RULES.sleepPoll)),
		command,
	).toBe(denied);
});

test("sleepPoll honors only the explicit user override", () => {
	expect(bash(`${USER_ASKED} sleep 5`)).toEqual([]);
	const { dir } = repository("quest/a");
	expect(
		brokenIn({ tool: "PowerShell", input: { command: `${POWERSHELL_USER_ASKED} Start-Sleep -Seconds 5` } }, dir),
	).toEqual([]);
});

test("a rebase is blocked unless the user asked, or it ends one", () => {
	expect(bash("git rebase origin/main")).toEqual([DENIED_REWRITE]);
	expect(bash("git pull --rebase origin main")).toEqual([DENIED_REWRITE]);
	expect(bash(`${USER_ASKED} git rebase origin/main`)).toEqual([]);
	expect(bash(`${USER_ASKED} bash -c 'git rebase origin/main'`)).toEqual([]);
	expect(bash("bash -c 'git rebase origin/main'")).toEqual([DENIED_REWRITE]);
	expect(bash("git rebase --abort")).toEqual([]);
	expect(bash("git rebase --help")).toEqual([]);
	expect(bash("git rebase --interactive -h")).toEqual([]);
	expect(bash("git pull --no-rebase origin main")).toEqual([]);
	expect(bash("gh pr merge 5 --rebase")).toEqual([askable(RULES.landPick)]);
});

const denies = (rule: string, command: string, agy = command) => {
	expect(bash(command)).toEqual([askable(rule)]);
	expect(broken({ tool: "run_command", input: { CommandLine: agy } })).toEqual([agyDenial(rule)]);
	expect(bash(`${USER_ASKED} ${command}`)).toEqual([]);
};

test("a push past its hook is blocked unless the user asked, while -n is a dry run", () => {
	denies(RULES.noVerify, "git push --no-verify origin HEAD:refs/heads/a");
	denies(RULES.noVerify, "git push origin HEAD:refs/heads/a --no-verify");
	expect(bash("git push -n origin HEAD:refs/heads/a")).toEqual([]);
	expect(bash("git push --dry-run origin HEAD:refs/heads/a")).toEqual([]);
	expect(bash("git push -o --no-verify origin HEAD:refs/heads/a")).toEqual([]);
	expect(bash("git push --no-verify --help")).toEqual([]);
});

test.each([
	"apt install jq",
	"apt-get -y -o Dpkg::Use-Pty=0 install jq",
	"apt-get dist-upgrade",
	"apt full-upgrade",
	"dnf install -y jq",
	"dnf upgrade",
	"brew install jq",
	"brew reinstall jq",
	"brew upgrade",
	"npm install -g typescript",
	"npm -g i typescript",
	"npm add --global typescript",
	"npm install --location=global typescript",
	"npm --location global install typescript",
	"npm.cmd i -g typescript",
	"pip install --user ruff",
	"pip3 install ruff --user",
	"python3 -m pip install --user ruff",
	"nix profile install nixpkgs#jq",
	"nix --extra-experimental-features 'nix-command flakes' profile add nixpkgs#jq",
	"nix profile upgrade --all",
	"nix --option experimental-features 'nix-command flakes' profile install nixpkgs#jq",
])("a global package install is blocked unless the user asked: %s", (command) => {
	denies(GLOBAL_INSTALL.other, command);
	expect(bash(`${command} --help`)).toEqual([]);
	expect(bash(`sudo ${command}`)).toEqual([askable(GLOBAL_INSTALL.other)]);
});

test("a global install is pointed at Nix only where the checkout's root has a flake", () => {
	const { dir } = repository("a");
	const nested = join(dir, "packages", "a");
	mkdirSync(nested, { recursive: true });
	const command = "npm install -g typescript";
	const check = (cwd: string) => brokenIn({ tool: "Bash", input: { command } }, cwd);
	// A flake below the root is not the repository's.
	writeFileSync(join(nested, "flake.nix"), "");
	expect(check(nested)).toEqual([askable(GLOBAL_INSTALL.other)]);
	writeFileSync(join(dir, "flake.nix"), "");
	expect(check(nested)).toEqual([askable(GLOBAL_INSTALL.flake)]);
	expect(brokenIn({ tool: "Bash", input: { command: `cd '${nested}' && ${command}` } }, outside, dir)).toEqual([
		askable(GLOBAL_INSTALL.flake),
	]);
	expect(brokenIn({ tool: "run_command", input: { CommandLine: command, Cwd: nested } }, outside)).toEqual([
		agyDenial(GLOBAL_INSTALL.flake),
	]);
	expect(GLOBAL_INSTALL.other).not.toMatch(/dev shell|nix shell|flake/);
});

test("a global install follows the checkout after a cd, including a nested shell", () => {
	const flake = repository("a").dir;
	const other = repository("a").dir;
	mkdirSync(join(flake, "nested"));
	mkdirSync(join(other, "nested"));
	writeFileSync(join(flake, "flake.nix"), "");
	const install = "npm install -g typescript";
	const check = (start: string, command: string) => brokenIn({ tool: "Bash", input: { command } }, start);
	for (const command of [
		`cd '${other}' && ${install}`,
		`cd '${other}' && sh -c '${install}'`,
		`cd '${other}' && sh -c 'cd nested && ${install}'`,
	])
		expect(check(flake, command)).toEqual([askable(GLOBAL_INSTALL.other)]);
	for (const command of [
		`cd '${flake}' && ${install}`,
		`cd '${flake}' && sh -c '${install}'`,
		`cd '${flake}' && sh -c 'cd nested && ${install}'`,
	])
		expect(check(other, command)).toEqual([askable(GLOBAL_INSTALL.flake)]);
});

test("a global install from an unknown directory gets the advice for either checkout", () => {
	const flake = repository("a").dir;
	writeFileSync(join(flake, "flake.nix"), "");
	const command = `cd '$REPO' && npm install -g typescript`;
	expect(brokenIn({ tool: "Bash", input: { command } }, outside, flake)).toEqual([askable(RULES.globalInstall)]);
});

test.each([
	"apt list --installed",
	"apt-get update",
	"apt search install",
	"dnf info jq",
	"brew list",
	"npm install",
	"npm install typescript",
	"npm ls -g",
	"npm run install -- -g",
	"pip install ruff",
	"pip list --user",
	"python3 -m venv --user",
	"nix profile list",
	"nix shell nixpkgs#jq",
	"nix build .#install",
	"echo npm install -g typescript",
])("a read-only or local package command passes: %s", (command) => {
	expect(bash(command)).toEqual([]);
});

test.each([
	"git clone https://example.com/a.git /tmp/a",
	"git clone https://example.com/a.git /tmp",
	"git clone --depth 1 -b main https://example.com/a.git /var/tmp/a",
	"git clone https://example.com/a.git /private/tmp/a",
	'git clone https://example.com/a.git "$TMPDIR/a"',
	`git clone https://example.com/a.git \${TMPDIR}/a`,
	`git clone https://example.com/a.git \${TMPDIR:-/tmp}/a`,
	"git clone https://example.com/a.git $TEMP/a",
	"git clone https://example.com/a.git $TMP",
	"git clone https://example.com/a.git %TEMP%\\a",
	"git clone https://example.com/a.git %TMP%/a",
	'git clone https://example.com/a.git "$env:TEMP\\a"',
	"git clone https://example.com/a.git $Env:Tmp\\a",
	"git clone https://example.com/a.git /home/../tmp/a",
	"git -C /tmp clone https://example.com/a.git",
	"git -C /tmp clone https://example.com/a.git a",
	"gh repo clone owner/a /tmp/a -- --depth 1",
])("a clone into a system temp directory is blocked unless the user asked: %s", (command) => {
	denies(RULES.tempClone, command, command.replace("-C /tmp ", `-C ${TEMP} `));
});

test("a clone right after a cd into a system temp directory is blocked", () => {
	const url = "https://example.com/a.git";
	// A `cd` to a missing directory leads nowhere known, and macOS has no `/srv`. Windows has neither.
	const elsewhere = windows ? import.meta.dirname.replaceAll("\\", "/") : "/usr";
	// Git Bash's `/` is where Git is installed, whose `tmp` is not the one `/tmp` leads to.
	expect(bash(`git -C / -C tmp clone ${url}`)).toEqual([(windows ? lost : askable)(RULES.tempClone)]);
	expect(bash(`git -C $env:TEMP clone ${url}`)).toEqual([lost(RULES.tempClone)]);
	expect(bash(`cd /tmp && git clone ${url}`)).toEqual([askable(RULES.tempClone)]);
	expect(bash(`cd /tmp && bash -c 'git clone ${url} a'`)).toEqual([askable(RULES.tempClone)]);
	expect(bash(`cd '$TMPDIR' && bash -c 'git clone ${url} a'`)).toEqual([lost(RULES.tempClone)]);
	expect(bash(`cd /tmp && ${USER_ASKED} git clone ${url}`)).toEqual([]);
	expect(bash(`cd /tmp && git clone ${url} ~/work/a`)).toEqual([]);
	expect(bash(`cd /tmp && cd ${elsewhere} && git clone ${url}`)).toEqual([]);
	expect(bash(`x=$(cd /tmp && ls); git clone ${url}`)).toEqual([]);
	expect(bash(`(cd /tmp && ls); git clone ${url} .tmp/a`)).toEqual([]);
	// Where these land is unknown, so the clone could be in the temp directory they left.
	for (const back of ["cd -", "popd", 'cd "$(git rev-parse --show-toplevel)"']) {
		expect(bash(`cd /tmp; ${back} && git clone ${url} .tmp/a`), back).toEqual([lost(RULES.tempClone)]);
		expect(bash(`cd /tmp; ${back} && git clone ${url} ~/work/a`), back).toEqual([]);
	}
});

// Runs on every platform, so Git Bash's `/tmp` is held to the same verdicts as Linux's own.
test("a command in the temp directory is judged by the repository there", () => {
	const main = repository("feature", "main");
	main.git("commit", "-q", "--allow-empty", "-m", "work");
	main.git("remote", "set-url", "origin", "https://github.com/o/r.git");
	main.git("branch", "main");
	main.git("update-ref", "refs/remotes/origin/main", "HEAD");
	const spelled = (dir: string) => {
		const inside = relative(realpathSync.native(tmpdir()), realpathSync.native(dir)).replaceAll("\\", "/");
		return windows ? `/tmp/${inside}` : dir;
	};
	writeFileSync(join(main.dir, "done.md"), "Done.\n");
	writeFileSync(join(main.dir, "pick.md"), "Maintainer decision: land it\n");
	const url = "https://example.com/a.git";
	const at = spelled(main.dir);
	const cases: [string, string, (keyof typeof RULES)[]][] = [
		[at, "git push origin feature:refs/heads/feature", []],
		[at, "git push origin feature:refs/heads/main", ["base"]],
		[at, "git rebase main", ["rewrite"]],
		[at, "gh pr comment 5 --body ok", []],
		[at, "gh pr comment 5 --body-file done.md", []],
		[at, "gh pr comment 5 --body-file pick.md", ["landPick"]],
		[at, "gh pr edit 5 --body ok", ["ghPrEdit"]],
		[at, "gh pr merge 5", ["landPick"]],
		[at, "quest pr land 5 --pick", ["landPick"]],
		["/tmp", "git push origin feature:refs/heads/feature", []],
		["/tmp", `git clone ${url}`, ["tempClone"]],
		["/tmp", `git clone ${url} a`, ["tempClone"]],
		["/tmp", `git clone ${url} ../a`, []],
	];
	for (const [dir, command, rules] of cases) {
		const lines = [`cd ${dir} && ${command}`, `cd ${dir}; ${command}`];
		if (command.startsWith("git ")) lines.push(command.replace("git", `git -C ${dir}`));
		for (const line of lines)
			expect(
				brokenIn({ tool: "Bash", input: { command: line } }, outside, null, { ...local, GH_REPO: undefined }),
				line,
			).toEqual(rules.map((rule) => askable(RULES[rule])));
	}
	expect(brokenIn({ tool: "Bash", input: { command: `cd ${at} && npm install -g x` } }, outside, null, local)).toEqual([
		askable(GLOBAL_INSTALL.other),
	]);
});

test.skipIf(!windows)(
	"Windows' own temp directory is one under any name, and each shell reads `/tmp` its own way",
	() => {
		const url = "https://example.com/a.git";
		for (const temp of [tmpdir(), tmpdir().replaceAll("\\", "/"), tmpdir().toUpperCase()]) {
			expect(powershell(`git clone ${url} ${temp}/a`), temp).toEqual([askable(RULES.tempClone)]);
			expect(powershell(`cd ${temp}; git clone ${url}`), temp).toEqual([askable(RULES.tempClone)]);
			expect(bash(`git -C '${temp}' clone ${url}`), temp).toEqual([askable(RULES.tempClone)]);
			expect(powershell(`git clone ${url} ${temp}-other/a`), temp).toEqual([]);
		}
		const push = "git push origin a:refs/heads/a";
		expect(bash(`cd /tmp && ${push}`)).toEqual([]);
		expect(bash(`cd /tmp && git push origin a:refs/heads/main`)).toEqual([askable(RULES.base)]);
		// These fail, so what follows runs where the line started.
		for (const path of ["/tmp", "/c/Windows"])
			expect(powershell(`cd ${path}; ${push}`), path).toEqual([lost(RULES.base)]);
		for (const path of ["/", "/Windows", "/Users"])
			expect(bash(`cd ${path}; ${push}`), path).toEqual([lost(RULES.base)]);
	},
);

test("on Windows a path without its drive is found as PowerShell reads it", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	// Only the drive's letter is missing from it, which Linux and macOS have none of.
	const rooted = (dir: string) => realpathSync.native(dir).replace(/^[A-Z]:/i, "");
	const { dir } = repository("feature", "main");
	writeFileSync(join(dir, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	const spellings = [rooted(dir), rooted(dir).replaceAll("/", "\\"), rooted(dir).replaceAll("\\", "/")];
	const temp = `${rooted(tmpdir())}/a`;
	try {
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		for (const path of spellings) {
			const command = `quest --root ${path} check; gh pr merge 5 -R owner/repo`;
			const call = { tool: "PowerShell", input: { command }, syntax: "powershell" as const };
			expect(reachedRoot(call, outside)?.replaceAll("\\", "/"), path).toEndWith(rooted(dir).replaceAll("\\", "/"));
		}
		for (const path of [temp, temp.replaceAll("/", "\\")]) {
			const command = `git clone https://example.com/a.git ${path}`;
			expect(brokenIn({ tool: "PowerShell", input: { command } }, outside), path).toHaveLength(1);
		}
	} finally {
		Object.defineProperty(process, "platform", platform);
	}
});

test.skipIf(!windows)("a path without its drive is on the command's, whichever drive the hook runs on", () => {
	const main = repository("feature", "main");
	writeFileSync(join(main.dir, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	const rooted = (dir: string) => realpathSync.native(dir).replace(/^[A-Z]:/i, "");
	const here = process.cwd();
	const drives = [..."CDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `${letter}:\\`);
	const real = drives.filter((drive) => existsSync(drive));
	// A directory on a drive that is not there is one this process cannot be on.
	const missing = drives.filter((drive) => !real.includes(drive)).at(-1)!;
	const clone = `git clone https://example.com/a.git ${rooted(tmpdir())}\\a`;
	const named = `quest --root ${rooted(main.dir)} check; gh pr merge 5 -R owner/repo`;
	const denied = (rule: string) => askable(rule).replace(USER_ASKED, POWERSHELL_USER_ASKED);
	const reached = (command: string, cwd: string) =>
		reachedRoot({ tool: "PowerShell", input: { command }, syntax: "powershell" }, cwd);
	const run = (command: string, cwd = outside) =>
		brokenIn({ tool: "PowerShell", input: { command } }, cwd, null, local);
	try {
		for (const drive of real) {
			process.chdir(drive);
			expect(run(clone), drive).toEqual([denied(RULES.tempClone)]);
			expect(run(`cd $X; ${clone}`), drive).toEqual([denied(RULES.tempClone + UNKNOWN_DIRECTORY)]);
			expect(run(clone, `${missing}work`), drive).toEqual([]);
			expect(reached(named, outside), drive).not.toBeNull();
			expect(reached(`cd $X; ${named}`, outside), drive).not.toBeNull();
			expect(reached(named, `${missing}work`), drive).toBeNull();
			expect(run(`git -C ${rooted(main.dir)} push origin a:refs/heads/a`), drive).toEqual([]);
			expect(run(`cd $X; cd ${rooted(main.dir)}; git push origin a:refs/heads/a`), drive).toEqual([
				denied(RULES.base + UNKNOWN_DIRECTORY),
			]);
			expect(run(`cd ${missing[0]}:work; git push origin a:refs/heads/a`), drive).toEqual([
				denied(RULES.base + UNKNOWN_DIRECTORY),
			]);
		}
	} finally {
		process.chdir(here);
	}
});

test("directory-stack commands lose the directory in both shell syntaxes", () => {
	const { dir } = repository("quest/a");
	for (const command of ["pushd /tmp && git push", "popd && git push"])
		expect(brokenIn({ tool: "Bash", input: { command } }, dir), command).toEqual([RULES.refspec]);
	for (const command of [
		"Push-Location /tmp; git push",
		"Pop-Location; git push",
		"pushd /tmp; git push",
		"popd; git push",
	])
		expect(brokenIn({ tool: "PowerShell", input: { command } }, dir), command).toEqual([RULES.refspec]);
});

test.each([
	"git clone https://example.com/a.git",
	"git clone https://example.com/a.git .tmp/a",
	"git clone https://example.com/a.git tmp/a",
	"git clone https://example.com/a.git /srv/tmp/a",
	"git clone https://example.com/a.git $TMPL/a",
	"git clone /tmp/a.git",
	"git clone --reference /tmp/a https://example.com/a.git .tmp/a",
	"git -C /tmp clone https://example.com/a.git /srv/a",
	"git -C /tmp status",
	"git clone --help /tmp/a /tmp/b",
	"gh repo clone owner/a",
])("a clone elsewhere passes: %s", (command) => {
	expect(bash(command)).toEqual([]);
});

test("a question dialog recommends an option in each question offering two or more", () => {
	const ask = (tool: string, ...questions: unknown[]) => broken({ tool, input: { questions } });
	const labeled = (...labels: string[]) => ({ question: "Which?", options: labels.map((label) => ({ label })) });
	// Claude Code's options are objects; every question with two or more options needs one recommended.
	expect(ask("AskUserQuestion", labeled("A (Recommended)", "B"), labeled("Yes"))).toEqual([]);
	expect(ask("AskUserQuestion", labeled("A (Recommended)", "B"), labeled("C", "D"))).toEqual([RULES.recommend]);
	expect(ask("AskUserQuestion", labeled("A", "b (recommended)  "))).toEqual([]);
	// The marker starts or ends the label: one naming it elsewhere recommends nothing.
	expect(ask("AskUserQuestion", labeled("(Recommended) A", "B"))).toEqual([]);
	expect(ask("AskUserQuestion", labeled("A (Recommended) for now", "B"))).toEqual([RULES.recommend]);
	// Codex's options may be absent, null, or empty for a free-form question, or plain strings.
	for (const tool of ["request_user_input", "request_user_input_async"]) {
		expect(ask(tool, { question: "Why?" }, { question: "How?", options: null }, { options: [] })).toEqual([]);
		expect(ask(tool, { options: ["A (Recommended)", "B"] })).toEqual([]);
		expect(ask(tool, { options: ["A", "B"] })).toEqual([RULES.recommend]);
	}
	// Input the tool would refuse anyway passes, as does another tool's.
	expect(broken({ tool: "AskUserQuestion", input: {} })).toEqual([]);
	expect(ask("AskUserQuestion", null, { options: [null, 1] })).toEqual([RULES.recommend]);
	expect(ask("Agent", labeled("A", "B"))).toEqual([]);
});

test.each<[string, string[], boolean]>([
	["I restarted the display. Is the screen on?", ["Yes", "No, still blank", "Not sure"], true],
	["Did the installer finish?", ["No", "Yes, it printed done"], true],
	["Do you see the prompt?", ["Yes", "No", "I don't know"], true],
	// Asking for approval or a preference is a decision, however it is answered.
	["Is it OK to merge?", ["Yes", "No"], false],
	["Should I merge it?", ["Yes", "No"], false],
	["Is the screen on? Merge it now?", ["Yes", "No"], false],
	// So is offering anything but what was seen.
	["Is the screen on?", ["Yes", "Skip"], false],
	["Is the screen on?", ["Yes", "Yes, dimly"], false],
	["Which screen is on?", ["Yes", "No"], false],
])("a yes/no question of fact needs no recommendation: %s %j", (question, labels, passes) => {
	const input = { questions: [{ question, options: labels.map((label) => ({ label })) }] };
	expect(broken({ tool: "AskUserQuestion", input })).toEqual(passes ? [] : [RULES.recommend]);
});

test("pkill and killall are blocked, while --help and pid-based kill pass", () => {
	expect(bash("pkill -f vite")).toEqual([RULES.pkill]);
	expect(bash("killall node")).toEqual([RULES.pkill]);
	expect(bash("/usr/bin/pkill -9 foo")).toEqual([RULES.pkill]);
	expect(bash("bash -c 'pkill foo'")).toEqual([RULES.pkill]);
	expect(bash("printf '%s\\n' vite | xargs pkill -f")).toEqual([RULES.pkill]);
	expect(bash("printf '%s\\n' vite | xargs --replace pkill -f {}")).toEqual([RULES.pkill]);
	expect(bash("printf '%s\\n' node | xargs -n 1 -I {} killall {}")).toEqual([RULES.pkill]);
	expect(bash("pkill --help")).toEqual([]);
	expect(bash("kill -TERM 12345")).toEqual([]);
});

test("stress-ng and stress are blocked, while help and lookups pass", () => {
	expect(bash("stress-ng --cpu 64 --quiet &")).toEqual([RULES.load]);
	expect(bash("/nix/store/abc-stress-ng-0.22.02/bin/stress-ng --cpu 4")).toEqual([RULES.load]);
	expect(bash("quest gate stress --cpu 8")).toEqual([RULES.load]);
	expect(bash("taskset -c 2 stress-ng --cpu 4")).toEqual([RULES.load]);
	expect(bash("taskset -p 700")).toEqual([]);
	expect(bash("taskset -pc 0,2 700")).toEqual([]);
	expect(bash("command -v stress-ng")).toEqual([]);
	expect(bash("command -p -v stress-ng")).toEqual([]);
	expect(bash("command -p stress-ng --cpu 4")).toEqual([RULES.load]);
	expect(bash("stress-ng --help")).toEqual([]);
});

test("a command substitution's commands are checked, and quoted text runs nothing", () => {
	expect(bash('echo "$(git rebase origin/main)"')).toEqual([DENIED_REWRITE]);
	expect(bash("x=`pkill vite`")).toEqual([RULES.pkill]);
	expect(bash("echo 'git rebase origin/main' # git rebase")).toEqual([]);
	expect(bash("cat <<'EOF'\ngit rebase origin/main\nEOF")).toEqual([]);
	expect(bash("git commit -m 'pkill'; git push origin a")).toEqual([refspecHint("refs/heads/a:refs/heads/a")]);
	// ANSI-C quoting escapes its quote, so a later command is still read as one.
	expect(bash("git commit -m $'don\\'t' && git push --force origin a:a")).toEqual([DENIED_REWRITE]);
	// Double quotes keep a backslash before a single quote, which the inner script then escapes.
	expect(bash(`bash -c "echo can\\'t build && git push --force origin a:a"`)).toEqual([DENIED_REWRITE]);
	// A here-string's escaped quote ends no word early.
	expect(bash("git commit -F - <<< $'don\\'t' && git push --force origin a:a")).toEqual([DENIED_REWRITE]);
	expect(bash('git commit -F - <<< "say \\"hi\\"" && git push origin a')).toEqual([
		refspecHint("refs/heads/a:refs/heads/a"),
	]);
	// A continuation inside a quoted script joins its line.
	expect(bash('bash -c "git push origin \\\nrefs/heads/a:refs/heads/a"')).toEqual([]);
});

// Each found by shell-differential.test.ts.
test("a command's own attestation replaces the one its shell inherits", () => {
	expect(bash(`${USER_ASKED} bash -c 'git rebase main'`)).toEqual([]);
	expect(bash(`${USER_ASKED} bash -c 'QUEST_USER_ASKED=0 git rebase main'`)).toEqual([DENIED_REWRITE]);
});

test("a substitution beside a command leaves its directory alone and still checks nested pushes", () => {
	const clone = "git clone https://example.com/a.git";
	expect(bash(`cd /tmp; ${clone} > "$(date)"`)).toEqual([askable(RULES.tempClone)]);
	expect(bash(`echo $(cd /tmp; ${clone})`)).toEqual([askable(RULES.tempClone)]);
	expect(bash(`echo $(cd /tmp; ${clone} > "$(date)")`)).toEqual([askable(RULES.tempClone)]);
	expect(bash(`echo $(cd /tmp); ${clone}`)).toEqual([]);
	expect(powershell(`cd ${TEMP}; $u = 'https://'+'x'; ${clone}`)).toEqual([askable(RULES.tempClone)]);
	const { dir } = repository("a");
	const check = (command: string) => brokenIn({ tool: "Bash", input: { command } }, dir);
	expect(check('git push origin refs/heads/a:refs/heads/a 2> "$(git status)"')).toEqual([]);
	expect(check('git push origin refs/heads/a:refs/heads/a 2> "$(git push)"')).toEqual([
		refspecHint("refs/heads/a:refs/heads/a"),
	]);
	expect(check('git push origin "$(date)"')).toEqual([RULES.refspec]);
});

test.each(["$x = & git", "$x += & git", "[void](git", "[string]$x = git"])(
	"PowerShell's %s after a cd keeps the directory the command runs in",
	(git) => {
		const clone = `cd ${TEMP}; ${git} clone https://example.com/a.git${git.includes("(") ? ")" : ""}`;
		expect(powershell(clone)).toEqual([askable(RULES.tempClone)]);
	},
);

test("Antigravity's shell is checked as Claude Code's", () => {
	expect(broken({ tool: "run_command", input: { CommandLine: "git rebase main" } })).toEqual([
		agyDenial(RULES.rewrite),
	]);
});

/** What `command` breaks in PowerShell, its override hints as a POSIX shell's, so one expectation serves both. */
const powershell = (command: string, cwd = outside) =>
	brokenIn({ tool: "PowerShell", input: { command } }, cwd, null, local).map((rule) =>
		rule.replace(POWERSHELL_USER_ASKED, USER_ASKED),
	);

test("PowerShell is Claude Code's tool of that name and Codex's shell on native Windows alone", () => {
	expect(callSyntax("PowerShell", false, "linux")).toBe("powershell");
	expect(callSyntax("Bash", false, "win32")).toBe("posix");
	expect(callSyntax("run_command", false, "win32")).toBe("powershell");
	expect(callSyntax("Bash", true, "win32")).toBe("powershell");
	expect(callSyntax("Bash", true, "darwin")).toBe("posix");
});

test.each<[string, string]>([
	["git push origin feature", refspecHint("refs/heads/feature:refs/heads/feature")],
	["git push --no-verify origin a:a\r\nls\r\n", askable(RULES.noVerify)],
	["GIT.EXE rebase main", DENIED_REWRITE],
	["Git rebase main", DENIED_REWRITE],
	["& 'C:\\Program Files\\Git\\cmd\\git.exe' push -f origin a:a", DENIED_REWRITE],
	["$out = git push -f origin a:a 2>&1", DENIED_REWRITE],
	["if ($?) {git rebase main}", DENIED_REWRITE],
	["git commit -m @'\ndon't\n'@; git rebase main", DENIED_REWRITE],
	["bash -c 'git rebase main'", DENIED_REWRITE],
	["git push origin HEAD:main", askable(RULES.base)],
	["git clone https://example.com/a.git $env:TEMP\\a", askable(RULES.tempClone)],
	[`git clone https://example.com/a.git \${env:TEMP}\\a`, askable(RULES.tempClone)],
	["cd $env:TEMP; git clone https://example.com/a.git", lost(RULES.tempClone)],
	["Set-Location -Path $env:TEMP\r\ngit clone https://example.com/a.git", lost(RULES.tempClone)],
	["npm.cmd i -g typescript", askable(GLOBAL_INSTALL.other)],
])("PowerShell breaks the rule Bash would, unless the user asked: %j", (command, rule) => {
	expect(powershell(command)).toEqual([rule]);
});

test.each([
	"git push origin refs/heads/a:refs/heads/a",
	"git commit -m 'don''t git rebase' ; git status",
	"git commit -m @'\ngit rebase main; git push\n'@",
	"<# git rebase main #> git status # git rebase main",
	"$tool = 'pkill'",
])("PowerShell runs nothing a rule covers: %j", (command) => {
	expect(powershell(command)).toEqual([]);
});

test("PowerShell attests that the user asked for the one command right after the statement", () => {
	const rebase = "git rebase main";
	for (const command of [
		`${POWERSHELL_USER_ASKED} ${rebase}`,
		`$env:QUEST_USER_ASKED='1'; ${rebase}`,
		`$env:QUEST_USER_ASKED = "1"\r\n${rebase}\r\n`,
		`$Env:quest_user_asked=1;${rebase}`,
		`cd C:\\a; ${POWERSHELL_USER_ASKED} ${rebase}`,
		`${POWERSHELL_USER_ASKED} bash -c '${rebase}'`,
		// The substitution runs first, but the statement is for the push.
		`${POWERSHELL_USER_ASKED} git push -f origin "$(git branch --show-current):a"`,
	])
		expect([command, powershell(command)]).toEqual([command, []]);
	for (const command of [
		`${POWERSHELL_USER_ASKED} ${rebase}; ${rebase}`,
		`${POWERSHELL_USER_ASKED} git fetch; ${rebase}`,
		`${POWERSHELL_USER_ASKED} $env:OTHER = '1'; ${rebase}`,
		`${POWERSHELL_USER_ASKED} git push origin "$(${rebase}):refs/heads/a"`,
		`$env:QUEST_USER_ASKED = '0'; ${rebase}`,
		`$env:QUEST_USER_ASKED = '1' + ''; ${rebase}`,
		`Write-Output "${POWERSHELL_USER_ASKED}"; ${rebase}`,
		// PowerShell runs a POSIX assignment prefix as a program.
		`${USER_ASKED} ${rebase}`,
	])
		expect([command, powershell(command)]).toEqual([command, [DENIED_REWRITE]]);
	expect(bash(`${POWERSHELL_USER_ASKED} ${rebase}`)).toEqual([DENIED_REWRITE]);
});

test("what follows a PowerShell string its script's own quote ends is checked too", () => {
	const script = `\`g\`it c'ommit' '-m' "git rebase main; pkill node && git push --force"`;
	expect(powershell(`cmd /c"${script}"`).sort()).toEqual([RULES.refspec, DENIED_REWRITE, RULES.pkill].sort());
	expect(powershell('cmd /c"git commit -m `"git rebase main; pkill node && git push --force`""')).toEqual([]);
	expect(powershell('cmd /c git commit -m "git rebase main; pkill node && git push --force"')).toEqual([]);
});

test("an assignment between a cd and its push keeps the directory the push runs in", () => {
	const sum = repository("a", "trunk").dir;
	expect(powershell(`cd '${sum}'; $m = 'a' + 'b'; git push origin HEAD:trunk`)).toEqual([askable(RULES.base)]);
	const { dir } = repository("a", "trunk");
	const command = (branch: string) => `cd '${dir}'; $env:GIT_TRACE = '0'; git push origin HEAD:${branch}`;
	expect(powershell(command("trunk"))).toEqual([askable(RULES.base)]);
	expect(powershell(command("main"))).toEqual([]);
});

test.each<[command: string, hint: string | null]>([
	["git push", "refs/heads/quest/a:refs/heads/quest/a"],
	["Git.exe push -u origin HEAD\r\nls", "refs/heads/quest/a:refs/heads/quest/a"],
	["$env:QUEST_USER_ASKED='1'; git push; ls", "refs/heads/quest/a:refs/heads/quest/a"],
	[`\${env:QUEST_USER_ASKED} = '1'; git push`, "refs/heads/quest/a:refs/heads/quest/a"],
	["$env:GIT_DIR='C:\\b'; git push", null],
	["cd C:\\b; git push", null],
	["$out = git push", "refs/heads/quest/a:refs/heads/quest/a"],
	["git push `\r\n origin", "refs/heads/quest/a:refs/heads/quest/a"],
])("PowerShell denies every bare push with an explicit refspec hint when known: %j", (command, hint) => {
	const { dir } = repository("quest/a");
	expect(powershell(command, dir)).toEqual([hint === null ? RULES.refspec : refspecHint(hint)]);
});

test("Bash reads a CRLF script's rules and follows quoted Windows paths", () => {
	const { dir } = repository("a", "trunk");
	const command = "git push -u origin HEAD\r\ngh pr view\r\n";
	expect(brokenIn({ tool: "Bash", input: { command } }, dir)).toEqual([refspecHint("refs/heads/a:refs/heads/a")]);
	expect(bash("git rebase\r\n")).toEqual([DENIED_REWRITE]);
	expect(bash("git push origin a:a --no-verify\r\nls")).toEqual([askable(RULES.noVerify)]);
	expect(bash("cat <<'EOF'\r\ngit rebase main\r\nEOF\r\ngit status\r\n")).toEqual([]);
	expect(bash("git -C '\\tmp' clone https://example.com/a.git")).toEqual([lost(RULES.tempClone)]);
});

test.each([
	"pwsh -Command 'git rebase main'",
	"pwsh -NoProfile -c git rebase main",
	"powershell -Command git --config-env key=NAME rebase main",
	"powershell.exe -c 'if ($true) {git rebase main}'",
	"cmd /c git rebase main",
	"cmd //c git rebase main",
	'cmd.exe /d /s /C "git rebase main"',
	// Neither an apostrophe nor `#` keeps an operator as text in cmd.
	`cmd /c "git commit -m don't & git rebase main"`,
	'cmd /k"git log # & git rebase main"',
	"pwsh -Command 'cmd /c git rebase main'",
	`cmd /c '"C:\\Program Files"\\Git\\cmd\\git.exe rebase main'`,
	"cmd /c pwsh -c git rebase main",
	"git --config-env key=NAME rebase main",
])("nested command is checked under either parent shell: %s", (line) => {
	expect(bash(line)).toEqual([DENIED_REWRITE]);
	expect(powershell(line)).toEqual([DENIED_REWRITE]);
});

test("PowerShell braced assignment attests only the next command and file arguments stay data", () => {
	const asked = "$" + "{env:QUEST_USER_ASKED}";
	expect(powershell(`${asked} = '1'; git rebase main`)).toEqual([]);
	expect(powershell(`${asked} = '1'; git status; git rebase main`)).toEqual([DENIED_REWRITE]);
	expect(powershell("pwsh -File a.ps1 -Command 'git rebase main'")).toEqual([]);
	expect(bash("git -C/tmp clone project")).toEqual([askable(RULES.tempClone)]);
});

test("emergency unreviewed landing and its forge decision need the user's explicit request", () => {
	expect(bash("quest pr land 7 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --allow-unreviewed")).toEqual([
		askable(RULES.landPick),
	]);
	expect(bash(`${USER_ASKED} quest pr land 7 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --allow-unreviewed`)).toEqual([]);
	expect(
		bash('gh pr comment 7 --body "Maintainer decision: land unreviewed aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"'),
	).toEqual([askable(RULES.landPick)]);
	expect(
		bash(
			`${USER_ASKED} gh api repos/example/project/issues/7/comments -f body="Maintainer decision: land unreviewed aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"`,
		),
	).toEqual([]);
});

const SHA = "a1".repeat(20);
const PICK = `Maintainer decision: land ${SHA}`;

test.each([
	`quest pr land --pick 5 ${SHA}`,
	`quest pr land --pick 5 ${SHA} --squash`,
	`quest --root ../other pr land --pick 5 ${SHA}`,
	`bun run --silent quest pr land --pick 5 ${SHA}`,
	`nix run github:kixel-ai/quest/v0.39.40 -- pr land --pick 5 ${SHA}`,
	`nix run --refresh .#quest pr land --pick 5 ${SHA}`,
	`nix run github:kixel-ai/quest --refresh -- pr land --pick 5 ${SHA}`,
	`quest gate quest pr land --pick 5 ${SHA}`,
	`sh -c 'quest pr land --pick 5 ${SHA}'`,
	'quest pr land --pick 5 "$(git rev-parse HEAD)"',
	`quest pr land 5 ${SHA} --direct`,
	"quest review accept 5 --reason ok --user-asked",
	"quest review --root . accept 5 --user-asked --reason ok",
	"quest pr decide 5 --by maintainer --text ok",
	"quest pr decide 5 --by=maintainer --text ok",
	"quest pr decide 5 --settle-afk --index 2",
	"quest pr decide 5 --index=2 --settle-afk",
	"quest pr decide 5 --settle 2:0a1b2c3d",
	"quest pr decide 5 --settle=2:0a1b2c3d",
	"quest pr decide --settle 5",
	'quest pr decide 5 --settle "$TOKEN" --text ok',
	"quest pr decide 5 --settle 2:0a1b2c3d --by maintainer",
	"quest pr decide 5 --settle 2:0a1b2c3d --by orchestrator --by=maintainer",
	'quest pr decide 5 --settle 2:0a1b2c3d --text "--by orchestrator"',
	"quest pr decide 5 --by maintainer --text --settle",
	"quest pr hold 5 --interrupt-queue",
	'quest pr comment 5 --body "Maintainer decision: takeover"',
	'quest pr comment 5 --body "**maintainer decision** take over"',
	"gh pr merge 5",
	"gh -R o/r pr merge --auto 5",
	"gh api repos/o/r/pulls/5/merge -X PUT",
	"gh api -iX PUT repos/o/r/pulls/5/merge",
	"gh api -X=PUT repos/o/r/pulls/5/merge",
	"gh api -X PUT -q .merged repos/o/r/pulls/5/merge",
	"gh api -X PUT -- repos/o/r/pulls/5/merge",
	"gh api -X PUT 'repos/o/r/pulls/5/merge?a=1'",
	"gh api -X PUT https://api.github.com/repos/o/r/pulls/5/merge?a=1",
	'gh api /graphql -f query="mutation { mergePullRequest(input: {}) { clientMutationId } }"',
	'gh issue comment 5 --body "Maintainer decision: rename the flag"',
	'gh api repos/o/r/issues/5/comments -f body="Maintainer decision: takeover"',
	`quest pr decide 5 --comment --by maintainer --text "land ${SHA}"`,
	`quest pr decide 5 --comment --by=maintainer --text="land unreviewed ${SHA}"`,
	'quest pr decide 5 --comment --by maintainer --text "land $(git rev-parse HEAD)"',
	`quest pr comment 5 --body "${PICK}"`,
	`gh pr comment 5 --body "${PICK}"`,
	`gh pr comment 5 --body="**Maintainer decision:** land unreviewed ${SHA}"`,
	`gh pr comment 5 -b "${PICK}"`,
	`gh pr -R o/r comment 5 -b "${PICK}"`,
	`gh --repo o/r pr comment 5 -b "${PICK}"`,
	`gh api graphql -f query='mutation { addComment(input: { subjectId: "X", body: "${PICK}" }) { clientMutationId } }'`,
	`gh api graphql -f query='mutation($text: String!) { addComment(input: { subjectId: "X", body: $text }) { clientMutationId } }' -f text="${PICK}"`,
	`gh api graphql -f query='mutation($text: String!) { addComment(input: { subjectId: "X", body: $text }) { clientMutationId } }' -F text="${PICK}"`,
	`gh api graphql -f query='mutation($text: String!) { addComment(input: { subjectId: "X", body: $text }) { clientMutationId } }' -ftext="${PICK}"`,
	`gh api graphql -f query='mutation($text: String!) { addComment(input: { subjectId: "X", body: $text }) { clientMutationId } }' -Ftext="${PICK}"`,
	`gh api graphql --raw-field=query='mutation($body: String!) { addComment(input: { subjectId: "X", body: $body }) { clientMutationId } }' --raw-field=body="${PICK}"`,
	`gh issue comment 5 -b"${PICK}"`,
	`gh pr comment 5 -b "Maintainer decision: land $SHA"`,
	`gh api repos/o/r/issues/5/comments -f body="${PICK}"`,
	`gh api repos/o/r/issues/5/comments --raw-field=body="${PICK}"`,
	`gh pr comment 5 --body-file - <<'EOF'\n${PICK}\nEOF`,
	`gh pr comment 5 -F - <<< "${PICK}"`,
	"gh pr comment 5 --body-file missing.md",
])("only the user can authorize this command: %s", (command) => {
	denies(RULES.landPick, command);
});

test("here-document comment bodies require attestation, including JSON and multiple documents", () => {
	for (const command of [
		`cat <<'EOF' | gh pr comment 5 -F -\n${PICK}\nEOF`,
		`gh api repos/o/r/issues/5/comments --input - <<'EOF'\n{"body":"${PICK}"}\nEOF`,
		`printf harmless > note.md <<'EOF'\nnot a decision\nEOF\ngh pr comment 5 -F - <<'EOF'\n${PICK}\nEOF`,
	])
		expect(bash(command)).toEqual([askable(RULES.landPick)]);
});

test("raw GraphQL mutations stay guarded when their input is piped", () => {
	for (const [command, rule] of [
		[
			`cat <<'EOF' | gh api graphql -F query=@-\nmutation { mergePullRequest(input: {}) { clientMutationId } }\nEOF`,
			RULES.landPick,
		],
		[
			`printf '{"query":"mutation { updatePullRequest(input: {}) { clientMutationId } }"}' | gh api /graphql --input -`,
			RULES.ghPrEdit,
		],
		[
			`printf 'mutation { mergePullRequest(input: {}) { clientMutationId } }' | gh api https://api.github.com/graphql -F query=@/dev/stdin`,
			RULES.landPick,
		],
		[
			`printf 'mutation { updatePullRequest(input: {}) { clientMutationId } }' | gh api https://api.github.com/graphql --input /dev/stdin`,
			RULES.ghPrEdit,
		],
	] as const)
		expect(bash(command)).toEqual([askable(rule)]);
});

test("the user's asking covers the one command that lands or posts", () => {
	for (const [before, command] of [
		["git fetch && ", `quest pr land 5 ${SHA} --pick`],
		[`echo "${PICK}" | `, "gh pr comment 5 -F -"],
		[`printf '{"body":"${PICK}"}' | `, "gh api repos/o/r/issues/5/comments --input -"],
	] as const) {
		expect([command, bash(before + command)]).toEqual([command, [askable(RULES.landPick)]]);
		expect([command, bash(`${USER_ASKED} ${before}${command}`)]).toEqual([command, [askable(RULES.landPick)]]);
		expect([command, bash(`${before}${USER_ASKED} ${command}`)]).toEqual([command, []]);
	}
});

test.each([
	`quest pr land 5 ${SHA}`,
	`nix run github:kixel-ai/quest -- pr land 5 ${SHA}`,
	`nix run nixpkgs#hello -- quest pr land 5 ${SHA}`,
	`quest pr land --squash 5 ${SHA}`,
	"quest pr land --help",
	`echo "quest pr land 5 ${SHA}"`,
	`git commit -m "${PICK}"`,
	`quest pr view 5`,
	'quest pr decide 5 --by agent --text "land the flag as is"',
	`quest pr decide 5 --comment --by orchestrator --text "land ${SHA}"`,
	'gh pr comment 5 --body "Orchestrator decision: rename the flag before landing"',
	"quest pr decide 5 --settle-afk",
	"quest pr decide 5 --by maintainer --settle-afk",
	"quest pr decide 5 --settle",
	"quest pr decide 5 --settle --by maintainer",
	"quest pr decide 5 --settle --by orchestrator",
	"quest pr decide 5 --settle 2:0a1b2c3d --by orchestrator --text ok",
	"quest pr decide 5 --by=orchestrator --settle=2:0a1b2c3d",
	"quest pr hold 5",
	"quest review accept 5 --reason ok --orchestrator",
	"gh pr merge --help",
	"gh pr merge 5 --disable-auto",
	'quest pr comment 5 --body "Orchestrator decision: keep the flag"',
	`gh pr comment 5 --body "The gate asks for a ${PICK} comment."`,
	`gh pr comment 5 --body "Fixed.\nMaintainer decision: quoted"`,
	// Raw PR-body edits are governed by quest pr edit, even when their text resembles a landing comment.
	`gh api repos/o/r/issues/5/comments`,
])("%s records no pick", (command) => {
	expect(bash(command)).toEqual([]);
});

test("gh pr edit body flags are denied while title-only edits and an asked raw edit pass", () => {
	for (const command of [
		"gh pr edit 5 --body text",
		"gh pr edit 5 --body-file body.md",
		"gh pr edit 5 -btext",
		"gh pr edit 5 -Fbody.md",
		"gh --repo o/r pr edit 5 --body=text",
		"gh api repos/o/r/pulls/5 -X PATCH -f body=text",
		"gh api -iX PATCH repos/o/r/pulls/5 -f body=text",
		"gh api -iX PATCH repos/o/r/issues/5 -f body=text",
		"gh api -X=PATCH repos/o/r/pulls/5 -f body=text",
		"gh api -X PATCH -q .title repos/o/r/pulls/5 -f body=text",
		"gh api -X PATCH -- repos/o/r/pulls/5 -f body=text",
		"gh api -X PATCH 'repos/o/r/pulls/5?a=1' -f body=text",
		'gh api /graphql -f query="mutation { updatePullRequest(input: {}) { clientMutationId } }"',
	])
		expect(bash(command), command).toEqual([askable(RULES.ghPrEdit)]);
	for (const command of [
		"gh pr edit 5 --title '-b text'",
		'gh pr edit 5 -tb "Title"',
		"gh pr edit 5 --add-assignee -b",
		"gh pr edit 5 -- --body text",
		"gh pr edit 5 --base main",
		'gh pr edit 5 -t"Fix parser"',
		"gh pr edit 5 -Rfoo/bar --add-label x",
		`${USER_ASKED} gh pr edit 5 --body text`,
	])
		expect(bash(command), command).toEqual([]);
});

test("issue PATCH checks only body-capable fields and input", () => {
	const dir = tempDir();
	writeFileSync(join(dir, "body.json"), JSON.stringify({ body: "text" }));
	writeFileSync(join(dir, "state.json"), JSON.stringify({ state: "closed" }));
	const run = (command: string) => brokenIn({ tool: "Bash", input: { command } }, dir, null, local);
	const denied = [askable(RULES.ghPrEdit)];
	for (const command of [
		"gh api -X PATCH repos/o/r/issues/5 -f body=text",
		"gh api -X PATCH repos/o/r/issues/5 -F body=true",
		"gh api -X PATCH repos/o/r/issues/5 -fbody=text",
		"gh api -X PATCH repos/o/r/issues/5 -Fbody=text",
		"gh api -X PATCH repos/o/r/issues/5 -sF body=text",
		"gh api -X PATCH repos/o/r/issues/5 --raw-field=body=text",
		"gh api -X PATCH repos/o/r/issues/5 --input body.json",
		"gh api -X PATCH repos/o/r/issues/5 --input missing.json",
		`gh api -X PATCH repos/o/r/issues/5 --input - <<'EOF'\n{"body":"text"}\nEOF`,
		`gh api -X PATCH repos/o/r/issues/5 --input - <<< "$json"`,
	])
		expect(run(command), command).toEqual(denied);
	for (const command of [
		"gh api -X PATCH repos/o/r/issues/5 -f state=closed",
		"gh api -X PATCH repos/o/r/issues/5 -f 'labels[]=bug'",
		"gh api -X PATCH repos/o/r/issues/5 --field title=text",
		"gh api -X PATCH repos/o/r/issues/5 --input state.json",
		`gh api -X PATCH repos/o/r/issues/5 --input - <<'EOF'\n{"state":"closed"}\nEOF`,
	])
		expect(run(command), command).toEqual([]);
	expect(run("gh api -X PATCH repos/o/r/pulls/5 -f state=closed")).toEqual(denied);
});

test("gh pr merge stays guarded with option-looking values before the command", () => {
	for (const command of [
		"gh pr -t 5 merge 12",
		"gh pr --subject --disable-auto merge 12",
		"gh pr -t --help merge 12",
		"gh -t --help pr merge 12",
		"gh pr -m 5 merge",
		"gh pr --auto 5 merge",
		"gh pr merge 5 --disable-auto --disable-auto=false",
		"gh pr merge 5 --help=false",
		"gh pr merge 5 -h=false",
		"gh -X PUT api repos/o/r/pulls/5/merge",
		"gh pr -m merge 5",
		"gh pr -a merge 5",
		"gh pr -r merge",
		"gh -m pr merge 5",
		"gh -a pr merge 5",
		"gh -r pr merge",
	])
		expect(bash(command), command).toEqual([askable(RULES.landPick)]);
});

test("a pick in a file is read before it is posted, from where the command runs", () => {
	const dir = tempDir();
	mkdirSync(join(dir, "sub"));
	writeFileSync(join(dir, "pick.md"), `${PICK}\n\nIt is fine.\n`);
	writeFileSync(join(dir, "sub", "pick.json"), `\n  ${JSON.stringify({ body: PICK })}`);
	writeFileSync(
		join(dir, "sub", "graphql.json"),
		JSON.stringify({
			query: 'mutation($text: String!) { addComment(input: {subjectId: "X", body: $text}) { clientMutationId } }',
			variables: { text: PICK },
		}),
	);
	writeFileSync(join(dir, "sub", "merge.graphql"), "mutation { mergePullRequest(input: {}) { clientMutationId } }\n");
	writeFileSync(join(dir, "sub", "update.graphql"), "mutation { updatePullRequest(input: {}) { clientMutationId } }\n");
	writeFileSync(
		join(dir, "sub", "graphql-inline.json"),
		JSON.stringify({
			query: `mutation { addComment(input: {subjectId: "X", body: "${PICK}"}) { clientMutationId } }`,
		}),
	);
	writeFileSync(join(dir, "note.md"), `Fixed.\n\n${PICK}\n`);
	writeFileSync(join(dir, "old.md"), "Fixed.\n");
	writeFileSync(join(dir, "large.md"), `${PICK}\n${"x".repeat(300_000)}`);
	const run = (command: string) => brokenIn({ tool: "Bash", input: { command } }, dir, null, local);
	for (const [command, rule] of [
		["cd sub && gh api /graphql -F query=@merge.graphql", RULES.landPick],
		["cd sub && gh api /graphql -F query=@update.graphql", RULES.ghPrEdit],
		[`pushd / && cd '${join(dir, "sub")}' && gh api /graphql -F query=@merge.graphql`, RULES.landPick],
	] as const)
		expect([command, run(command)]).toEqual([command, [askable(rule)]]);
	// A file named relative to an unknown directory cannot be read, and an absolute one still can.
	expect(run("pushd sub && gh api /graphql -F query=@merge.graphql")).toEqual([
		lost(RULES.landPick),
		lost(RULES.ghPrEdit),
	]);
	expect(run("pushd sub && gh pr comment 5 --body-file ../note.md")).toEqual([lost(RULES.landPick)]);
	expect(run("pushd sub && quest pr comment 5 --body-file ../note.md")).toEqual([lost(RULES.landPick)]);
	expect(run("pushd sub && gh pr comment 5 -F - < ../note.md")).toEqual([lost(RULES.landPick)]);
	expect(run(`pushd sub && gh pr comment 5 --body-file '${join(dir, "note.md")}'`)).toEqual([]);
	expect(run(`pushd sub && gh pr comment 5 --body-file '${join(dir, "pick.md")}'`)).toEqual([lost(RULES.landPick)]);
	for (const command of [
		"gh pr comment 5 --body-file pick.md",
		"gh pr comment 5 --body-file=pick.md",
		"gh pr comment 5 -Fpick.md",
		"gh pr comment 5 -F - < pick.md",
		"gh pr comment 5 --body-file - < missing.md",
		"gh api repos/o/r/issues/5/comments -F body=@pick.md",
		"cd sub && gh api repos/o/r/issues/5/comments --input pick.json",
		"cd sub && gh api graphql --input graphql.json",
		"cd sub && gh api graphql --input graphql-inline.json",
	])
		expect([command, run(command)]).toEqual([command, [askable(RULES.landPick)]]);
	for (const [command, expected] of [
		["gh pr comment 5 -F - --body-file old.md < missing.md", [RULES.ghBodyFile]],
		["gh pr comment 5 --body-file old.md -F - < missing.md", [askable(RULES.landPick)]],
	] as const)
		expect([command, run(command)]).toEqual([command, expected]);
	// The line can replace what the file holds now.
	for (const command of [
		`printf '%b' "$TEXT" > old.md && gh pr comment 5 --body-file old.md`,
		"cd sub; decode > ../old.md; gh pr comment 5 -F ../old.md",
		"(decode; true) > old.md; gh pr comment 5 -F old.md",
		"decode > old.md; bash -c 'gh api repos/o/r/issues/5/comments -F body=@old.md'",
	])
		expect([command, run(command)]).toEqual([command, [askable(RULES.landPick)]]);
	// Windows' Git Bash writes a drive as `/d/` and its temp directory as `/tmp`.
	const bashed = join(dir, "old.md")
		.replaceAll("\\", "/")
		.replace(/^([A-Z]):/i, (_, drive) => `/${drive.toLowerCase()}`);
	expect(run(`gh pr comment 5 --body-file ${bashed}`)).toEqual([]);
	expect(run(`gh pr comment 5 --body-file ${bashed.replace("old", "pick")}`)).toEqual([askable(RULES.landPick)]);
	for (const command of [
		"gh pr comment 5 --body-file note.md",
		// GitHub refuses a comment this long.
		"gh pr comment 5 --body-file large.md",
	])
		expect([command, run(command)]).toEqual([command, []]);
	expect(run("gh pr edit 5 --body-file pick.md")).toEqual([askable(RULES.ghPrEdit)]);
});

test("PowerShell lands and approves only what the user asked for", () => {
	const denied = [askable(RULES.landPick)];
	expect(powershell(`quest pr land 5 ${SHA} --pick`)).toEqual(denied);
	expect(powershell(`gh pr comment 5 --body '${PICK}'`)).toEqual(denied);
	expect(powershell(`${POWERSHELL_USER_ASKED} quest pr land 5 ${SHA} --pick`)).toEqual([]);
	expect(powershell(`${POWERSHELL_USER_ASKED} gh pr comment 5 --body '${PICK}'`)).toEqual([]);
	expect(powershell(`quest pr land 5 ${SHA}`)).toEqual([]);
});

const foreign = "https://github.com/Elsewhere/project/pull/7";
const writes = [
	"gh issue comment -R elsewhere/project 7 --body hi",
	"gh issue create --repo=github.com/elsewhere/project",
	"gh --repo elsewhere/project pr create",
	"gh pr create -f -R elsewhere/project",
	"gh pr create -fR elsewhere/project",
	"gh pr -Relsewhere/project comment 7",
	`gh pr review --approve ${foreign}`,
	`gh pr review -a ${foreign}`,
	"gh pr -b LGTM review 5 -R elsewhere/project",
	"gh pr -b --help review 5 -R elsewhere/project",
	`gh pr -a ${foreign} review`,
	"gh issue reopen 7 -R elsewhere/project -cthanks",
	"gh pr reopen 7 -R elsewhere/project --comment --help",
	"gh issue comment https://github.com/elsewhere/project/issues/7",
	"gh api -X POST repos/elsewhere/project/issues",
	"gh api repos/elsewhere/project/issues/7/comments -f body=text",
	"gh api -sF body=text repos/elsewhere/project/issues/7/comments",
	"gh api /repos/elsewhere/project/pulls/7/reviews --input -",
	"gh api --method=PATCH repos/elsewhere/project/pulls/7",
	"gh api -XDELETE /repos/elsewhere/project/issues/comments/7",
	`bun run --silent quest --root . pr comment ${foreign} --body hi`,
	`quest gate quest pr edit ${foreign}`,
	...["comment", "edit", "decide", "caused-by", "ready", "hold", "release", "land", "park", "handoff"].map(
		(command) => `quest pr ${command} ${foreign}`,
	),
];

test.each(["Bash", "PowerShell"])("%s checks GitHub writes and honors only a command's own approval", (tool) => {
	const cwd = initRepository();
	configure(cwd, { "remote.origin.url": "git@github.com:Mine/project.git" });
	const env = githubEnv();
	const run = (command: string) => brokenIn({ tool, input: { command } }, cwd, null, env);
	const prefix = tool === "Bash" ? USER_ASKED : POWERSHELL_USER_ASKED;
	const externalDenied = [askable(RULES.externalOrg).replace(USER_ASKED, prefix)];
	for (const command of writes) {
		const denied = [
			askable(RULES.externalOrg),
			...(command === "gh api --method=PATCH repos/elsewhere/project/pulls/7" ? [askable(RULES.ghPrEdit)] : []),
		].map((rule) => rule.replace(USER_ASKED, prefix));
		expect(run(command), command).toEqual(denied);
		expect(run(`${prefix} ${command}`), command).toEqual([]);
	}
	expect(run(`${prefix} ${writes[0]}; ${writes[1]}`)).toEqual(externalDenied);
	for (const command of [
		"gh pr comment 7",
		"gh pr create -R MINE/another",
		"gh api repos/mine/project/issues/7/comments --field body=text",
		`gh pr comment 7 --body ${foreign}`,
		`gh pr reopen 7 --comment "${foreign} is fixed"`,
		`gh issue reopen 7 -c ${foreign}`,
		`quest pr comment 7 --body ${foreign}`,
		`gh issue view -R elsewhere/project 7`,
		"gh api repos/elsewhere/project/issues/7/comments",
		"gh api repos/elsewhere/project/pulls --method GET -F page=2",
		`quest pr status ${foreign}`,
		`quest pr view ${foreign}`,
		`quest pr comment https://github.com/mine/project/pull/7`,
		"quest pr hold 7",
	])
		expect(run(command), command).toEqual([]);
});

test("a fork's gh base and GH_REPO select targets without authorizing them", () => {
	const cwd = initRepository();
	configure(cwd, {
		"remote.origin.url": "https://github.com/mine/fork.git",
		"remote.upstream.url": "git@github.com:elsewhere/project.git",
	});
	const env = githubEnv();
	const allowed = githubEnv(["ELSEwhere"]);
	const run = (command: string, host: NodeJS.ProcessEnv = env, tool = "Bash") =>
		brokenIn({ tool, input: { command } }, cwd, null, host);
	const denied = [askable(RULES.externalOrg)];
	const check = () => {
		for (const command of [
			"gh issue create",
			"gh pr create",
			"gh pr comment 7",
			"gh api repos/{owner}/{repo}/issues -f title=x",
		]) {
			expect(run(command), command).toEqual(denied);
			expect(run(command, allowed), command).toEqual([]);
		}
		expect(run("gh issue create -R mine/fork")).toEqual([]);
		expect(run("quest pr comment 7")).toEqual([]);
	};
	check();
	configure(cwd, { "remote.origin.gh-resolved": "base" });
	expect(run("gh pr create")).toEqual([]);
	const target = { ...env, GH_REPO: "elsewhere/project" };
	expect(run("gh pr create", target)).toEqual(denied);
	for (const group of ["issue", "pr"])
		expect(run(`gh ${group} reopen 7 --comment https://github.com/mine/fork/issues/8`, target)).toEqual(denied);
	expect(run("gh pr create -Rmine/fork", target)).toEqual([]);
	expect(run("GH_REPO=elsewhere/project sh -c 'gh issue create'")).toEqual(denied);
	expect(run("GH_REPO=mine/fork sh -c 'export GH_REPO=elsewhere/project; gh issue create'")).toEqual(denied);
	expect(run("export GH_REPO=elsewhere/project; gh pr create")).toEqual(denied);
	expect(run("$env:GH_REPO='elsewhere/project'; gh pr comment 7", env, "PowerShell")).toEqual([
		askable(RULES.externalOrg).replace(USER_ASKED, POWERSHELL_USER_ASKED),
	]);
	expect(run("GH_REPO=mine/fork gh issue create", target)).toEqual([]);
	expect(run("gh issue create", { ...allowed, GH_REPO: target.GH_REPO })).toEqual([]);
	execFileSync("git", ["-C", cwd, "config", "--unset", "remote.origin.gh-resolved"]);
	configure(cwd, {
		"remote.parent.url": "https://github.com/elsewhere/project.git",
		"remote.parent.gh-resolved": "base",
	});
	execFileSync("git", ["-C", cwd, "remote", "remove", "upstream"]);
	check();
	expect(run(`quest pr comment ${foreign}`, allowed)).toEqual([]);
});

test("gh is judged by the checkout a literal cd enters, and an implicit write refused where one is unknown", () => {
	const repo = initRepository();
	configure(repo, { "remote.origin.url": "https://github.com/mine/project.git" });
	const env = githubEnv();
	const start = tempDir();
	const run = (command: string) => brokenIn({ tool: "Bash", input: { command } }, start, repo, env);
	const entered = `cd "${repo}" && git status && gh pr create`;
	expect(run(entered)).toEqual([]);
	configure(repo, { "remote.upstream.url": "https://github.com/elsewhere/project.git" });
	expect(run(entered)).toEqual([askable(RULES.externalOrg)]);
	for (const move of ['cd "$WT"', 'cd "$(git rev-parse --show-toplevel)"', "pushd /", "cd -"]) {
		expect(run(`${move} && gh pr create`), move).toEqual([lost(RULES.externalOrg)]);
		for (const command of ["gh pr create -R mine/project", "gh pr view 7", "GH_REPO=mine/project gh pr comment 7"])
			expect(run(`${move} && ${command}`), command).toEqual([]);
	}
});

test("invalid authorizedOrgs fails loudly on a write and leaves reads alone", () => {
	for (const invalid of [null, "elsewhere", [5], [""], [" "], ["owner/repo"]]) {
		const env = githubEnv(invalid);
		const run = (command: string) => brokenIn({ tool: "Bash", input: { command } }, outside, null, env);
		expect(() => run(`quest pr comment ${foreign}`)).toThrow("authorizedOrgs");
		expect(run(`quest pr status ${foreign}`)).toEqual([]);
	}
});

test("bare pushes are uniformly refused with the exact explicit refspec across harnesses", () => {
	const { dir } = repository("quest/a");
	const checkBash = (command: string) => brokenIn({ tool: "Bash", input: { command } }, dir);
	const checkAgy = (command: string) => brokenIn({ tool: "run_command", input: { CommandLine: command } }, dir);
	for (const [command, expectedRefspec] of [
		["git push", "refs/heads/quest/a:refs/heads/quest/a"],
		["git push origin", "refs/heads/quest/a:refs/heads/quest/a"],
		["git push -u origin HEAD", "refs/heads/quest/a:refs/heads/quest/a"],
		["git push origin @", "refs/heads/quest/a:refs/heads/quest/a"],
		["git push origin feature", "refs/heads/feature:refs/heads/feature"],
		["true && git push origin feature", "refs/heads/feature:refs/heads/feature"],
		['QUEST_FOO="a push b" git push origin feat', "refs/heads/feat:refs/heads/feat"],
		["git push -- -foo feat", "refs/heads/feat:refs/heads/feat"],
	] as const) {
		for (const denials of [checkBash(command), checkAgy(command)]) {
			expect(denials, command).toHaveLength(1);
			expect(denials[0], command).toStartWith(RULES.refspec);
			expect(denials[0], command).toContain(expectedRefspec);
		}
	}
	// Nearest harmless explicit pushes still pass.
	for (const command of [
		"git push origin refs/heads/quest/a:refs/heads/quest/a",
		"git push -u origin refs/heads/quest/a:refs/heads/quest/a",
		"git push origin HEAD:refs/heads/quest/a",
		"git push origin --delete feature",
		"git push --tags origin",
		"git push --help",
	]) {
		expect(checkBash(command), command).toEqual([]);
		expect(checkAgy(command), command).toEqual([]);
	}
});

test("wrapper chdir options preserve target directories for tempClone, base, and reachedRoot", () => {
	const quest = repository("a", "trunk").dir;
	writeFileSync(join(quest, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	const other = repository("a", "main").dir;
	const url = "https://example.com/a.git";
	// Wrapper chdir into /tmp is caught by tempClone.
	for (const command of [
		`env -C /tmp git clone ${url} .`,
		`env --chdir /tmp git clone ${url} .`,
		`env --chdir=/tmp git clone ${url} .`,
		`env -C/tmp git clone ${url} .`,
		`env -iC /tmp git clone ${url} .`,
		`env -C /tmp -S 'git clone ${url} .'`,
		`env -S '-C /tmp git clone ${url} .'`,
		`env -C /tmp sh -c 'git clone ${url} .'`,
		`sudo -D /tmp git clone ${url} .`,
		`sudo --chdir /tmp git clone ${url} .`,
		`sudo --chdir=/tmp git clone ${url} .`,
		`sudo -D/tmp git clone ${url} .`,
		`sudo -nD /tmp git clone ${url} .`,
		`bun -C /tmp run quest gate git clone ${url} .`,
		`bun --cwd=/tmp run --silent quest gate git clone ${url} .`,
	])
		expect(brokenIn({ tool: "Bash", input: { command } }, quest), command).toEqual([askable(RULES.tempClone)]);
	// Wrapper chdir to an unknown directory fails closed for tempClone.
	expect(brokenIn({ tool: "Bash", input: { command: `env -C '$DIR' git clone ${url} .` } }, quest)).toEqual([
		lost(RULES.tempClone),
	]);
	// Wrapper chdir into a Quest repo from outside is found by reachedRoot and judged by its own default branch.
	const q = quest.replaceAll("\\", "/");
	for (const command of [
		`env -C '${q}' git push --force origin refs/heads/a:refs/heads/a`,
		`env --chdir='${q}' git rebase main`,
		`sudo -D '${q}' git rebase main`,
		`sudo --chdir '${q}' git rebase main`,
		`bun -C '${q}' run quest pr land 1 ${SHA} --pick`,
		`bun --cwd '${q}' run --silent quest pr land 1 ${SHA} --pick`,
		`bun run --cwd='${q}' quest pr land 1 ${SHA} --pick`,
		`bun --cwd '${q}' quest pr land 1 ${SHA} --pick`,
		`bun -C '${q}' quest pr land 1 ${SHA} --pick`,
	]) {
		expect(reachedRoot({ tool: "Bash", input: { command } }, outside), command).toBe(quest);
		expect(brokenIn({ tool: "Bash", input: { command } }, outside, quest).length, command).toBeGreaterThan(0);
	}
	expect(
		brokenIn(
			{ tool: "Bash", input: { command: `env -C '${q}' git push origin HEAD:refs/heads/trunk` } },
			outside,
			quest,
		),
	).toEqual([askable(RULES.base)]);
	// Nearest harmless wrapper commands still pass.
	const elsewhere = (windows ? import.meta.dirname : "/usr").replaceAll("\\", "/");
	for (const command of [
		`env -C '${elsewhere}' git clone ${url} .`,
		`env -C /tmp git status && git clone ${url} .`,
		`sudo -C 3 git push origin refs/heads/a:refs/heads/a`,
		`env -C '${q}' git status`,
		`bun -C '${q}' run quest check`,
		`bun --cwd '${q}' quest check`,
		`bun --cwd '${q}' test`,
	])
		expect(brokenIn({ tool: "Bash", input: { command } }, quest), command).toEqual([]);
	expect(
		reachedRoot(
			{ tool: "Bash", input: { command: `env -C '${other.replaceAll("\\", "/")}' git rebase main` } },
			outside,
		),
	).toBeNull();
});

test("refspec hints never rewrite commands, omit stale/ambiguous hints, and handle tags and upstreams", () => {
	const { dir, git } = repository("a", "main");
	git("commit", "--allow-empty", "-qm", "init");
	git("branch", "both");
	git("tag", "both");
	git("tag", "v1.2.3");
	const check = (command: string, at = dir) => brokenIn({ tool: "Bash", input: { command } }, at);
	// Dry-run and options are preserved because the hint names only the refspec, never a full `git push origin ...`.
	const dryRun = check("git push --dry-run origin feature");
	expect(dryRun).toEqual([refspecHint("refs/heads/feature:refs/heads/feature")]);
	expect(dryRun[0]).not.toContain("Run `git push");
	// Tag-only name suggests refs/tags; ambiguous branch+tag or prior branch-creating command omits concrete hint.
	expect(check("git push origin v1.2.3")).toEqual([refspecHint("refs/tags/v1.2.3:refs/tags/v1.2.3")]);
	expect(check("git push origin both")).toEqual([RULES.refspec]);
	expect(check("git switch -c v1.2.3 && git push -u fork v1.2.3")).toEqual([RULES.refspec]);
	expect(check("git branch v1.2.3 && git push origin v1.2.3")).toEqual([RULES.refspec]);
	// Chained branch switch suppresses stale HEAD hints and avoids false `base` hits.
	expect(check("git switch -c b && git commit -m x && git push -u origin HEAD")).toEqual([RULES.refspec]);
	expect(check("git tag v2 && git push origin v2")).toEqual([RULES.refspec]);
	expect(check("git status && git commit -am x && git push")).toEqual([refspecHint("refs/heads/a:refs/heads/a")]);
	// GIT_DIR / --git-dir suppress stale cwd HEAD hints.
	expect(check("GIT_DIR=/other/.git git push")).toEqual([RULES.refspec]);
	expect(check("git --git-dir=/other/.git push")).toEqual([RULES.refspec]);
	// Different tracked upstream omits the concrete hint.
	configure(dir, { "branch.a.remote": "fork", "branch.a.merge": "refs/heads/contributor-head" });
	expect(check("git push")).toEqual([RULES.refspec]);
	// On default branch, `git switch -c feat && git push -u origin HEAD` is not falsely flagged as `base`.
	const onMain = repository("main", "main").dir;
	expect(check("git switch -c feat && git push -u origin HEAD", onMain)).toEqual([RULES.refspec]);
});

test("redirected stdin resolves in the shell directory while command file arguments use wrapper chdir", () => {
	const dir = tempDir();
	mkdirSync(join(dir, "sub"));
	writeFileSync(join(dir, "note.md"), "Done.\n");
	writeFileSync(join(dir, "sub", "note.md"), `${PICK}\n`);
	writeFileSync(join(dir, "pick.md"), `${PICK}\n`);
	writeFileSync(join(dir, "sub", "pick.md"), "Done.\n");
	writeFileSync(join(dir, "query.graphql"), "query { viewer { login } }\n");
	writeFileSync(join(dir, "sub", "query.graphql"), "mutation { mergePullRequest(input: {}) { clientMutationId } }\n");
	writeFileSync(join(dir, "merge.graphql"), "mutation { mergePullRequest(input: {}) { clientMutationId } }\n");
	writeFileSync(join(dir, "sub", "merge.graphql"), "query { viewer { login } }\n");
	const run = (command: string) => brokenIn({ tool: "Bash", input: { command } }, dir, null, local);
	// `< note.md` opens in `dir` (harmless), even though `sub/note.md` holds a pick.
	expect(run("env -C sub gh pr comment 5 --body-file - < note.md")).toEqual([]);
	// `< pick.md` opens in `dir` (pick), even though `sub/pick.md` is harmless.
	expect(run("env -C sub gh pr comment 5 --body-file - < pick.md")).toEqual([askable(RULES.landPick)]);
	// `--body-file note.md` opens in `sub` (pick).
	expect(run("env -C sub gh pr comment 5 --body-file note.md")).toEqual([askable(RULES.landPick)]);
	// `--body-file pick.md` opens in `sub` (harmless).
	expect(run("env -C sub gh pr comment 5 --body-file pick.md")).toEqual([]);
	// Same split for `gh api /graphql` stdin redirection vs `-F query=@file`.
	expect(run("env -C sub gh api /graphql -F query=@- < query.graphql")).toEqual([]);
	expect(run("env -C sub gh api /graphql -F query=@- < merge.graphql")).toEqual([askable(RULES.landPick)]);
	expect(run("env -C sub gh api /graphql -F query=@query.graphql")).toEqual([askable(RULES.landPick)]);
	expect(run("env -C sub gh api /graphql -F query=@merge.graphql")).toEqual([]);
});

test("sleepPoll catches GNU sleep option/number bypasses and PowerShell Start-Sleep flag bypasses", () => {
	for (const command of [
		"sleep -- 10",
		"sleep +10",
		"sleep +5s",
		"sleep 1e2",
		"sleep 5e0",
		"sleep 1e-1m",
		"sleep 10.",
		"sleep +10.e0",
		"sleep -- +1e1",
		"sleep inf",
		"sleep +infinity",
		"sleep -- 2 3",
	])
		expect(bash(command), command).toEqual([askable(RULES.sleepPoll)]);
	for (const command of [
		"sleep -- 4",
		"sleep +4",
		"sleep 4e0",
		"sleep 4.",
		"sleep 4e-1",
		"sleep -- 2 2",
		"sleep --help",
	])
		expect(bash(command), command).toEqual([]);

	for (const command of [
		"Start-Sleep -Verbose 10",
		"Start-Sleep -Debug 10",
		"Start-Sleep -Seconds 0 -Milliseconds 10000",
		"Start-Sleep -Milliseconds 0 -Seconds 5",
		"Start-Sleep -ErrorAction Stop 10",
		"Start-Sleep -- 10",
		"Start-Sleep -Seconds 1e2",
		"Start-Sleep -Seconds +10",
		"Start-Sleep -Duration 00:00:01 -Seconds 10",
		"sleep -Verbose 10",
	])
		expect(powershell(command), command).toEqual([askable(RULES.sleepPoll)]);
	for (const command of [
		"Start-Sleep -Verbose 4",
		"Start-Sleep -Debug 4",
		"Start-Sleep -Seconds 0 -Milliseconds 4000",
		"Start-Sleep -Milliseconds 0 -Seconds 4",
		"Start-Sleep -ErrorAction Stop 4",
		"Start-Sleep -OutBuffer 10 1",
		"Start-Sleep -- 4",
		"Start-Sleep -Duration 00:00:04",
	])
		expect(powershell(command), command).toEqual([]);
});

test("nix-env global installs are blocked while read-only queries and uninstalls pass (#3144)", () => {
	for (const command of [
		"nix-env -i hello",
		"nix-env -iA nixpkgs.hello",
		"nix-env -Ai nixpkgs.hello",
		"nix-env --install hello",
		"nix-env -f '<nixpkgs>' -iA hello",
		"nix-env -p /nix/var/nix/profiles/default -iA nixpkgs.hello",
		"nix-env -if '<nixpkgs>' -A hello",
		"nix-env --argstr system x86_64-linux -iA nixpkgs.hello",
		"nix-env -u",
		"nix-env --upgrade",
		"sudo nix-env -iA nixpkgs.hello",
		"env nix-env -iA nixpkgs.hello",
	])
		denies(GLOBAL_INSTALL.other, command);
	for (const command of [
		"nix-env -q",
		"nix-env -qa",
		"nix-env -qaP",
		"nix-env -q --installed",
		"nix-env --query --available",
		"nix-env --list-generations",
		"nix-env -e hello",
		"nix-env --uninstall hello",
		"nix-env -i --help",
		"nix-env -f -i -q",
		"nix-env -f/tmp/my-i -q",
		"echo nix-env -iA nixpkgs.hello",
		"nix-env -q -- --install",
	])
		expect(bash(command), command).toEqual([]);
});
