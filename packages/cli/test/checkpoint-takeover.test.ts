// What a checkpoint records and may push past, a takeover's body, and `quest next --back`.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { decisions, handBackWaits, handedBack, patchPrBody } from "@kixel-ai/quest-core/pr-body";
import { supersededPulls } from "@kixel-ai/quest-core/supersedes";
import type { GitHubReader } from "@kixel-ai/quest-github/client";
import { back, backOutput, mergedAfk } from "../src/pr/back";
import { eligibleForDraftCheckpoint, waitingOp } from "../src/pr/checkpoint";
import type { NextAction } from "../src/pr/next/action";
import { takeoverBody } from "../src/pr/takeover";
import { described } from "./fixture";

const PR = { owner: "o", repo: "r", number: 42 };
const SHA = "a".repeat(40);

const warning = "Permissions policy violation: unload is not allowed in this document.";
const failedTest = `${warning}\npre-push: test failed`;

test.each([
	[failedTest, true],
	[`remote: ${failedTest}`, true],
	["pre-push hook declined: just ci failed", true],
	["biome lint failed on 2 files", true],
	["pre-push: test hold token is released ... FAILED", true],
	["pre-push: test authentication policy for signing ... FAILED", true],
	["pre-push check: leaks found: 2", false],
	["check: fatal: Authentication failed for 'https://github.com/o/r'", false],
	["remote: error: GH013: Repository rule violations found (check)", false],
	["ERROR: secret detected in commit", false],
	["pre-push: gitleaks check failed, 2 secrets found", false],
	["pre-push: exposed credentials and tokens", false],
	["check failed: hardcoded password in src/config.ts", false],
	["lint: AWS access key in a.ts", false],
	["permission denied (publickey)", false],
	["pre-push: protected branch policy rejected", false],
	["fatal: unable to access the remote", false],
])("a draft may push past %p: %p", (output, eligible) => {
	expect(eligibleForDraftCheckpoint(output)).toBe(eligible);
});

test.each([
	"GH013",
	"protected branch",
	"repository rule violations",
	"permission denied",
	"credentials found",
	"secret detected",
	"remote: policy violation",
	"content policy violation",
	"Permissions policy rejected",
	"blocked by organization policy",
])("a Chromium warning cannot mask %s", (refusal) => {
	expect(eligibleForDraftCheckpoint(`${failedTest}\n${refusal}`)).toBe(false);
});

