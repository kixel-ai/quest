// The rules `quest hook` checks on a shell call or question dialog.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { broken, CHECKED_CONTEXT, RULES, USER_ASKED } from "../src/quest/rules";
import { CONTEXT } from "../src/quest/skills";

const askable = (rule: string) =>
	`${rule} If the user asked for this in their own words, prefix the command with \`${USER_ASKED}\`.`;
const DENIED_REWRITE = askable(RULES.rewrite);
const bash = (command: string) => broken({ tool: "Bash", input: { command } });

test.each([
	"git push",
	"git push origin",
	"git push origin main",
	"git push -u origin feature",
	"git -C repo push origin refs/heads/a:refs/heads/a feature",
	"direnv exec . git push origin main",
	"bash -c 'git push origin main'",
	"git push --tags origin feature",
	"git push --repo origin main refs/heads/a:refs/heads/a",
])("a push without an explicit refspec is blocked: %s", (command) => {
	expect(bash(command)).toEqual([RULES.refspec]);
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
	// A help flag anywhere passes, even as a value, accepting the rare missed nudge.
	"git push -o --help origin main",
	"git log --grep 'git push origin main'",
	"echo git push",
])("a push with explicit refspecs, or no push, passes: %s", (command) => {
	expect(bash(command)).toEqual([]);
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
	expect(bash("gh pr merge 5 --rebase")).toEqual([]);
});

const denies = (rule: string, command: string) => {
	expect(bash(command)).toEqual([askable(rule)]);
	expect(broken({ tool: "run_command", input: { CommandLine: command } })).toEqual([askable(rule)]);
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
	denies(RULES.globalInstall, command);
	expect(bash(`${command} --help`)).toEqual([]);
	expect(bash(`sudo ${command}`)).toEqual([askable(RULES.globalInstall)]);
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
	"git -C $env:TEMP clone https://example.com/a.git",
	"git clone https://example.com/a.git /home/../tmp/a",
	"git -C /tmp clone https://example.com/a.git",
	"git -C /tmp clone https://example.com/a.git a",
	"git -C / -C tmp clone https://example.com/a.git",
	"gh repo clone owner/a /tmp/a -- --depth 1",
])("a clone into a system temp directory is blocked unless the user asked: %s", (command) => {
	denies(RULES.tempClone, command);
});

test("a clone right after a cd into a system temp directory is blocked", () => {
	const url = "https://example.com/a.git";
	expect(bash(`cd /tmp && git clone ${url}`)).toEqual([askable(RULES.tempClone)]);
	expect(bash(`cd /tmp && bash -c 'git clone ${url} a'`)).toEqual([askable(RULES.tempClone)]);
	expect(bash(`cd /tmp && ${USER_ASKED} git clone ${url}`)).toEqual([]);
	expect(bash(`cd /tmp && git clone ${url} ~/work/a`)).toEqual([]);
	expect(bash(`cd /tmp && cd /srv && git clone ${url}`)).toEqual([]);
	expect(bash(`x=$(cd /tmp && ls); git clone ${url}`)).toEqual([]);
	expect(bash(`(cd /tmp && ls); git clone ${url} .tmp/a`)).toEqual([]);
	expect(bash(`cd /tmp && ls && cd - && git clone ${url} .tmp/a`)).toEqual([]);
	expect(bash(`cd /tmp; cd "$(git rev-parse --show-toplevel)" && git clone ${url} .tmp/a`)).toEqual([]);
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
	// The marker ends the label: one naming it elsewhere recommends nothing.
	expect(ask("AskUserQuestion", labeled("(Recommended) A", "B"))).toEqual([RULES.recommend]);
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

test("docs/context.md is the rules `quest context` prints, for agents without the CLI", () => {
	expect(readFileSync(join(import.meta.dirname, "../../../docs/context.md"), "utf8")).toBe(
		`${CONTEXT}\n${CHECKED_CONTEXT}`,
	);
});

test("a command substitution's commands are checked, and quoted text runs nothing", () => {
	expect(bash('echo "$(git rebase origin/main)"')).toEqual([DENIED_REWRITE]);
	expect(bash("x=`pkill vite`")).toEqual([RULES.pkill]);
	expect(bash("echo 'git rebase origin/main' # git rebase")).toEqual([]);
	expect(bash("cat <<'EOF'\ngit rebase origin/main\nEOF")).toEqual([]);
	expect(bash("git commit -m 'pkill'; git push origin main")).toEqual([RULES.refspec]);
	// ANSI-C quoting escapes its quote, so a later command is still read as one.
	expect(bash("git commit -m $'don\\'t' && git push --force origin a:a")).toEqual([DENIED_REWRITE]);
	// Double quotes keep a backslash before a single quote, which the inner script then escapes.
	expect(bash(`bash -c "echo can\\'t build && git push --force origin a:a"`)).toEqual([DENIED_REWRITE]);
	// A here-string's escaped quote ends no word early.
	expect(bash("git commit -F - <<< $'don\\'t' && git push --force origin a:a")).toEqual([DENIED_REWRITE]);
	expect(bash('git commit -F - <<< "say \\"hi\\"" && git push origin main')).toEqual([RULES.refspec]);
	// A continuation inside a quoted script joins its line.
	expect(bash('bash -c "git push origin \\\nrefs/heads/a:refs/heads/a"')).toEqual([]);
});

test("Antigravity's shell is checked as Claude Code's", () => {
	expect(broken({ tool: "run_command", input: { CommandLine: "git rebase main" } })).toEqual([DENIED_REWRITE]);
});
