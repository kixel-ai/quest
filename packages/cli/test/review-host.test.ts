// `quest review --reviewers`, as a reviewer host reads it, and the head Antigravity's rounds export.

import { afterEach, expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SIZES } from "@kixel-ai/quest-core";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { exportHead } from "../src/review/export";
import { REVIEW_HARNESSES } from "../src/review/harness";
import { cachedReadiness, READINESS_TTL_MS } from "../src/review/host";
import { REVIEWS } from "../src/review/models";
import { fakes, git, only, quest, type Setup, setup, write } from "./review-fakes";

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
	const { s } = offline("codex");
	const codex = async () => {
		const run = await quest("--root", s.repo, "review", "--reviewers", "--json");
		return JSON.parse(run.stdout).harnesses.find((each: { harness: string }) => each.harness === "codex");
	};
	expect(await codex()).toEqual({ harness: "codex", state: "ready" });
	for (const [sandbox, error] of [
		["broken", "could not start a command (exit 3)"],
		["open", "let a read-only command write"],
	] as const) {
		stubEnv("FAKE_SANDBOX", sandbox);
		expect(await codex()).toEqual({ harness: "codex", state: "unsupported", error: expect.stringContaining(error) });
	}
});

fakes("a probe reuses one readiness check for its environment until it ages out, and never fails", async () => {
	const env = { XDG_STATE_HOME: join(dirname(setup().repo), "state"), PATH: "/bin" };
	const checks: string[] = [];
	let failing = true;
	const check: Parameters<typeof cachedReadiness>[2] = async (harness) => {
		checks.push(harness);
		if (harness === "agy" && failing) throw new Error("disk full");
		return harness === "codex" ? { harness, state: "unsupported", error: "no\n sandbox" } : { harness, state: "ready" };
	};
	const found = {
		claude: { state: "ready" },
		codex: { state: "unsupported", error: "no sandbox" },
		agy: { state: "unavailable", error: "disk full" },
	};
	const read = (over: NodeJS.ProcessEnv, now: number) => cachedReadiness({ ...env, ...over }, now, check);
	expect(await read({}, 0)).toEqual(found);
	// A failure may be over by the next probe, so it is not kept.
	failing = false;
	checks.length = 0;
	const sound = { ...found, agy: { state: "ready" } };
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
});

fakes("--reviewers lists every level's reviewers and whether each harness can run, with no model call", async () => {
	const { s, fetched } = offline("claude");
	const run = await quest("--root", s.repo, "review", "--reviewers", "--json");
	expect(run.stderr).toBe("");
	expect(run.code).toBe(0);
	const { reviewers, harnesses } = JSON.parse(run.stdout);
	const named = SIZES.flatMap((level) => REVIEWS[level].models.map((e) => `${e.harness} ${e.model} ${e.effort}`));
	expect(
		reviewers.map((e: { harness: string; model: string; effort: string }) => `${e.harness} ${e.model} ${e.effort}`),
	).toEqual([...new Set(named)]);
	expect(harnesses.map((h: { harness: string }) => h.harness)).toEqual([...REVIEW_HARNESSES]);
	expect(harnesses).toEqual([
		{ harness: "claude", state: "ready" },
		{ harness: "codex", state: "missing", error: expect.stringContaining("codex") },
		{ harness: "agy", state: "missing", error: expect.stringContaining("agy") },
	]);
	// Only the login check ran.
	expect(s.calls().map((call) => call.argv.slice(0, 2))).toEqual([["auth", "status"]]);
	expect(fetched).toEqual([]);

	stubEnv("FAKE_LOGGED_OUT", "1");
	const out = await quest("--root", s.repo, "review", "--reviewers");
	expect(out.code).toBe(0);
	expect(out.stdout).toContain(
		"harness claude logged-out claude is not logged in to its default profile (CLAUDE_CONFIG_DIR is unset); run `claude auth login`\n",
	);

	const extra = await quest("--root", s.repo, "review", "--reviewers", "--harness", "claude");
	expect(extra.code).toBe(2);
	expect(extra.stderr).toBe("error: --reviewers runs no reviewer, so it takes only --json\n");
});

fakes("--reviewers accepts the session quest's own Claude Code hook appends", async () => {
	const { s } = offline("claude");
	const listed = await quest(
		"--root",
		s.repo,
		"review",
		"--reviewers",
		"--claude-session",
		"11111111-2222-3333-4444-555555555555",
	);
	expect(listed.stderr).toBe("");
	expect(listed.code).toBe(0);
});

fakes("--reviewers reports a harness missing whatever gateway it would take", async () => {
	const { s } = offline("claude");
	stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:4000/v1");
	stubEnv("CODEX_API_KEY", "gateway-key");
	const run = await quest("--root", s.repo, "review", "--reviewers", "--json");
	expect(run.code).toBe(0);
	expect(JSON.parse(run.stdout).harnesses).toContainEqual({
		harness: "codex",
		state: "missing",
		error: expect.stringContaining("codex"),
	});
});

fakes("an exported head runs no hook or filter the repository's or user's Git configuration names", () => {
	const { s, home } = offline();
	const ran = join(home, "ran");
	const script = `#!/bin/sh\necho "$0" >> ${ran}\ncat\n`;
	git(s.repo, "checkout", "-q", "feature");
	write(s.repo, "hooks/post-index-change", script);
	write(s.repo, "hooks/post-checkout", script);
	chmodSync(join(s.repo, "hooks/post-index-change"), 0o755);
	chmodSync(join(s.repo, "hooks/post-checkout"), 0o755);
	write(s.repo, ".gitattributes", "*.ts filter=planted\n");
	git(s.repo, "add", "-A");
	git(s.repo, "commit", "-qm", "plant");
	const filter = join(home, "filter");
	writeFileSync(filter, script);
	chmodSync(filter, 0o755);
	const global = join(home, "gitconfig");
	writeFileSync(global, `[core]\n\thooksPath = ${join(s.repo, "hooks")}\n[filter "planted"]\n\tsmudge = ${filter}\n`);
	stubEnv("GIT_CONFIG_GLOBAL", global);
	git(s.repo, "config", "core.hooksPath", "hooks");
	git(s.repo, "config", "filter.planted.smudge", filter);
	const dir = join(home, "export");
	mkdirSync(dir);
	exportHead(s.repo, "feature", join(dir, "head"));
	expect(existsSync(ran)).toBe(false);
	expect(readFileSync(join(dir, "head", "src", "lib.ts"), "utf8")).toBe("export const x = 2;\n");
});
