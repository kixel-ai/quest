import { expect, test } from "vitest";
import { type Control, counterpart, type Form, identity } from "../../src/client/focus";

/** What `apply` focuses after a swap, given the old markup's focused element and its peers. */
function pick<T extends Control>(active: Control, before: Control[], after: T[]): T | null {
	return counterpart(identity(active), before.map(identity), after);
}

/** A form as the DOM shows one: its attributes and its hidden fields. */
function form(action: string, hidden: Record<string, string>): Form {
	const inputs = Object.entries(hidden).map(([name, value]) => ({
		getAttribute: (key: string) => ({ name, value, type: "hidden" })[key] ?? null,
	}));
	return {
		getAttribute: (key) => (key === "action" ? action : null),
		querySelectorAll: () => inputs,
	};
}

/** An element as the DOM shows one, with the form it submits, if any. */
function control(tagName: string, attributes: Record<string, string>, owner: Form | null = null): Control {
	return { tagName, getAttribute: (key) => attributes[key] ?? null, form: owner };
}

/** The Merging list's Cancel button for one queued merge, as `MergingItem` renders it. */
function cancel(number: number, id: number): Control {
	return control("BUTTON", { type: "submit" }, form(`/inbox/pulls/1/${number}/cancel`, { id: String(id) }));
}

test("a Cancel keeps focus when another row leaves, and never moves to the next row's", () => {
	const before = [cancel(7, 1), cancel(8, 2), cancel(9, 3)];
	// The focused row's merge left: the button now at its place is #8's, which must not take focus.
	expect(pick(before[0] as Control, before, [cancel(8, 2), cancel(9, 3)])).toBeNull();
	// Another row left: the focused #8 moved up a place and keeps focus.
	const after = [cancel(8, 2), cancel(9, 3)];
	expect(pick(before[1] as Control, before, after)).toBe(after[0]);
});

test("a deck's bar button and its card's option button are told apart", () => {
	// The bar's recommendation submits the card's form from outside it, by its `form` attribute.
	const answer = form("/inbox/4", { kind: "decision" });
	const card = control("BUTTON", { type: "submit", name: "choice", value: "Yes" }, answer);
	const bar = control("BUTTON", { type: "submit", name: "choice", value: "Yes", form: "answer-1-4" }, answer);
	expect(identity(card)).not.toBe(identity(bar));
	expect(pick(bar, [card, bar], [card, bar])).toBe(bar);
});

test("the same answer to a different prompt, or a different answer, is another action", () => {
	const answer = (id: number, choice: string) =>
		control("BUTTON", { name: "choice", value: choice }, form(`/inbox/${id}`, { kind: "decision" }));
	const yes = answer(4, "Yes");
	const no = answer(4, "No");
	expect(pick(yes, [yes, no], [answer(5, "Yes"), answer(5, "No")])).toBeNull();
	expect(pick(yes, [yes, no], [no, yes])).toBe(yes);
});

test("a Merge lets focus go once its card shows a new head", () => {
	const merge = (head: string) =>
		control(
			"BUTTON",
			{ type: "submit", form: "merge-1-7" },
			form("/inbox/pulls/1/7/merge", { head, base: "b", shown: "s" }),
		);
	const pressed = merge("aaa");
	// A push under the reader would make Enter merge a head they never saw.
	expect(pick(pressed, [pressed], [merge("bbb")])).toBeNull();
	const same = merge("aaa");
	expect(pick(pressed, [pressed], [same])).toBe(same);
});

test("the deck bar's Merge keeps focus apart from its card's, which submits the same form", () => {
	const merge = (keys: Record<string, string>) =>
		control(
			"BUTTON",
			{ type: "submit", form: "merge-1-7", ...keys },
			form("/inbox/pulls/1/7/merge", { head: "aaa", base: "b", shown: "s" }),
		);
	const card = merge({});
	const bar = merge({ "data-key": "m" });
	const after = [merge({}), merge({ "data-key": "m" })];
	expect(pick(bar, [card, bar], after)).toBe(after[1]);
	expect(pick(card, [card, bar], after)).toBe(after[0]);
});

test("links match by where they go, and an ambiguous match lets focus go", () => {
	const link = control("A", { href: "/inbox?tab=merge" });
	expect(pick(link, [link], [control("A", { href: "/inbox?tab=merge" })])).not.toBeNull();
	expect(pick(link, [link], [control("A", { href: "/inbox?tab=decisions" })])).toBeNull();
	// Two of the same before or after can't say which the reader meant.
	const twin = control("A", { href: "/inbox?tab=merge" });
	expect(pick(link, [link, twin], [link])).toBeNull();
	expect(pick(link, [link], [link, twin])).toBeNull();
});
