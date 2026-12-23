// Claude Code as a reviewer.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { saveText } from "../../sys/state-io";
import { LOGINS } from "../harness";
import { LIMIT } from "../limit";
import { count, digest, enabled, json, record, set, text } from "../values";
import type { Context, Reply, Reviewer } from "./types";

/** The cloud providers Claude Code reaches its model through, each with a `CLAUDE_CODE_USE_` switch. */
const CLAUDE_PROVIDERS = ["BEDROCK", "VERTEX", "FOUNDRY", "MANTLE", "ANTHROPIC_AWS", "ANTHROPIC_GOOGLE_CLOUD"];

/** The `CLAUDE_CODE_USE_` switches `env` turns on. */
const claudeProviders = (env: NodeJS.ProcessEnv) =>
	CLAUDE_PROVIDERS.map((provider) => `CLAUDE_CODE_USE_${provider}`).filter((name) => enabled(env[name]));

/**
 * Whether ANTHROPIC_CUSTOM_HEADERS, one `Name: value` per line, sets an Authorization header, which
 * Claude Code sends in place of its stored login's.
 */
const authorizes = (headers: string | undefined) =>
	(headers ?? "").split(/\r?\n/).some((line) => {
		const colon = line.indexOf(":");
		return colon > 0 && line.slice(0, colon).trim().toLowerCase() === "authorization" && line.slice(colon + 1).trim();
	});

/**
 * Claude Code reads no settings files: the checkout's would let a change
 * instruct or hook its reviewer, and an allow rule in any of them, such as the
 * user's own `Bash(gh pr merge *)`, would run under `dontAsk`. It keeps its
 * login. It has no write tools, and `dontAsk` denies every Bash command Claude
 * Code does not itself judge read-only, such as `git diff --output`. Every turn
 * passes the same flags, so the resumed turn reads the review's prompt cache.
 */
