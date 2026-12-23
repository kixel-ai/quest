// Antigravity's `agy` as an advisor, which has no shell and so reads the head from an export.

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../sys/git";
import { programEnvironment } from "../../sys/program";
import { ReviewerUnavailableError } from "../errors";
import { exported } from "../export";
import { AGY_LIMIT, agyReset, agyRetry } from "../limit";
import { installed, reviewerCommand, workspace } from "../process";
import { beside, HOME_CREDENTIALS, SEATBELT, seatbelt, userHome } from "../sandbox";
import { agyHome, agyProfile, agyPrograms, agyToken } from "../seatbelt";
import { count, json, names, record, set, text } from "../values";
import type { Context, Reviewer, Sandbox, Turn } from "./types";

/** The agent every Antigravity turn runs as, which its workspace defines. */
const AGY_AGENT = "quest-advisor";

/** The settings file in a turn's directory, which holds its deny rules. */
const AGY_SETTINGS = "settings.json";

/** The reply's schema in a turn's directory. */
const AGY_SCHEMA = "schema.json";

/** The home directory in a turn's directory that agy runs on under Seatbelt. */
const AGY_HOME = "home";

/**
 * The Seatbelt profile that keeps an agy run in `dir`, run on a home of its own in `dir` so that none of the user's agy
 * state or configuration is readable; none off macOS, where agy's rules alone hold.
 */
function agySandbox(dir: string, env: NodeJS.ProcessEnv, reuse = false): Sandbox | undefined {
	if (!SEATBELT) return undefined;
	const program = installed("agy", env);
	let programs: ReturnType<typeof agyPrograms>;
	try {
		programs = agyPrograms(program, env);
	} catch (error) {
		throw new ReviewerUnavailableError("agy", "not supported", (error as Error).message);
	}
	const home = join(dir, AGY_HOME);
	if (!reuse) agyHome(userHome(env), home);
	return { profile: agyProfile({ programs, turn: dir, home }), env: { HOME: home } };
}

/** The first agy release whose read rules match a `file://` URI as the path it names, which earlier ones let through. */
const AGY_MIN = [1, 5, 18] as const;

/** Refuse an agy older than {@link AGY_MIN}, whose file tool reads any path given as a `file://` URI past every rule. */
function agyVersion(dir: string, env: NodeJS.ProcessEnv): void {
	// Bounded, since this blocks every seat's status check while it runs.
	const command = reviewerCommand("agy", ["--version"], env);
	const printed = spawnSync(command.file, command.args, {
		cwd: dir,
		env: command.env,
		encoding: "utf8",
		timeout: 60_000,
	});
	const found = /(\d+)\.(\d+)\.(\d+)/.exec(printed.stdout ?? "");
	const version = found?.slice(1).map(Number);
	// The first part that differs from the minimum's decides, and none differing meets it.
	const at = version?.findIndex((part, i) => part !== AGY_MIN[i]) ?? 0;
	if (version !== undefined && (at === -1 || version[at]! > AGY_MIN[at]!)) return;
	throw new ReviewerUnavailableError(
		"agy",
		"not supported",
		`quest needs agy ${AGY_MIN.join(".")} or later, whose read rules also bind \`file://\` URIs, and \`agy --version\` printed ${found?.[0] ?? (printed.error?.message || JSON.stringify(`${printed.stdout ?? ""}${printed.stderr ?? ""}`.trim()))}; upgrade agy`,
	);
}

/**
 * Deny rules, which hold in every mode, past `--dangerously-skip-permissions`, and over any allow rule: no command,
 * write, web request, or MCP call runs, should a release hand the reviewer agent a tool beyond its list, and no read
 * leaves the turn's directory `dir`, since a hostile change could ask the reviewer to quote a credential, such as
 * another CLI's login or a file the checkout ignores, in a finding. Antigravity has no rule that allows only some
 * paths, so each read rule denies a path beside `dir`'s parents, which it matches by whole components against the path
 * a read resolves to past symlinks and `..`.
 */
function agySettings(dir: string, env: NodeJS.ProcessEnv): string {
	const home = env.HOME && existsSync(env.HOME) ? realpathSync(env.HOME) : undefined;
	// The rules name what lies beside the turn's directory, which no finding should quote.
	return JSON.stringify({
		permissions: {
			deny: [
				"command(*)",
				"write_file(*)",
				"read_url(*)",
				"execute_url(*)",
				"download_url(*)",
				"mcp(*)",
				...[join(dir, AGY_SETTINGS), ...beside(dir, home ? HOME_CREDENTIALS.map((name) => join(home, name)) : [])].map(
					(path) => `read_file(${path})`,
				),
			],
		},
	});
}

/**
 * The agent every agy turn runs as: its tool list replaces every tool Antigravity offers, and it inherits none of the user's hooks,
 * rules, plugins, or MCP servers. Its body is the system prompt. Antigravity 1.5.14 hands an agent no search or
 * directory tool, so `view_file` is all it reads with; `finish` returns a `--json-schema` reply.
 */
