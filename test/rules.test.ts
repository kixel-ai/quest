// The rules `quest hook` checks on a tool call, and the shell parsing they rest on.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, expect, test } from "bun:test";

import {
	CHECKED_CONTEXT,
	RULES,
	USER_ASKED,
	broken,
} from "../packages/cli/src/rules";
import { CONTEXT } from "../packages/cli/src/skills";
import { parse } from "../packages/cli/src/shell";
import { tempDir } from "./fixture";
import { stubEnv, unstubAllEnvs } from "./stubs";

const DASH = String.fromCharCode(0x2014);
const DENIED_REWRITE = `${RULES.rewrite} If the user asked for this in their own words, prefix the command with \`${USER_ASKED}\`.`;
const FOOTER = "(Written by Opus 5.5 with high effort)";
let cwd = "";
beforeEach(() => {
	cwd = tempDir();
});
const bash = (command: string) =>
	broken({ tool: "Bash", input: { command }, cwd });

/** A file in `cwd` as a shell word: the shell takes the backslashes of a Windows path as escapes. */
const abs = (name: string) => join(cwd, name).replaceAll("\\", "/");

test("parse splits commands and attaches redirections and here-documents", () => {
	expect(
		parse(
			`A=1 git push 'a b' "c\\"d" && echo x | tee out.log >/dev/null 2>&1; cat > .tmp/body.md <<'EOF'\nline $x\nEOF\ngh x`,
		).commands,
	).toEqual([
		{ argv: ["A=1", "git", "push", "a b", 'c"d'], argvEnd: 25, redirects: [] },
		{ argv: ["echo", "x"], argvEnd: 35, redirects: [] },
		{
			argv: ["tee", "out.log"],
			argvEnd: 49,
			redirects: [
				{ op: ">", target: "/dev/null" },
				{ op: ">&", target: "1", fd: 2 },
			],
		},
		{
			argv: ["cat"],
			argvEnd: 70,
			redirects: [{ op: ">", target: ".tmp/body.md" }],
			stdin: "line $x\n",
		},
		{ argv: ["gh", "x"], argvEnd: 110, redirects: [] },
	]);
	expect(parse("echo $(git push) # git rebase").commands).toEqual([
		{
			argv: ["echo", "$(git push)"],
			argvEnd: 16,
			redirects: [],
			expanded: [1],
			runs: true,
		},
	]);
	expect(parse("cat 3<<EOF 4<<<x\n`date`\nEOF").commands).toEqual([
		{ argv: ["cat"], argvEnd: 3, redirects: [], runs: true },
	]);
	expect(parse("cat 3< in").commands).toEqual([
		{
			argv: ["cat"],
			argvEnd: 3,
			redirects: [{ op: "<", target: "in", fd: 3 }],
		},
	]);
	expect(parse("cat <<EOF\n$x\nEOF").commands).toEqual([
		{
			argv: ["cat"],
			argvEnd: 3,
			redirects: [],
			stdin: "$x\n",
			stdinExpanded: true,
		},
	]);
	expect(parse("echo '$x' \"a $y\"").commands).toEqual([
		{ argv: ["echo", "$x", "a $y"], argvEnd: 16, redirects: [], expanded: [2] },
	]);
	expect(parse("cat <<-END\n\tbody\n\tEND").commands).toEqual([
		{ argv: ["cat"], argvEnd: 3, redirects: [], stdin: "body\n" },
	]);
});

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

