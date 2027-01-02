// `quest hook` naming the calling session to `quest implementer`, `quest review`, and saved routes.

import { afterEach, expect, mock, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { hook } from "../src/quest/hooks/dispatch";
import { USER_ASKED } from "../src/quest/rules";
import { readRole, readRouting } from "../src/review/routing";
import { tempDir } from "./fixture";
import { checkout, sampled } from "./hooks-fixture";

afterEach(() => {
	mock.restore();
});

test.each(["delegate_task", "tool_call"])("local T3 %s requires a separate worktree", (tool) => {
	const cwd = checkout(null);
	const run = (args: object) => {
		const tool_input = tool === "tool_call" ? { name: "delegate_task", arguments: args } : args;
		return hook(
			{ hook_event_name: "PreToolUse", cwd, tool_name: `mcp__t3_code__${tool}`, tool_input },
			{ env: {}, codex: true },
		);
	};
	expect(run({})).toBe("");
	const root = join(cwd, "../..");
	const check = () => {
		for (const args of [{}, { isolation: "shared" }]) {
			expect(JSON.parse(run(args)).hookSpecificOutput).toMatchObject({
				permissionDecision: "deny",
				permissionDecisionReason: expect.stringContaining('isolation: "worktree"'),
			});
		}
		expect(run({ isolation: "worktree" })).toBe("");
		expect(run({ target: { environmentId: "remote", providerInstanceId: "p", model: "m" } })).toBe("");
	};
	mkdirSync(join(root, "quest"));
	writeFileSync(join(root, "quest", "README.md"), "# Quests");
	check();
	rmSync(join(root, "quest", "README.md"));
	writeFileSync(join(root, "AGENTS.md"), REFERENCE_LINE);
	check();
});

test.each(["quest", "bun run --silent quest", "quest --root 'path with ; # inside'", "~/.nix-profile/bin/quest"])(
	"Claude's Bash hook supplies the native child's session ID for %s records route",
	(executable) => {
		const cwd = checkout(`${REFERENCE_LINE}\n`);
		const deps = sampled();
		const command = `${executable} records route --size M --harness claude --model claude-opus-5-5 --effort high`;
		const call = {
			hook_event_name: "PreToolUse",
			cwd,
			session_id: "parent",
			tool_use_id: "t1",
			tool_name: "Bash",
			tool_input: { command, description: "Record routing" },
		};
		expect(hook({ ...call, agent_id: "child", tool_input: { command: "quest records flush" } }, deps)).toBe("");
		expect(
			JSON.parse(hook({ ...call, agent_id: "child", tool_input: { command: `cd repo && ${command}` } }, deps))
				.hookSpecificOutput.updatedInput.command,
		).toBe(`cd repo && ${command} --claude-session 'child'`);
		expect(
			JSON.parse(hook({ ...call, agent_id: "child", tool_input: { command: `bash -c "${command}"` } }, deps))
				.hookSpecificOutput.permissionDecision,
		).toBe("deny");
		for (const agent of [undefined, "child"]) {
			for (const suffix of ["", ";", " # record routing", "; # record routing", "\n# record routing\n"]) {
				const original = { ...call.tool_input, command: `${command}${suffix}` };
				expect(JSON.parse(hook({ ...call, agent_id: agent, tool_input: original }, deps))).toEqual({
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						updatedInput: {
							...original,
							command: `${command} --claude-session '${agent ?? "parent"}'${suffix}`,
						},
					},
				});
			}
		}
	},
);

