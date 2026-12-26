// Quest's Codex hooks as Codex itself sees them. Codex skips a hook whose `hooks.json` entry it has not trusted, or
// whose trusted hash no longer matches after `quest setup` rewrote it, with no message in a headless or app-server
// session, so routing and rules silently stop. Codex's own `app-server` reports each hook's trust, so Quest asks it
// rather than recomputing Codex's hashes from `config.toml`.

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { directProgram, pathProgram, programCommand, programEnvironment, signalProcess } from "../sys/program";
import { version } from "../sys/version";
import { CODEX_HOOK_COMMAND } from "./hooks/codex";
import { hookState } from "./hooks/settings";
import type { Target } from "./hooks/types";

/** One hook as Codex's `hooks/list` reports it. */
export interface ListedHook {
	key: string;
	eventName: string;
	command?: string;
	sourcePath: string;
	/** Where Codex found it, such as `user` or `project`. */
	source: string;
	enabled: boolean;
	/** The hash `config.toml` must trust for Codex to run it. */
	currentHash: string;
	trustStatus: string;
}

/** Why Codex will not run one of Quest's hooks. */
interface Skipped {
	key: string;
	status: "untrusted" | "modified" | "disabled";
}

/** Whether Codex runs Quest's hooks, and if not, why. */
type CodexHooks =
	| { kind: "missing"; path: string }
	| { kind: "drifted"; path: string }
	| { kind: "untrusted"; path: string; hooks: Skipped[] }
	| { kind: "trusted"; path: string }
	| { kind: "unknown"; path: string; reason: string };

/**
 * Diagnose Quest's hooks in Codex's `target`: missing or drifted from what this `quest` installs, read from the file,
 * then, from `list` (Codex's `hooks/list`), untrusted, modified since trusted, or disabled. A failed `list` is
 * `unknown`, never trusted.
 */
export async function codexHooks(target: Target, list: () => Promise<ListedHook[]>): Promise<CodexHooks> {
	const { path } = target;
	let state: ReturnType<typeof hookState>;
	try {
		state = hookState(target);
	} catch (error) {
		return { kind: "unknown", path, reason: message(error) };
	}
	if (state !== "current") return { kind: state, path };
	let listed: ListedHook[];
	try {
		listed = await list();
	} catch (error) {
		return { kind: "unknown", path, reason: `Codex's hooks/list failed: ${message(error)}` };
	}
	const ours = questHooks(listed, path);
	if (ours.length !== target.hooks.length)
		return {
			kind: "unknown",
			path,
			reason: `Codex lists ${ours.length} of Quest's ${target.hooks.length} hooks from ${path}; it may read another CODEX_HOME`,
		};
	// Only a status Quest knows is evidence; a Codex that renames or drops one leaves trust unknown.
	const strange = ours.find((hook) => !["trusted", "managed", "untrusted", "modified"].includes(hook.trustStatus));
	if (strange !== undefined)
		return {
			kind: "unknown",
			path,
			reason: `Codex reports ${strange.key} as ${JSON.stringify(strange.trustStatus)}`,
		};
	const skipped: Skipped[] = ours.flatMap((hook): Skipped[] => {
		if (!hook.enabled) return [{ key: hook.key, status: "disabled" }];
		if (hook.trustStatus === "untrusted" || hook.trustStatus === "modified")
			return [{ key: hook.key, status: hook.trustStatus }];
		return [];
	});
	return skipped.length > 0 ? { kind: "untrusted", path, hooks: skipped } : { kind: "trusted", path };
}

/** One line on `hooks`, naming what to do when Codex skips them. */
export function describe(hooks: CodexHooks): string {
	switch (hooks.kind) {
		case "missing":
			return `${hooks.path} lacks Quest's Codex hooks; run \`quest setup\`, then trust them with /hooks in Codex`;
		case "drifted":
			return `${hooks.path} holds Quest hooks other than quest ${version} installs; run \`quest setup\`, then trust them again with /hooks in Codex`;
		case "untrusted": {
			const disabled = hooks.hooks.some((h) => h.status === "disabled");
			const untrusted = hooks.hooks.some((h) => h.status !== "disabled");
			const fix = [untrusted ? "review and trust" : "", disabled ? "enable" : ""].filter(Boolean).join(" and ");
			return `Codex skips Quest's hooks ${hooks.hooks.map((h) => `${h.key} (${h.status})`).join(", ")}; ${fix} them with /hooks in Codex`;
		}
		case "trusted":
			return `Quest's Codex hooks in ${hooks.path} are installed and trusted`;
		case "unknown":
			return `cannot tell whether Codex trusts Quest's hooks in ${hooks.path} (${hooks.reason}); check /hooks in Codex`;
	}
}