function agyAgent(context: Context): string {
	return [
		"---",
		`name: ${AGY_AGENT}`,
		"description: Reviews or advises on a change by reading its files.",
		"tools:",
		"  - view_file",
		"  - finish",
		"mainAgent: true",
		"subagent: false",
		"inheritMcp: false",
		"inheritCustomizations: false",
		"---",
		"",
		context.instructions,
		"",
	].join("\n");
}

/**
 * One Antigravity turn, run from a workspace of its own outside the checkout, whose agent configuration Antigravity
 * would otherwise load, and whose files its permission checks would refuse to read without approval, which print mode
 * cannot give, so permissions are skipped and the agent's tool list and `agySettings` bound it. The turn's directory
 * holds an {@link exported} head beside the workspace, so no configuration it plants lies under the workspace. The
 * prompt arrives on stdin, since an argument holds no more than 128 KiB on Linux. With `schema`, the reply must fit
 * the context's schema, which the turn's directory holds, since on macOS agy reads nothing outside it.
 */
export function agyTurn(context: Context, prompt: string, schema: boolean, session?: string): Turn {
	const reused = context.isolatedDir?.path;
	let dir: string;
	let settings: string;
	let sandbox: Sandbox | undefined;
	let diffs: string[] | undefined;
	if (reused !== undefined) {
		dir = reused;
		settings = join(dir, AGY_SETTINGS);
		if (schema) writeFileSync(join(dir, AGY_SCHEMA), JSON.stringify(context.schema), { mode: 0o600 });
		sandbox = agySandbox(dir, context.env, true);
		diffs = context.isolatedDir?.diffs;
	} else {
		const files: Record<string, string> = {
			[`workspace/.agents/agents/${AGY_AGENT}.md`]: agyAgent(context),
			...(schema && { [AGY_SCHEMA]: JSON.stringify(context.schema) }),
			...headList(context),
		};
		// Created last, since a turn that is never run leaves its directory behind.
		dir = workspace(files, context.env, "agy");
		// A file, since the rules can outgrow the 128 KiB an argument holds on Linux, as beside a crowded /tmp.
		settings = join(dir, AGY_SETTINGS);
		try {
			// The rules first, since they refuse a host agy cannot be confined on before any export.
			writeFileSync(settings, agySettings(dir, context.env), { mode: 0o600 });
			sandbox = agySandbox(dir, context.env);
			diffs = exported(context, dir);
		} catch (error) {
			rmSync(dir, { recursive: true, force: true });
			throw error;
		}
		if (context.isolatedDir !== undefined) {
			context.isolatedDir.path = dir;
			context.isolatedDir.diffs = diffs;
		}
	}
	return {
		argv: [
			"agy",
			"-p",
			"",
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--model",
			context.model,
			"--effort",
			context.effort,
			"--agent",
			AGY_AGENT,
			"--dangerously-skip-permissions",
			"--disable-slash-commands",
			"--settings",
			settings,
			...(session !== undefined ? ["--resume", session] : []),
			...(schema ? ["--json-schema", join(dir, AGY_SCHEMA)] : []),
		],
		stdin: `${JSON.stringify({ event: "user", message: { role: "user", content: session === undefined ? exportPrompt(context, dir, prompt) : prompt } })}\n`,
		env: sandbox?.env ?? {},
		workspace: {
			dir,
			cwd: join(dir, "workspace"),
			...(diffs !== undefined && { diffs }),
			...(context.isolatedDir !== undefined && { keep: true as const }),
		},
		...(sandbox && { antigravityDir: join(dir, AGY_HOME, ".gemini", "antigravity-cli") }),
		sandbox: sandbox?.profile,
	};
}

/**
 * The reviewed head's file list, for a turn with no shell, unquoted, since the reviewer reads each path as written;
 * none for a question about data.
 */
function headList(context: Context): Record<string, string> {
	if (context.head === undefined) return {};
	return {
		"files.txt": git(context.root, [
			"-c",
			"core.quotePath=false",
			"ls-tree",
			"-r",
			"--name-only",
			"--full-tree",
			context.head,
		]),
	};
}

/**
 * `prompt` for a CLI with no shell, opened with where {@link exported} put the head's files and each diff, each named
 * by absolute path, since a resumed conversation still sees the earlier turn's paths.
 */
function exportPrompt(context: Context, dir: string, prompt: string): string {
	const head =
		context.head === undefined
			? ""
			: ` The reviewed head's tracked files are in \`${dir}/head\`, which \`${dir}/files.txt\` lists: read them ` +
				"by absolute path, and name each file by its path inside that directory.";
	return (
		`You have no shell, so run no command.${head}` +
		(context.ranges ?? [])
			.map((range, index) => ` \`${dir}/diff-${index + 1}.diff\` holds \`git diff ${range}\`.`)
			.join("") +
		`\n\n${prompt}`
	);
}