test("Claude's Bash hook names each concurrent child to quest records route, never to quest review", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const call = { hook_event_name: "PreToolUse", cwd, session_id: "parent", tool_use_id: "t1", tool_name: "Bash" };
	for (const command of ["quest records route", "quest --root . records route"])
		for (const agent of ["a1", "a2"])
			expect(
				JSON.parse(hook({ ...call, agent_id: agent, tool_input: { command } }, deps)).hookSpecificOutput.updatedInput
					.command,
			).toBe(`${command} --claude-session '${agent}'`);
	for (const command of ["quest status 7", "quest review --base origin/main"])
		expect(hook({ ...call, tool_input: { command } }, deps)).not.toContain("updatedInput");
	// A call from a directory outside any checkout is named too.
	const outside = {
		...call,
		cwd: tempDir(),
		agent_id: "a1",
		tool_input: { command: `quest --root ${cwd} records route` },
	};
	expect(JSON.parse(hook(outside, deps)).hookSpecificOutput).toEqual({
		hookEventName: "PreToolUse",
		updatedInput: { command: `quest --root ${cwd} records route --claude-session 'a1'` },
	});
	expect(hook({ ...outside, tool_input: { command: "quest status 7" } }, deps)).toBe("");
});

test("Claude's Bash hook names each routing call in place, denies one in sh -c, and never allows one", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const call = { hook_event_name: "PreToolUse", cwd, session_id: "parent", agent_id: "child", tool_name: "Bash" };
	const output = (command: string, at = cwd) => hook({ ...call, cwd: at, tool_input: { command } }, deps);
	for (const command of ["sh -c 'quest records route --size S'", "bash -c 'quest records route'"]) {
		const { permissionDecision, permissionDecisionReason } = JSON.parse(output(command)).hookSpecificOutput;
		expect(permissionDecision).toBe("deny");
		expect(permissionDecisionReason).toContain("`quest records route ...`");
		// Denied from outside any checkout too, where no repository rule runs.
		expect(JSON.parse(output(command, tempDir())).hookSpecificOutput.permissionDecision).toBe("deny");
	}
	// Each `@` is where the session's argument lands in a pipeline, list, substitution, or multiline script.
	for (const marked of [
		"quest records route@ | head -5",
		"quest records route@ 2>&1 | tail -1",
		"cd repo && quest records route@",
		`${USER_ASKED} quest records route@; echo done`,
		"echo $(quest records route@)",
		'echo "$(quest records route@)" && quest records route@ | tail',
		"quest records route --size <(printf S)@ 2> >(tee log) | tail",
		"cd repo\nquest records route@\nquest records route \\\n  --size S@ 2>&1 | tail\n",
		"bun run --silent quest records route --size S@ | cat",
		"~/.nix-profile/bin/quest records route@ 2>&1 | tail -5",
		'"$HOME/.nix-profile/bin/quest" records route@ | cat',
	]) {
		const { hookSpecificOutput } = JSON.parse(output(marked.replaceAll("@", "")));
		expect(hookSpecificOutput.updatedInput.command).toBe(marked.replaceAll("@", " --claude-session 'child'"));
		expect(hookSpecificOutput).not.toHaveProperty("permissionDecision");
	}
	// Help, other quest commands, and mere mentions run as before.
	for (const command of [
		"quest records route --help | head",
		"quest status 7 | head",
		"quest records flush && echo ok",
		"echo quest review | cat",
		"grep -n 'quest records route' README.md",
		// A review never reads the session.
		`${USER_ASKED} quest review accept --reason ok --user-asked && echo ok`,
		"sh -c 'quest review --base origin/main'",
		"quest review 7 --json | jq .disposition",
	])
		expect(output(command)).toBe("");
	// Standalone calls, with inline assignments, env, and redirects, are routed without granting permission.
	for (const command of [
		"quest records route",
		`${USER_ASKED} quest records route`,
		"QUEST_GATE_STAGE=finish quest records route",
		`env ${USER_ASKED} quest records route`,
		"quest records route 2>&1",
		"quest records route > writer.txt",
		"(quest records route)",
		"quest.exe records route",
	]) {
		const result = JSON.parse(output(command)).hookSpecificOutput;
		expect(result.updatedInput.command).toContain("--claude-session 'child'");
		expect(result).not.toHaveProperty("permissionDecision");
	}
});