test("scratch writes under /tmp are blocked, reads and checkout paths pass", () => {
	for (const command of [
		"echo x > /tmp/log",
		"just test > /tmp/test.log 2>&1",
		"cmd | tee /tmp/out",
		"mkdir -p /tmp/work",
		"git clone https://example.com/r /tmp/r",
		"git clone -b main https://example.com/r /tmp/r",
		"git worktree add -b x /tmp/x",
		"git clone --separate-git-dir /tmp/repo.git /tmp/source .tmp/clone",
		"mktemp -d",
		"mktemp -t body.XXXX",
		"TMPDIR=/tmp/x mktemp -d",
	])
		expect(bash(command), command).toEqual([RULES.tmp]);
	for (const command of [
		"cat /tmp/claude-1000/tasks/x.output",
		"ls /tmp",
		"echo x > .tmp/log 2>/dev/null",
		"mktemp -p .tmp",
		"mktemp .tmp/body.XXXX",
		'TMPDIR="$PWD/.tmp" mktemp -d',
		"env TMPDIR=.tmp mktemp -t body.XXXX",
		"git clone /tmp/source .tmp/clone",
		"git clone --depth 1 /tmp/source",
		"git worktree add -b x .worktrees/x /tmp/ignored",
		// `$TMPDIR` may name the checkout.
		'cat > "$TMPDIR/body.md" <<EOF\nx\nEOF',
		"mkdir -m 700 .tmp/x",
		"mktemp --help",
		"mktemp -u",
	])
		expect(bash(command), command).toEqual([]);
	expect(
		broken({
			tool: "Write",
			input: { file_path: "/tmp/x.md", content: "x" },
			cwd,
		}),
	).toEqual([RULES.tmp]);
	expect(
		broken({
			tool: "apply_patch",
			input: {
				command: "*** Begin Patch\n*** Add File: /tmp/x\n+x\n*** End Patch",
			},
			cwd,
		}),
	).toEqual([RULES.tmp]);
});

test("an edit that adds an em dash is blocked; one keeping or quoting it passes", () => {
	const edit = (old_string: string, new_string: string) =>
		broken({
			tool: "Edit",
			input: { file_path: "a.md", old_string, new_string },
			cwd,
		});
	expect(edit("a, b", `a ${DASH} b`)).toEqual([RULES.emDash]);
	expect(edit(`a ${DASH} b`, `a ${DASH} c`)).toEqual([]);
	expect(edit("", `> they said a ${DASH} b`)).toEqual([]);
	expect(
		broken({
			tool: "MultiEdit",
			input: {
				file_path: "a.md",
				edits: [{ old_string: "a", new_string: DASH }],
			},
			cwd,
		}),
	).toEqual([RULES.emDash]);

	const file = join(cwd, "kept.md");
	writeFileSync(file, `old ${DASH} text\n`);
	const write = (content: string) =>
		broken({ tool: "Write", input: { file_path: file, content }, cwd });
	expect(write(`old ${DASH} text\nmore\n`)).toEqual([]);
	expect(write(`old ${DASH} text ${DASH} more\n`)).toEqual([RULES.emDash]);

	const patch = (lines: string) =>
		broken({
			tool: "apply_patch",
			input: {
				command: `*** Begin Patch\n*** Update File: a.md\n${lines}\n*** End Patch`,
			},
			cwd,
		});
	expect(patch(`-a, b\n+a ${DASH} b`)).toEqual([RULES.emDash]);
	expect(patch(`-a ${DASH} b\n+a ${DASH} c`)).toEqual([]);
});

test("commit messages may not add em dashes", () => {
	expect(bash(`git commit -m "fix: a ${DASH} b"`)).toEqual([RULES.emDash]);
	expect(bash(`git commit -F - <<'EOF'\nfix: a ${DASH} b\nEOF`)).toEqual([
		RULES.emDash,
	]);
	expect(bash('git commit -m "fix: a, b"')).toEqual([]);
});

test("a shell launched by sudo -D checks absolute commit-message files for a single command", () => {
	writeFileSync(join(cwd, "message"), `fix: a ${DASH} b\n`);
	const commit = `git commit -F "${abs("message")}"`;
	expect(bash(`sudo -D /other/checkout sh -c '${commit}'`)).toEqual([
		RULES.emDash,
	]);
	expect(bash("sudo -D /other/checkout sh -c 'git commit -F message'")).toEqual(
		[],
	);
	expect(bash(`sudo -D /other/checkout sh -c 'true && ${commit}'`)).toEqual([]);
});

