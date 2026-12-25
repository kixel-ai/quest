// Shared fixtures and helpers for review tiebreak tests.
import { expect } from "bun:test";
import { join } from "node:path";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import { review } from "../src/review/review";
import type { Finding, Started } from "../src/review/types";
import { quest, setup, write } from "./review-fakes";
import { onGitHub } from "./review-shared";

export const NOMINAL = 3;
export const PULL = 3;

export const MEDIUM: Finding = {
	file: "src/lib.ts",
	line: 2,
	severity: "medium",
	title: "Rounds down",
	body: "average([1, 2]) is 1.",
};
export const HIGH: Finding = { ...MEDIUM, severity: "high", title: "Off by one" };
export const SECURITY: Finding = { ...HIGH, title: "Security pass: runs untrusted script" };
export const APPROACHES = [
	{ name: "Keep current", summary: "Keep as-is.", tradeoffs: "Minimal churn." },
	{ name: "Simplify", summary: "Collapse helpers.", tradeoffs: "More diff now." },
];

export const judgings = (calls: ReturnType<ReturnType<typeof setup>["calls"]>) =>
	calls.filter((call) => call.stdin.includes("<peer-findings>"));
export const tiebreaks = (calls: ReturnType<ReturnType<typeof setup>["calls"]>) =>
	calls.filter((call) => call.stdin.includes("<disputed-findings>\n") || call.stdin.includes("<agreed-findings>\n"));

/** A reviewer's reply raising `findings`. */
export const raises = (findings: Finding[], score = 7) =>
	JSON.stringify({ reviewed: true, score, rationale: findings.length > 0 ? "Needs a fix." : "Lands as is.", findings });

/**
 * Three runs of review on a PR where Codex reports `finding` and Claude `claude`, the same by default, stalling at
 * Round 3 with `env` stubbed before it (Rounds 1 and 2 agree without disputes).
 */
export async function threeRounds(
	finding: Finding,
	env: Record<string, string> = {},
	setupRepo?: (s: ReturnType<typeof setup>) => void,
	claude: Finding[] = [finding],
) {
	const { setup: mkSetup } = await import("./review-fakes");
	const s = mkSetup();
	setupRepo?.(s);
	const github = onGitHub(s.repo, [{ number: PULL, body: "" }]);
	const replies = (score: number) => {
		stubEnv("FAKE_CODEX_REPLY", raises([finding], score));
		stubEnv("FAKE_REPLY", raises(claude, score));
	};
	replies(6);
	const responses = join(s.repo, ".tmp", "responses.md");
	write(s.repo, ".tmp/responses.md", "1. Refuted: src/lib.ts:2 rounds on purpose.\n2. Same.\n");
	expect((await quest("--root", s.repo, "review", "--size", "M")).code).toBe(0);
	stubEnv("FAKE_DISPOSITION", "open");
	replies(7);
	expect((await quest("--root", s.repo, "review", "--size", "M", "--responses", responses)).code).toBe(0);
	for (const [name, value] of Object.entries(env)) stubEnv(name, value);
	const third = await quest("--root", s.repo, "review", "--size", "M", "--json", "--responses", responses);
	stubEnv("FAKE_CODEX_REPLY", undefined);
	return { s, github, third, responses };
}

/**
 * Two runs of review on a PR whose seats each report `finding`, the second answering the first with it kept open, with
 * `env` stubbed after the first, in which Claude agrees with Codex. Codex holds both seats' findings after it.
 */
export async function twoRounds(finding: Finding, env: Record<string, string> = {}) {
	const { setup: mkSetup } = await import("./review-fakes");
	const s = mkSetup();
	const github = onGitHub(s.repo, [{ number: PULL, body: "" }]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs a fix.", findings: [finding] }));
	const responses = join(s.repo, ".tmp", "responses.md");
	write(s.repo, ".tmp/responses.md", "1. Refuted: src/lib.ts:2 rounds on purpose.\n2. Same.\n");
	const first = await quest("--root", s.repo, "review", "--size", "M");
	expect(first.code, first.stderr).toBe(0);
	for (const [name, value] of Object.entries(env)) stubEnv(name, value);
	stubEnv("FAKE_DISPOSITION", "open");
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [finding] }));
	const second = await quest("--root", s.repo, "review", "--size", "M", "--json", "--responses", responses);
	return { s, github, first, second, responses };
}

/**
 * A Round 1 run with Codex's finding refuted, its turns queued into `queued`, on PR acme/proj#7, with `env`
 * stubbed once the fixture is set up.
 */
export async function disputedRun(queued: Started[], env: Record<string, string>) {
	const s = setup();
	for (const [name, value] of Object.entries(env)) stubEnv(name, value);
	stubEnv("FAKE_CODEX_REPLY", raises([MEDIUM]));
	stubEnv("FAKE_REPLY", raises([]));
	const deps = {
		env: process.env,
		queue: (session: Started) => queued.push(session),
		identify: async () => ({ repository: "acme/proj", repositoryId: 1, number: 7 }),
	};
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute" }));
	const run = review({ root: s.repo, size: "M" }, deps);
	return { s, run };
}