test("Claude's PowerShell hook names each routing call in place, quoting the session for PowerShell", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const output = (command: string, tool_name = "PowerShell") =>
		hook(
			{
				hook_event_name: "PreToolUse",
				cwd,
				session_id: "parent",
				agent_id: "it's",
				tool_name,
				tool_input: { command },
			},
			deps,
		);
	// Each `^` is where the session's argument lands.
	for (const marked of [
		"quest records route^",
		"cd C:\\Users\\dev\\repo\r\nquest records route --size S^\r\nquest records route `\r\n  --size M^\r\n",
		"$out = quest records route^ 2>&1; $out",
		"if ($?) { quest records route --size S^ }",
		"& 'C:\\Program Files\\Quest\\QUEST.EXE' --root C:\\a records route^ | Out-Null",
		'Write-Output "$(quest records route^)"',
	]) {
		const { hookSpecificOutput } = JSON.parse(output(marked.replaceAll("^", "")));
		expect(hookSpecificOutput.updatedInput.command).toBe(marked.replaceAll("^", " --claude-session 'it''s'"));
		expect(hookSpecificOutput).not.toHaveProperty("permissionDecision");
	}
	expect(JSON.parse(output("bash -c 'quest records route'")).hookSpecificOutput.permissionDecision).toBe("deny");
	expect(output("Write-Output 'quest records route'")).toBe("");
	expect(
		JSON.parse(output("cd repo\r\nquest records route\r\nls\r\n", "Bash")).hookSpecificOutput.updatedInput.command,
	).toBe("cd repo\r\nquest records route --claude-session 'it'\\''s'\r\nls\r\n");
});

test("Codex's trusted hook saves only a literal route for the calling session", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const env = { ...deps.env, CODEX_THREAD_ID: "parent" };
	const command = "quest records route --size M --harness codex --model gpt-6.2-sol --effort xhigh";
	const call = {
		hook_event_name: "PreToolUse",
		cwd,
		session_id: "child",
		turn_id: "turn",
		tool_use_id: "tool",
		tool_name: "Bash",
	};
	const run = (command: string) => hook({ ...call, tool_input: { command } }, { ...deps, env, codex: true });
	for (const invalid of [
		`${command} && echo extra`,
		`${command} --model $(echo model)`,
		`${command} --claude-session parent`,
		`${command} --harness claude`,
		`${command} --arm B`,
	])
		expect(JSON.parse(run(invalid)).hookSpecificOutput.permissionDecision).toBe("deny");
	expect(run(`echo ${command}`)).toBe("");
	expect(readRouting(env, "codex", "child")).toBeNull();
	const args = "--arm B --cohort m-writer-effort --passed claude/claude-opus-5-5/high=logged-out";
	expect(JSON.parse(run(`bun run --silent ${command} ${args}`)).hookSpecificOutput).toEqual({
		hookEventName: "PreToolUse",
		permissionDecision: "allow",
		updatedInput: { command: "echo 'Quest recorded session routing.'" },
	});
	expect(readRouting(env, "codex", "child")).toEqual({
		size: "M",
		picked: { harness: "codex", model: "gpt-6.2-sol", effort: "xhigh" },
		arm: "B",
		cohort: "m-writer-effort",
		experiments: { "m-writer-effort": "B" },
		passed: [{ harness: "claude", model: "claude-opus-5-5", effort: "high", reason: "logged-out" }],
	});
	expect(readRouting(env, "codex", "parent")).toBeNull();
	// A role alone is recorded without a routing, and one beside a routing with it.
	expect(readRole(env, "codex", "child")).toBeNull();
	for (const [session, role] of [
		["child", "coordinating"],
		["lone", "planning"],
	] as const) {
		const input = { command: `quest records route --role ${role}` };
		const answer = hook({ ...call, session_id: session, tool_input: input }, { ...deps, env, codex: true });
		expect(JSON.parse(answer).hookSpecificOutput.permissionDecision).toBe("allow");
		expect(readRole(env, "codex", session)).toBe(role);
	}
	expect(readRouting(env, "codex", "child")?.arm).toBe("B");
	expect(readRouting(env, "codex", "lone")).toBeNull();
	run(`${command} --role iterating`);
	expect(readRole(env, "codex", "child")).toBe("iterating");
	// The entry in either compact form, its harness the hook's own when unnamed.
	const entry = '{"harness":"codex","model":"gpt-6.3-astra","effort":"medium","routeCommand":"quest records route"}';
	for (const [session, flags] of [
		["bare", "--model gpt-6.3-astra --effort medium"],
		["entry", "--entry codex/gpt-6.3-astra/medium"],
		["json", `--json '${entry}'`],
	] as const) {
		const input = { command: `quest records route --size S ${flags}` };
		const answer = hook({ ...call, session_id: session, tool_input: input }, { ...deps, env, codex: true });
		expect(JSON.parse(answer).hookSpecificOutput.permissionDecision).toBe("allow");
		expect(readRouting(env, "codex", session)?.picked).toEqual({
			harness: "codex",
			model: "gpt-6.3-astra",
			effort: "medium",
		});
	}
	for (const invalid of [
		"--role boss",
		"--role planning --size M",
		"",
		"--size S --entry claude/claude-opus-5-6/medium",
		`--size S --json '${entry}'x`,
		`--size S --json '${entry}'\necho extra`,
		`--size S --json '${entry}' && echo extra`,
		`--size S --json "${entry}"`,
	])
		expect(JSON.parse(run(`quest records route ${invalid}`)).hookSpecificOutput.permissionDecision).toBe("deny");
	expect(readRole(env, "codex", "child")).toBe("iterating");
});

