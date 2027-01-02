// Google's Antigravity CLI as a reviewer, which backs up the other two.

import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../sys/git";
import { nativeRealpath } from "../../sys/path";
import { assertConfinable, confinable, confinementDeniedRead, confinementPaths, inside } from "../claude-sandbox";
import { ReviewerUnavailableError } from "../errors";
import { LOGINS } from "../harness";
import { AGY_LIMIT, agyReset, agyRetry } from "../limit";
import { printed, type Transport } from "../process";
import { workspace } from "../scratch";
import { count, json, names, record, text } from "../values";
import type { Context, Reply, Reviewer, Turn } from "./types";

/** The agent every turn runs as, which its workspace defines. */
const AGENT = "quest-reviewer";

/** The files in a turn's workspace. */
const SETTINGS = "settings.json";
const SCHEMA = "schema.json";
const FILES = "files.txt";

/** The release whose rules `just review-sandbox` first held; an earlier one may resolve a path its rules never see. */
const MINIMUM = [1, 6, 1] as const;

/** Refuse a platform the live suite cannot vouch for, and an agy older than {@link MINIMUM}. */
async function supported(transport: Transport, dir: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
	if (!confinable())
		throw new ReviewerUnavailableError("agy", "not supported", "quest confines agy only on Linux and macOS");
	const output = await printed(transport, ["agy", "--version"], dir, env, signal);
	const found = /(\d+)\.(\d+)\.(\d+)/.exec(output);
	const version = found?.slice(1).map(Number) ?? [];
	// The first part that differs from the minimum's decides, and none differing meets it.
	const at = MINIMUM.findIndex((part, i) => part !== version[i]);
	if (at === -1 || version[at]! > MINIMUM[at]!) return;
	throw new ReviewerUnavailableError(
		"agy",
		"not supported",
		`quest needs agy ${MINIMUM.join(".")} or later, and \`agy --version\` printed ${found?.[0] ?? JSON.stringify(output.trim())}; upgrade agy`,
	);
}

/**
 * A turn's settings, which replace the user's own. In its default mode agy asks before it reads outside its workspace,
 * and a headless turn cannot ask, so it reads only the checkout and the diff files, by where a symlink, `..`, or
 * `file://` URI leads. A refused ask also ends the turn, so the places a reviewer may stray to are denied by name, which
 * only fails the one call; a deny rule beats an allow, so a place that holds a directory the turn reads has each entry
 * beside the way there denied instead. No command, write, web request, or MCP call runs, should a release hand the agent
 * more than its own tools.
 */
export function agySettings(context: Context): string {
	const env = context.sandboxEnv ?? context.env;
	const paths = confinementPaths(context.root, env, context.readable, context.parent);
	assertConfinable(paths, "agy");
	const roots = context.readable === undefined ? [context.root] : [context.root, context.readable];
	const read = [...new Set(roots.flatMap((path) => [path, nativeRealpath(path)]))];
	const holds = (place: string) => read.some((path) => inside(path, place));
	// Resolve each configured root and only links below it. Even realpath of a socket can fail on macOS.
	const outside = (path: string, link = false) => {
		try {
			return [path, realpathSync.native(path)];
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return link && !lstatSync(path, { throwIfNoEntry: false }) ? [] : [path];
			if (["EPERM", "EACCES", "EOPNOTSUPP", "ELOOP", "ENOTDIR"].includes(code ?? "")) return [path];
			throw error;
		}
	};
	const around = (dir: string): string[] =>
		read.includes(dir)
			? []
			: readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
					const path = join(dir, entry.name);
					const places = entry.isSymbolicLink() ? outside(path, true) : [path];
					// Denying a link to, around or into the checkout would also deny its target.
					if (!places.length || places.some((place) => read.some((root) => inside(place, root)))) return [];
					if (!places.some(holds)) return [path];
					return entry.isDirectory() ? around(path) : [];
				});
	const denied = [...confinementDeniedRead(paths, env), ...paths.sources, "/nix/store", "/usr"].flatMap((place) => {
		const names = outside(place);
		return names.some(holds) ? around(names.at(-1)!) : names;
	});
	return JSON.stringify({
		agentMode: "",
		toolPermission: "request-review",
		allowNonWorkspaceAccess: false,
		permissions: {
			allow: read.map((path) => `read_file(${path})`),
			deny: [
				...["command", "write_file", "read_url", "execute_url", "download_url", "mcp"].map((action) => `${action}(*)`),
				...[...new Set(denied)].map((path) => `read_file(${path})`),
			],
		},
	});
}

/**
 * The agent every turn runs as, whose body is the system prompt. It inherits none of the user's rules, hooks, plugins,
 * or MCP tools, and its tools replace agy's own: `finish` returns the `--json-schema` reply, and agy hands a custom agent
 * no search or directory tool.
 */
const agent = (instructions: string) =>
	[
		"---",
		`name: ${AGENT}`,
		"description: Reviews a change by reading its files.",
		"tools:",
		"  - read_file",
		"  - finish",
		"mainAgent: true",
		"subagent: false",
		"inheritMcp: false",
		"inheritCustomizations: false",
		"---",
		"",
		instructions,
		"",
	].join("\n");

