// The calls `quest hook` denies or rewrites before a tool runs.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { agyHook } from "../src/quest/hooks/agy";
import { CLAUDE_HOOKS } from "../src/quest/hooks/claude";
import { CODEX_HOOKS } from "../src/quest/hooks/codex";
import { hook } from "../src/quest/hooks/dispatch";
import { POWERSHELL_USER_ASKED, RULES, USER_ASKED } from "../src/quest/rules";
import * as sysGit from "../src/sys/git";
import { initRepository, onTestEnd, tempDir } from "./fixture";
import { agyInput, checkout, sampled } from "./hooks-fixture";

afterEach(() => {
	mock.restore();
});

const EM_DASH = String.fromCharCode(0x2014);
const askable = (rule: string) =>
	`${rule} If the user asked for this in their own words, prefix the command with \`${USER_ASKED}\`.`;

test("PreToolUse denies a call that breaks a checked rule, only where the repository uses Quest", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const call = {
		hook_event_name: "PreToolUse",
		cwd,
		session_id: "s1",
		tool_use_id: "t1",
		tool_name: "Bash",
		tool_input: { command: "git push" },
	};
	const output = JSON.parse(hook(call, deps));
	expect(output.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
	expect(output.hookSpecificOutput.permissionDecisionReason).toContain("refspec");
	expect(hook({ ...call, tool_input: { command: "git push origin refs/heads/a:refs/heads/a" } }, deps)).toBe("");
	expect(hook({ ...call, cwd: checkout(null) }, deps)).toBe("");
	expect(() => hook({ hook_event_name: "PreToolUse", cwd }, deps)).toThrow("tool_name");
});