test("a new GitHub post needs the footer and no em dashes; edits and bodies off the line pass", () => {
	expect(bash(`gh pr comment 5 --body "Done.\n\n${FOOTER}"`)).toEqual([]);
	expect(bash('gh pr comment 5 --body "Done."')).toEqual([RULES.footer]);
	expect(bash(`gh pr comment 5 --body "${FOOTER}\nMore."`)).toEqual([
		RULES.footer,
	]);
	expect(
		bash(`gh pr comment 5 --body "Done ${DASH} mostly.\n\n${FOOTER}"`),
	).toEqual([RULES.emDash]);
	expect(
		bash(
			`gh pr create --title "a ${DASH} b" --body-file - <<'EOF'\nBody\n\n${FOOTER}\nEOF`,
		),
	).toEqual([RULES.emDash]);
	expect(bash("gh api repos/o/r/issues/5/comments -f body=Done")).toEqual([
		RULES.footer,
	]);
	expect(bash("gh pr edit 5 --body Done")).toEqual([]);
	expect(bash("gh api -X PATCH repos/o/r/pulls/5 -f body=Done")).toEqual([]);
	expect(bash("gh pr comment 5 -bDone")).toEqual([RULES.footer]);
	expect(bash("gh api repos/o/r/issues/5/comments -fbody=Done")).toEqual([
		RULES.footer,
	]);
	expect(bash("gh api -XPATCH repos/o/r/pulls/5 -fbody=Done")).toEqual([]);
	expect(
		bash("gh pr comment 5 --edit-last --create-if-none --body Done"),
	).toEqual([]);
	expect(bash("gh pr review 5 --approve")).toEqual([]);
	// quest pr posts the same way, on GitHub or Kixel Quest.
	expect(bash('quest pr comment 5 --body "Done."')).toEqual([RULES.footer]);
	expect(
		bash('bun run --silent quest --root . pr comment 5 --body "Done."'),
	).toEqual([RULES.footer]);
	expect(bash("quest gate --help && quest --root . gate git push")).toEqual([
		RULES.refspec,
	]);
	expect(bash("if git push; then echo ok; fi")).toEqual([RULES.refspec]);
	expect(bash("/bin/bash -lc 'git push'")).toEqual([RULES.refspec]);
	expect(bash('quest --root .worktrees/a pr comment 5 --body "Done."')).toEqual(
		[RULES.footer],
	);
	expect(bash('quest --root=. pr comment 5 --body "Done."')).toEqual([
		RULES.footer,
	]);
	expect(
		bash(
			`quest pr comment 5 --thread T -b "Done ${DASH} mostly.\n\n${FOOTER}"`,
		),
	).toEqual([RULES.emDash]);
	expect(
		bash(`quest pr create -t "a ${DASH} b" -b "Body\n\n${FOOTER}"`),
	).toEqual([RULES.emDash]);
	expect(bash("quest pr edit 5 --body Done")).toEqual([]);
	expect(bash("quest pr resolve 5 T")).toEqual([]);
	expect(bash("cat .tmp/body.md | gh pr comment 5 --body-file -")).toEqual([]);
	expect(bash('gh pr comment 5 --body "$body"')).toEqual([]);
	expect(
		bash("gh pr comment 5 --body-file - <<EOF\n$(cat .tmp/body.md)\nEOF"),
	).toEqual([]);
	expect(
		bash("gh pr comment 5 --body-file - <<'EOF'\nRun `$(y)`.\nEOF"),
	).toEqual([RULES.footer]);
	expect(bash("gh pr comment 5 --body 'Run `$(y)`.'")).toEqual([RULES.footer]);
});

