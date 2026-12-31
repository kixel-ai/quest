/**
 * Which route a Codex config sends turns through: OpenAI itself, or a gateway or custom provider, such as a
 * CLIProxyAPI pool, whose 429s Codex gives up on mean the pool's usage limit or a throttle.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseToml, TomlError } from "@kixel-ai/quest-core/toml";
import { requireProgram } from "../sys/program";
import { ReviewerUnavailableError } from "./errors";
import { record, set } from "./values";

/** A route setting Codex cannot use, named by its key. */
class CodexConfigError extends Error {}

/** A gateway's base URL, a custom provider's id and table, or undefined for OpenAI itself. */
type CodexSelection = { gateway: string } | { provider: string; table: unknown } | undefined;

type Table = Record<string, unknown>;

const table = (value: unknown) =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Table) : undefined;

/** The providers Codex defines itself, which a user's `model_providers` table cannot replace. */
const BUILT_IN = new Set(["openai", "ollama", "lmstudio"]);

/** The route a merged Codex config selects, through its active profile. */
function codexSelection(config: Table): CodexSelection {
	const profile = config.profile;
	const active = typeof profile === "string" ? table(table(config.profiles)?.[profile]) : undefined;
	const selected = active?.model_provider ?? config.model_provider;
	if (selected !== undefined && typeof selected !== "string")
		throw new CodexConfigError("model_provider is not a string");
	// Codex keeps its built-in providers over a user table of the same id. The entry is returned as it is, for the
	// caller to check it is a table.
	const provider =
		selected === undefined || BUILT_IN.has(selected) ? undefined : table(config.model_providers)?.[selected];
	if (selected !== undefined && provider !== undefined) return { provider: selected, table: provider };
	// openai_base_url configures only the OpenAI provider.
	if (selected !== undefined && selected !== "openai") return undefined;
	const value = active?.openai_base_url ?? config.openai_base_url;
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new CodexConfigError("openai_base_url is not a string");
	return { gateway: value };
}

/** Codex's user config file. */
function codexConfigFile(env: NodeJS.ProcessEnv): string {
	return join(env.CODEX_HOME || join(env.HOME || homedir(), ".codex"), "config.toml");
}

/** A custom model provider the user's CLI config selects, carried into a CLI that skips that config. */
interface Provider {
	/** The selected provider id, which is safe as a TOML key after route validation. */
	id: string;
	/** How messages name it, with the config that selects it. */
	name: string;
	/** The allowlist-validated provider table, without literal credentials. */
	config: Table;
	/** The flags that define and select it. */
	flags: string[];
	/** The variable it reads its key from, which must be set, if any. */
	key?: string;
	/** Variables it reads a key or header from, which pass though the review strips them otherwise. */
	credentials: string[];
	/** Whether it sends the CLI's stored login, which the login check then speaks for. */
	login: boolean;
}

/** A gateway URL passed as Codex's `openai_base_url`, and the name of the setting it came from. */
interface CodexGateway {
	url: string;
	name: string;
}

/** Codex uses either its OpenAI provider with a gateway URL or a custom provider. */
export type CodexRoute = { gateway: CodexGateway; provider?: never } | { provider: Provider; gateway?: never };

/** A key Codex's `-c` path takes as one segment, since it splits the path on dots. */
const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/** `value` as a TOML inline value, which a caller checks by parsing it back. */
function inlineToml(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(inlineToml).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		// A date, the only other parsed object, gives no value, which fails the parse back: no provider field takes one.
		if (Object.getPrototypeOf(value) !== Object.prototype) return "";
		const entries = Object.entries(value).map(
			([key, item]) => `${BARE_KEY.test(key) ? key : JSON.stringify(key)}=${inlineToml(item)}`,
		);
		return `{${entries.join(",")}}`;
	}
	// A JSON string is a TOML basic string.
	return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/** The provider fields quest carries, none of which holds a literal credential: the table travels in Codex's arguments. */
