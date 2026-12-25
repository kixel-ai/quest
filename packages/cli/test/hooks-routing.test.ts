// `quest hook` naming the calling session to `quest implementer`, `quest review`, and saved routes.

import { afterEach, expect, mock, test } from "bun:test";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { hook } from "../src/quest/hooks/dispatch";
import { USER_ASKED } from "../src/quest/rules";
import { readRole, readRouting } from "../src/review/routing";
import { tempDir } from "./fixture";
import { checkout, sampled } from "./hooks-fixture";

afterEach(() => {
	mock.restore();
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

test("Claude's Bash hook names each concurrent child to quest implementer, never to quest review", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const call = { hook_event_name: "PreToolUse", cwd, session_id: "parent", tool_use_id: "t1", tool_name: "Bash" };
	for (const command of ["quest implementer", "quest --root . implementer"])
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
		tool_input: { command: `quest --root ${cwd} implementer` },
	};
	expect(JSON.parse(hook(outside, deps)).hookSpecificOutput).toEqual({
		hookEventName: "PreToolUse",
		updatedInput: { command: `quest --root ${cwd} implementer --claude-session 'a1'` },
	});
	expect(hook({ ...outside, tool_input: { command: "quest status 7" } }, deps)).toBe("");
});

test("Claude's Bash hook names each session-naming quest call in place, denies one in sh -c, and never allows one", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const call = { hook_event_name: "PreToolUse", cwd, session_id: "parent", agent_id: "child", tool_name: "Bash" };
	const output = (command: string, at = cwd) => hook({ ...call, cwd: at, tool_input: { command } }, deps);
	for (const [command, name] of [
		["sh -c 'quest records route --size S'", "records route"],
		["bash -c 'quest implementer'", "implementer"],
	] as const) {
		const { permissionDecision, permissionDecisionReason } = JSON.parse(output(command)).hookSpecificOutput;
		expect(permissionDecision).toBe("deny");
		expect(permissionDecisionReason).toContain(`\`quest ${name} ...\``);
		// Denied from outside any checkout too, where no repository rule runs.
		expect(JSON.parse(output(command, tempDir())).hookSpecificOutput.permissionDecision).toBe("deny");
	}
	// Each `@` is where the session's argument lands in a pipeline, list, substitution, or multiline script.
	for (const marked of [
		"quest implementer@ | head -5",
		"quest implementer@ 2>&1 | tail -1",
		"cd repo && quest implementer@",
		`${USER_ASKED} quest implementer@; echo done`,
		"echo $(quest implementer@)",
		'echo "$(quest implementer@)" && quest implementer@ | tail',
		"quest records route --size <(printf S)@ 2> >(tee log) | tail",
		"cd repo\nquest implementer@\nquest records route \\\n  --size S@ 2>&1 | tail\n",
		"bun run --silent quest records route --size S@ | cat",
		"~/.nix-profile/bin/quest implementer@ 2>&1 | tail -5",
		'"$HOME/.nix-profile/bin/quest" implementer@ | cat',
	]) {
		const { hookSpecificOutput } = JSON.parse(output(marked.replaceAll("@", "")));
		expect(hookSpecificOutput.updatedInput.command).toBe(marked.replaceAll("@", " --claude-session 'child'"));
		expect(hookSpecificOutput).not.toHaveProperty("permissionDecision");
	}
	// Help, other quest commands, and mere mentions run as before.
	for (const command of [
		"quest implementer --help | head",
		"quest status 7 | head",
		"quest records flush && echo ok",
		"echo quest review | cat",
		"grep -n 'quest implementer' README.md",
		// A review never reads the session.
		`${USER_ASKED} quest review --accept ok && echo ok`,
		"sh -c 'quest review --base origin/main'",
		"quest review --reviewers --json | jq .harnesses",
	])
		expect(output(command)).toBe("");
	// Standalone calls, with inline assignments, env, and redirects, are routed without granting permission.
	for (const command of [
		"quest implementer",
		`${USER_ASKED} quest implementer`,
		"QUEST_GATE_STAGE=finish quest implementer",
		`env ${USER_ASKED} quest implementer`,
		"quest implementer 2>&1",
		"quest implementer > writer.txt",
		"(quest implementer)",
		"quest.exe implementer",
	]) {
		const result = JSON.parse(output(command)).hookSpecificOutput;
		expect(result.updatedInput.command).toContain("--claude-session 'child'");
		expect(result).not.toHaveProperty("permissionDecision");
	}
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
		`${command} --help`,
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
