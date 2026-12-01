import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, test } from "bun:test";

import { type LoginDependencies, TRANSCRIPTS_QUESTION, login, logout } from "../packages/cli/src/login";
import { setupTelemetry } from "../packages/cli/src/telemetry-config";
import { kixelUrl, loginFor, saveLogin, tokenFor, tokensPath } from "../packages/cli/src/tokens";
import { tempDir } from "./fixture";
import { FakeLogin, KIXEL, writeTokens } from "./kixel-fakes";

/** A host about to sign in to the fake, answering `answer` to the transcripts question, approved after `pending` polls. */
function host(server: FakeLogin, answer: string | null = "n", env: NodeJS.ProcessEnv = user(), pending = 2) {
	let now = 0;
	const said: string[] = [];
	const asked: string[] = [];
	const deps: LoginDependencies = {
		env,
		fetch: server.fetch,
		now: () => now,
		sleep: async (ms) => {
			now += ms;
			if (server.polls === pending) server.approve();
		},
		hostname: "workstation",
		ask: async (question) => {
			asked.push(question);
			return answer;
		},
		say: (line) => said.push(line),
	};
	return { deps, env, said, asked, clock: () => now };
}

/** Logs `env`'s user out against `server`, which holds its token's revocation. */
const signOut = (env: NodeJS.ProcessEnv, server = new FakeLogin()) => logout({ env, fetch: server.fetch });

/** A user signing in to the fake, with none of the caller's environment. */
const user = (): NodeJS.ProcessEnv => {
	const home = tempDir();
	return {
		PATH: process.env.PATH,
		CLAUDE_CONFIG_DIR: join(home, ".claude"),
		CODEX_HOME: join(home, ".codex"),
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_STATE_HOME: join(home, ".state"),
		QUEST_KIXEL_URL: KIXEL,
	};
};

test("an approved code stores a token named after the host", async () => {
	const server = new FakeLogin();
	const { deps, env, said, asked, clock } = host(server);
	expect(await login(deps)).toEqual({
		url: KIXEL,
		label: "workstation",
		transcripts: false,
	});
	expect(asked).toEqual([TRANSCRIPTS_QUESTION(KIXEL)]);
	expect(server.labels).toEqual(["workstation"]);
	expect(server.transcripts).toEqual([false]);
	expect(said).toEqual([
		`Open ${KIXEL}/login, sign in with GitHub, and enter the code BCDF-GHJK.`,
		"Waiting for its approval; the code expires in 10 minutes.",
	]);
	// Asked at the interval the code names: twice pending, then approved.
	expect(server.polls).toBe(3);
	expect(clock()).toBe(15_000);
	expect(server.deadlines).toEqual([25_000, 30_000, 35_000]);
	expect(tokenFor(KIXEL, env)).toBe("issued-1");
});

// Windows has no POSIX modes: a file reads as 0o666 whatever it was created with.
test.skipIf(process.platform === "win32")("the token file is readable only by the user", async () => {
	const { deps, env } = host(new FakeLogin());
	await login(deps);
	expect(statSync(tokensPath(env)).mode & 0o777).toBe(0o600);
});

test("only a yes uploads transcripts, and no answer signs nothing in", async () => {
	for (const [answer, transcripts] of [
		["y", true],
		[" YES ", true],
		["", false],
		["sure", false],
	] as const) {
		const server = new FakeLogin();
		const { deps, env } = host(server, answer);
		expect((await login(deps)).transcripts).toBe(transcripts);
		// Kixel Quest stores transcripts only for a person whose code said they agreed.
		expect(server.transcripts).toEqual([transcripts]);
		expect(JSON.parse(readFileSync(tokensPath(env), "utf8"))[KIXEL].transcripts).toBe(transcripts);
	}
	const server = new FakeLogin();
	const { deps, env } = host(server, null);
	await expect(login(deps)).rejects.toThrow("no answer to whether to upload transcripts");
	expect(server.labels).toEqual([]);
	expect(existsSync(tokensPath(env))).toBe(false);
});

