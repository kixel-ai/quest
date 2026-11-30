import { expect, test } from "vitest";
import type { Card } from "../../src/cards";
import type { Prompt } from "../../src/inbox";
import * as triage from "../../src/triage";
import { RUNS_FAILED } from "../../src/visible";

/** A prompt with only what triage reads set. */
function prompt(id: number, over: Partial<Prompt> = {}): Prompt {
	return {
		id,
		repositoryId: 1,
		repository: "moq-dev/example",
		kind: "decision",
		fork: false,
		size: null,
		risk: null,
		...over,
	} as Prompt;
}

/** A card with only what triage reads set. */
function card(number: number, tier: string | null, over: Partial<Card> = {}): Card {
	return {
		repositoryId: 1,
		repository: "moq-dev/example",
		number,
		risk: tier === null ? null : { tier, reason: "", state: "current" },
		size: null,
		...over,
	} as Card;
}

const keys = (items: triage.Item[]) => items.map(triage.key);

test("every waiting item is in exactly one tab, and cards lead with the lowest risk", () => {
	const by = triage.partition(
		[card(1, "high"), card(2, null), card(3, "low"), card(4, "medium"), card(5, "low")],
		[
			prompt(1),
			prompt(2, { kind: "prose" }),
			prompt(3, { kind: "action" }),
			prompt(4, { fork: true, kind: "action" }),
			prompt(5, { fork: true }),
		],
	);
	expect(keys(by.merge)).toEqual(["pull-1-3", "pull-1-5", "pull-1-4", "pull-1-1", "pull-1-2"]);
	expect(keys(by.decisions)).toEqual(["prompt-1-1", "prompt-1-2"]);
	// A fork's draft is a fork's whatever it asks, so its action never reaches the maintainer's own actions.
	expect(keys(by.actions)).toEqual(["prompt-1-3"]);
	expect(keys(by.forks)).toEqual(["prompt-1-4", "prompt-1-5"]);
});

test("a page opens on the queue holding the item it names, else the first with anything", () => {
	const by = triage.partition([], [prompt(1), prompt(2, { kind: "action" })]);
	expect(triage.opening(by, null)).toBe("decisions");
	expect(triage.opening(by, "prompt-1-2")).toBe("actions");
	expect(triage.opening(by, "prompt-1-9")).toBe("decisions");
	expect(triage.opening(triage.partition([], []), null)).toBe("merge");
});

test("filters pick by repository, risk tier, and size, together", () => {
	const items: triage.Item[] = [
		{ type: "card", card: card(1, "low", { size: "S" }) },
		{ type: "card", card: card(2, "high", { size: "S", repository: "moq-dev/other" }) },
		{ type: "prompt", prompt: prompt(1, { risk: "low", size: "L" }) },
		{ type: "prompt", prompt: prompt(2) },
	];
	const pick = (query: Partial<triage.Query>) =>
		keys(items.filter((i) => triage.matches(i, { repo: null, risk: null, size: null, ...query })));
	expect(pick({})).toHaveLength(4);
	expect(pick({ risk: "low" })).toEqual(["pull-1-1", "prompt-1-1"]);
	expect(pick({ size: "S" })).toEqual(["pull-1-1", "pull-1-2"]);
	expect(pick({ repo: "moq-dev/other" })).toEqual(["pull-1-2"]);
	expect(pick({ risk: "low", size: "L" })).toEqual(["prompt-1-1"]);
	// An item with no tier or size recorded passes no filter on it.
	expect(pick({ risk: "medium" })).toEqual([]);
});

test("a page past the end shows the last, and an empty list one empty page", () => {
	const rows = Array.from({ length: 301 }, (_, i) => i);
	expect(triage.paginate(rows, 0)).toMatchObject({ page: 0, pages: 13, offset: 0 });
	expect(triage.paginate(rows, 0).rows).toHaveLength(triage.PER_PAGE);
	expect(triage.paginate(rows, 12).rows).toEqual([300]);
	expect(triage.paginate(rows, 99)).toMatchObject({ page: 12, offset: 300, rows: [300] });
	expect(triage.paginate([], 3)).toEqual({ rows: [], page: 0, pages: 1, offset: 0 });
});