test("PreToolUse gives a leading push its refspec in Claude Code and Codex, and Antigravity runs it as is", () => {
	const root = initRepository();
	writeFileSync(join(root, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	execFileSync("git", ["-C", root, "symbolic-ref", "HEAD", "refs/heads/a"]);
	const deps = sampled();
	const pushed = "git push origin refs/heads/a:refs/heads/a";
	const run = (command: string, codex = false) => {
		const tool_input = { command, description: "Push" };
		const call = { hook_event_name: "PreToolUse", cwd: root, session_id: "s1", tool_name: "Bash", tool_input };
		return JSON.parse(hook(call, { ...deps, codex, platform: "linux" })).hookSpecificOutput;
	};
	const updatedInput = { command: pushed, description: "Push" };
	// Claude Code keeps asking its own permission; Codex refuses a rewrite without an allow.
	expect(run("git push")).toEqual({ hookEventName: "PreToolUse", updatedInput });
	expect(run("git push", true)).toEqual({ hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput });
	expect(run("git push && quest records route").updatedInput.command).toBe(
		`${pushed} && quest records route --claude-session 's1'`,
	);
	expect(run("git push && quest records route", true).permissionDecision).toBe("deny");
	expect(agyHook(agyInput(root, "run_command", { CommandLine: "git push" }))).toBe("");
	// On the default branch, every harness denies it until the user asks.
	execFileSync("git", ["-C", root, "symbolic-ref", "HEAD", "refs/heads/main"]);
	const reason = run("git push").permissionDecisionReason;
	expect(reason).toStartWith(RULES.base);
	expect(run("git push", true).permissionDecisionReason).toBe(reason);
	expect(agyDenial(agyHook(agyInput(root, "run_command", { CommandLine: "git push" })))).toBe(
		process.platform === "win32" ? reason.replace(USER_ASKED, POWERSHELL_USER_ASKED) : reason,
	);
	expect(run(`${USER_ASKED} git push`).updatedInput.command).toBe(
		`${USER_ASKED} git push origin refs/heads/main:refs/heads/main`,
	);
});

test("PreToolUse rewrites safe chained pushes from inside and outside a checkout, while Antigravity denies", () => {
	const root = initRepository();
	writeFileSync(join(root, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	execFileSync("git", ["-C", root, "symbolic-ref", "HEAD", "refs/heads/a"]);
	const deps = sampled();
	const command = "true && git push origin feature";
	const inside = JSON.parse(
		hook({ hook_event_name: "PreToolUse", cwd: root, tool_name: "Bash", tool_input: { command } }, deps),
	).hookSpecificOutput;
	expect(inside.updatedInput.command).toContain("refs/heads/feature:refs/heads/feature");
	const outside = tempDir();
	const reached = JSON.parse(
		hook(
			{
				hook_event_name: "PreToolUse",
				cwd: outside,
				tool_name: "Bash",
				tool_input: { command: `cd '${root}' && git push` },
			},
			deps,
		),
	).hookSpecificOutput;
	expect(reached.updatedInput.command).toContain("refs/heads/a:refs/heads/a");
	expect(agyDenial(agyHook(agyInput(root, "run_command", { CommandLine: "git push && git push" })))).toContain(
		"refspec",
	);
	const stackOutside = tempDir();
	const stack = hook(
		{
			hook_event_name: "PreToolUse",
			cwd: stackOutside,
			tool_name: "Bash",
			tool_input: { command: `pushd '${root}' && git push` },
		},
		deps,
	);
	expect(JSON.parse(stack).hookSpecificOutput.permissionDecision).toBe("deny");
	expect(
		hook(
			{
				hook_event_name: "PreToolUse",
				cwd: root,
				tool_name: "Bash",
				tool_input: { command: "pushd packages && gh pr view 7" },
			},
			deps,
		),
	).toBe("");
});

test("PreToolUse applies the sleep guard with its PowerShell override", () => {
	const root = initRepository();
	writeFileSync(join(root, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	execFileSync("git", ["-C", root, "symbolic-ref", "HEAD", "refs/heads/quest/a"]);
	const deps = sampled();
	const sleep = JSON.parse(
		hook({ hook_event_name: "PreToolUse", cwd: root, tool_name: "Bash", tool_input: { command: "sleep 5" } }, deps),
	).hookSpecificOutput;
	expect(sleep.permissionDecisionReason).toContain("sleep");
	const askedText = hook(
		{
			hook_event_name: "PreToolUse",
			cwd: root,
			tool_name: "PowerShell",
			tool_input: { command: `${POWERSHELL_USER_ASKED} Start-Sleep -Seconds 5` },
		},
		{ ...deps, platform: "win32" },
	);
	expect(askedText === "" || JSON.parse(askedText).hookSpecificOutput.permissionDecision !== "deny").toBe(true);
});

test.each([
	["Claude Code's PowerShell tool", "PowerShell", {}],
	["Codex on native Windows", "Bash", { codex: true, platform: "win32" }],
] as const)(
	"PreToolUse reads PowerShell from %s: rules, override, and the leading push's refspec",
	(_, tool_name, at) => {
		const root = initRepository();
		writeFileSync(join(root, "AGENTS.md"), `${REFERENCE_LINE}\n`);
		const head = (branch: string) =>
			execFileSync("git", ["-C", root, "symbolic-ref", "HEAD", `refs/heads/${branch}`], { stdio: "pipe" });
		head("a");
		const deps = { ...sampled(), ...at };
		const run = (command: string, cwd = root) => {
			const call = { hook_event_name: "PreToolUse", cwd, session_id: "s1", tool_name, tool_input: { command } };
			const output = hook(call, deps);
			return output === "" ? null : JSON.parse(output).hookSpecificOutput;
		};
		const allow = "codex" in at ? { permissionDecision: "allow" } : {};
		const pushed = "push origin refs/heads/a:refs/heads/a";
		for (const [command, pinned] of [
			["git push\r\ngh pr view\r\n", `git ${pushed}\r\ngh pr view\r\n`],
			["GIT.EXE push -u origin HEAD; ls", "GIT.EXE push -u origin refs/heads/a:refs/heads/a; ls"],
			["$env:QUEST_DRAFT_CHECKPOINT = '1'\r\ngit push\r\n", `$env:QUEST_DRAFT_CHECKPOINT = '1'\r\ngit ${pushed}\r\n`],
		] as const)
			expect(run(command)).toEqual({ hookEventName: "PreToolUse", ...allow, updatedInput: { command: pinned } });
		const denied = run("git rebase main\r\n");
		expect(denied.permissionDecision).toBe("deny");
		expect(denied.permissionDecisionReason).toBe(
			`${RULES.rewrite} If the user asked for this in their own words, prefix the command with \`${POWERSHELL_USER_ASKED}\`.`,
		);
		expect(run(`${POWERSHELL_USER_ASKED} git rebase main`)).toBeNull();
		const logs = run("gh run view --job 123 --log").permissionDecisionReason;
		expect(logs).toBe(RULES.ghJobLogs.replace(USER_ASKED, POWERSHELL_USER_ASKED));
		expect(logs).toContain(POWERSHELL_USER_ASKED);
		expect(run(`${POWERSHELL_USER_ASKED} gh run view --job 123 --log`)).toBeNull();
		// A call from outside any checkout is judged by the one its Windows path enters.
		const path = root.replaceAll("/", "\\");
		for (const enter of [`cd ${path}`, `Set-Location -LiteralPath '${path}'`])
			expect(run(`${enter}; git rebase main`, tempDir()).permissionDecision).toBe("deny");
		expect(run(`git -C ${path} rebase main`, tempDir()).permissionDecision).toBe("deny");
		expect(run("git rebase main", tempDir())).toBeNull();
	},
);

test("PreToolUse denies a question dialog that recommends no option, in Claude Code and Codex", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const ask = (tool_name: string, labels: string[], extra = {}) =>
		hook(
			{
				hook_event_name: "PreToolUse",
				cwd,
				session_id: "s1",
				tool_use_id: "t1",
				tool_name,
				tool_input: {
					questions: [{ question: "Which?", header: "Pick", options: labels.map((label) => ({ label })) }],
				},
				...extra,
			},
			deps,
		);
	const codex = { turn_id: "turn-1" };
	for (const [tool, extra] of [
		["AskUserQuestion", {}],
		["request_user_input", codex],
		["request_user_input_async", codex],
	] as const) {
		const output = JSON.parse(ask(tool, ["Keep it", "Drop it"], extra));
		expect(output.hookSpecificOutput).toEqual({
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: RULES.recommend,
		});
		expect(ask(tool, ["Keep it (Recommended)", "Drop it"], extra)).toBe("");
		expect(ask(tool, ["(Recommended) Keep it", "Drop it"], extra)).toBe("");
	}
});

const agyDenial = (output: string) => {
	const parsed = JSON.parse(output);
	expect(Object.keys(parsed)).toEqual(["decision", "reason"]);
	expect(parsed.decision).toBe("deny");
	return parsed.reason as string;
};

test("T3 delegation requires an explicit route remotely or from Antigravity in repositories with a quest tree", () => {
	const cwd = checkout(null);
	const root = dirname(dirname(cwd));
	const remote = { environmentId: "remote" };
	const route = { providerInstanceId: "antigravity", model: "gemini" };
	const agy = { ANTIGRAVITY_CONVERSATION_ID: "c1" };
	const reason = "Set both target.providerInstanceId and target.model when delegating remotely or from Antigravity.";
	const call = (args: Record<string, unknown>, env: NodeJS.ProcessEnv, denied: boolean) => {
		for (const [codex, tool_name] of [
			[false, "mcp__t3-code__delegate_task"],
			[true, "mcp__t3_code__delegate_task"],
			[false, "mcp__t3-code__tool_call"],
			[true, "mcp__t3_code__tool_call"],
		] as const) {
			const tool_input = tool_name.endsWith("tool_call") ? { name: "delegate_task", arguments: args } : args;
			const result = hook({ hook_event_name: "PreToolUse", cwd, tool_name, tool_input }, { env, codex });
			if (denied)
				expect(JSON.parse(result).hookSpecificOutput).toMatchObject({
					permissionDecision: "deny",
					permissionDecisionReason: reason,
				});
			else expect(result).toBe("");
		}
		for (const [ToolName, Arguments] of [
			["delegate_task", args],
			["tool_call", { name: "delegate_task", arguments: args }],
		]) {
			const result = agyHook(agyInput(cwd, "call_mcp_tool", { ServerName: "t3-code", ToolName, Arguments }), env);
			if (denied) expect(agyDenial(result)).toBe(reason);
			else expect(result).toBe("");
		}
	};
	writeFileSync(join(root, "AGENTS.md"), REFERENCE_LINE);
	call({ target: remote }, agy, false);
	rmSync(join(root, "AGENTS.md"));
	mkdirSync(join(root, "quest"));
	writeFileSync(join(root, "quest", "README.md"), "# Quests");
	call({ isolation: "worktree" }, {}, false);
	call({ isolation: "worktree" }, agy, true);
	call({ target: remote }, {}, true);
	call({ target: { ...remote, model: route.model } }, {}, true);
	call({ target: { ...remote, providerInstanceId: route.providerInstanceId } }, {}, true);
	call({ target: { ...remote, ...route } }, agy, false);
	call({ target: route, isolation: "worktree" }, agy, false);
	expect(
		agyHook(agyInput(cwd, "call_mcp_tool", { ServerName: "other", ToolName: "delegate_task", Arguments: {} }), agy),
	).toBe("");
	expect(
		agyHook(agyInput(cwd, "call_mcp_tool", { ServerName: "t3-code", ToolName: "task_status", Arguments: {} }), agy),
	).toBe("");
});

test.each(["delegate_task", "tool_call"])("no harness delegates at max effort through %s", (tool) => {
	const cwd = checkout(REFERENCE_LINE);
	const root = dirname(dirname(cwd));
	const reason = "Never delegate at `max` effort; use a stronger model instead.";
	const route = { providerInstanceId: "p", model: "m" };
	const reasons = (target: Record<string, unknown>, at = cwd) => {
		const input = { target, isolation: "worktree" };
		const args = tool === "tool_call" ? { name: "delegate_task", arguments: input } : input;
		const results = [
			hook({ hook_event_name: "PreToolUse", cwd: at, tool_name: `mcp__t3-code__${tool}`, tool_input: args }),
			hook(
				{ hook_event_name: "PreToolUse", cwd: at, tool_name: `mcp__t3_code__${tool}`, tool_input: args },
				{ env: {}, codex: true },
			),
		].map((result) =>
			result === "" ? null : (JSON.parse(result).hookSpecificOutput.permissionDecisionReason as string),
		);
		const agy = agyHook(agyInput(at, "call_mcp_tool", { ServerName: "t3-code", ToolName: tool, Arguments: args }), {
			ANTIGRAVITY_CONVERSATION_ID: "c1",
		});
		return [...results, agy === "" ? null : agyDenial(agy)];
	};
	const all = (value: string | null) => [value, value, value];
	const check = () => {
		for (const id of ["effort", "reasoningEffort", "thought_level"]) {
			for (const options of [
				{ [id]: "max" },
				[
					{ id: "fast", value: true },
					{ id, value: "max" },
				],
			]) {
				expect(reasons({ ...route, options })).toEqual(all(reason));
				expect(reasons({ ...route, environmentId: "remote", options })).toEqual(all(reason));
			}
			expect(reasons({ ...route, options: { [id]: "xhigh" } })).toEqual(all(null));
			expect(reasons({ ...route, options: [{ id, value: "xhigh" }] })).toEqual(all(null));
		}
		for (const options of [undefined, null, "max", [null, "max"], { label: "max" }])
			expect(reasons({ ...route, options })).toEqual(all(null));
	};
	check();
	// Either the reference line or a quest tree is enough; with neither, the call is left alone.
	rmSync(join(root, "quest"), { recursive: true });
	check();
	rmSync(join(root, "AGENTS.md"));
	expect(reasons({ ...route, options: { effort: "max" } })).toEqual(all(null));
	mkdirSync(join(root, "quest"));
	writeFileSync(join(root, "quest", "README.md"), "# Quests");
	check();
});

test("all PreToolUse hooks block per-job gh log downloads in Quest checkouts", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const blocked = [
		"gh run view --repo owner/repo --job 123 --log",
		'for id in 1 2; do gh run view --log-failed -j "$id"; done',
		'while read id; do (command gh run view --job="$id" --log); done',
		"sh -c 'gh -R owner/repo run view -j123 --log'",
		"env gh run view -vj123 --log=true",
		"gh run --job 123 view --log",
	];
	const allowed = [
		"gh run view 123 --log-failed",
		"gh run view --job 123",
		"gh run view --job 123 --log --help",
		"gh run view --job 123 --log=false",
		"gh run view --job 123 && gh run view 456 --log",
		`${USER_ASKED} sh -c 'gh run view -j 123 --log'`,
	];
	for (const command of [...blocked, ...allowed]) {
		const expected = blocked.includes(command) ? RULES.ghJobLogs : "";
		const call = {
			hook_event_name: "PreToolUse",
			cwd,
			tool_name: "Bash",
			tool_input: { command },
		};
		for (const codex of [false, true]) {
			const result = hook(call, { ...deps, codex, platform: "linux" });
			expect(result && JSON.parse(result).hookSpecificOutput.permissionDecisionReason, command).toBe(expected);
		}
		const agy = agyHook(agyInput(cwd, "run_command", { CommandLine: command }), process.env, undefined, "linux");
		expect(agy && agyDenial(agy), command).toBe(expected);
	}
});

test("PreToolUse denies a gh body file that ignores redirected stdin, across hosts", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const env = { ...sampled().env, GH_REPO: "owner/repo" };
	mkdirSync(join(env.XDG_CONFIG_HOME, "quest"));
	writeFileSync(join(env.XDG_CONFIG_HOME, "quest/config.json"), JSON.stringify({ authorizedOrgs: ["owner"] }));
	const deps = { env };
	const heredoc = "<<'EOF'\nbody\nEOF";
	const blocked = [
		`gh pr edit 21 --body-file /tmp/prbody ${heredoc}`,
		`gh pr create --title "-F x" --body-file="$TMPDIR/body.md" ${heredoc}`,
		`gh issue comment 3 -F body.md ${heredoc}`,
		`gh -R owner/repo issue create -Fbody.md ${heredoc}`,
		`gh pr create -dF body.md ${heredoc}`,
		"gh pr review 3 -c -F body.md <<< text",
		"gh pr comment 3 -F old.md < new.md",
		`gh pr edit 3 -F - --body-file body.md ${heredoc}`,
		`cd repo && url=$(gh pr create -F 'my body.md' ${heredoc}\n)`,
		`sh -c "gh pr edit 3 -F body.md < new.md"`,
	];
	const allowed = [
		`gh pr edit 21 --body-file - ${heredoc}`,
		`gh pr edit 21 --body-file=- ${heredoc}`,
		`gh pr edit 21 -F- ${heredoc}`,
		`gh pr edit 21 -F /dev/stdin ${heredoc}`,
		"gh pr edit 21 --body-file /tmp/pr-21.md",
		"xargs -n1 gh issue comment -F body.md < issues.txt",
		"gh pr edit 21 --body-file /tmp/pr-21.md < /dev/null",
		"gh pr edit 21 --body-file /tmp/pr-21.md > out 2>&1",
		`cat > /tmp/pr-21.md ${heredoc}\ngh pr edit 21 --body-file /tmp/pr-21.md`,
		`gh pr create --body-file body.md --title "$(cat ${heredoc}\n)"`,
		`gh pr create --title "-F x" --body-file - ${heredoc}`,
		`gh api repos/owner/repo/pulls -F draft=true --input - ${heredoc}`,
		`gh workflow run pr -F key=value --json ${heredoc}`,
	];
	for (const command of [...blocked, ...allowed]) {
		const expected = command.includes("gh pr edit")
			? askable(RULES.ghPrEdit)
			: blocked.includes(command)
				? RULES.ghBodyFile
				: "";
		const call = { hook_event_name: "PreToolUse", cwd, tool_name: "Bash", tool_input: { command } };
		for (const codex of [false, true]) {
			const result = hook(call, { ...deps, codex, platform: "linux" });
			expect(result && JSON.parse(result).hookSpecificOutput.permissionDecisionReason, command).toBe(expected);
		}
		const agy = agyHook(agyInput(cwd, "run_command", { CommandLine: command }), env, undefined, "linux");
		expect(agy && agyDenial(agy), command).toBe(expected);
	}
	const askedBodyFile = `${USER_ASKED} gh pr edit 21 --body-file /tmp/prbody ${heredoc}`;
	const askedCall = { hook_event_name: "PreToolUse", cwd, tool_name: "Bash", tool_input: { command: askedBodyFile } };
	for (const codex of [false, true]) {
		const result = hook(askedCall, { ...deps, codex, platform: "linux" });
		expect(result && JSON.parse(result).hookSpecificOutput.permissionDecisionReason, askedBodyFile).toBe(
			RULES.ghBodyFile,
		);
	}
});

test("Antigravity's PreToolUse denies exactly what Claude Code's does, naming the same rules", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const commands = [
		"ls -la",
		"git status",
		"git push origin refs/heads/a:refs/heads/a",
		"pkill node",
		"killall bun",
		"git push --force origin refs/heads/a:refs/heads/a",
		"git push --no-verify origin refs/heads/a:refs/heads/a",
		"npm install -g typescript",
		"git clone https://example.com/a.git /tmp/a",
		"git rebase main",
		`${USER_ASKED} git rebase main`,
		"git push origin a",
		"stress-ng --cpu 8",
		"echo x > /tmp/notes.txt",
		`git commit -m "a ${EM_DASH} b"`,
		"quest admit &",
		"quest pr land 5 abc",
		"quest pr land 5 abc --pick",
		"cargo test",
	];
	let denied = 0;
	for (const command of commands) {
		const claude = hook(
			{
				hook_event_name: "PreToolUse",
				cwd,
				session_id: "s1",
				tool_use_id: "t1",
				tool_name: "Bash",
				tool_input: { command },
			},
			deps,
		);
		const reasons = claude === "" ? "" : (JSON.parse(claude).hookSpecificOutput.permissionDecisionReason as string);
		const agy = agyHook(
			agyInput(cwd, "run_command", { CommandLine: command, WaitMsBeforeAsync: 5000 }),
			process.env,
			undefined,
			"linux",
		);
		expect([command, agy === "" ? "" : agyDenial(agy)]).toEqual([command, reasons]);
		if (agy !== "") denied++;
	}
	// The list exercises both outcomes.
	expect(denied).toBeGreaterThan(4);
	expect(denied).toBeLessThan(commands.length);
});

test("PreToolUse checks a command that reaches into a Quest repository from outside one, in every harness", () => {
	const quest = checkout(`${REFERENCE_LINE}\n`).replaceAll("\\", "/");
	const other = checkout(null).replaceAll("\\", "/");
	const cwd = checkout(null);
	const env = sampled().env;
	const savedHome = process.env.HOME;
	onTestEnd(async () => {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
	});
	process.env.HOME = dirname(quest);
	const spawned = spyOn(sysGit, "git");
	const denials = (command: string, args: Record<string, unknown> = {}) => {
		const call = { hook_event_name: "PreToolUse", cwd, session_id: "s1", tool_name: "Bash", tool_input: { command } };
		const agy = agyHook(agyInput(cwd, "run_command", { CommandLine: command, ...args }), env);
		return {
			claude: hook(call, { env }).includes('"deny"'),
			codex: hook(call, { env, codex: true }).includes('"deny"'),
			agy: agy !== "" && agyDenial(agy) !== "",
		};
	};
	const all = (denied: boolean) => ({ claude: denied, codex: denied, agy: denied });
	for (const command of [
		`git -C ${quest} rebase main`,
		`git --config-env key=NAME -C${quest} rebase main`,
		`pwsh -c 'Set-Location ${quest}; git rebase main'`,
		`cmd /c git -C${quest} rebase main`,
		`git -C ${dirname(quest)} -C deep rebase main`,
		`cd ${quest} && git rebase main`,
		`cd -P "${quest}" && git status && git rebase main`,
		`cd ${dirname(quest)} && cd deep && git rebase main`,
		`cd ${quest} && (cd ${other} && ls); git rebase main`,
		"cd ~/deep && git rebase main",
		"cd && git rebase main",
		`bash -c "cd ${quest} && git rebase main"`,
		`cd ${quest} && bash -c "git rebase main"`,
		`cd ${quest} && gh run view 1 --job 2 --log`,
		`cd ${quest} && quest gate pkill node`,
		`quest --root ${quest} check && pkill node`,
		`quest --root=${quest} check && pkill node`,
		...(process.platform === "win32"
			? [`cd ${quest.replace(/^([a-z]):/i, (_, drive: string) => `/${drive.toLowerCase()}`)} && git rebase main`]
			: []),
	])
		expect([command, denials(command)]).toEqual([command, all(true)]);
	for (const command of [
		"git rebase main",
		`git -C ${other} rebase main`,
		`cd ${other} && git push --force origin a`,
		`quest --root ${other} check && pkill node`,
		"cd $repo && git rebase main",
		// Nothing here runs git, gh, or quest.
		`cd ${quest} && pkill node`,
		`cd ${quest} && git status`,
		`echo "git -C ${quest}"; git rebase main`,
	])
		expect([command, denials(command)]).toEqual([command, all(false)]);
	// A bare `cd` goes home in PowerShell too, on every platform that has its tool.
	for (const command of ["cd && git rebase main", "Set-Location; git rebase main", "pwsh -c 'cd; git rebase main'"]) {
		const call = { hook_event_name: "PreToolUse", cwd, session_id: "s1", tool_name: "PowerShell" };
		expect(hook({ ...call, tool_input: { command } }, { env }), command).toContain('"deny"');
	}
	// Antigravity's call can start in a directory of its own.
	expect(denials("git rebase main", { Cwd: quest })).toEqual({ claude: false, codex: false, agy: true });
	expect(spawned).not.toHaveBeenCalled();
});

test("PreToolUse judges a push from outside a Quest repository by the default branch of the one it reaches", () => {
	const quest = initRepository();
	writeFileSync(join(quest, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	execFileSync("git", ["-C", quest, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
	const cwd = checkout(null);
	const at = quest.replaceAll("\\", "/");
	for (const [branch, denied] of [
		["trunk", true],
		["topic", false],
	] as const)
		for (const enter of [`cd ${at} && git commit -am x`, `cd -P ${at}`, `cd ${at}`]) {
			const command = `${enter} && git push origin HEAD:refs/heads/${branch}`;
			const call = { hook_event_name: "PreToolUse", cwd, session_id: "s1", tool_name: "Bash", tool_input: { command } };
			expect([command, hook(call, sampled()).includes('"deny"')]).toEqual([command, denied]);
			// PowerShell, Antigravity's shell on Windows, spells `-P` out.
			const line = process.platform === "win32" ? command.replace("cd -P ", "cd -Path ") : command;
			expect([line, agyHook(agyInput(cwd, "run_command", { CommandLine: line })) !== ""]).toEqual([line, denied]);
		}
});

test("Antigravity's PreToolUse checks its question dialogs", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const call = (name: string, args: Record<string, unknown>) => agyHook(agyInput(cwd, name, args));

	const ask = (options: string[]) => call("ask_question", { questions: [{ question: "Which?", options }] });
	expect(agyDenial(ask(["Keep it", "Drop it"]))).toBe(RULES.recommend);
	expect(ask(["Keep it (Recommended)", "Drop it"])).toBe("");
	// Antigravity's own tool description puts the mark first.
	expect(ask(["(Recommended) Keep it", "Drop it"])).toBe("");
	// Reading is never checked.
	expect(call("read_file", { Path: "/tmp/x" })).toBe("");
});

test("Antigravity's PreToolUse lets everything through outside Quest, and denies when it cannot check", () => {
	const outside = checkout(null);
	expect(agyHook(agyInput(outside, "run_command", { CommandLine: "pkill node" }))).toBe("");
	// A payload Quest cannot read passes outside Quest too.
	expect(agyHook(JSON.stringify({ hookEventName: "PreToolUse", cwd: outside, tool_call: {} }))).toBe("");
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const failed = (text: string, why: string) => {
		const reason = agyDenial(agyHook(text));
		expect(reason).toStartWith("quest hook --harness agy failed, so it denies this call: ");
		expect(reason).toContain(why);
	};
	failed("{ nope", "JSON");
	failed(
		JSON.stringify({ hookEventName: "PostToolUse", cwd }),
		"handles only SessionStart, PreToolUse, and Stop, not PostToolUse",
	);
	failed(JSON.stringify({ hookEventName: "PreToolUse", cwd }), "toolCall.name");
	// Antigravity before 1.5.4 names no cwd, so no repository can be told apart.
	failed(JSON.stringify({ toolCall: { name: "run_command", args: {} } }), "upgrade Antigravity to 1.5.4 or later");
	// A renamed argument would let the call through unchecked.
	failed(agyInput(cwd, "run_command", { Command: "pkill node" }), "run_command has no CommandLine argument");
	failed(agyInput(cwd, "ask_question", { Question: "Which?" }), "ask_question has no questions argument");
	failed(
		JSON.stringify({ hookEventName: "PreToolUse", cwd, toolCall: { name: "run_command", args: [] } }),
		"toolCall.args",
	);
});

test("PostToolUse events, which an older setup installed, print nothing and write nothing", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const call = { cwd, session_id: "s1", tool_use_id: "t1", tool_name: "Bash", tool_input: { command: "ls" } };
	for (const event of ["PostToolUse", "PostToolUseFailure"])
		expect(hook({ ...call, hook_event_name: event, tool_response: { exitCode: 1 } }, deps)).toBe("");
	expect(readdirSync(deps.env.XDG_STATE_HOME)).toEqual([]);
	for (const entries of [CLAUDE_HOOKS, CODEX_HOOKS])
		expect(entries.map((entry) => entry.event)).not.toContain("PostToolUse");
});

test("PreToolUse adds no context to reads and edits an older setup still sends it", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	writeFileSync(join(cwd, "lib.rs"), "");
	for (const [tool_name, tool_input] of [
		["Read", { file_path: join(cwd, "lib.rs") }],
		["Edit", { file_path: "/tmp/x.rs", old_string: "a", new_string: `b ${EM_DASH}` }],
		["apply_patch", { command: "*** Begin Patch\n*** Add File: /tmp/x.ts\n+x\n*** End Patch" }],
	] as const) {
		const output = hook(
			{ hook_event_name: "PreToolUse", cwd, session_id: "s1", tool_use_id: "t1", tool_name, tool_input },
			sampled(),
		);
		expect(output).toBe("");
	}
});

test("Claude write hooks inject nested instructions once, safely and in order", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const root = dirname(dirname(cwd));
	writeFileSync(join(root, "src", "AGENTS.md"), "src rules\n");
	writeFileSync(join(root, "src", "deep", "AGENTS.md"), "deep rules\n");
	const deps = sampled();
	const call = (tool_name: string, session_id: string, file_path: string) =>
		hook(
			{
				hook_event_name: "PreToolUse",
				cwd,
				session_id,
				tool_name,
				tool_input: { file_path, old_string: "", new_string: "" },
			},
			deps,
		);
	for (const [i, tool] of ["Edit", "Write", "MultiEdit", "NotebookEdit"].entries())
		expect(call(tool, `tool-${i}`, join(root, "src", "deep", "new.ts"))).toContain("src rules");
	const first = call("Edit", "duplicate", join(root, "src", "deep", "new.ts"));
	const second = call("Edit", "duplicate", join(root, "src", "deep", "new.ts"));
	expect(first).toContain("deep rules");
	expect(first.indexOf("src rules")).toBeLessThan(first.indexOf("deep rules"));
	expect(second).toBe("");
	const newDirectory = call("Write", "new-directory", join(root, "src", "created", "dir", "new.ts"));
	expect(newDirectory).toContain("src rules");
	const direct = call("Edit", "direct", join(root, "src", "deep", "AGENTS.md"));
	expect(direct).toContain("src rules");
	expect(direct).not.toContain("deep rules");
	mkdirSync(join(root, "src", "other"));
	symlinkSync(join(root, "AGENTS.md"), join(root, "src", "other", "AGENTS.md"));
	const rootLink = call("Edit", "root-link", join(root, "src", "other", "new.ts"));
	expect(rootLink).not.toContain(REFERENCE_LINE);
	const read = hook(
		{
			hook_event_name: "PreToolUse",
			cwd,
			session_id: "read",
			tool_name: "Read",
			tool_input: { file_path: join(root, "src", "deep", "new.ts") },
		},
		deps,
	);
	expect(read).toBe("");
	const original = { file_path: join(root, "src", "deep", "new.ts"), old_string: "a", new_string: "b" };
	const before = structuredClone(original);
	hook({ hook_event_name: "PreToolUse", cwd, session_id: "untouched", tool_name: "Edit", tool_input: original }, deps);
	expect(original).toEqual(before);
	const outside = tempDir();
	symlinkSync(outside, join(root, "src", "outside"));
	expect(call("Edit", "escape", join(root, "src", "outside", "x.ts"))).toBe("");
	writeFileSync(join(outside, "AGENTS.md"), "external rules\n");
	mkdirSync(join(root, "src", "escaped"));
	symlinkSync(join(outside, "AGENTS.md"), join(root, "src", "escaped", "AGENTS.md"));
	expect(call("Edit", "escaped-agent", join(root, "src", "escaped", "x.ts"))).toContain("escapes the Quest checkout");
	hook({ hook_event_name: "SessionStart", source: "clear", session_id: "duplicate", cwd }, deps);
	expect(call("Edit", "duplicate", join(root, "src", "deep", "new.ts"))).toContain("deep rules");
	hook({ hook_event_name: "SessionStart", source: "compact", session_id: "duplicate", cwd }, deps);
	expect(call("Edit", "duplicate", join(root, "src", "deep", "new.ts"))).toContain("deep rules");
	hook({ hook_event_name: "SessionStart", source: "resume", session_id: "duplicate", cwd }, deps);
	expect(call("Edit", "duplicate", join(root, "src", "deep", "new.ts"))).toBe("");
});

test("hook refuses malformed input and events it does not handle", () => {
	expect(() => hook({ cwd: "/" })).toThrow("hook_event_name");
	expect(() => hook({ hook_event_name: "Notification", cwd: "/" })).toThrow("quest setup");
});

test("Antigravity follows PowerShell syntax inside and entering a Quest checkout on Windows", () => {
	const root = checkout(`${REFERENCE_LINE}\n`);
	const call = (cwd: string, CommandLine: string) =>
		agyHook(agyInput(cwd, "run_command", { CommandLine }), process.env, undefined, "win32");
	expect(agyDenial(call(root, "if ($true) {git rebase main}"))).toContain("$env:QUEST_USER_ASKED");
	expect(agyDenial(call(checkout(null), `Set-Location -LiteralPath '${root}'; git rebase main`))).toContain(
		RULES.rewrite,
	);
	const asked = "$" + "{env:QUEST_USER_ASKED}";
	expect(call(root, `${asked} = '1'; git rebase main`)).toBe("");
});