test("a code nobody approves expires, storing nothing", async () => {
	const server = new FakeLogin();
	const { deps, env, clock } = host(server, "n", user(), Infinity);
	await expect(login(deps)).rejects.toThrow("the code expired before sign-in completed; run `quest login` again");
	expect(server.polls).toBe(119);
	expect(server.deadlines.at(-1)).toBe(600_000);
	expect(clock()).toBe(600_000);
	expect(existsSync(tokensPath(env))).toBe(false);
});

test("an answer quest cannot trust or read fails the login", async () => {
	for (const [code, error] of [
		[{ verification_uri: "" }, "verification_uri is not a string"],
		[{ interval: 0 }, "interval is not a positive whole number"],
		[{ expires_in: "600" }, "expires_in is not a positive whole number"],
	] as const) {
		const { deps } = host(new FakeLogin(KIXEL, code));
		await expect(login(deps)).rejects.toThrow(error);
	}
	const { deps } = host(new FakeLogin());
	deps.hostname = "";
	await expect(login(deps)).rejects.toThrow(`${KIXEL}/login/device answered HTTP 400: invalid_request`);
	const expired = host(new FakeLogin());
	expired.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
		String(input).endsWith("/login/token")
			? new Response(JSON.stringify({ error: "expired_token" }), { status: 400 })
			: new FakeLogin().fetch(input, init)) as typeof fetch;
	await expect(login(expired.deps)).rejects.toThrow("the code expired");
});

test("signing in again replaces this Kixel Quest's token and keeps another's", async () => {
	const env = user();
	writeTokens(env, { [KIXEL]: "old", "https://kixel.quest": "theirs" });
	await login(host(new FakeLogin(), "y", env).deps);
	expect(tokenFor(KIXEL, env)).toBe("issued-1");
	expect(tokenFor("https://kixel.quest", env)).toBe("theirs");
});

test("only a pre-login choice for the same origin skips the prompt", async () => {
	const env = user();
	const other = "https://kixel.quest";
	saveLogin(other, { token: null, transcripts: true }, env);
	const first = host(new FakeLogin(), "n", env);
	await login(first.deps);
	expect(first.asked).toEqual([TRANSCRIPTS_QUESTION(KIXEL)]);

	const server = new FakeLogin(other);
	const saved = host(server, null, { ...env, QUEST_KIXEL_URL: other });
	await login(saved.deps);
	expect(saved.asked).toEqual([]);
	expect(saved.said[0]).toContain(`${other} (yes)`);
	expect(server.transcripts).toEqual([true]);

	const digest = createHash("sha256").update(`${other}\0issued-1`).digest("hex").slice(0, 32);
	const refused = join(env.XDG_STATE_HOME!, "quest", "records", "transcripts-refused");
	mkdirSync(refused, { recursive: true });
	writeFileSync(join(refused, digest), "");
	const again = host(server, "", saved.env, server.polls);
	await login(again.deps);
	expect(again.asked).toEqual([TRANSCRIPTS_QUESTION(other)]);
	expect(server.transcripts).toEqual([true, false]);
});

test("explicit consent overrides both a setup choice and an active token's consent", async () => {
	const env = user();
	saveLogin(KIXEL, { token: null, transcripts: false }, env);
	const server = new FakeLogin();
	for (const choice of [true, false]) {
		const { deps, asked } = host(server, null, env, server.polls);
		expect((await login(deps, choice)).transcripts).toBe(choice);
		expect(asked).toEqual([]);
		expect(JSON.parse(readFileSync(tokensPath(env), "utf8"))[KIXEL].transcripts).toBe(choice);
	}
	expect(server.transcripts).toEqual([true, false]);
});

test("a decline made while a device code is pending stops login before it collects the token", async () => {
	const env = user();
	saveLogin(KIXEL, { token: "active", transcripts: true }, env);
	const server = new FakeLogin();
	const { deps } = host(server, "y", env);
	deps.sleep = async () => {
		await setupTelemetry({ transcripts: false }, { env, say: () => {} });
		server.approve();
	};
	await expect(login(deps)).rejects.toThrow("run `quest login --no-transcripts`");
	expect(server.polls).toBe(0);
	expect(loginFor(KIXEL, env)).toMatchObject({ token: "active", transcripts: false });
});

