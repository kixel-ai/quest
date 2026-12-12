// The rules `quest hook` checks on a shell call or question dialog.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { CHECKED_CONTEXT, RULES, USER_ASKED, broken, standaloneCommand } from "../packages/cli/src/rules";
import { CONTEXT } from "../packages/cli/src/skills";

const DENIED_REWRITE = `${RULES.rewrite} If the user asked for this in their own words, prefix the command with \`${USER_ASKED}\`.`;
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
	expect(readFileSync(join(import.meta.dirname, "../docs/context.md"), "utf8")).toBe(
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

test("a standalone command names its unwrapped argv and where its last argument ends", () => {
	expect(standaloneCommand("quest review --base origin/main 2>&1")).toEqual({
		argv: ["quest", "review", "--base", "origin/main"],
		inheritsPath: true,
		end: 31,
	});
	expect(standaloneCommand("A=1 bun run --silent quest records route # note")).toEqual({
		argv: ["quest", "records", "route"],
		inheritsPath: false,
		end: 40,
	});
	expect(standaloneCommand("quest review 'a b'\n")).toEqual({
		argv: ["quest", "review", "a b"],
		inheritsPath: true,
		end: 18,
	});
	expect(standaloneCommand("quest review; echo")).toBeUndefined();
	// A substitution runs inside the command, which stays standalone.
	expect(standaloneCommand('quest --root "$(git rev-parse --show-toplevel)" review')).toEqual({
		argv: ["quest", "--root", "\0", "review"],
		inheritsPath: true,
		end: 54,
	});
	expect(standaloneCommand("x=$(quest review)")).toBeUndefined();
	expect(standaloneCommand("A=1")).toBeUndefined();
});