const PROVIDER_FIELDS = new Set([
	"name",
	"base_url",
	"wire_api",
	"env_key",
	"env_key_instructions",
	"env_http_headers",
	"query_params",
	"requires_openai_auth",
	"request_max_retries",
	"stream_max_retries",
	"stream_idle_timeout_ms",
	"websocket_connect_timeout_ms",
	"supports_websockets",
	"capabilities",
	"auth",
]);
const AUTH_FIELDS = new Set(["command", "args", "timeout_ms", "refresh_interval_ms", "cwd"]);
const QUERY_PARAMS = new Set(["api-version"]);
const CAPABILITIES = new Set(["cyber_access_programs", "external_web_access", "remote_compaction"]);

/** Whether `path` lies in `root`, both resolved through symlinks as far as they exist. */
function inside(path: string, root: string): boolean {
	const real = (at: string) => (existsSync(at) ? realpathSync(at) : at);
	const from = relative(real(root), real(path));
	return from === "" || (!from.startsWith("..") && !isAbsolute(from));
}

/** The gateway or custom provider Codex will use for a review of `root`, resolved before any turn. */
export function codexRoute(env: NodeJS.ProcessEnv, roots: readonly string[]): CodexRoute | undefined {
	if (env.OPENAI_BASE_URL) return { gateway: codexGateway(env, env.OPENAI_BASE_URL) };
	const home = env.HOME || homedir();
	const file = codexConfigFile(env);
	let source: string;
	try {
		source = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const unsupported = (why: string) =>
		new ReviewerUnavailableError("codex", "not supported", `quest review cannot carry routing from ${file}: ${why}`);
	let selection: CodexSelection;
	try {
		selection = codexSelection(parseToml(source));
	} catch (error) {
		if (error instanceof CodexConfigError) throw unsupported(error.message);
		// The parser's message can quote the source, which may hold a credential.
		if (error instanceof TomlError) throw unsupported("it is not valid TOML");
		throw error;
	}
	if (selection === undefined) return undefined;
	if ("gateway" in selection) {
		return { gateway: codexGateway(env, selection.gateway, file) };
	}
	const { provider: selected, table } = selection;
	// The provider table travels in arguments, so only fields without literal credentials pass.
	const fields = record(table);
	const at = `model_providers.${selected}`;
	if (fields === undefined || Array.isArray(table)) throw unsupported(`${at} is not a table`);
	if (!BARE_KEY.test(selected))
		throw unsupported(`its id ${JSON.stringify(selected)} is not only letters, digits, '_', and '-'`);
	const extra = (keys: string[], allowed: Set<string>) => keys.find((key) => !allowed.has(key));
	const field = extra(Object.keys(fields), PROVIDER_FIELDS);
	if (field !== undefined)
		throw unsupported(
			`${at}.${field} is no field quest carries; a credential passes only by env_key, env_http_headers, or auth`,
		);
	const query = extra(Object.keys(record(fields.query_params) ?? {}), QUERY_PARAMS);
	if (query !== undefined) throw unsupported(`${at}.query_params.${query} may hold a credential`);
	if (typeof fields.base_url === "string" && URL.canParse(fields.base_url)) {
		const url = new URL(fields.base_url);
		if (url.username || url.password) throw unsupported(`${at}.base_url holds a credential`);
	}
	const capability = extra(Object.keys(record(fields.capabilities) ?? {}), CAPABILITIES);
	if (capability !== undefined) throw unsupported(`${at}.capabilities.${capability} is no field quest carries`);
	const carried = { ...fields };
	const auth = record(fields.auth);
	if (auth !== undefined) {
		const key = extra(Object.keys(auth), AUTH_FIELDS);
		if (key !== undefined) throw unsupported(`${at}.auth.${key} is no field quest carries`);
		// In config.toml a relative auth path resolves against the config's directory, but in a `-c` override against
		// Codex's working directory, the checkout, so the directory is pinned to where the user's own sessions run it,
		// expanding a leading `~` from HOME as Codex does.
		// The command runs outside the sandbox, so nothing it runs or reads may come from the change under review.
		const config = dirname(file);
		const cwd = typeof auth.cwd === "string" ? resolve(config, auth.cwd.replace(/^~(?=\/|$)/, home)) : config;
		carried.auth = { ...auth, cwd };
		const { command } = auth;
		let program: string | undefined;
		if (typeof command === "string")
			try {
				program = /[/\\]/.test(command) ? resolve(cwd, command) : requireProgram(command, env);
			} catch {
				throw unsupported(`${at}.auth.command is not on PATH`);
			}
		const args = Array.isArray(auth.args) ? auth.args : [];
		for (const path of [cwd, program, ...args.map((arg) => (typeof arg === "string" ? resolve(cwd, arg) : undefined))])
			if (path !== undefined && roots.some((root) => inside(path, root)))
				throw unsupported(`${at}.auth runs or reads ${path}, inside the checkout under review`);
	}
	const inline = inlineToml(carried);
	let back: unknown;
	try {
		back = record(parseToml(`provider = ${inline}`))?.provider;
	} catch {
		back = undefined;
	}
	if (JSON.stringify(back) !== JSON.stringify(carried))
		throw unsupported(`${at} holds a value, such as a date, that no inline table keeps`);
	const headers = record(fields.env_http_headers) ?? {};
	return {
		provider: {
			id: selected,
			name: `model provider "${selected}" in ${file}`,
			config: carried,
			flags: ["-c", `model_provider=${JSON.stringify(selected)}`, "-c", `model_providers.${selected}=${inline}`],
			...(typeof fields.env_key === "string" && { key: fields.env_key }),
			credentials: [fields.env_key, ...Object.values(headers)].filter((name) => typeof name === "string"),
			login: fields.requires_openai_auth === true,
		},
	};
}

/** Codex sends its stored ChatGPT login to the gateway unless a gateway credential replaces it. */
function codexGateway(env: NodeJS.ProcessEnv, url: string, file?: string): CodexGateway {
	const name = file === undefined ? "OPENAI_BASE_URL" : `openai_base_url in ${file}`;
	const parsed = URL.parse(url);
	const unsupported = (why: string) =>
		new ReviewerUnavailableError("codex", "not supported", `quest review cannot carry routing from ${name}: ${why}`);
	if (parsed === null || !["http:", "https:"].includes(parsed.protocol))
		throw unsupported("openai_base_url is not an HTTP(S) URL");
	if (parsed.username || parsed.password) throw unsupported("openai_base_url holds a credential");
	if (!set(env.CODEX_API_KEY) && !set(env.CODEX_ACCESS_TOKEN))
		throw new ReviewerUnavailableError(
			"codex",
			"gateway without credential",
			`codex would send its stored login to the gateway ${name} names, which has no credential; ` +
				"set CODEX_API_KEY (any value, for a gateway that needs none) or CODEX_ACCESS_TOKEN for the gateway, " +
				(file === undefined ? "or unset OPENAI_BASE_URL" : `or remove openai_base_url from ${file}`),
		);
	return { name, url };
}

/** Serialize an already validated route for a disposable Codex config.toml. */
export function codexRouteToml(route: CodexRoute): string {
	if ("gateway" in route && route.gateway !== undefined) {
		const parsed = URL.parse(route.gateway.url);
		if (parsed === null || !["http:", "https:"].includes(parsed.protocol))
			throw new ReviewerUnavailableError("codex", "not supported", "cannot serialize a non-HTTP(S) Codex gateway URL");
		if (parsed.username || parsed.password)
			throw new ReviewerUnavailableError(
				"codex",
				"not supported",
				"cannot serialize a Codex gateway URL with credentials",
			);
		return `openai_base_url = ${JSON.stringify(route.gateway.url)}\n`;
	}
	const { id, config } = route.provider;
	if (!BARE_KEY.test(id))
		throw new ReviewerUnavailableError("codex", "not supported", "cannot serialize an invalid Codex provider id");
	const inline = inlineToml(config);
	let back: unknown;
	try {
		back = record(parseToml(`provider = ${inline}`))?.provider;
	} catch {
		back = undefined;
	}
	if (JSON.stringify(back) !== JSON.stringify(config))
		throw new ReviewerUnavailableError("codex", "not supported", "cannot serialize the Codex provider config");
	return `model_provider = ${JSON.stringify(id)}\nmodel_providers.${id} = ${inline}\n`;
}