test("setup declines while a token collection is still in flight and the new token keeps the decline", async () => {
	const env = user();
	saveLogin(KIXEL, { token: null, transcripts: true }, env);
	const server = new FakeLogin();
	const { deps } = host(server, null, env);
	deps.sleep = async () => server.approve();
	deps.fetch = async (input, init) => {
		if (new URL(String(input)).pathname === "/login/token") {
			const result = spawnSync(
				process.execPath,
				["--no-env-file", "packages/cli/src/bin.ts", "setup", "--no-transcripts"],
				{ env, encoding: "utf8", timeout: 2_000 },
			);
			expect(result.status, result.error?.message ?? result.stderr).toBe(0);
			expect(loginFor(KIXEL, env)).toMatchObject({ token: null, transcripts: false });
			// Another host's decline lock cannot block saving the replacement token.
			const lock = join(dirname(tokensPath(env)), "transcript-declines.json.lock");
			mkdirSync(lock);
			writeFileSync(join(lock, "owner.json"), JSON.stringify({ host: "old-container", pid: 1 }));
		}
		return server.fetch(input, init);
	};
	expect((await login(deps)).transcripts).toBe(false);
	expect(loginFor(KIXEL, env)).toMatchObject({ token: "issued-1", transcripts: false });
});

test("a sign-ins lock held from another host fails login before it asks or requests a code", async () => {
	const env = user();
	saveLogin(KIXEL, { token: "active", transcripts: false }, env);
	const lock = `${tokensPath(env)}.lock`;
	mkdirSync(lock);
	writeFileSync(join(lock, "owner.json"), JSON.stringify({ host: "old-container", pid: 1 }));
	const server = new FakeLogin();
	const { deps, asked } = host(server, "y", env);
	await expect(login(deps)).rejects.toThrow(`on another host (old-container); remove ${lock}`);
	expect(asked).toEqual([]);
	expect(server.labels).toEqual([]);
	expect(tokenFor(KIXEL, env)).toBe("active");
});

test("repeating an already saved decline overrides a pending affirmative login for that origin", async () => {
	const env = user();
	saveLogin(KIXEL, { token: "active", transcripts: false }, env);
	const decline = () => setupTelemetry({ transcripts: false }, { env, say: () => {} });
	await decline();
	const previous = loginFor(KIXEL, env)!.decline;
	const server = new FakeLogin();
	const { deps } = host(server, null, env);
	deps.sleep = async () => {
		await decline();
		server.approve();
	};
	await expect(login(deps, true)).rejects.toThrow("were declined while this code was pending");
	expect(server.transcripts).toEqual([true]);
	expect(loginFor(KIXEL, env)).toMatchObject({ token: "active", transcripts: false });
	expect(loginFor(KIXEL, env)!.decline).not.toBe(previous);
});

test("logout revokes the token, then removes it, after which a command needing Kixel Quest names quest login", async () => {
	const env = user();
	await login(host(new FakeLogin(), "n", env).deps);
	writeTokens(env, { [KIXEL]: "mine", "https://kixel.quest": "theirs" });
	expect(await signOut(env)).toEqual({ url: KIXEL, removed: true, revoked: true });
	expect(tokenFor(KIXEL, env)).toBeNull();
	expect(tokenFor("https://kixel.quest", env)).toBe("theirs");
	expect(await signOut(env)).toEqual({ url: KIXEL, removed: false, revoked: false });
	expect((await signOut({ ...env, QUEST_KIXEL_URL: "https://kixel.quest" })).removed).toBe(true);
	expect(JSON.parse(readFileSync(tokensPath(env), "utf8"))).toEqual({});
});

test("logout revokes the host's token at Kixel Quest, and a host holding none revokes nothing", async () => {
	const env = user();
	const server = new FakeLogin();
	await login(host(server, "n", env).deps);
	await signOut(env, server);
	expect(server.revoked).toEqual(["issued-1"]);
	await signOut(env, server);
	expect(server.revoked).toEqual(["issued-1"]);
});

test("logout clears a pre-login transcript choice without requesting a revoke", async () => {
	const env = user();
	const server = new FakeLogin();
	for (const transcripts of [true, false]) {
		await setupTelemetry({ transcripts }, { env, say: () => {} });
		expect(await signOut(env, server)).toEqual({ url: KIXEL, removed: true, revoked: false });
		expect(server.revoked).toEqual([]);
		expect(loginFor(KIXEL, env)).toBeNull();
		expect(JSON.parse(readFileSync(tokensPath(env), "utf8"))).toEqual({});
	}
});

