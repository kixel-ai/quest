// Which reviewers a host can run, as `quest admit --probe` reads it.

import { afterEach, expect } from "bun:test";
import { dirname, join } from "node:path";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { cachedReadiness, READINESS_TTL_MS } from "../src/review/host";
import { fakes, inProcess, only, type Setup, setup } from "./review-fakes";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

/**
 * The fixture's repository and a Kixel Quest sign-in the run must not use, with only `names`' fake CLIs found and every
 * fetch refused.
 */
function offline(...names: string[]): { s: Setup; home: string; fetched: string[] } {
	const s = setup();
	const home = dirname(s.repo);
	stubEnv("XDG_RUNTIME_DIR", join(home, "run"));
	only(s, ...names);
	const fetched: string[] = [];
	stubGlobal("fetch", (input: string | URL | Request) => {
		fetched.push(String(input instanceof Request ? input.url : input));
		throw new Error("the network is denied");
	});
	return { s, home, fetched };
}

fakes("Codex is ready only once its sandbox starts a command and denies it a write, on every OS", async () => {
	const { s, home } = offline("codex");
	let now = 0;
	const codex = async () => {
		now += READINESS_TTL_MS;
		return (await cachedReadiness(process.env, { now, transport: inProcess })).codex;
	};
	expect(await codex()).toEqual({ state: "ready" });
	for (const probe of s.probes()) {
		expect(probe.env.HOME).toBe(home);
		expect(probe.env.PATH).toBe(process.env.PATH);
		expect(probe.env.CODEX_HOME).toBe(join(probe.cwd, "..", ".codex"));
		expect(probe.env.CODEX_HOME).not.toBe(join(home, ".codex"));
		if (process.platform === "linux") expect(probe.cwd).not.toStartWith(join(home, "run"));
	}
	expect(s.probes()[1]!.argv.at(-1)).toContain("../../temporary/private");
	if (process.platform !== "win32") {
		expect(s.probes()[1]!.argv.at(-1)).toContain("ls -A /tmp");
	}
	// One start and one compound safety probe, not a second pair of its own.
	expect(s.probes().map((call) => call.argv.at(-1))).toEqual([
		"exit 0",
		expect.stringContaining("QUEST_REVIEW_PROBE_SECRET"),
	]);
	if (process.platform !== "win32") {
		stubEnv("FAKE_SANDBOX", "host-tmp");
		expect(await codex()).toEqual({ state: "unsupported", error: expect.stringContaining("list /tmp") });
	}
	for (const [sandbox, error] of [
		["broken", "could not start a command (exit 3)"],
		["open", "let a read-only command write"],
		["incomplete", "did not complete its safety checks"],
		["readable", "read a hidden HOME file"],
		["runtime", "read a hidden runtime file"],
		["temporary", "read a hidden temporary file"],
		["leaky", "passed a non-allowlisted environment variable"],
	] as const) {
		stubEnv("FAKE_SANDBOX", sandbox);
		expect(await codex()).toEqual({ state: "unsupported", error: expect.stringContaining(error) });
	}
});

fakes("a probe reuses one readiness check for its environment until it ages out, and never fails", async () => {
	const env = { XDG_STATE_HOME: join(dirname(setup().repo), "state"), PATH: "/bin" };
	const checks: string[] = [];
	let failing = true;
	const check: NonNullable<Parameters<typeof cachedReadiness>[1]>["checked"] = async (harness) => {
		checks.push(harness);
		if (harness === "claude" && failing) throw new Error("disk full");
		return harness === "codex" ? { harness, state: "unsupported", error: "no\n sandbox" } : { harness, state: "ready" };
	};
	const found = {
		claude: { state: "unavailable", error: "disk full" },
		codex: { state: "unsupported", error: "no sandbox" },
		agy: { state: "ready" },
	};
	const read = (over: NodeJS.ProcessEnv, now: number) => cachedReadiness({ ...env, ...over }, { now, checked: check });
	expect(await read({}, 0)).toEqual(found);
	// A failure may be over by the next probe, so it is not kept.
	failing = false;
	checks.length = 0;
	const sound = { ...found, claude: { state: "ready" } };
	expect(await read({}, 0)).toEqual(sound);
	expect(await read({ CLAUDE_CODE_SESSION_ID: "s" }, READINESS_TTL_MS - 1)).toEqual(sound);
	expect(checks).toHaveLength(3);
	await read({}, READINESS_TTL_MS);
	expect(checks).toHaveLength(6);
	// An SSH session may find other CLIs and logins, whatever its ports.
	await read({ SSH_CONNECTION: "a 1 b 22" }, READINESS_TTL_MS);
	expect(checks).toHaveLength(9);
	await read({ SSH_CONNECTION: "a 2 b 22" }, READINESS_TTL_MS);
	expect(checks).toHaveLength(9);
	// Where a review runs decides whether a CLI can be confined there.
	await read({ QUEST_REVIEW_DIR: "/reviews" }, READINESS_TTL_MS);
	expect(checks).toHaveLength(12);
});

fakes("readiness tells a missing CLI from a logged-out one, with no model call", async () => {
	const { s, fetched } = offline("claude");
	// A gateway's credential stands in for a login, not for the CLI.
	stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:4000/v1");
	stubEnv("CODEX_API_KEY", "gateway-key");
	expect(await cachedReadiness(process.env, { now: 0, transport: inProcess })).toEqual({
		claude: { state: "ready" },
		codex: { state: "missing", error: expect.stringContaining("codex") },
		agy: { state: "missing", error: expect.stringContaining("agy") },
	});
	// Only the login check ran.
	expect(s.calls().map((call) => call.argv.slice(0, 2))).toEqual([["auth", "status"]]);
	expect(fetched).toEqual([]);

	stubEnv("FAKE_LOGGED_OUT", "1");
	expect((await cachedReadiness(process.env, { now: READINESS_TTL_MS, transport: inProcess })).claude).toEqual({
		state: "logged-out",
		error: "claude is not logged in to its default profile (CLAUDE_CONFIG_DIR is unset); run `claude auth login`",
	});
});