/** Each tracked file at the head, unquoted, since a reviewer with no search tool finds its way by these. */
const tracked = (root: string) =>
	git(root, ["-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", "--full-tree", "HEAD"]);

/**
 * One turn, in a private workspace rather than the checkout, whose `.agents` directory agy would load. The prompt
 * arrives on stdin, since an argument holds no more than 128 KiB on Linux.
 */
export function agyTurn(context: Context, prompt: string, session?: string): Turn {
	const settings = agySettings(context);
	const dir = workspace(context.scratch, {
		[`.agents/agents/${AGENT}.md`]: agent(context.instructions),
		[SETTINGS]: settings,
		[SCHEMA]: JSON.stringify(context.schema),
		[FILES]: tracked(context.root),
	});
	const files = join(dir, FILES);
	const opening =
		`You have no shell and no search tool, so run no command: read files by absolute path. The checkout is ` +
		`\`${context.root}\`, and \`${files}\` lists its tracked files; name each file by its path inside the ` +
		"checkout. Reading anything but those files and the diffs named below ends your turn with no review.";
	// The opening turn's own list went with its workspace.
	const resumed = `The checkout's tracked files are now listed in \`${files}\`, and the earlier list is gone.`;
	return {
		argv: [
			"agy",
			"-p",
			"",
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--agent",
			AGENT,
			"--model",
			context.model,
			"--effort",
			context.effort,
			// The agent has no shell; this confines one a release might add, where agy's sandbox can start.
			"--sandbox",
			"--disable-slash-commands",
			"--settings",
			join(dir, SETTINGS),
			"--json-schema",
			join(dir, SCHEMA),
			...(session === undefined ? [] : ["--resume", session]),
		],
		stdin: `${JSON.stringify({
			event: "user",
			message: { role: "user", content: `${session === undefined ? opening : resumed}\n\n${prompt}` },
		})}\n`,
		env: {},
		workspace: { dir, cwd: dir },
		...(context.readable !== undefined && { readable: context.readable }),
		...(context.diffs !== undefined && { diffs: context.diffs }),
	};
}

/** The limit `failure` names, if any. */
function limit(failure: string): Reply["limited"] {
	if (!AGY_LIMIT.test(failure)) return undefined;
	const now = new Date();
	const retry = agyRetry(failure, now);
	return {
		until: agyReset(failure, now),
		outranksLogin: false,
		...(retry !== null && { retry, kind: "rate" as const }),
	};
}

/** It runs on the user's own login. It starts the user's MCP servers, whose tools the agent cannot call. */
export const agy: Reviewer = {
	status: ["agy", "login", "--status"],
	supported,
	login: LOGINS.agy.command,
	credentials: [],
	routeCredentials: [],
	connection: [],
	unauthorized: LOGINS.agy.unauthorized,
	ask: (context, _session, prompt) => agyTurn(context, prompt),
	resume: (context, session, prompt) => agyTurn(context, prompt, session),
	reader() {
		let session: string | undefined;
		let result: Record<string, unknown> | undefined;
		// The result's usage sums the whole conversation, so a turn's own is its steps'.
		const steps = new Map<unknown, Record<string, unknown>>();
		// Each read_file step that ended, by its path as given and whether it returned the file.
		const reads: { path: string; read: boolean }[] = [];
		return {
			line(line) {
				const event = json(line);
				if (event?.event === "init") session = text(event.conversation_id) || session;
				if (event?.event === "result") result = record(event.result);
				const step = record(event?.step_update);
				const usage = record(step?.usage);
				if (usage !== undefined) steps.set(step!.step_index, usage);
				const path = text(record(record(step?.tool_info)?.parameters)?.Path);
				if (step?.tool_name === "read_file" && path !== undefined && (step.state === "DONE" || step.state === "ERROR"))
					reads.push({ path, read: step.state === "DONE" });
			},
			reply(code, stderr) {
				const sum = (key: string) => [...steps.values()].reduce((total, usage) => total + count(usage[key]), 0);
				const cached = sum("cache_read_tokens");
				// Its input tokens leave out the cached ones; its output tokens include thinking.
				const usage = { input: sum("input_tokens") + cached, cached, output: sum("output_tokens") };
				if (result === undefined)
					return { session, usage, error: "agy printed no result", noResult: true, reads, limited: limit(stderr) };
				// A refused ask ends the turn as a success with no reply.
				const denied = (Array.isArray(result.denied_actions) ? result.denied_actions : []).map(
					(action) => text(record(action)?.action) ?? "an action",
				);
				const error =
					result.status !== "SUCCESS"
						? text(result.error) || `agy reported ${String(result.status)}`
						: denied.length > 0
							? `agy denied ${names(denied)}, which ended the turn`
							: undefined;
				return {
					session: text(result.conversation_id) || session,
					text: text(result.response),
					structured: result.structured_output,
					usage,
					error,
					reads,
					limited: error === undefined && code === 0 ? undefined : limit(`${error ?? ""}\n${stderr}`),
				};
			},
		};
	},
};