/** Quest's own hooks among Codex's listed ones: those from `path` running `quest hook --harness codex`. */
function questHooks(listed: ListedHook[], path: string): ListedHook[] {
	return listed.filter((h) => h.command === CODEX_HOOK_COMMAND && samePath(h.sourcePath, path));
}

/** Codex canonicalizes the paths it lists, and a dotfiles checkout may link `hooks.json`. */
function samePath(a: string, b: string): boolean {
	if (a === b) return true;
	try {
		return canonical(a) === canonical(b);
	} catch {
		return false;
	}
}

/** `path` with links resolved and, on Windows, neither case nor the `\\?\` that Rust's `canonicalize` adds. */
function canonical(path: string): string {
	if (process.platform !== "win32") return realpathSync(path);
	const plain = withoutPrefix(path);
	let real: string;
	try {
		real = realpathSync.native(plain);
	} catch {
		// Windows cannot name the final path on some mounted volumes, where Node's own walk of the links still can.
		real = realpathSync(plain);
	}
	return withoutPrefix(real).toLowerCase();
}

/** A Windows path without its extended-length prefix. */
const withoutPrefix = (path: string) => path.replace(/^\\\\\?\\(?:(UNC)\\)?/i, (_, unc) => (unc ? "\\\\" : ""));

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const LIST_TIMEOUT = 20_000;

/** How to start `codex` with `args`: past npm's or pnpm's `.cmd` shim to its target, or through cmd.exe for another. */
function codexProgram(env: NodeJS.ProcessEnv, args: string[]) {
	const safe = programEnvironment(env);
	// Through its link, since a mise or Volta shim picks its tool by the name it runs under.
	const program = pathProgram("codex", safe);
	if (program === undefined) throw new Error("codex is not on PATH");
	try {
		return { ...directProgram(program, args, safe), windowsVerbatimArguments: false };
	} catch {
		return { ...programCommand(program, args, safe), env: safe };
	}
}

/**
 * Codex's `hooks/list` for `cwd`, from a short-lived `codex app-server` speaking JSON-RPC on stdio. It drops replies
 * once its input closes, so input stays open until the list arrives, the timeout passes, or the server exits.
 */
export async function listHooks(env: NodeJS.ProcessEnv, cwd: string): Promise<ListedHook[]> {
	const { file, args, ...launch } = codexProgram(env, ["app-server"]);
	const child = spawn(file, args, { ...launch, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
	const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	let failure: Error | null = null;
	const fail = (error: Error) => {
		if (failure !== null) return;
		failure = error;
		for (const waiter of pending.values()) waiter.reject(error);
		pending.clear();
	};
	child.on("error", fail);
	child.on("exit", (code, signal) => fail(new Error(`codex app-server exited (${signal ?? code})`)));
	child.stdin.on("error", () => {});
	const timer = setTimeout(
		() => fail(new Error(`codex app-server gave no answer in ${LIST_TIMEOUT / 1000}s`)),
		LIST_TIMEOUT,
	);

	let next = 0;
	const write = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	const request = (method: string, params: unknown) =>
		new Promise<unknown>((resolve, reject) => {
			if (failure !== null) return reject(failure);
			const id = ++next;
			pending.set(id, { resolve, reject });
			write({ id, method, params });
		});
	const lines = createInterface({ input: child.stdout });
	lines.on("line", (line) => {
		let message: { id?: number; method?: string; result?: unknown; error?: { message?: string } };
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		// Only replies matter: a notification or a server's own request, whose ID may match one of ours, is ignored.
		if (message.method !== undefined || message.id === undefined) return;
		const waiter = pending.get(message.id);
		pending.delete(message.id);
		if (message.error) waiter?.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
		else waiter?.resolve(message.result);
	});

	try {
		await request("initialize", { clientInfo: { name: "quest", title: null, version }, capabilities: null });
		write({ method: "initialized" });
		const result = (await request("hooks/list", { cwds: [cwd] })) as { data?: { hooks?: ListedHook[] }[] };
		return (result.data ?? []).flatMap((entry) => entry.hooks ?? []);
	} finally {
		clearTimeout(timer);
		fail(new Error("codex app-server stopped"));
		lines.close();
		// On Windows a shim's Node or cmd.exe would leave the server it started behind.
		if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
			signalProcess(child.pid, "SIGTERM", env);
	}
}