test("a body file is read only for a command alone on its line", () => {
	writeFileSync(join(cwd, "bare.md"), "Body\n");
	writeFileSync(join(cwd, "dash.md"), `Body ${DASH}\n\n${FOOTER}\n`);
	writeFileSync(join(cwd, "good.md"), `Body\n\n${FOOTER}\n`);
	mkdirSync(join(cwd, "sub"));
	writeFileSync(join(cwd, "sub", "dash.md"), `Body ${DASH}\n`);
	expect(bash("gh pr comment 5 --body-file good.md")).toEqual([]);
	expect(bash("gh pr comment 5 --body-file bare.md")).toEqual([RULES.footer]);
	expect(bash(`gh pr comment 5 --body-file ${abs("bare.md")}`)).toEqual([
		RULES.footer,
	]);
	expect(bash("gh pr comment 5 -Fbare.md")).toEqual([RULES.footer]);
	expect(bash("gh pr comment 5 --body-file - < bare.md")).toEqual([
		RULES.footer,
	]);
	expect(bash("gh api repos/o/r/issues/5/comments -F body=@bare.md")).toEqual([
		RULES.footer,
	]);
	expect(
		bash("GH_REPO=o/r quest gate gh pr comment 5 --body-file bare.md"),
	).toEqual([RULES.footer]);
	expect(bash("bash -c 'gh pr comment 5 --body-file bare.md'")).toEqual([
		RULES.footer,
	]);
	expect(bash("gh pr comment 5 --body-file dash.md")).toEqual([RULES.emDash]);
	expect(bash("git commit -F dash.md")).toEqual([RULES.emDash]);
	expect(bash("gh pr edit 5 --body-file bare.md")).toEqual([]);

	// Unknown: a missing file, a path the shell expands, and a here-document beside a `<`, since the later wins.
	expect(bash("gh pr comment 5 --body-file missing.md")).toEqual([]);
	expect(bash('gh pr comment 5 --body-file "$body"')).toEqual([]);
	expect(bash('gh pr comment 5 --body-file - < "$body"')).toEqual([]);
	expect(bash("gh pr comment 5 --body-file ~/bare.md")).toEqual([]);
	expect(
		bash(`gh pr comment 5 --body-file - <<'EOF' < bare.md\n${FOOTER}\nEOF`),
	).toEqual([]);

	// After another command the file may hold something else by the time it is posted.
	expect(
		bash("./sign.sh bare.md && gh pr comment 5 --body-file bare.md"),
	).toEqual([]);
	expect(bash("cd sub && gh pr comment 5 --body-file ../bare.md")).toEqual([]);
	expect(
		bash(
			"cat > bare.md <<'EOF'\nBody\nEOF\ngh pr comment 5 --body-file bare.md",
		),
	).toEqual([]);
	expect(bash("bash -c 'true; gh pr comment 5 --body-file bare.md'")).toEqual(
		[],
	);
	expect(bash("true; bash -c 'gh pr comment 5 --body-file bare.md'")).toEqual(
		[],
	);
	expect(bash("gh pr comment 5 --body-file bare.md; true")).toEqual([]);
	expect(
		bash('gh pr create --title "$(./sign.sh bare.md)" --body-file bare.md'),
	).toEqual([]);
	expect(
		bash("gh pr comment 5 --body-file bare.md --repo `./sign.sh bare.md`"),
	).toEqual([]);
	expect(
		bash('gh pr comment 5 --body-file bare.md > "$(./sign.sh bare.md)"'),
	).toEqual([]);
	expect(
		bash(
			"gh pr comment 5 --body-file bare.md 3<<EOF\n$(./sign.sh bare.md)\nEOF",
		),
	).toEqual([]);
	expect(
		bash("gh pr comment 5 --body-file bare.md < <(./sign.sh bare.md)"),
	).toEqual([]);
	expect(
		bash("gh pr create --title 'Use `quest`, not $(x)' --body-file bare.md"),
	).toEqual([RULES.footer]);
	expect(bash('gh pr create --title "$title" --body-file bare.md')).toEqual([
		RULES.footer,
	]);

	// Only a regular file of a post's size is opened, and only for a command that posts.
	expect(bash("gh pr comment 5 --body-file /dev/zero")).toEqual([]);
	expect(bash("gh pr comment 5 --body-file - < /dev/zero")).toEqual([]);
	expect(bash("gh pr comment 5 --body-file sub")).toEqual([]);
	expect(bash("head -c 32 < /dev/zero")).toEqual([]);
	writeFileSync(join(cwd, "huge.md"), "x".repeat((1 << 20) + 1));
	expect(bash("gh pr comment 5 --body-file huge.md")).toEqual([]);

	// Stdin by another name is still the line's, and another descriptor is not stdin.
	expect(bash("gh pr comment 5 --body-file /dev/stdin < bare.md")).toEqual([
		RULES.footer,
	]);
	expect(bash("gh pr comment 5 --body-file /dev/stdin < good.md")).toEqual([]);
	expect(
		bash(`gh pr comment 5 -F /dev/fd/0 <<'EOF'\nBody\n\n${FOOTER}\nEOF`),
	).toEqual([]);
	expect(bash("gh pr comment 5 --body-file /dev/fd/3 3< bare.md")).toEqual([]);
	expect(bash("gh pr comment 5 --body-file - 3< bare.md")).toEqual([]);
	expect(bash("gh pr comment 5 --body-file - 3<<< bare")).toEqual([]);
	expect(bash("gh pr comment 5 --body-file - 0< bare.md")).toEqual([
		RULES.footer,
	]);

	// A wrapper that changes directory moves a relative path.
	expect(bash("env --chdir=sub gh pr comment 5 --body-file bare.md")).toEqual(
		[],
	);
	expect(bash("env -C sub gh pr comment 5 --body-file bare.md")).toEqual([]);
	expect(
		bash("env -C sub sh -c 'gh pr comment 5 --body-file bare.md'"),
	).toEqual([]);
	expect(
		bash(`env -C sub gh pr comment 5 --body-file ${abs("bare.md")}`),
	).toEqual([RULES.footer]);
	expect(bash("env -C sub gh pr comment 5 --body nothing")).toEqual([
		RULES.footer,
	]);
	expect(bash("env -u X gh pr comment 5 --body-file bare.md")).toEqual([
		RULES.footer,
	]);

	// `git -C` reads a relative message file from the directory it names; stdin stays the line's.
	expect(bash("git -C sub commit -F dash.md")).toEqual([]);
	expect(bash("git -Csub commit -F dash.md")).toEqual([]);
	expect(bash(`git -C sub commit -F ${abs("dash.md")}`)).toEqual([
		RULES.emDash,
	]);
	expect(bash(`git -C sub commit -F - <<'EOF'\nfix: a ${DASH} b\nEOF`)).toEqual(
		[RULES.emDash],
	);
});