/**
 * Google's Antigravity CLI, which answers `quest advise`'s questions and serves as the backup reviewer seat. It runs
 * on the user's own login and, off macOS, configuration directory, where it keeps its login when no keyring holds it,
 * as over ssh; on macOS, on a home of its own; the reviewer agent keeps the user's customizations out, except their
 * skills' text and their MCP servers' processes, whose tools it cannot call. Its status check lists the account's
 * models, which fails while it is logged out, and over the network otherwise. It ignores GEMINI_API_KEY and
 * GOOGLE_API_KEY in favor of the login, so no credential is added.
 */
export const agy: Reviewer = {
	status: ["agy", "models"],
	isolated: true,
	remoteStatus: true,
	supported: (dir, env) => {
		agyVersion(dir, env);
		beside(dir);
		if (SEATBELT) seatbelt(env);
	},
	sandbox: agySandbox,
	login: "agy",
	credentials: [],
	routeCredentials: [],
	connection: [],
	// Such as "authentication failed or timed out", once a sign-in it cannot open times out.
	unauthorized: /authentication failed or timed out|not logged into Antigravity|Please sign in/,
	ask: (context, _session, prompt) => agyTurn(context, prompt, true),
	resume: (context, session, prompt) => agyTurn(context, prompt, true, session),
	// The conversation is named first, each model step that finishes reports its usage, and the last line holds the
	// result and any denied action, which ends a print-mode turn early as though it succeeded. The result's usage sums
	// the whole conversation, every earlier turn's included, so the turn's own is its steps'.
	reader() {
		let session: string | undefined;
		let result: Record<string, unknown> | undefined;
		const steps = new Map<unknown, Record<string, unknown>>();
		// Each read_file step that ended, by its path as given and whether it returned the file.
		const reads: { path: string; read: boolean }[] = [];
		return {
			line(line) {
				const event = json(line);
				if (event?.event === "init") session = text(event.conversation_id) ?? session;
				if (event?.event === "result") result = record(event.result);
				const step = record(event?.step_update);
				const usage = record(step?.usage);
				if (usage !== undefined) steps.set(step!.step_index, usage);
				const path = text(record(record(step?.tool_info)?.parameters)?.Path);
				if (step?.tool_name === "read_file" && path !== undefined && (step.state === "DONE" || step.state === "ERROR"))
					reads.push({ path, read: step.state === "DONE" });
			},
			reply(code, stderr) {
				const limit = (failure: string) => {
					if (!AGY_LIMIT.test(failure)) return undefined;
					const now = new Date();
					const retry = agyRetry(failure, now);
					return {
						until: agyReset(failure, now),
						outranksLogin: false,
						...(retry !== null && { retry, kind: "rate" as const }),
					};
				};
				const sum = (key: string) => [...steps.values()].reduce((total, usage) => total + count(usage[key]), 0);
				const cached = sum("cache_read_tokens");
				// Its input tokens leave out the cached ones; its output tokens include thinking.
				const usage = { input: sum("input_tokens") + cached, cached, output: sum("output_tokens") };
				// A turn cut off before its result, as by a dropped connection, still spent its steps' tokens.
				if (result === undefined)
					return {
						error: "agy printed no result",
						noResult: true,
						session,
						...(steps.size > 0 && { usage }),
						reads,
						limited: limit(stderr),
					};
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

/** Whether Linux's default Secret Service collection is unlocked on this user D-Bus session. */
function linuxKeyringUnlocked(env: NodeJS.ProcessEnv): boolean {
	const result = spawnSync(
		"busctl",
		[
			"--user",
			"get-property",
			"org.freedesktop.secrets",
			"/org/freedesktop/secrets/aliases/default",
			"org.freedesktop.Secret.Collection",
			"Locked",
		],
		{ env: programEnvironment(env), encoding: "utf8", timeout: 2_000 },
	);
	return result.status === 0 && result.stdout?.trim() === "b false";
}

/**
 * Over SSH on Linux, `agy` forces file-based token storage whenever `SSH_*` is set,
 * skipping an unlocked GNOME Keyring. Strip those markers only when a user D-Bus
 * session has an unlocked default Secret Service collection and no token file exists,
 * so SSH invocations on keyring hosts authenticate without hanging or probing locked
 * keyrings on headless or file-token hosts. (`agy` turns have no shell, so stripping
 * affects only `agy` itself.)
 */
export function agyEnvironment(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
	keyringUnlocked: (env: NodeJS.ProcessEnv) => boolean = linuxKeyringUnlocked,
): NodeJS.ProcessEnv {
	const home = env.HOME;
	if (platform !== "linux" || !set(env.DBUS_SESSION_BUS_ADDRESS) || !home || !set(home)) return env;
	if (env.SSH_CONNECTION === undefined && env.SSH_CLIENT === undefined && env.SSH_TTY === undefined) return env;
	if (existsSync(agyToken(home))) return env;
	if (!keyringUnlocked(env)) return env;
	const next = { ...env };
	delete next.SSH_CONNECTION;
	delete next.SSH_CLIENT;
	delete next.SSH_TTY;
	return next;
}