test("a deck stays on its item while it is there, and moves to the one after it once it has left", () => {
	const items: triage.Item[] = [1, 2, 3, 4].map((id) => ({ type: "prompt", prompt: prompt(id) }));
	const at = (item: string | null, next: string | null, at: number) => triage.focus(items, { item, next, at });
	expect(at(null, null, 0)).toBe(0);
	// Something arrived ahead of it: the deck follows the item, not the position.
	expect(at("prompt-1-2", null, 0)).toBe(1);
	// Answered, it is gone: the deck shows the one it showed after it, wherever that now is.
	expect(at("prompt-1-9", "prompt-1-3", 3)).toBe(2);
	// That one gone too, what took its place.
	expect(at("prompt-1-9", "prompt-1-8", 1)).toBe(1);
	// The last answered, the deck ends on what is now last.
	expect(at("prompt-1-9", null, 7)).toBe(3);
	expect(triage.focus([], { item: "prompt-1-1", next: null, at: 0 })).toBeNull();
	// Each place names the item after it, which a link carries so an action returns there.
	expect(triage.place(items, 1)).toEqual({ item: "prompt-1-2", next: "prompt-1-3", at: 1 });
	expect(triage.place(items, 3)).toEqual({ item: "prompt-1-4", next: null, at: 3 });
});

test("a query naming an unknown tab, filter, or position is refused", () => {
	expect(triage.parse({})).toEqual({
		tab: null,
		view: "focus",
		repo: null,
		risk: null,
		size: null,
		past: null,
		page: 0,
		item: null,
		next: null,
		at: 0,
		take: false,
	});
	expect(triage.parse({ tab: "forks", view: "list", risk: "high", size: "XL", page: "3", at: "2" })).toMatchObject({
		tab: "forks",
		view: "list",
		risk: "high",
		size: "XL",
		page: 2,
		at: 1,
	});
	expect(triage.parse({ tab: "spam" })).toBe("Not a tab: spam");
	expect(triage.parse({ risk: "low " })).toBe("Not a risk tier: low ");
	expect(triage.parse({ size: "xs" })).toBe("Not a size: xs");
	expect(triage.parse({ page: "0" })).toBe("Not a page: 0");
	expect(triage.parse({ at: "-1" })).toBe("Not a position: -1");
	expect(triage.parse({ page: "9999999" })).toBe("Not a page: 9999999");
	expect(triage.parse({ take: "yes" })).toBe("Not a preview: yes");
});

test("repository problems show failed reads and quest-tree errors", () => {
	const grouped = triage.group([
		{ repository: "moq-dev/moq", error: `${RUNS_FAILED}GitHub GET /x: 502 down`, findings: "a.md: broken" },
	]);
	expect(grouped.total).toBe(2);
	expect(grouped.failing).toBe(true);
	expect(grouped.repositories[0]?.lines.map((line) => line.text)).toEqual([
		"Its Actions runs could not be read, so its CI metrics may be behind",
		"Its quest tree fails quest check, so its prompts come last and out of order",
	]);
});

test("an action returns to the inbox page it was taken from, and never off it", () => {
	const origin = "https://kixel.quest";
	expect(triage.back(`${origin}/inbox?tab=decisions&item=prompt-1-2&at=3`, origin)).toBe(
		"/inbox?tab=decisions&item=prompt-1-2&at=3",
	);
	// A bulk preview returns to its tab, not to a preview of what is left.
	expect(triage.back(`${origin}/inbox?tab=decisions&take=1`, origin)).toBe("/inbox?tab=decisions");
	expect(triage.back(undefined, origin)).toBe("/inbox");
	expect(triage.back("https://evil.test/inbox?tab=forks", origin)).toBe("/inbox");
	expect(triage.back(`${origin}/queue`, origin)).toBe("/inbox");
	expect(triage.back("not a url", origin)).toBe("/inbox");
});
