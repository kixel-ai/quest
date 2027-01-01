// Diagnosing why Codex skips Quest's hooks, from `hooks.json` and Codex's own `hooks/list`.

import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { main } from "../src/main";
import { codexHooks, describe, type ListedHook, listHooks } from "../src/quest/codex-hooks";
import { CODEX_HOOK_COMMAND, CODEX_HOOKS } from "../src/quest/hooks/codex";
import { setup } from "../src/quest/hooks/settings";
import type { Target } from "../src/quest/hooks/types";
import { which } from "../src/sys/program";
import { tempDir } from "./fixture";

const EVENTS: Record<string, string> = {
	SessionStart: "sessionStart",
	PreToolUse: "preToolUse",
	Stop: "stop",
	SubagentStop: "subagentStop",
	SessionEnd: "sessionEnd",
};

/** A Codex home whose `hooks.json` holds Quest's current hooks after the user's own SessionStart hook. */
function installed(): { env: NodeJS.ProcessEnv; target: Target } {
	const home = tempDir();
	const path = join(home, "hooks.json");
	const user = { type: "command", command: "dev-shell-hook codex" };
	writeFileSync(path, JSON.stringify({ hooks: { SessionStart: [{ hooks: [user] }] } }));
	const target: Target = { kind: "codex", name: "Codex", path, hooks: CODEX_HOOKS };
	setup(target);
	const profile = tempDir();
	return { env: { HOME: profile, USERPROFILE: profile, CODEX_HOME: home }, target };
}

/** Codex's `hooks/list` for `path` as installed: the user's hook first, then Quest's, each trusted. */
function listed(path: string): ListedHook[] {
	const user: ListedHook = {
		key: `${path}:session_start:0:0`,
		eventName: "sessionStart",
		command: "dev-shell-hook codex",
		sourcePath: path,
		source: "user",
		enabled: true,
		currentHash: "sha256:user",
		trustStatus: "trusted",
	};
	return [
		user,
		...CODEX_HOOKS.map((hook, index): ListedHook => {
			const event = EVENTS[hook.event]!;
			const snake = event.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
			return {
				key: `${path}:${snake}:${hook.event === "SessionStart" ? 1 : 0}:0`,
				eventName: event,
				command: CODEX_HOOK_COMMAND,
				sourcePath: path,
				source: "user",
				enabled: true,
				currentHash: `sha256:${index}`,
				trustStatus: "trusted",
			};
		}),
	];
}

const never = () => Promise.reject(new Error("hooks/list must not be asked"));

test("a missing hooks.json or one without Quest's hooks is missing, without asking Codex", async () => {
	const path = join(tempDir(), "hooks.json");
	const target: Target = { kind: "codex", name: "Codex", path, hooks: CODEX_HOOKS };
	expect(await codexHooks(target, never)).toEqual({ kind: "missing", path });
	writeFileSync(path, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "other" }] }] } }));
	const missing = await codexHooks(target, never);
	expect(missing).toEqual({ kind: "missing", path });
	expect(describe(missing)).toContain("run `quest setup`");
});

test("a matcher or command another quest wrote is drifted", async () => {
	const { target } = installed();
	const settings = JSON.parse(readFileSync(target.path, "utf8"));
	const preToolUse = settings.hooks.PreToolUse[0];
	preToolUse.matcher = "Bash|apply_patch";
	writeFileSync(target.path, JSON.stringify(settings));
	expect(await codexHooks(target, never)).toEqual({ kind: "drifted", path: target.path });
	// A hook Quest no longer installs, such as an older PostToolUse, drifts too.
	setup(target);
	const older = JSON.parse(readFileSync(target.path, "utf8"));
	older.hooks.PostToolUse = [{ hooks: [{ type: "command", command: CODEX_HOOK_COMMAND }] }];
	writeFileSync(target.path, JSON.stringify(older));
	const drifted = await codexHooks(target, never);
	expect(drifted.kind).toBe("drifted");
	expect(describe(drifted)).toContain("trust them again with /hooks");
});

test("another tool's group around Quest's, or a formatter's key order, is no drift", async () => {
	const { target } = installed();
	const settings = JSON.parse(readFileSync(target.path, "utf8"));
	// Appended after Quest's SessionStart group, so Codex's index-keyed trust for Quest's hooks still holds.
	settings.hooks.SessionStart.push({ hooks: [{ type: "command", command: "later-hook" }] });
	settings.hooks.PreToolUse[0].hooks[0] = { command: CODEX_HOOK_COMMAND, type: "command" };
	const { Stop, ...rest } = settings.hooks;
	settings.hooks = { Stop, ...rest };
	writeFileSync(target.path, JSON.stringify(settings));
	expect(await codexHooks(target, async () => listed(target.path))).toEqual({ kind: "trusted", path: target.path });
});

test("a stale trusted hash, an untrusted hook, or a disabled one names each skipped hook", async () => {
	const { target } = installed();
	const hooks = listed(target.path);
	hooks[2]!.trustStatus = "modified";
	hooks[1]!.trustStatus = "untrusted";
	hooks[4]!.enabled = false;
	// The user's own untrusted hook is not Quest's to report.
	hooks[0]!.trustStatus = "untrusted";
	const result = await codexHooks(target, async () => hooks);
	expect(result).toEqual({
		kind: "untrusted",
		path: target.path,
		hooks: [
			{ key: hooks[1]!.key, status: "untrusted" },
			{ key: hooks[2]!.key, status: "modified" },
			{ key: hooks[4]!.key, status: "disabled" },
		],
	});
	expect(describe(result)).toContain(`${hooks[2]!.key} (modified)`);
	expect(describe(result)).toContain("review and trust and enable them");
	hooks[1]!.trustStatus = "trusted";
	hooks[2]!.trustStatus = "trusted";
	expect(describe(await codexHooks(target, async () => hooks))).toContain("; enable them with /hooks");
});