export const claude: Reviewer = {
	status: ["claude", "auth", "status"],
	login: LOGINS.claude.command,
	profile: "CLAUDE_CONFIG_DIR",
	credentials: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
	// Claude Code lists these with its credentials, and reads them only while a provider's switch is on.
	routeCredentials: ["ANTHROPIC_AWS_API_KEY", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_AUTH_TOKEN"],
	// A provider's own settings take effect only while its switch is on. Model choices,
	// such as ANTHROPIC_MODEL, stay stripped: the review pins its own.
	connection: [
		"ANTHROPIC_BASE_URL",
		"ANTHROPIC_CUSTOM_HEADERS",
		...CLAUDE_PROVIDERS.flatMap((provider) => [`CLAUDE_CODE_USE_${provider}`, `CLAUDE_CODE_SKIP_${provider}_AUTH`]),
		"ANTHROPIC_AWS_BASE_URL",
		"ANTHROPIC_AWS_WORKSPACE_ID",
		"ANTHROPIC_BEDROCK_BASE_URL",
		"ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
		"ANTHROPIC_BEDROCK_REGION_PREFIX",
		"ANTHROPIC_BEDROCK_SERVICE_TIER",
		"ANTHROPIC_FOUNDRY_BASE_URL",
		"ANTHROPIC_FOUNDRY_RESOURCE",
		"ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
		"ANTHROPIC_GOOGLE_CLOUD_LOCATION",
		"ANTHROPIC_GOOGLE_CLOUD_PROJECT",
		"ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID",
		"ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION",
		"ANTHROPIC_VERTEX_BASE_URL",
		"ANTHROPIC_VERTEX_PROJECT_ID",
	],
	routes: (env) => [...(env.ANTHROPIC_BASE_URL ? ["ANTHROPIC_BASE_URL"] : []), ...claudeProviders(env)],
	// A T3 Code session points ANTHROPIC_BASE_URL at the host's own gateway, with no credential for it.
	managed: (env) => enabled(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST),
	// Claude Code sends its stored OAuth login to ANTHROPIC_BASE_URL unless an API key, an auth token, or
	// an Authorization header replaces it. A cloud provider's switch sends nothing there.
	bareGateway: (env) =>
		env.ANTHROPIC_BASE_URL &&
		claudeProviders(env).length === 0 &&
		!set(env.ANTHROPIC_API_KEY) &&
		!set(env.ANTHROPIC_AUTH_TOKEN) &&
		!authorizes(env.ANTHROPIC_CUSTOM_HEADERS)
			? "claude would send its stored login to the gateway ANTHROPIC_BASE_URL names, which has no credential; " +
				"set ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or an Authorization header in ANTHROPIC_CUSTOM_HEADERS " +
				"for the gateway (any value, for one that needs none), or unset ANTHROPIC_BASE_URL"
			: undefined,
	unauthorized: LOGINS.claude.unauthorized,
	// The command's level sets its own effort, overriding `--effort`, so it is given the same one. It takes
	// text after its target as one double-quoted argument. It runs nothing under `--json-schema`, so the
	// schema waits for the next turn, which runs right after it within the default cache window.
	review: (context, session, prompt) => ({
		argv: [...claudeFlags(context), "--session-id", session],
		stdin: `/code-review ${context.effort} ${context.mergeBase}...HEAD "${prompt.replace(/["\\]/g, "\\$&")}"`,
		env: {},
	}),
	resume: (context, session, prompt) => ({
		argv: [...claudeFlags(context), "--resume", session, "--json-schema", JSON.stringify(context.schema)],
		stdin: prompt,
		env: {},
	}),
	// One turn, so the default cache is enough.
	ask: (context, session, prompt) => ({
		argv: [...claudeFlags(context), "--session-id", session, "--json-schema", JSON.stringify(context.schema)],
		stdin: prompt,
		env: {},
	}),
	// A spent limit shows up as a rejected rate_limit_event carrying its reset, or a
	// billing_error, or otherwise only in the failed turn's message.
	reader() {
		let result: Record<string, unknown> | undefined;
		let limited: Reply["limited"];
		// The stream names the session before the turn finishes, so a cancelled turn still reports it.
		let session: string | undefined;
		return {
			line(line) {
				const value = json(line);
				session ??= text(value?.session_id);
				if (value?.type === "result") result = value;
				if (value?.type === "rate_limit_event") {
					const info = record(value.rate_limit_info);
					if (info?.status === "rejected")
						limited = {
							until: typeof info.resetsAt === "number" ? info.resetsAt * 1000 : null,
							outranksLogin: false,
						};
				}
				if (value?.type === "assistant" && value.error === "billing_error")
					limited ??= { until: null, outranksLogin: false };
			},
			reply(code, stderr) {
				const reply = text(result?.result);
				// Only the CLI's own error, never a reply the model wrote, which may quote a limit's message.
				const error =
					result?.is_error === true || result?.api_error_status != null
						? reply || "claude reported an error"
						: undefined;
				if (
					(code !== 0 || result === undefined || error !== undefined) &&
					!limited &&
					LIMIT.test(`${error ?? ""}\n${stderr}`)
				)
					limited = { until: null, outranksLogin: false };
				if (result === undefined) return { session, error: "claude printed no result", noResult: true, limited };
				const usage = record(result.usage) ?? {};
				let input = count(usage.input_tokens) + count(usage.cache_read_input_tokens);
				input += count(usage.cache_creation_input_tokens);
				let cached = count(usage.cache_read_input_tokens);
				let output = count(usage.output_tokens);
				// A built-in command's turn, such as /code-review, reports zero usage;
				// the session's per-model totals are that turn's, since it is the first.
				if (input === 0 && output === 0) {
					for (const value of Object.values(record(result.modelUsage) ?? {})) {
						const model = record(value) ?? {};
						cached += count(model.cacheReadInputTokens);
						input += count(model.inputTokens) + count(model.cacheReadInputTokens);
						input += count(model.cacheCreationInputTokens);
						output += count(model.outputTokens);
					}
				}
				return {
					session: text(result.session_id),
					text: text(result.result),
					structured: result.structured_output,
					usage: { input, cached, output },
					error,
					status: typeof result.api_error_status === "number" ? result.api_error_status : undefined,
					limited,
				};
			},
		};
	},
};

/** The same file path on every turn keeps the instructions in Claude's prompt cache. */
export function claudeFlags(context: Context): string[] {
	const instructions = join(dirname(context.schemaFile), `instructions-${digest(context.instructions)}.txt`);
	if (!existsSync(instructions)) saveText(instructions, context.instructions);
	return [
		"claude",
		"-p",
		// Only the stream reports a usage limit's reset.
		"--output-format",
		"stream-json",
		"--verbose",
		"--permission-mode",
		"dontAsk",
		"--setting-sources",
		"",
		// `--setting-sources ""` skips the person's `refuse`, and dontAsk counts as prompting, so with no value
		// the reviewer would take messages from any session that doesn't bypass prompts. Needs Claude Code 2.1.224
		// or later; checked against 2.1.330. `--tools` leaves out SendMessage and ListAgents, so none is denied.
		"--settings",
		JSON.stringify({ crossSessionInbound: "refuse" }),
		"--strict-mcp-config",
		...(context.readable === undefined ? [] : ["--add-dir", context.readable]),
		"--tools",
		context.tools ?? "Read,Grep,Glob,Bash,Agent",
		"--append-system-prompt-file",
		instructions,
		"--model",
		context.model,
		"--effort",
		context.effort,
	];
}