test("a question dialog recommends an option in each question offering two or more", () => {
	const ask = (tool: string, ...questions: unknown[]) =>
		broken({ tool, input: { questions }, cwd });
	const labeled = (...labels: string[]) => ({
		question: "Which?",
		options: labels.map((label) => ({ label })),
	});
	// Claude Code's options are objects; every question with two or more options needs one recommended.
	expect(
		ask("AskUserQuestion", labeled("A (Recommended)", "B"), labeled("Yes")),
	).toEqual([]);
	expect(
		ask("AskUserQuestion", labeled("A (Recommended)", "B"), labeled("C", "D")),
	).toEqual([RULES.recommend]);
	expect(ask("AskUserQuestion", labeled("A", "b (recommended)  "))).toEqual([]);
	// The marker ends the label: one naming it elsewhere recommends nothing.
	expect(ask("AskUserQuestion", labeled("(Recommended) A", "B"))).toEqual([
		RULES.recommend,
	]);
	// Codex's options may be absent, null, or empty for a free-form question, or plain strings.
	for (const tool of ["request_user_input", "request_user_input_async"]) {
		expect(
			ask(
				tool,
				{ question: "Why?" },
				{ question: "How?", options: null },
				{ options: [] },
			),
		).toEqual([]);
		expect(ask(tool, { options: ["A (Recommended)", "B"] })).toEqual([]);
		expect(ask(tool, { options: ["A", "B"] })).toEqual([RULES.recommend]);
	}
	// Input the tool would refuse anyway passes, as does another tool's.
	expect(broken({ tool: "AskUserQuestion", input: {}, cwd })).toEqual([]);
	expect(ask("AskUserQuestion", null, { options: [null, 1] })).toEqual([
		RULES.recommend,
	]);
	expect(ask("Agent", labeled("A", "B"))).toEqual([]);
});

