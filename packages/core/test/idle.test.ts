import { expect, test } from "bun:test";
import { IDLE_REASONS, type IdleFacts, idleReason } from "../src/idle";
import { handBackWaits } from "../src/pr-body";

const body = (...items: string[]) => `Summary.\n\n## Waiting\n\n${items.map((item) => `- ${item}\n`).join("")}`;
const DECISION = "Maintainer: Keep the flag?\n  - Yes (Recommended) - fewer flags\n  - No";
const OUTSIDE = "moq-dev/moq: release 0.23 ships";
const OUTAGE = "Maintainer (PC): `quest review` exited 3: codex hit its usage limit, resets 21:52Z";

const facts = (fields: Partial<Omit<IdleFacts, "waits">> & { items?: string[] } = {}): IdleFacts => {
	const { items = [], ...rest } = fields;
	return {
		held: false,
		abandoned: false,
		queued: false,
		autoMerge: false,
		stuck: false,
		locked: false,
		checking: false,
		...rest,
		waits: items.length ? handBackWaits(body(...items)) : [],
	};
};
const all = { held: true, queued: true, locked: true, checking: true };

test("a hold is abandoned only once its session is proven ended", () => {
	expect(idleReason(facts({ ...all, abandoned: true }))).toBe("abandoned");
	expect(idleReason(facts({ abandoned: true }))).toBe("actionable");
	expect(IDLE_REASONS).toContain("abandoned");
});

// Each reason alone, then with every later one also true.
test.each([
	["held", facts({ held: true }), facts({ ...all, items: [DECISION, OUTSIDE, OUTAGE] })],
	["queued", facts({ queued: true }), facts({ ...all, held: false, items: [DECISION, OUTSIDE, OUTAGE] })],
	[
		"maintainer",
		facts({ items: [DECISION] }),
		facts({ locked: true, checking: true, items: [OUTAGE, OUTSIDE, DECISION] }),
	],
	["outside", facts({ items: [OUTSIDE] }), facts({ locked: true, checking: true, items: [OUTAGE, OUTSIDE] })],
	["locked", facts({ locked: true }), facts({ locked: true, checking: true, items: [OUTAGE] })],
	["outage", facts({ items: [OUTAGE] }), facts({ checking: true, items: [OUTAGE] })],
	["checks", facts({ checking: true }), facts({ checking: true })],
	["actionable", facts(), facts()],
] as const)("%s applies alone and before every later reason", (reason, alone, matched) => {
	expect(idleReason(alone)).toBe(reason);
	expect(idleReason(matched)).toBe(reason);
	expect(IDLE_REASONS).toContain(reason);
});

test.each([
	[OUTAGE, "outage"],
	["quest review: too few level M reviewers could run: gpt-6.3-astra (logged out)", "outage"],
	["Codex: out of credits, so `quest review` cannot seat a reviewer", "outage"],
	// A reviewer without an outage, an outage without a reviewer, and a decision about one.
	["Maintainer: the reviewer left one finding to accept", "maintainer"],
	["Maintainer (action): raise the R2 quota the reviewer flagged", "maintainer"],
	["Cloudflare: the R2 outage clears", "outside"],
	["Maintainer: Wait out the reviewer outage?\n  - Wait (Recommended)\n  - Land unreviewed", "maintainer"],
] as const)("reads a wait as an outage only when it records one: %s", (item, reason) => {
	expect(idleReason(facts({ items: [item] }))).toBe(reason);
});

test("auto-merge queues a PR only while it can still land", () => {
	expect(idleReason(facts({ autoMerge: true }))).toBe("queued");
	expect(idleReason(facts({ autoMerge: true, stuck: true }))).toBe("actionable");
	expect(idleReason(facts({ queued: true, stuck: true }))).toBe("queued");
});

test("a hand-back without items waits on the maintainer", () => {
	expect(idleReason({ ...facts(), waits: handBackWaits("## Waiting\n") })).toBe("maintainer");
});
