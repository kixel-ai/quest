import { afterEach, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { parseToml } from "@kixel-ai/quest-core/toml";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { codexRoute, codexRouteToml } from "../src/review/codex-route";
import { ReviewerUnavailableError } from "../src/review/errors";
import { tempDir } from "./fixture";
import { at, CLAUDE_LOGGED_OUT, effortOf, fakes, git, quest, review, setup, UNRECORDED, write } from "./review-fakes";

afterEach(() => {
	unstubAllEnvs();
});

fakes("a gateway's credential wins over Codex's stored login, which its status check never needs", async () => {
	const s = setup();
	stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:4000/v1");
	stubEnv("CODEX_API_KEY", "gateway-key");
	const result = await quest("--root", s.repo, "review", "--harness", "codex");
	expect(result.code, result.stderr).toBe(UNRECORDED);
	const calls = s.calls();
	expect(calls).toHaveLength(1);
	expect(calls[0]!.argv[0]).toBe("exec");
	expect(calls[0]!.env.CODEX_API_KEY).toBe("gateway-key");
});

const CONFIG_GATEWAY = "http://127.0.0.1:8317/v1";
const BASE_URL_CONFIG = `openai_base_url = "${CONFIG_GATEWAY}"\n`;

/** A profile whose gateway URL differs from the top level's. */
const PROFILE_CONFIG = `profile = "work"\n${BASE_URL_CONFIG}[profiles.work]\nopenai_base_url = "https://profile.invalid/v1"\n`;

fakes("Codex carries its profile's gateway to review and resume", async () => {
	const s = setup();
	const home = join(dirname(s.repo), "codex-home");
	write(home, "config.toml", PROFILE_CONFIG);
	stubEnv("CODEX_HOME", home);
	stubEnv("CODEX_ACCESS_TOKEN", "gateway-credential");
	stubEnv("FAKE_REPLY", "Malformed");
	stubEnv("FAKE_REPAIR", JSON.stringify({ score: 9, rationale: "Ready.", findings: [] }));
	stubEnv("FAKE_LOGGED_OUT", "1");
	const result = await quest("--root", s.repo, "review", "--harness", "codex");
	expect(result.code, result.stderr).toBe(UNRECORDED);
	const calls = s.calls();
	expect(calls.map((call) => call.argv.slice(0, 2).join(" "))).toEqual(["exec --json", "exec resume"]);
	for (const call of calls) {
		expect(call.argv).toContain("--ignore-user-config");
		// An unreachable gateway fails the turn within the provider's retry budget instead of hanging the seat.
		expect(call.argv).toContain("features.unbounded_connection_retries=false");
		expect(call.argv.join(" ")).toContain('-c openai_base_url="https://profile.invalid/v1"');
		expect(call.env.CODEX_ACCESS_TOKEN).toBe("gateway-credential");
	}
});

fakes("OPENAI_BASE_URL takes precedence over the URL in Codex's config", async () => {
	const s = setup();
	write(dirname(s.repo), ".codex/config.toml", BASE_URL_CONFIG);
	stubEnv("OPENAI_BASE_URL", "https://env.invalid/v1");
	stubEnv("CODEX_API_KEY", "gateway-key");
	const result = await quest("--root", s.repo, "review", "--harness", "codex");
	expect(result.code, result.stderr).toBe(UNRECORDED);
	for (const call of s.calls()) {
		expect(call.argv.join(" ")).toContain('-c openai_base_url="https://env.invalid/v1"');
		expect(call.argv.join(" ")).not.toContain(CONFIG_GATEWAY);
	}
});

fakes("Codex refuses an invalid config before spawning", async () => {
	const s = setup();
	write(dirname(s.repo), ".codex/config.toml", BASE_URL_CONFIG);
	const result = await quest("--root", s.repo, "review", "--harness", "codex");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain(".codex/config.toml");
	expect(result.stderr).toContain("which has no credential");
	expect(s.calls()).toEqual([]);
});

/** A Codex config whose default is a gateway that runs its own auth command, beside settings the review ignores. */
const GATEWAY_CONFIG = `model = "gpt-user"
model_provider = "gateway"
approval_policy = "on-request"

[model_providers.gateway]
name = "Gateway"
base_url = "http://127.0.0.1:8317/v1"
wire_api = "responses"
env_http_headers = { "X-Gateway-Org" = "CODEX_GATEWAY_ORG" }

[model_providers.gateway.auth]
command = "cat"
args = ["/run/gateway/client-key"]
`;

/** The flags carrying `GATEWAY_CONFIG` from the Codex home `home`, where its auth command runs, as in Codex's own sessions. */
const gatewayFlags = (home: string) => [
	"-c",
	'model_provider="gateway"',
	"-c",
	'model_providers.gateway={name="Gateway",base_url="http://127.0.0.1:8317/v1",wire_api="responses",' +
		`env_http_headers={X-Gateway-Org="CODEX_GATEWAY_ORG"},auth={command="cat",args=["/run/gateway/client-key"],cwd=${JSON.stringify(home)}}}`,
];

// Codex would otherwise sleep through the pool's Retry-After, which counts down to its reset.
fakes(
	"a custom Codex provider's first given-up 429 passes the seat over as a usage limit or throttle, ending the turn",
	async () => {
		const s = setup();
		write(dirname(s.repo), ".codex/config.toml", GATEWAY_CONFIG);
		stubEnv("CODEX_API_KEY", "gateway-key");
		stubEnv("FAKE_LIMITED", "retried");
		stubEnv("FAKE_CONFIG_WARNING", "warn");
		stubEnv("FAKE_STDERR_401", "before-message");
		const result = await quest("--root", s.repo, "review", "--harness", "codex");
		expect(result.stderr).toBe("error: codex gave up retrying a 429, a usage limit or throttle; resets unknown\n");
		expect(result.code).toBe(3);
	},
);

fakes("a gateway's given-up 429 reports the UTC reset Codex names", async () => {
	const s = setup();
	write(dirname(s.repo), ".codex/config.toml", BASE_URL_CONFIG);
	stubEnv("CODEX_API_KEY", "gateway-key");
	stubEnv("FAKE_LIMITED", "retried-reset");
	const result = await quest("--root", s.repo, "review", "--harness", "codex");
	expect(result.stderr).toBe(
		"error: codex gave up retrying a 429, a usage limit or throttle; resets 2026-12-18T11:17:51Z\n",
	);
	expect(result.code).toBe(3);
	// Codex already retried it, so the review never runs the turn again.
	expect(s.calls().filter((c) => c.argv[0] === "exec")).toHaveLength(1);
});

fakes(
	"a Codex provider that refuses connections fails its seat as an outage once Codex's retries run out",
	async () => {
		const s = setup();
		write(dirname(s.repo), ".codex/config.toml", GATEWAY_CONFIG);
		stubEnv("FAKE_UNREACHABLE", "1");
		stubEnv("FAKE_FAILS", "codex");
		const queued: { harness: string; session: string }[] = [];
		// No other Codex model can take the seat, so the level's two seats cannot be filled.
		await expect(
			review({ root: s.repo }, { env: process.env, queue: (session) => queued.push(session) }),
		).rejects.toThrow("too few level M reviewers could run: gpt-6.3-astra medium (codex failed: Connection failed");
		expect(s.calls().filter((call) => call.argv[0] === "exec")).toHaveLength(1);
		// The session Codex opened before its connection failed may have spent tokens, so it is queued too.
		expect(queued).toContainEqual(expect.objectContaining({ harness: "codex", session: "thread-1" }));

		// The CLI reports the outage, exiting 3, on the one reviewer --harness names too.
		stubEnv("FAKE_UNREACHABLE", "");
		const t = setup();
		write(dirname(t.repo), ".codex/config.toml", GATEWAY_CONFIG);
		stubEnv("FAKE_UNREACHABLE", "1");
		const only = await quest("--root", t.repo, "review", "--harness", "codex");
		expect(only.stderr).toContain("codex failed: Connection failed: error sending request");
		expect(only.code).toBe(3);
	},
);

fakes(
	"Codex carries the custom provider its own config selects, skipping the stored login it never sends",
	async () => {
		const s = setup();
		write(dirname(s.repo), ".codex/config.toml", BASE_URL_CONFIG + GATEWAY_CONFIG);
		// The stored login would fail its check, and the provider's header variable passes though Codex's are stripped.
		stubEnv("FAKE_LOGGED_OUT", "1");
		stubEnv("CODEX_GATEWAY_ORG", "org");
		stubEnv("CODEX_API_KEY", "stray-key");
		const result = await quest("--root", s.repo, "review", "--harness", "codex");
		expect(result.code, result.stderr).toBe(UNRECORDED);
		const calls = s.calls();
		expect(calls.map((call) => call.argv[0])).not.toContain("login");
		const turns = calls.filter((call) => call.argv[0] === "exec");
		expect(turns).toHaveLength(1);
		for (const call of turns) {
			const flags = call.argv.join("\n");
			expect(flags).toContain(gatewayFlags(join(dirname(s.repo), ".codex")).join("\n"));
			expect(flags).not.toContain("openai_base_url=");
			// The rest of the user's config stays ignored.
			expect(flags).not.toContain("gpt-user");
			expect(flags).not.toContain("on-request");
			expect(call.env.CODEX_GATEWAY_ORG).toBe("org");
			expect(call.env.CODEX_API_KEY).toBeUndefined();
		}

		// OPENAI_BASE_URL still wins over the configured provider.
		const t = setup();
		write(dirname(t.repo), ".codex/config.toml", GATEWAY_CONFIG);
		stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:4000/v1");
		stubEnv("CODEX_API_KEY", "gateway-key");
		const routed = await quest("--root", t.repo, "review", "--harness", "codex");
		expect(routed.code, routed.stderr).toBe(UNRECORDED);
		const routedTurns = t.calls().filter((call) => call.argv[0] === "exec");
		expect(routedTurns.length).toBeGreaterThan(0);
		for (const call of routedTurns) {
			expect(call.argv.join(" ")).toContain('-c openai_base_url="http://127.0.0.1:4000/v1"');
			expect(call.argv.join(" ")).not.toContain("model_provider");
		}
	},
);

fakes("a carried Codex provider whose key variable is unset fails its seat before Codex runs", async () => {
	const s = setup();
	write(
		dirname(s.repo),
		".codex/config.toml",
		'model_provider = "gateway"\n[model_providers.gateway]\nname = "Gateway"\n' +
			'base_url = "http://127.0.0.1:8317/v1"\nenv_key = "CODEX_GATEWAY_KEY"\n',
	);
	stubEnv("CODEX_GATEWAY_KEY", " ");
	const result = await quest("--root", s.repo, "review");
	expect(result.stderr).toContain("reads its key from CODEX_GATEWAY_KEY, which is unset");
	// Every level seats a Codex model, with no fallback, so the run is an outage.
	expect(result.code).toBe(3);
	expect(s.calls().filter((call) => call.argv[0] === "exec")).toEqual([]);
});

fakes("a local review refuses a Codex auth command its own branch could change", async () => {
	const s = setup();
	write(
		dirname(s.repo),
		".codex/config.toml",
		'model_provider = "gateway"\n[model_providers.gateway]\nname = "Gateway"\nbase_url = "http://127.0.0.1:8317/v1"\n' +
			`[model_providers.gateway.auth]\ncommand = ${JSON.stringify(process.execPath)}\n` +
			`args = [${JSON.stringify(join(s.repo, "token.sh"))}]\n`,
	);
	const result = await quest("--root", s.repo, "review", "--harness", "codex");
	expect(result.stderr).toContain("inside the checkout under review");
	expect(result.code).toBe(3);
	expect(s.calls().filter((call) => call.argv[0] === "exec")).toEqual([]);
});

/** The checkout a unit test's provider is read for. */
const CHECKOUT = tempDir();

/** The Codex route `config` selects, read from a fresh CODEX_HOME. */
function routeOf(config: string, env: NodeJS.ProcessEnv = {}) {
	const home = tempDir();
	write(home, "config.toml", config);
	return codexRoute({ CODEX_HOME: home, PATH: process.env.PATH, ...env }, [CHECKOUT]);
}

test("a Codex config selecting a built-in provider, or none, leaves the review on its default", () => {
	expect(codexRoute({ CODEX_HOME: tempDir() }, [CHECKOUT])).toBeUndefined();
	expect(routeOf('model = "gpt-user"\n')).toBeUndefined();
	expect(routeOf(GATEWAY_CONFIG.replace('model_provider = "gateway"', 'model_provider = "openai"'))).toBeUndefined();
	expect(routeOf(`${BASE_URL_CONFIG}model_provider = "ollama"\n`)).toBeUndefined();
	expect(
		routeOf(
			`profile = "work"\nmodel_provider = "openai"\n${BASE_URL_CONFIG}[profiles.work]\nmodel_provider = "lmstudio"\n`,
		),
	).toBeUndefined();
});

test("a Codex config's gateway URL is its profile's, else the top level's", () => {
	const url = (config: string) => {
		const home = tempDir();
		write(home, "config.toml", config);
		return codexRoute({ CODEX_HOME: home, CODEX_API_KEY: "gateway-key" }, [CHECKOUT])?.gateway?.url;
	};
	expect(url(BASE_URL_CONFIG)).toBe(CONFIG_GATEWAY);
	expect(url(PROFILE_CONFIG)).toBe("https://profile.invalid/v1");
	expect(url(`profile = "work"\n${BASE_URL_CONFIG}[profiles.work]\nmodel_provider = "openai"\n`)).toBe(CONFIG_GATEWAY);
});

test("Codex serializes and reloads validated gateway and provider routes", () => {
	const gateway = codexRoute({ OPENAI_BASE_URL: "https://gateway.invalid/v1", CODEX_API_KEY: "key" }, [CHECKOUT])!;
	const gatewayToml = codexRouteToml(gateway);
	expect(parseToml(gatewayToml)).toEqual({ openai_base_url: "https://gateway.invalid/v1" });
	expect(codexRouteToml(routeOf(gatewayToml, { CODEX_API_KEY: "key" })!)).toBe(gatewayToml);

	const provider = routeOf(
		`profile = "work"\nmodel_provider = "openai"\n[profiles.work]\nmodel_provider = "azure"\n` +
			`[model_providers.azure]\nname = "Azure"\nbase_url = "https://example.invalid/openai"\n` +
			'env_key = "AZURE_OPENAI_API_KEY"\nenv_http_headers = { "X-Org" = "AZURE_ORG" }\n' +
			'query_params = { api-version = "2025-04-01-preview" }\nrequires_openai_auth = true\n' +
			'[model_providers.azure.auth]\ncwd = "/keys"\n',
	)!;
	if (provider?.provider === undefined) throw new Error("expected a custom provider route");
	const providerToml = codexRouteToml(provider!);
	expect(providerToml).toContain('model_provider = "azure"');
	expect(providerToml).toContain("model_providers.azure = ");
	const parsed = parseToml(`${providerToml}[projects.${JSON.stringify(CHECKOUT)}]\ntrust_level = "trusted"\n`);
	expect(parsed.projects).toEqual({ [CHECKOUT]: { trust_level: "trusted" } });
	const roundTrip = routeOf(providerToml)!;
	expect(roundTrip.provider?.id).toBe(provider.provider.id);
	expect(roundTrip.provider?.config).toEqual(provider.provider.config);
});

test.each([
	["unsupported protocol", "ftp://gateway.invalid/v1", "not an HTTP(S) URL"],
	["URL userinfo", "https://user:secret@gateway.invalid/v1", "holds a credential"],
])("OPENAI_BASE_URL rejects %s before carrying a route", (_case, url, message) => {
	let error: unknown;
	try {
		codexRoute({ OPENAI_BASE_URL: url, CODEX_API_KEY: "key" }, [CHECKOUT]);
	} catch (thrown) {
		error = thrown;
	}
	expect(error).toBeInstanceOf(ReviewerUnavailableError);
	expect((error as Error).message).toContain(message);
});

test.each(["http://user:secret@gateway.invalid/v1", "ftp://gateway.invalid/v1"])(
	"Codex route TOML rejects %s",
	(url) => {
		expect(() => codexRouteToml({ gateway: { url, name: "test" } })).toThrow(ReviewerUnavailableError);
	},
);

test("a Codex profile's provider wins, and one that sends the stored login keeps its check", () => {
	const provider = routeOf(
		`profile = "work"\nmodel_provider = "openai"\n[profiles.work]\nmodel_provider = "azure"\n` +
			`[model_providers.azure]\nname = "Azure"\nbase_url = "https://example.invalid/openai"\n` +
			`env_key = "AZURE_OPENAI_API_KEY"\nquery_params = { api-version = "2025-04-01-preview" }\nrequires_openai_auth = true\n`,
	)?.provider;
	expect(provider?.flags.slice(0, 2)).toEqual(["-c", 'model_provider="azure"']);
	expect(provider?.key).toBe("AZURE_OPENAI_API_KEY");
	expect(provider?.credentials).toEqual(["AZURE_OPENAI_API_KEY"]);
	expect(provider?.login).toBe(true);
});

test("a carried auth command runs where the user's own Codex runs it, the config's directory", () => {
	const home = tempDir();
	// Codex expands a leading `~` from HOME, not the config's directory.
	const user = tempDir();
	for (const [cwd, expanded] of [
		["keys", join(home, "keys")],
		["~/keys", join(user, "keys")],
		["~", user],
	]) {
		write(home, "config.toml", table(`auth = { command = "./token.sh", args = ["key"], cwd = "${cwd}" }`));
		const provider = codexRoute({ CODEX_HOME: home, HOME: user }, [CHECKOUT])?.provider;
		expect(parseToml(provider?.flags[3] ?? "")).toEqual({
			model_providers: { x: { name: "X", auth: { command: "./token.sh", args: ["key"], cwd: expanded } } },
		});
	}
});

const table = (body: string) => `model_provider = "x"\n[model_providers.x]\nname = "X"\n${body}\n`;

test.each([
	["no gateway credential", BASE_URL_CONFIG, "which has no credential"],
	["URL userinfo", 'openai_base_url = "https://user:sk-1@gateway.invalid/v1"\n', "holds a credential"],
	["a non-string profile URL", 'profile = "work"\n[profiles.work]\nopenai_base_url = false\n', "is not a string"],
	["an invalid URL", 'openai_base_url = "sk-1"\n', "is not an HTTP(S) URL"],
	["a date", 'model_provider = "x"\n[model_providers.x]\nname = 2026-01-01\n', "a date"],
	["a date in a list", table('auth = { command = "true", args = [2026-01-01] }'), "a date"],
	["a dotted id", 'model_provider = "x.y"\n[model_providers."x.y"]\nname = "X"\n', "not only letters"],
	["a non-table", 'model_provider = "x"\nmodel_providers = { x = "X" }\n', "is not a table"],
	["invalid TOML", 'model_provider = "x\nsecret = "sk-1"\n', "is not valid TOML"],
	["a literal token", table('experimental_bearer_token = "sk-1"'), "experimental_bearer_token is no field"],
	["a literal header", table('http_headers = { A = "sk-1" }'), "http_headers is no field"],
	["a key in the query", table('query_params = { api-key = "sk-1" }'), "query_params.api-key may hold"],
	["a password in the URL", table('base_url = "https://u:sk-1@gw.invalid/v1"'), "base_url holds a credential"],
	["an unknown capability", table("capabilities = { secret = true }"), "capabilities.secret is no field"],
	["a missing auth command", table('auth = { command = "quest-no-such-helper" }'), "auth.command is not on PATH"],
	[
		"an auth script in the checkout",
		table(
			`auth = { command = ${JSON.stringify(process.execPath)}, args = [${JSON.stringify(join(CHECKOUT, "token.sh"))}] }`,
		),
		"inside the checkout",
	],
	[
		"an auth command in the checkout",
		table(`auth = { command = ${JSON.stringify(join(CHECKOUT, "token.sh"))} }`),
		"inside the checkout",
	],
	[
		"an auth directory in the checkout",
		table(`auth = { command = ${JSON.stringify(process.execPath)}, cwd = ${JSON.stringify(join(CHECKOUT, "sub"))} }`),
		"inside the checkout",
	],
])("a Codex provider quest cannot carry, as with %s, is an error", (_case, config, message) => {
	let error: unknown;
	try {
		routeOf(config);
	} catch (thrown) {
		error = thrown;
	}
	expect(error).toBeInstanceOf(ReviewerUnavailableError);
	expect((error as Error).message).toContain(message);
	// No credential from the config reaches the error.
	expect((error as Error).message).not.toContain("sk-1");
});

fakes("a gateway that rejects Codex's key names the key and the gateway", async () => {
	const s = setup();
	stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:4000/v1");
	stubEnv("CODEX_API_KEY", "gateway-key");
	stubEnv("FAKE_REJECTED", "turn");
	// Only Codex's seat is rejected, so the outage names its key whichever seat finishes first.
	stubEnv("FAKE_FAILS", "codex");
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain(
		"codex rejected CODEX_API_KEY through OPENAI_BASE_URL; replace it, or run `codex login`",
	);
});

fakes("a reviewer with no stored login reviews with the credential its CLI reads from the environment", async () => {
	const s = setup();
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("CODEX_API_KEY", "codex-key");
	stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "session-token");
	const codex = await quest("--root", s.repo, "review", "--harness", "codex");
	expect(codex.stderr).toBe("");
	expect(codex.code).toBe(UNRECORDED);
	for (const call of s.calls().filter((c) => effortOf(c) !== null)) {
		expect(call.env.CODEX_API_KEY).toBe("codex-key");
		// The other harness's credentials and the session's own variables still never reach it.
		expect(call.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
		expect(call.env.CLAUDECODE).toBeUndefined();
	}

	const t = setup();
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("ANTHROPIC_API_KEY", "anthropic-key");
	stubEnv("CODEX_API_KEY", "codex-key");
	stubEnv("CLAUDE_CODE_ENTRYPOINT", "sdk-ts");
	const claude = await quest("--root", t.repo, "review", "--harness", "claude");
	expect(claude.stderr).toBe("");
	expect(claude.code).toBe(UNRECORDED);
	for (const call of t.calls().filter((c) => effortOf(c) !== null)) {
		expect(call.env.ANTHROPIC_API_KEY).toBe("anthropic-key");
		expect(call.env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
		expect(call.env.CODEX_API_KEY).toBeUndefined();
		expect(call.env.CODEX_THREAD_ID).toBeUndefined();
	}
});

fakes("skipping untrusted config neither fails a verdict nor explains a failed launch", async () => {
	const s = setup();
	stubEnv("FAKE_CONFIG_WARNING", "warn");
	const good = await quest("--root", s.repo, "review", "--harness", "codex");
	expect(good.code, good.stderr).toBe(UNRECORDED);
	expect(s.calls().find((call) => call.argv[0] === "exec")!.argv).not.toContain("--trust");
	stubEnv("FAKE_CONFIG_WARNING", "exit");
	const result = await quest("--root", s.repo, "review", "--new");
	expect(result.stderr).toContain("codex failed with exit status 1");
	expect(result.stderr).not.toContain("--trust");
	expect(result.code).toBe(1);
});

/** Keys only a cloud provider reads, passed only while one is set. */
const PROVIDER_KEYS = ["ANTHROPIC_AWS_API_KEY", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_AUTH_TOKEN"];

fakes("a provider's keys alone are no login, so the review stops before it starts", async () => {
	const s = setup();
	for (const key of PROVIDER_KEYS) stubEnv(key, "provider-key");
	stubEnv("FAKE_LOGGED_OUT", "1");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain("claude is not logged in");
	// Only the status check runs; no turn does.
	expect(s.calls().map((call) => call.argv)).toEqual([["auth", "status"]]);
});

fakes("a stored login wins over an environment credential, so a shell's key never changes the billing", async () => {
	const s = setup();
	const keys = ["ANTHROPIC_API_KEY", ...PROVIDER_KEYS];
	for (const key of keys) stubEnv(key, "shell-key");
	expect((await quest("--root", s.repo, "review", "--harness", "claude")).code).toBe(UNRECORDED);
	expect(s.calls().length).toBeGreaterThan(1);
	for (const call of s.calls()) for (const key of keys) expect(call.env[key], key).toBeUndefined();
});

fakes("an environment credential the API rejects is named in the error", async () => {
	const s = setup();
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("CODEX_API_KEY", "codex-key");
	stubEnv("FAKE_REJECTED", "turn");
	const result = await quest("--root", s.repo, "review", "--harness", "codex");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain("codex rejected CODEX_API_KEY; replace it, or run `codex login`");
});

fakes("a stored login the API rejects names the credential quest review strips beside it", async () => {
	const s = setup();
	stubEnv("ANTHROPIC_API_KEY", "anthropic-key");
	stubEnv("FAKE_REJECTED", "status");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain(
		`${CLAUDE_LOGGED_OUT}; quest review strips ANTHROPIC_API_KEY while a stored login exists`,
	);
});

fakes("Claude keeps a gateway's URL, token, and headers over a stored login, in every round", async () => {
	const s = setup();
	stubEnv("ANTHROPIC_AUTH_TOKEN", "gateway-token");
	stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:8317");
	stubEnv("ANTHROPIC_CUSTOM_HEADERS", "X-Gateway-Tenant: review");
	// Neither routes anything, nor changes the reviewer's plugins, model, or account.
	stubEnv("CLAUDE_CODE_USE_BEDROCK", "");
	stubEnv("CLAUDE_CODE_PLUGIN_DIRS", "/untrusted/plugins");
	stubEnv("CLAUDE_CODE_EFFORT_LEVEL", "max");
	stubEnv("ANTHROPIC_MODEL", "parent-model");
	stubEnv("CODEX_API_KEY", "other-provider-key");
	stubEnv("OPENAI_API_KEY", "other-provider-key");
	stubEnv("OP_SERVICE_ACCOUNT_TOKEN", "secret-manager-token");
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const first = await quest("--root", s.repo, "review", "--harness", "claude", "--json");
	expect(first.code, first.stderr).toBe(UNRECORDED);
	write(s.repo, "src/lib.ts", "export const x = 4;\n");
	git(s.repo, "commit", "-qam", "more");
	const later = await quest("--root", s.repo, "review", "--harness", "claude", "--json");
	expect(later.code, later.stderr).toBe(UNRECORDED);
	const secondRound = JSON.parse(later.stdout).rounds[0];
	expect(secondRound.round).toBe(2);
	expect(secondRound.session).not.toBe(JSON.parse(first.stdout).rounds[0].session);
	const calls = s.calls();
	// Opus high reviews and reports, then runs a fresh round 2; each run checks its login first.
	expect(at(calls, "high").map((c) => c.argv[0])).toEqual(["-p", "-p", "-p"]);
	expect(calls.filter((c) => effortOf(c) === null)).toHaveLength(2);
	for (const call of calls) {
		expect(call.env).toMatchObject({
			ANTHROPIC_AUTH_TOKEN: "gateway-token",
			ANTHROPIC_BASE_URL: "http://127.0.0.1:8317",
			ANTHROPIC_CUSTOM_HEADERS: "X-Gateway-Tenant: review",
			CLAUDE_CODE_USE_BEDROCK: "",
		});
		for (const name of [
			"CODEX_THREAD_ID",
			"CODEX_API_KEY",
			"CLAUDE_CODE_PLUGIN_DIRS",
			"CLAUDE_CODE_EFFORT_LEVEL",
			"ANTHROPIC_MODEL",
		]) {
			expect(call.env[name], name).toBeUndefined();
		}
	}
});

fakes("a gateway with no credential never gets the stored login", async () => {
	const s = setup();
	stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example");
	stubEnv("ANTHROPIC_API_KEY", " \t");
	stubEnv("ANTHROPIC_AUTH_TOKEN", undefined);
	// A tenant header and a login token give the gateway no credential of its own.
	stubEnv("ANTHROPIC_CUSTOM_HEADERS", "X-Gateway-Tenant: review\nX-Authorization: no");
	stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-login");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain(
		"claude would send its stored login to the gateway ANTHROPIC_BASE_URL names, which has no credential; " +
			"set ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or an Authorization header in ANTHROPIC_CUSTOM_HEADERS " +
			"for the gateway (any value, for one that needs none), or unset ANTHROPIC_BASE_URL",
	);
	// Refused before Claude runs at all, not even its status check.
	expect(s.calls()).toEqual([]);
});

fakes("an Authorization header in ANTHROPIC_CUSTOM_HEADERS is the gateway's credential", async () => {
	const s = setup();
	stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example");
	stubEnv("ANTHROPIC_CUSTOM_HEADERS", "X-Gateway-Tenant: review\r\n  authorization :  Bearer gateway");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(s.calls().length).toBeGreaterThan(1);
	for (const call of s.calls()) {
		expect(call.env.ANTHROPIC_BASE_URL).toBe("https://gateway.example");
		expect(call.env.ANTHROPIC_CUSTOM_HEADERS).toContain("Bearer gateway");
	}
});

fakes("a cloud provider ignores ANTHROPIC_BASE_URL, so it needs no gateway credential, and gets its keys", async () => {
	const s = setup();
	stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example");
	stubEnv("CLAUDE_CODE_USE_FOUNDRY", "1");
	for (const key of PROVIDER_KEYS) stubEnv(key, "provider-key");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(s.calls().length).toBeGreaterThan(1);
	for (const call of s.calls()) {
		expect(call.env.CLAUDE_CODE_USE_FOUNDRY).toBe("1");
		for (const key of PROVIDER_KEYS) expect(call.env[key], key).toBe("provider-key");
	}
});

fakes("a host-managed provider is dropped, and the review runs on the stored login", async () => {
	const s = setup();
	stubEnv("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "1");
	stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:8317");
	stubEnv("ANTHROPIC_CUSTOM_HEADERS", "X-Host: t3");
	stubEnv("ANTHROPIC_AUTH_TOKEN", "host-token");
	stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(s.calls().length).toBeGreaterThan(1);
	for (const call of s.calls()) {
		for (const name of [
			"CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
			"ANTHROPIC_BASE_URL",
			"ANTHROPIC_CUSTOM_HEADERS",
			"ANTHROPIC_AUTH_TOKEN",
			"CLAUDE_CODE_USE_BEDROCK",
		]) {
			expect(call.env[name], name).toBeUndefined();
		}
	}
});

fakes("a host-managed provider with no stored login fails as logged out", async () => {
	const s = setup();
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "true");
	stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:8317");
	stubEnv("ANTHROPIC_AUTH_TOKEN", "host-token");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain(
		"claude is not logged in to its default profile (CLAUDE_CONFIG_DIR is unset), ignoring the host-managed " +
			"provider's route; run `claude auth login`",
	);
	expect(s.calls().length).toBeGreaterThanOrEqual(1);
	for (const call of s.calls()) expect(call.argv).toEqual(["auth", "status"]);
});

fakes("a gateway credential the API rejects is named with the gateway", async () => {
	const s = setup();
	stubEnv("ANTHROPIC_AUTH_TOKEN", "gateway-token");
	stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example");
	stubEnv("FAKE_REJECTED", "status");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain(
		"claude rejected ANTHROPIC_AUTH_TOKEN through ANTHROPIC_BASE_URL; replace it, or run `claude auth login`",
	);
});

fakes("a disabled provider switch routes nothing", async () => {
	const s = setup();
	stubEnv("ANTHROPIC_API_KEY", "anthropic-key");
	stubEnv("CLAUDE_CODE_USE_BEDROCK", "0");
	stubEnv("CLAUDE_CODE_USE_VERTEX", "false");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(s.calls().length).toBeGreaterThan(1);
	for (const call of s.calls()) {
		// The stored login still wins over the key, and the switch reaches the CLI as set.
		expect(call.env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(call.env.CLAUDE_CODE_USE_BEDROCK).toBe("0");
		expect(call.env.CLAUDE_CODE_USE_VERTEX).toBe("false");
	}
});

fakes("Claude keeps a cloud provider switch with its endpoint and skip-auth setting", async () => {
	const s = setup();
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
	stubEnv("CLAUDE_CODE_SKIP_BEDROCK_AUTH", "1");
	stubEnv("ANTHROPIC_BEDROCK_BASE_URL", "https://provider.example");
	stubEnv("ANTHROPIC_MODEL", "parent-model");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(s.calls().length).toBeGreaterThan(1);
	for (const call of s.calls()) {
		expect(call.env.CLAUDE_CODE_USE_BEDROCK).toBe("1");
		expect(call.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH).toBe("1");
		expect(call.env.ANTHROPIC_BEDROCK_BASE_URL).toBe("https://provider.example");
		expect(call.env.ANTHROPIC_MODEL).toBeUndefined();
	}
});