test("matching trusted or managed hashes are trusted, through a linked hooks.json too", async () => {
	const { target } = installed();
	const hooks = listed(target.path);
	hooks[3]!.trustStatus = "managed";
	expect(await codexHooks(target, async () => hooks)).toEqual({ kind: "trusted", path: target.path });
	// Codex lists the canonical path; a dotfiles checkout links hooks.json from elsewhere.
	const link = join(tempDir(), "hooks.json");
	symlinkSync(target.path, link);
	expect(await codexHooks({ ...target, path: link }, async () => hooks)).toEqual({ kind: "trusted", path: link });
});

test.if(process.platform === "win32")(
	"a Windows path matches in another case, or with the prefix Rust's canonicalize adds",
	async () => {
		const { target } = installed();
		for (const sourcePath of [`\\\\?\\${target.path}`, target.path.toUpperCase(), target.path.replaceAll("\\", "/")]) {
			const hooks = listed(target.path).map((hook) => ({ ...hook, sourcePath }));
			expect(await codexHooks(target, async () => hooks)).toEqual({ kind: "trusted", path: target.path });
		}
		const other = listed(`\\\\?\\${join(tempDir(), "hooks.json")}`);
		expect((await codexHooks(target, async () => other)).kind).toBe("unknown");
	},
);

/** A Codex whose `app-server` lists one hook, naming the arguments it got as its command. */
const SERVER = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) return;
	const hooks = [{ key: params.cwds?.[0], command: process.argv.slice(2).join(" ") }];
	console.log(JSON.stringify({ id, result: method === "hooks/list" ? { data: [{ hooks }] } : {} }));
});
`;

/** npm's cmd-shim output for a Node script. */
const NPM_SHIM = String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\codex.cjs" %*
`;

test.if(process.platform === "win32").each([
	["npm's shim", NPM_SHIM],
	["another batch file", '@echo off\n"%NODE%" "%~dp0codex.cjs" %*\n'],
])("Codex's hooks are listed through %s in a directory with a space", async (_, shim) => {
	const bin = join(tempDir(), "a b");
	mkdirSync(bin);
	writeFileSync(join(bin, "codex.cjs"), SERVER);
	writeFileSync(join(bin, "codex.cmd"), shim.replaceAll("\n", "\r\n"));
	const node = which("node", process.env)!;
	const env = { SystemRoot: process.env.SystemRoot, Path: [bin, dirname(node)].join(delimiter), NODE: node };
	expect(await listHooks(env, "C:\\repo")).toEqual([{ key: "C:\\repo", command: "app-server" } as ListedHook]);
});

test("Codex's hooks are listed through a link to a shim that picks its tool by the name it runs under", async () => {
	const [bin, shims] = [tempDir(), tempDir()];
	const windows = process.platform === "win32";
	writeFileSync(join(bin, "codex.cjs"), SERVER);
	const shim = join(shims, windows ? "shim.cmd" : "shim");
	const dispatch = windows
		? '@if "%~n0"=="codex" "%NODE%" "%SERVER%" %*\r\n'
		: '#!/bin/sh\ncase "$0" in */codex) exec "$NODE" "$SERVER" "$@" ;; esac\nexit 1\n';
	writeFileSync(shim, dispatch, { mode: 0o755 });
	symlinkSync(shim, join(bin, windows ? "codex.cmd" : "codex"));
	const env = {
		SystemRoot: process.env.SystemRoot,
		PATH: bin,
		NODE: which("node", process.env)!,
		SERVER: join(bin, "codex.cjs"),
	};
	expect(await listHooks(env, "/repo")).toEqual([{ key: "/repo", command: "app-server" } as ListedHook]);
});

test("listing Codex's hooks without Codex on PATH says so", async () => {
	await expect(listHooks({ PATH: tempDir() }, tempDir())).rejects.toThrow("codex is not installed: no codex on PATH");
});

test("trust is unknown, never trusted, when Codex cannot be asked or lists other hooks", async () => {
	const { target } = installed();
	const failed = await codexHooks(target, () => Promise.reject(new Error("codex is not on PATH")));
	expect(failed).toEqual({
		kind: "unknown",
		path: target.path,
		reason: "Codex's hooks/list failed: codex is not on PATH",
	});
	expect(describe(failed)).toContain("check /hooks in Codex");
	// Codex reading another CODEX_HOME lists none of these hooks.
	const elsewhere = listed(join(tempDir(), "hooks.json"));
	expect((await codexHooks(target, async () => elsewhere)).kind).toBe("unknown");
	// A status this quest does not know is no evidence of trust.
	const renamed = listed(target.path);
	renamed[1]!.trustStatus = "approved";
	expect((await codexHooks(target, async () => renamed)).kind).toBe("unknown");
	writeFileSync(target.path, "{");
	expect((await codexHooks(target, never)).kind).toBe("unknown");
});

test("quest records route --harness codex fails closed, pointing at setup status and /hooks", async () => {
	let stderr = "";
	const code = await main(
		["records", "route", "--size", "S", "--harness", "codex", "--model", "gpt-6.2-sol", "--effort", "high"],
		{ stdout: () => {}, stderr: (text) => (stderr += text) },
	);
	expect(code).toBe(2);
	expect(stderr).toContain("Quest's Codex PreToolUse hook did not intercept this routing call");
	expect(stderr).toContain("`quest setup status`");
	expect(stderr).toContain("/hooks in Codex");
});
