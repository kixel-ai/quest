// Which element of a live region's new markup is the one the reader had focused in the old: the same action on the same
// item, never merely the element at the same place, which after a row leaves is another item's button.

/** What an element says of itself, as a DOM element does. */
export interface Control {
	tagName: string;
	getAttribute(name: string): string | null;
	/** The form a button or field submits, by nesting or by its `form` attribute; absent for anything else. */
	readonly form?: Form | null;
}

/** What a form says of itself, as a DOM form does. */
export interface Form {
	getAttribute(name: string): string | null;
	querySelectorAll(selector: string): ArrayLike<{ getAttribute(name: string): string | null }>;
}

/**
 * What an element does, and to what: where it goes or what it submits, with the hidden fields that name the item, such
 * as a card's head or a merge's id, and the key that presses it.
 */
export function identity(control: Control): string {
	const form = control.form ?? null;
	const hidden = form
		? Array.from(form.querySelectorAll("input[type=hidden]"), (i) => [i.getAttribute("name"), i.getAttribute("value")])
		: [];
	return JSON.stringify([
		control.tagName,
		control.getAttribute("form"),
		form?.getAttribute("action") ?? null,
		control.getAttribute("name"),
		control.getAttribute("value"),
		control.getAttribute("formaction"),
		control.getAttribute("href"),
		// The deck bar repeats its card's Merge and Skip, submitting the same forms; only the bar's take keys.
		control.getAttribute("data-key"),
		hidden,
	]);
}

/**
 * The element of `after` whose identity is `active`, when exactly one has it and exactly one of the identities in
 * `before` was it; else null, and focus is let go rather than handed to something else. `active` and `before` are taken
 * while the old markup is still in the page, since a detached button's `form` attribute no longer finds its form.
 */
export function counterpart<T extends Control>(active: string, before: string[], after: T[]): T | null {
	if (before.filter((key) => key === active).length !== 1) return null;
	const found = after.filter((control) => identity(control) === active);
	return found.length === 1 ? (found[0] ?? null) : null;
}