test("Codex routes for the caller regardless of checkout, but only warns about skipped Quest repositories", () => {
	const cwd = checkout(null);
	const root = join(cwd, "../..");
	const referenced = checkout(REFERENCE_LINE);
	const deps = { ...sampled(), codex: true };
	const plain = "echo 'Quest recorded session routing.'";
	const skipped =
		"echo 'Quest recorded session routing. Most hooks and session records skip this checkout until quest init adds the Quests: reference line.'";
	let session = 0;
	const check = (
		cwd: string,
		executable: string,
		expected: string,
		platform: NodeJS.Platform = "linux",
		tool_name = "Bash",
	) => {
		const agent_id = `child-${session++}`;
		const call = {
			hook_event_name: "PreToolUse",
			cwd,
			session_id: "parent",
			agent_id,
			tool_name,
			tool_input: {
				command: `  ${executable} records route --size S --entry codex/gpt-6.3-astra/medium  `,
				description: "Route",
			},
		};
		expect(JSON.parse(hook(call, { ...deps, platform })).hookSpecificOutput).toEqual({
			hookEventName: "PreToolUse",
			permissionDecision: "allow",
			updatedInput: { command: expected, description: "Route" },
		});
		expect(readRouting(deps.env, "codex", agent_id)?.picked.model).toBe("gpt-6.3-astra");
	};
	check(tempDir(), "quest", plain);
	const source = tempDir();
	writeFileSync(join(source, "quest.toml"), "");
	writeFileSync(join(source, "CLAUDE.md"), REFERENCE_LINE);
	check(source, "quest", plain);
	check(tempDir(), `quest --root '${referenced}'`, plain);
	check(cwd, "quest.exe --root=.", plain);
	for (const executable of [
		"/home/user/.nix-profile/bin/quest",
		"~/.nix-profile/bin/quest",
		"bun run --silent quest --root 'path with ; # inside'",
	])
		check(referenced, executable, plain);
	mkdirSync(join(root, "quest"));
	writeFileSync(join(root, "quest/README.md"), "# Quests");
	check(cwd, "quest", skipped);
	check(cwd, `quest --root '${referenced}'`, skipped);
	rmSync(join(root, "quest/README.md"));
	writeFileSync(join(root, "quest.toml"), "");
	check(cwd, "C:\\tools\\QUEST.EXE --root C:\\src", skipped, "win32");
	check(cwd, "quest.exe --root=C:\\src", skipped, "linux", "PowerShell");
	expect(readRouting(deps.env, "codex", "parent")).toBeNull();
	expect(hook({ hook_event_name: "SessionStart", cwd }, deps)).toBe("");
});