test("pkill and killall are blocked, while --help and pid-based kill pass", () => {
	expect(bash("pkill -f vite")).toEqual([RULES.pkill]);
	expect(bash("killall node")).toEqual([RULES.pkill]);
	expect(bash("/usr/bin/pkill -9 foo")).toEqual([RULES.pkill]);
	expect(bash("bash -c 'pkill foo'")).toEqual([RULES.pkill]);
	expect(bash("printf '%s\\n' vite | xargs pkill -f")).toEqual([RULES.pkill]);
	expect(bash("printf '%s\\n' vite | xargs --replace pkill -f {}")).toEqual([
		RULES.pkill,
	]);
	expect(bash("printf '%s\\n' node | xargs -n 1 -I {} killall {}")).toEqual([
		RULES.pkill,
	]);
	expect(bash("pkill --help")).toEqual([]);
	expect(bash("kill -TERM 12345")).toEqual([]);
});

test("PID polling cannot stand in for a harness wait", () => {
	expect(
		bash(
			'timeout 3200 tail --pid=$(pgrep -f "watch.sh" | head -1) -f /dev/null; cat result',
		),
	).toEqual([RULES.agentWait]);
	expect(bash("tail -F --pid 123 /dev/null")).toEqual([RULES.agentWait]);
	expect(bash('tail -fn0 --pid="$pid" /dev/null')).toEqual([RULES.agentWait]);
	expect(bash("tail -vfn 0 --pid 123 -- /dev/null")).toEqual([RULES.agentWait]);
	expect(bash("tail -fn0 --pid 123 /dev/null -")).toEqual([]);
	expect(bash("tail -f --pid=123 build.log")).toEqual([]);
	expect(bash("tail --pid=123 /dev/null")).toEqual([]);
	expect(bash("printf '%s\\n' 'tail --pid=123 -f /dev/null'")).toEqual([]);
});

test("quest agent turns stay owned by the harness", () => {
	expect(
		bash(
			"setsid nohup quest agent resume worker session prompt > .tmp/worker.log &",
		),
	).toEqual([RULES.agentWait]);
	expect(
		bash("nohup bash -c 'quest --root repo agent start worker prompt'"),
	).toEqual([RULES.agentWait]);
	expect(
		bash("quest agent start worker prompt > .tmp/worker.log 2>&1 &"),
	).toEqual([RULES.agentWait]);
	expect(bash("bash -c 'quest agent resume worker session prompt' &")).toEqual([
		RULES.agentWait,
	]);
	expect(
		bash("quest agent start worker prompt |&\ntee .tmp/worker.log &"),
	).toEqual([RULES.agentWait]);
	expect(bash("quest agent start worker prompt && echo done &")).toEqual([
		RULES.agentWait,
	]);
	expect(
		bash("(quest agent start worker prompt) > .tmp/worker.log 2>&1 &"),
	).toEqual([RULES.agentWait]);
	expect(
		bash(
			'for worker in one two; do quest agent start "$worker" prompt; done &',
		),
	).toEqual([RULES.agentWait]);
	expect(bash("if true; then quest agent start worker prompt; fi &")).toEqual([
		RULES.agentWait,
	]);
	expect(
		bash("(case x in x) quest agent start worker prompt;; esac) &"),
	).toEqual([RULES.agentWait]);
	expect(bash("(quest agent start worker prompt)\necho done &")).toEqual([
		RULES.agentWait,
	]);
	expect(
		bash("echo ready & bash -c 'quest agent start worker prompt'"),
	).toEqual([RULES.agentWait]);
	expect(bash("quest agent start worker $'Don\\'t merge yet' &")).toEqual([
		RULES.agentWait,
	]);
	expect(bash("quest agent wait worker > .tmp/worker.log &")).toEqual([
		RULES.agentWait,
	]);
	expect(bash("quest agent start worker prompt")).toEqual([]);
	expect(bash("quest agent wait worker")).toEqual([]);
	expect(bash("quest agent start worker $'Don\\'t merge & publish'")).toEqual(
		[],
	);
	expect(
		bash(
			"quest agent start worker 'one & two' &> .tmp/worker.log && echo done",
		),
	).toEqual([]);
	expect(
		bash("quest agent start worker one\\&two 2>&1 |& tee .tmp/worker.log"),
	).toEqual([]);
	expect(
		bash("quest agent start worker prompt <<'EOF' # &\nstandalone &\nEOF"),
	).toEqual([]);
	expect(
		bash("case x in x) quest agent start worker prompt ;& y) true ;;& esac"),
	).toEqual([]);
	expect(bash("nohup quest agent admit")).toEqual([]);
	expect(bash("setsid nohup some-server > .tmp/server.log &")).toEqual([]);
});

