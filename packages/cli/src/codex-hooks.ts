// Quest's Codex hooks as Codex itself sees them. Codex skips a hook whose `hooks.json` entry it has not trusted, or
// whose trusted hash no longer matches after `quest setup` rewrote it, with no message in a headless or app-server
// session, so routing and rules silently stop. Codex's own `app-server` reports each hook's trust and, during a turn,
// each run, so Quest asks it rather than recomputing Codex's hashes from `config.toml`.

import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { CODEX_HOOK_COMMAND, type Target, hookState, targets } from "./hooks";
import { version } from "./version";

/** One hook as Codex's `hooks/list` reports it. */
export interface ListedHook {
	key: string;
	eventName: string;
	command?: string;
	sourcePath: string;
	/** Where Codex found it, such as `user` or `project`. */
	source: string;
	displayOrder: number;
	enabled: boolean;
	/** The hash `config.toml` must trust for Codex to run it. */
	currentHash: string;
	trustStatus: string;
}

/** Why Codex will not run one of Quest's hooks. */
export interface Skipped {
	key: string;
	status: "untrusted" | "modified" | "disabled";
}

/** Whether Codex runs Quest's hooks, and if not, why. */
export type CodexHooks =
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

/**
 * Why a Codex `quest records route` call reached the CLI instead of Quest's PreToolUse hook, which rewrites it, for
 * the checkout at `cwd`. Never succeeds: even with every hook trusted, the call cannot be routed from inside Codex's
 * sandbox.
 */
export async function unrouted(
	env: NodeJS.ProcessEnv,
	cwd: string,
	list: () => Promise<ListedHook[]> = () => listHooks(env, cwd),
): Promise<string> {
	const target = targets(env).find((t) => t.kind === "codex");
	if (target === undefined)
		return "Codex's home directory ($CODEX_HOME, else ~/.codex) does not exist here, so `quest setup` installed no Codex hooks";
	const hooks = await codexHooks(target, list);
	if (hooks.kind !== "trusted") return describe(hooks);
	return `${describe(hooks)}, so run the routing command alone in its own Bash call with literal arguments, in a checkout that uses Quest, with this quest on the PATH Codex started with`;
}

/** What one of Quest's hooks did during a probe turn. */
export type Observation =
	| { kind: "ran"; status: string }
	| { kind: "skipped" }
	/** The model ran no shell command, so no PreToolUse could fire. */
	| { kind: "noTool" };

/** What Quest's SessionStart and PreToolUse hooks did in one fresh Codex turn. */
export interface Probe {
	sessionStart: Observation;
	preToolUse: Observation;
}

/** A finished hook run, as Codex's `hook/completed` notification reports it. */
export interface HookRun {
	eventName: string;
	sourcePath: string;
	displayOrder: number;
	status: string;
}

/**
 * What Quest's hooks among `listed` did, judged only from `runs` in the probe's own turn, so an earlier session's
 * marker never counts. `ranTool` says whether the model started a shell command.
 */
export function observe(listed: ListedHook[], path: string, runs: HookRun[], ranTool: boolean): Probe {
	const ours = questHooks(listed, path);
	const seen = (event: string): Observation | undefined => {
		const orders = new Set(ours.filter((h) => h.eventName === event).map((h) => h.displayOrder));
		const run = runs.find(
			(r) => r.eventName === event && samePath(r.sourcePath, path) && orders.has(r.displayOrder),
		);
		return run === undefined ? undefined : { kind: "ran", status: run.status };
	};
	return {
		sessionStart: seen("sessionStart") ?? { kind: "skipped" },
		preToolUse: seen("preToolUse") ?? (ranTool ? { kind: "skipped" } : { kind: "noTool" }),
	};
}

/** One line on what a probed hook did. */
export function describeObservation(event: string, observation: Observation): string {
	switch (observation.kind) {
		case "ran":
			return `${event}: ran (${observation.status})`;
		case "skipped":
			return `${event}: did not run`;
		case "noTool":
			return `${event}: not observed (the model ran no shell command)`;
	}
}

/** Whether a probe saw both hooks complete. */
export function probeOk(probe: Probe): boolean {
	return [probe.sessionStart, probe.preToolUse].every((o) => o.kind === "ran" && o.status === "completed");
}

const LIST_TIMEOUT = 20_000;
const PROBE_TIMEOUT = 300_000;

/** Codex's `hooks/list` for `cwd`, from a short-lived `codex app-server`. */
export function listHooks(env: NodeJS.ProcessEnv, cwd: string): Promise<ListedHook[]> {
	return withAppServer(env, LIST_TIMEOUT, (server) => server.list(cwd));
}

/**
 * Start one ephemeral, read-only Codex thread in a fresh empty directory, as T3 Code and other app-server clients do,
 * ask it to run `true`, and report which of Quest's hooks in `path` ran. Costs one short model turn. Outside a Quest
 * checkout the hooks add nothing, and an ephemeral session keeps no transcript or record.
 */