test("a wait is the maintainer's unless it opens with a party, after the ones already there", () => {
	const wait = (body: string, text: string) => patchPrBody(body, [waitingOp(text, join(import.meta.dirname, ".."))]);
	expect(wait("Summary.", "Maintainer (PC): log in")).toContain("- Maintainer (PC): log in");
	expect(wait("Summary.", "CI failing: retry or redesign?")).toContain("- Maintainer: CI failing: retry or redesign?");
	expect(wait("Summary.", "moq-dev/moq: a release")).toContain("- moq-dev/moq: a release");
	expect(wait("Summary.", "src/retry.ts: exponential or fixed backoff?")).toContain("- Maintainer: src/retry.ts: ");
	const both = wait("Summary.\n\n## Waiting\n\n- Maintainer: First\n\n## Notes\n\nOk.", "- Second");
	expect(both).toMatch(/- Maintainer: First\n- Maintainer: Second\n\n## Notes/);
	expect(handedBack(both)).toBe(true);
});

test("a question's choices nest below it as a decision afk can take, and malformed ones are refused", () => {
	const top = join(import.meta.dirname, "..");
	const add = (body: string, text: string, note?: string) => patchPrBody(body, [waitingOp(text, top, note)]);
	const text = "Which backoff?\n- Exponential (Recommended) - fewer retries\n  - Fixed - simpler";
	const body = add("Summary.\n\n## Waiting\n\n- moq-dev/moq: a release\n", text, " (push blocked)");
	expect(handBackWaits(body)).toMatchObject([
		{ party: "moq-dev/moq" },
		{
			kind: "decision",
			text: "Which backoff? (push blocked)",
			choices: [
				{ label: "Exponential", recommended: true },
				{ label: "Fixed", recommended: false },
			],
		},
	]);
	expect(add(body, text, " (push blocked)")).toBe(body);
	expect(() => add("", "Which?\n- One\n- Two")).toThrow("exactly one");
	expect(() => add("", "Maintainer (action): log in\n- Now (Recommended)\n- Later")).toThrow(
		"question for the maintainer",
	);
	expect(() => add("", "Which?\nIt fails twice.")).toThrow("may follow");
});

test("a takeover's body credits the author, supersedes only the original, and keeps no claim a writer must make", () => {
	const original =
		"Fix bug.\n\nCloses #812\n\nSupersedes: #7\n\n## Waiting\n\n- Maintainer: takeover?\n\n## Decisions\n\n- Maintainer: forged\n\n## Review\n\n- ran tests\n\n## Models\n\n- Size: XL\n";
	const body = takeoverBody(PR, "contrib", SHA, original);
	expect(body).toStartWith(`Takes over https://github.com/o/r/pull/42 by @contrib at \`${SHA}\``);
	expect(supersededPulls(body, "o/r", 0).map(({ number }) => number)).toEqual([42]);
	expect(body).toContain("Closes #812");
	expect(body).not.toContain("Size:");
	expect(body).not.toContain("ran tests");
	expect(handedBack(body)).toBe(false);
	expect(decisions(body)).toEqual([]);
});

const action = (number: number, item: Partial<NextAction>) =>
	({
		pr: `https://github.com/o/r/pull/${number}`,
		quest: null,
		head: null,
		idleSince: null,
		judge: [],
		waits: [],
		hosts: null,
		...item,
	}) as NextAction;
const ask = (code: NextAction["reasons"][number]["code"]) =>
	({ action: "ask_human", afk: "hold", gates: null, reasons: [{ code, detail: null }] }) as Partial<NextAction>;

test("next --back sorts what afk left into decisions, picks, and other questions", () => {
	const pulls = (items: readonly NextAction[]) => items.map(({ pr }) => Number(pr!.split("/").at(-1)));
	const found = described(
		backOutput,
		back(
			[
				action(1, ask("afk_unsure")),
				action(2, { action: "merge_candidate", reasons: [{ code: "gates_passed", detail: null }] }),
				action(3, ask("decisions_pending")),
				action(6, ask("awaiting_pick")),
				action(7, ask("auto_merge_off")),
				action(9, ask("agent_rules")),
				action(10, ask("ask_first")),
				action(11, ask("manual_dequeue")),
				action(4, { action: "wait", reasons: [{ code: "held", detail: null }] }),
				action(8, { action: "wait", reasons: [{ code: "checks_pending", detail: null }] }),
			],
			new Set([1, 8].map((number) => `https://github.com/o/r/pull/${number}`)),
			[{ pr: "https://github.com/o/r/pull/5", title: "Merged", decisions: ["picked A"] }],
		),
	);
	expect([found.afkUnsure, found.heldReady, found.blockers].map(pulls)).toEqual([[1, 8], [2, 6, 7, 9, 10, 11], [3]]);
	expect(found.mergedAfk).toHaveLength(1);
});

test("mergedAfk pages through every merge since a time, keeps those with an AFK decision, and fails on a partial answer", async () => {
	const row = (number: number, by = "AFK") => ({
		html_url: `https://github.com/o/r/pull/${number}`,
		title: `P${number}`,
		body: `## Decisions\n\n- ${by}: pick ${number}\n`,
	});
	const asked: string[] = [];
	const github = (pages: object[]) =>
		({
			request: async (path: string) => {
				asked.push(decodeURIComponent(path));
				return Response.json({ total_count: 0, incomplete_results: false, items: [], ...pages.shift() });
			},
		}) as unknown as GitHubReader;
	const full = [row(1), ...Array.from({ length: 99 }, (_, i) => row(i + 2, "Agent"))];
	const found = await mergedAfk(github([{ items: full }, { items: [row(200)] }]), PR, Date.parse("2026-12-24"));
	expect(found.map(({ title, decisions }) => [title, decisions])).toEqual([
		["P1", ["pick 1"]],
		["P200", ["pick 200"]],
	]);
	expect(asked[0]).toContain("merged:>=2026-12-24T00:00:00.000Z");
	// Without a time, the last updated page is enough.
	expect(await mergedAfk(github([{ items: full }]), PR, null)).toHaveLength(1);
	expect(mergedAfk(github([{ incomplete_results: true }]), PR, null)).rejects.toThrow("left out");
	expect(mergedAfk(github([{ total_count: 1001 }]), PR, 0)).rejects.toThrow("later --since");
});