test("stress-ng, stress, and yes into /dev/null are blocked, while help and yes into a pipe pass", () => {
	expect(bash("stress-ng --cpu 64 --quiet &")).toEqual([RULES.load]);
	expect(
		bash("/nix/store/abc-stress-ng-0.22.02/bin/stress-ng --cpu 4"),
	).toEqual([RULES.load]);
	expect(bash("quest gate stress --cpu 8")).toEqual([RULES.load]);
	expect(bash("bash -c 'yes > /dev/null &'")).toEqual([RULES.load]);
	expect(bash("for i in 1 2; do yes >/dev/null & done")).toEqual([RULES.load]);
	expect(bash("yes &> /dev/null")).toEqual([RULES.load]);
	expect(bash("yes >> /dev/null")).toEqual([RULES.load]);
	expect(bash("command -v stress-ng")).toEqual([]);
	expect(bash("command -p -v stress-ng")).toEqual([]);
	expect(bash("command -p stress-ng --cpu 4")).toEqual([RULES.load]);
	expect(bash("stress-ng --help")).toEqual([]);
	expect(bash("yes | sdkmanager --licenses")).toEqual([]);
	expect(bash("yes 2>/dev/null | head -3")).toEqual([]);
});

test("plain cargo test is denied where the workspace's nextest kills hung tests", () => {
	const DENIED = `${RULES.nextest} If the user asked for this in their own words, prefix the command with \`${USER_ASKED}\`.`;
	const KILLS =
		'[profile.default]\nslow-timeout = { period = "30s", terminate-after = 2 }\n';
	const workspace = (dir: string, nextest?: string) => {
		mkdirSync(join(dir, ".config"), { recursive: true });
		writeFileSync(
			join(dir, "Cargo.toml"),
			'[workspace]\nmembers = ["crates/*"]\n',
		);
		if (nextest !== undefined)
			writeFileSync(join(dir, ".config", "nextest.toml"), nextest);
	};
	mkdirSync(join(cwd, ".git"));
	expect(bash("cargo test -p moq-net -- lost_group")).toEqual([]);
	// A config that never kills a hung test, even with the setting commented out, loses nothing to plain cargo test.
	workspace(
		cwd,
		'[profile.default]\n# slow-timeout = { period = "30s", terminate-after = 2 }\nretries = 0\n',
	);
	expect(bash("cargo test")).toEqual([]);
	workspace(cwd, KILLS);
	for (const command of [
		"cargo test -p moq-net -- lost_group",
		"cargo +nightly --locked test --workspace",
		"cargo --config build.jobs=4 t",
		"mbx test -p clients --bin load subscribe::tests > .tmp/load.log 2>&1",
		"quest gate nix develop -c cargo test -p clients",
		"bash -c 'cargo test'",
		"cargo test --manifest-path Cargo.toml",
	])
		expect(bash(command), command).toEqual([DENIED]);
	for (const command of [
		"cargo nextest run -p moq-net lost_group",
		"cargo test --doc -p moq-net",
		"cargo test --no-run",
		"cargo test --help",
		"cargo -C ../other test",
		"cd ../other && cargo test",
		"cargo test --manifest-path $DIR/Cargo.toml",
		"cargo build --tests",
		"just test",
		`${USER_ASKED} cargo test -p moq-net --lib`,
	])
		expect(bash(command), command).toEqual([]);
	// A member crate below the workspace root takes the root's configuration.
	mkdirSync(join(cwd, "crates", "a"), { recursive: true });
	writeFileSync(
		join(cwd, "crates", "a", "Cargo.toml"),
		'[package]\nname = "a"\n',
	);
	const at = (dir: string, command: string) =>
		broken({ tool: "Bash", input: { command }, cwd: dir });
	expect(at(join(cwd, "crates", "a"), "cargo test")).toEqual([DENIED]);
	// A workspace of its own inside the checkout takes its own, and a manifest selects the workspace it names.
	workspace(join(cwd, "standalone"));
	expect(at(join(cwd, "standalone"), "cargo test")).toEqual([]);
	expect(
		at(join(cwd, "standalone"), "cargo test --manifest-path ../Cargo.toml"),
	).toEqual([DENIED]);
	expect(bash("cargo test --manifest-path=standalone/Cargo.toml")).toEqual([]);
});