test("a refused revoke fails logout, keeping the token, and running it again retries", async () => {
	const env = user();
	const server = new FakeLogin();
	await login(host(server, "n", env).deps);
	const before = readFileSync(tokensPath(env), "utf8");
	server.refuseRevoke = 503;
	await expect(signOut(env, server)).rejects.toThrow(`${KIXEL}/login/revoke answered HTTP 503: server_error`);
	expect(readFileSync(tokensPath(env), "utf8")).toBe(before);
	expect(server.revoked).toEqual([]);
	// An unreachable Kixel Quest fails the same way.
	const unreachable = (async () => {
		throw new Error("connection refused");
	}) as unknown as typeof fetch;
	await expect(logout({ env, fetch: unreachable })).rejects.toThrow(
		`${KIXEL}/login/revoke failed: connection refused`,
	);
	expect(tokenFor(KIXEL, env)).toBe("issued-1");
	server.refuseRevoke = null;
	expect(await signOut(env, server)).toEqual({ url: KIXEL, removed: true, revoked: true });
	expect(server.revoked).toEqual(["issued-1"]);
	expect(tokenFor(KIXEL, env)).toBeNull();
});

test("a sign-in saved while logout revokes survives it, and running logout again revokes that one", async () => {
	const env = user();
	const server = new FakeLogin();
	await login(host(server, "n", env).deps);
	const racing = (async (input: string | URL | Request, init?: RequestInit) => {
		const answer = await server.fetch(input, init);
		writeTokens(env, { [KIXEL]: "replacement" });
		return answer;
	}) as typeof fetch;
	await expect(logout({ env, fetch: racing })).rejects.toThrow(`signed in to ${KIXEL} again while logging out`);
	expect(tokenFor(KIXEL, env)).toBe("replacement");
	expect(await signOut(env, server)).toEqual({ url: KIXEL, removed: true, revoked: true });
	expect(server.revoked).toEqual(["issued-1", "replacement"]);
});

test("legacy records.json supplies neither a token nor a transcript choice", () => {
	const env = user();
	const old = join(dirname(tokensPath(env)), "records.json");
	mkdirSync(dirname(old), { recursive: true });
	writeFileSync(old, JSON.stringify({ [KIXEL]: "pasted", "https://kixel.quest": "theirs" }));
	expect(tokenFor(KIXEL, env)).toBeNull();
	expect(existsSync(tokensPath(env))).toBe(false);
	expect(existsSync(old)).toBe(true);
});

test("a malformed sign-ins file fails, naming it", () => {
	const env = user();
	mkdirSync(dirname(tokensPath(env)), { recursive: true });
	for (const [content, error] of [
		["{", "is not JSON"],
		["[]", "does not hold a JSON object"],
		[JSON.stringify({ [KIXEL]: "bare" }), `the sign-in to ${KIXEL} is not {"token"`],
		[JSON.stringify({ [KIXEL]: { token: "t" } }), `the sign-in to ${KIXEL} is not {"token"`],
		[JSON.stringify({ [KIXEL]: { token: "", transcripts: false } }), `the sign-in to ${KIXEL} is not {"token"`],
	]) {
		writeFileSync(tokensPath(env), content!);
		expect(() => tokenFor(KIXEL, env)).toThrow(`${tokensPath(env)}`);
		expect(() => tokenFor(KIXEL, env)).toThrow(error!);
	}
});

test("login with an explicit transcript choice fails before requesting a code if login.json is malformed", async () => {
	const server = new FakeLogin();
	const { deps, env } = host(server);
	const path = tokensPath(env);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "{");
	await expect(login(deps, true)).rejects.toThrow(path);
	expect(server.labels).toEqual([]);
});

test("a Kixel Quest URL is its origin", () => {
	expect(kixelUrl({ QUEST_KIXEL_URL: "https://Kixel.Quest:443/" })).toBe("https://kixel.quest");
	expect(kixelUrl({ QUEST_KIXEL_URL: "http://localhost:8787" })).toBe(KIXEL);
	expect(() => kixelUrl({ QUEST_KIXEL_URL: "https://kixel.quest/prefix" })).toThrow("is not an origin");
});