test.each(["linux", "win32"] as const)("Codex denies every compound route without saving on %s", (platform) => {
	const cwd = checkout(null);
	const deps = { ...sampled(), codex: true, platform };
	const run = (command: string) =>
		hook(
			{
				hook_event_name: "PreToolUse",
				cwd,
				session_id: "child",
				tool_name: "Bash",
				tool_input: { command },
			},
			deps,
		);
	for (const executable of ["quest", "bun run --silent quest --root .", "bin/quest.exe --root=repo"]) {
		const route = `${executable} records route --role implementing`;
		for (const command of [
			`echo before && ${route}`,
			`${route}; echo after`,
			`${route}\n${route}`,
			`${route} || echo failed`,
			`echo before | ${route}`,
			`${route} | cat`,
			`${route} 2>&1`,
			`>out ${route}`,
			`${route} # ignored`,
			`(${route})`,
			`sh -c '${route}'`,
			`bash -lc '${route}'`,
			`pwsh -Command '${route}'`,
			`echo "$(${route})"`,
			`env TEST=value ${route}`,
			`${route} --role $(echo planning)`,
			`${route} --role $role`,
			`${route} --role "$role"`,
			`${route} --role "planning"`,
			`${route} --role 'plan'ning`,
			`${route} --role plan* `,
			`${route} --role 'planning`,
		]) {
			expect(JSON.parse(run(command)).hookSpecificOutput, command).toMatchObject({ permissionDecision: "deny" });
		}
		expect(run(`echo ${route}`)).toBe("");
		expect(run(`echo '${route}'`)).toBe("");
	}
	for (const prefix of [
		"quest --root=",
		"quest --root ''",
		"quest --root ~/repo",
		"quest --root $path",
		"quest --root $(pwd)",
		'"bin/quest"',
		'quest --root "repo"',
		"quest --root a'b'",
	]) {
		const command = `${prefix} records route --role implementing`;
		expect(JSON.parse(run(command)).hookSpecificOutput.permissionDecision, command).toBe("deny");
	}
	if (platform === "win32") {
		for (const prefix of ["& 'C:\\Program Files\\Quest\\quest.exe'", "quest --root @paths", "$out = quest"])
			expect(JSON.parse(run(`${prefix} records route --role planning`)).hookSpecificOutput.permissionDecision).toBe(
				"deny",
			);
	}
	expect(readRole(deps.env, "codex", "child")).toBeNull();
});

test("Codex lets quest records route --help/-h pass through while denying non-help forms (#3150)", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = { ...sampled(), codex: true };
	const run = (command: string) =>
		hook(
			{
				hook_event_name: "PreToolUse",
				cwd,
				session_id: "child",
				tool_name: "Bash",
				tool_input: { command },
			},
			deps,
		);
	for (const helpCmd of [
		"quest records route --help",
		"quest records route -h",
		"quest records route --size M --help",
		"bun run --silent quest records route --help",
		"quest --root . records route --help",
		"quest records route --help | head",
	])
		expect(run(helpCmd), helpCmd).toBe("");
	expect(readRouting(deps.env, "codex", "child")).toBeNull();
	// Guarded forms around `--help` stay denied.
	for (const denied of [
		"quest records route -- --help",
		"quest records route --role implementing && quest records route --help",
	])
		expect(JSON.parse(run(denied)).hookSpecificOutput.permissionDecision, denied).toBe("deny");
	// Normal routing interception stays intact.
	expect(JSON.parse(run("quest records route --role implementing")).hookSpecificOutput).toEqual({
		hookEventName: "PreToolUse",
		permissionDecision: "allow",
		updatedInput: { command: "echo 'Quest recorded session routing.'" },
	});
	expect(readRole(deps.env, "codex", "child")).toBe("implementing");
});