test("docs/context.md is the rules `quest context` prints, for agents without the CLI", () => {
	expect(
		readFileSync(join(import.meta.dirname, "../docs/context.md"), "utf8"),
	).toBe(`${CONTEXT}\n${CHECKED_CONTEXT}`);
});

test("gh calls pass in a checkout with no origin, one on GitHub, or one on Kixel Quest, which hosts no repository", () => {
	const run = (command: string) =>
		broken({ tool: "Bash", input: { command }, cwd });
	expect(run("gh pr view 3")).toEqual([]);
	execFileSync("git", ["init", "-q", cwd]);
	expect(run("gh pr view 3")).toEqual([]);
	for (const origin of [
		"https://github.com/example/project.git",
		"https://kixel.quest/example/project.git",
	]) {
		execFileSync("git", ["-C", cwd, "remote", "add", "origin", origin]);
		expect(run("gh pr view 3")).toEqual([]);
		expect(run("gh api 'repos/{owner}/{repo}/pulls'")).toEqual([]);
		execFileSync("git", ["-C", cwd, "remote", "remove", "origin"]);
	}
});

test("checkout-dependent rules follow a worktree run's target and skip unknown targets", () => {
	const target = tempDir();
	const state = tempDir();
	mkdirSync(join(target, ".git"));
	mkdirSync(join(target, ".config"));
	writeFileSync(join(target, "Cargo.toml"), "[workspace]\n");
	writeFileSync(
		join(target, ".config", "nextest.toml"),
		"slow-timeout = { terminate-after = 1 }\n",
	);
	writeFileSync(
		join(state, "registry.json"),
		JSON.stringify({
			version: 1,
			records: [
				{ id: "known", name: "checkout", path: target, phase: "released" },
			],
		}),
	);
	stubEnv("QUEST_WORKTREE_HOME", state);
	try {
		expect(
			bash(
				"quest worktree run checkout -- bash -eo pipefail -c 'cargo test'",
			)[0],
		).toContain(RULES.nextest);
		expect(bash("quest worktree run known -- cargo test")[0]).toContain(
			RULES.nextest,
		);
		expect(bash("quest worktree run known cargo test")[0]).toContain(
			RULES.nextest,
		);
		writeFileSync(join(cwd, "body.md"), `Comment\n\n${FOOTER}\n`);
		writeFileSync(join(target, "body.md"), "Missing footer\n");
		expect(
			bash(
				"quest worktree run checkout -- gh pr comment 5 --body-file body.md",
			),
		).toEqual([RULES.footer]);
		expect(
			bash(
				"quest worktree run checkout -- gh pr comment 5 --body-file - < body.md",
			),
		).toEqual([]);
		mkdirSync(join(cwd, ".git"));
		mkdirSync(join(cwd, ".config"));
		writeFileSync(join(cwd, "Cargo.toml"), "[workspace]\n");
		writeFileSync(
			join(cwd, ".config", "nextest.toml"),
			"slow-timeout = { terminate-after = 1 }\n",
		);
		expect(bash("quest worktree run unknown -- cargo test")).toEqual([]);
		expect(bash("quest worktree run $TARGET -- cargo test")).toEqual([]);
		expect(bash("quest worktree run unknown -- git push origin main")).toEqual([
			RULES.refspec,
		]);
		expect(bash("sudo -n cargo test")[0]).toContain(RULES.nextest);
		expect(bash("sudo -D /other/checkout cargo test")).toEqual([]);
	} finally {
		unstubAllEnvs();
	}
});