export async function probe(env: NodeJS.ProcessEnv, path: string): Promise<Probe> {
	const cwd = mkdtempSync(join(tmpdir(), "quest-codex-probe-"));
	try {
		return await withAppServer(env, PROBE_TIMEOUT, async (server) => {
			const listed = await server.list(cwd);
			const runs: HookRun[] = [];
			let ranTool = false;
			let turnStatus: unknown;
			const turnDone = server.until((method, params) => {
				if (method === "hook/completed") runs.push(hookRun(params));
				if (method === "item/started" && isCommand(params)) ranTool = true;
				if (method !== "turn/completed") return false;
				turnStatus = (params as { turn?: { status?: unknown } } | null)?.turn?.status;
				return true;
			});
			// A failed request below fails this too; the await after it reports that.
			turnDone.catch(() => {});
			const thread = (await server.request("thread/start", {
				cwd,
				ephemeral: true,
				sandbox: "read-only",
				approvalPolicy: "never",
			})) as { thread?: { id?: unknown } };
			const id = thread.thread?.id;
			if (typeof id !== "string") throw new Error("thread/start returned no thread id");
			await server.request("turn/start", {
				threadId: id,
				input: [{ type: "text", text: "Run the shell command `true` once, then reply ok.", text_elements: [] }],
			});
			await turnDone;
			// A turn that failed before any command, as when logged out or over quota, says nothing about the hooks.
			if (turnStatus !== "completed" && !ranTool)
				throw new Error(`the probe's Codex turn ended ${JSON.stringify(turnStatus)} without running a command`);
			return observe(listed, path, runs, ranTool);
		});
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

function hookRun(params: unknown): HookRun {
	const run = (params as { run?: Record<string, unknown> } | null)?.run ?? {};
	return {
		eventName: String(run.eventName),
		sourcePath: String(run.sourcePath),
		displayOrder: Number(run.displayOrder),
		status: String(run.status),
	};
}

function isCommand(params: unknown): boolean {
	return (params as { item?: { type?: unknown } } | null)?.item?.type === "commandExecution";
}

/** Quest's own hooks among Codex's listed ones: those from `path` running `quest hook --codex`. */
function questHooks(listed: ListedHook[], path: string): ListedHook[] {
	return listed.filter((h) => h.command === CODEX_HOOK_COMMAND && samePath(h.sourcePath, path));
}

/** Codex canonicalizes the paths it lists, and a dotfiles checkout may link `hooks.json`. */
function samePath(a: string, b: string): boolean {
	if (a === b) return true;
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		return false;
	}
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface AppServer {
	request(method: string, params: unknown): Promise<unknown>;
	list(cwd: string): Promise<ListedHook[]>;
	/** Resolves once `done` returns true for a notification; it sees every notification until then. */
	until(done: (method: string, params: unknown) => boolean): Promise<void>;
}

/**
 * Run `work` against a `codex app-server` speaking JSON-RPC on stdio, which drops replies once its input closes, so
 * input stays open until `work` settles. The server stops after `work`, on `timeout` milliseconds, or on its own
 * exit, each failing whatever still waits.
 */
async function withAppServer<T>(
	env: NodeJS.ProcessEnv,
	timeout: number,
	work: (server: AppServer) => Promise<T>,
): Promise<T> {
	const child = spawn("codex", ["app-server"], { env, stdio: ["pipe", "pipe", "ignore"] });
	const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	const watchers = new Set<{
		done: (method: string, params: unknown) => boolean;
		resolve: () => void;
		reject: (error: Error) => void;
	}>();
	let failure: Error | null = null;
	const fail = (error: Error) => {
		if (failure !== null) return;
		failure = error;
		for (const waiter of pending.values()) waiter.reject(error);
		for (const watcher of watchers) watcher.reject(error);
		pending.clear();
		watchers.clear();
	};
	child.on("error", (error) =>
		fail((error as NodeJS.ErrnoException).code === "ENOENT" ? new Error("codex is not on PATH") : error),
	);
	child.on("exit", (code, signal) => fail(new Error(`codex app-server exited (${signal ?? code})`)));
	child.stdin.on("error", () => {});
	const timer = setTimeout(() => fail(new Error(`codex app-server gave no answer in ${timeout / 1000}s`)), timeout);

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
		let message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (message.method !== undefined && message.id !== undefined) {
			// The probe asks for nothing that needs approval; refuse anything the server asks.
			write({ id: message.id, error: { code: -32601, message: "quest answers no server requests" } });
			return;
		}
		if (message.id !== undefined) {
			const waiter = pending.get(message.id);
			pending.delete(message.id);
			if (message.error) waiter?.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
			else waiter?.resolve(message.result);
			return;
		}
		if (message.method === undefined) return;
		for (const watcher of watchers)
			if (watcher.done(message.method, message.params)) {
				watchers.delete(watcher);
				watcher.resolve();
			}
	});

	const server: AppServer = {
		request,
		async list(cwd) {
			const result = (await request("hooks/list", { cwds: [cwd] })) as { data?: { hooks?: ListedHook[] }[] };
			return (result.data ?? []).flatMap((entry) => entry.hooks ?? []);
		},
		until(done) {
			return new Promise<void>((resolve, reject) => {
				if (failure !== null) return reject(failure);
				watchers.add({ done, resolve, reject });
			});
		},
	};
	try {
		await request("initialize", { clientInfo: { name: "quest", title: null, version }, capabilities: null });
		write({ method: "initialized" });
		return await work(server);
	} finally {
		clearTimeout(timer);
		fail(new Error("codex app-server stopped"));
		lines.close();
		child.kill();
	}
}
