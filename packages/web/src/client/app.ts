// The one script every page loads, as progressive enhancement: each page works without it, less safely.
//
// `<form data-confirm="...">` asks in the page's dialog before it submits, for a tap that can't be undone; a submit
// button's own `data-confirm` asks only for that button.
//
// A `<body data-live>` page listens on /live, whose messages say only that something its person can see changed. It
// then reads itself again and swaps each `[data-live-region]` whose markup changed, keeping the reader's scroll place.
// A region the person is typing in, or whose form holds unsent input, is never swapped under them: a pill offers its
// update instead. The page reloads whole when the read says it changed hands (signed out, or another person), and
// offers to when its regions no longer match, since that is a different page.

import { counterpart, identity } from "./focus";

const dialog = document.querySelector<HTMLDialogElement>("dialog#confirm");
const pill = document.querySelector<HTMLButtonElement>("button#live-pill");

// Forms the dialog confirmed, which submit once without asking again.
const confirmed = new WeakSet<HTMLFormElement>();
// The form the open dialog asks about, and the button that submitted it.
let asking: { form: HTMLFormElement; submitter: HTMLElement | null } | null = null;

document.addEventListener(
	"submit",
	(event) => {
		const form = event.target;
		if (!(form instanceof HTMLFormElement)) return;
		// The dialog's own buttons answer it. Read from the submit itself, not the dialog's close event, which a
		// browser can hold back while the page isn't rendering.
		if (dialog?.contains(form)) {
			const asked = asking;
			asking = null;
			if (event.submitter?.getAttribute("value") !== "confirm" || !asked?.form.isConnected) return;
			confirmed.add(asked.form);
			asked.form.requestSubmit(asked.submitter?.isConnected ? asked.submitter : null);
			return;
		}
		const submitter = event.submitter instanceof HTMLElement ? event.submitter : null;
		const ask = submitter?.dataset.confirm ?? form.dataset.confirm;
		if (ask === undefined) return;
		if (confirmed.has(form)) {
			confirmed.delete(form);
			return;
		}
		event.preventDefault();
		if (!dialog) throw new Error("data-confirm needs the page's dialog#confirm");
		const message = dialog.querySelector("[data-confirm-message]");
		const yes = dialog.querySelector<HTMLButtonElement>("button[value=confirm]");
		if (!message || !yes) throw new Error("dialog#confirm lacks its message or confirm button");
		asking = { form, submitter };
		message.textContent = ask;
		yes.textContent =
			submitter?.dataset.confirmLabel ?? form.dataset.confirmLabel ?? (submitter && words(submitter)) ?? "Confirm";
		dialog.showModal();
	},
	// Before any other handler, so nothing sees an unconfirmed submit.
	true,
);

/** A button's own words, without the key a deck's `<kbd>` hints at, as its confirmation's button repeats them. */
function words(button: HTMLElement): string {
	const copy = button.cloneNode(true) as HTMLElement;
	for (const hint of copy.querySelectorAll("kbd")) hint.remove();
	return copy.textContent?.trim() ?? "";
}

// A `<details data-menu>` closes like a menu: on a tap outside it, or Escape.
function closeMenus(except: EventTarget | null) {
	for (const menu of document.querySelectorAll<HTMLDetailsElement>("details[data-menu][open]"))
		if (!(except instanceof Node && menu.contains(except))) menu.open = false;
}
document.addEventListener("click", (event) => closeMenus(event.target));
// An open menu's choices, hung from its button, slide back inside the page when the button sits near its edge: placed
// afresh on opening and whenever the page's width changes, since a stale shift could push them off the other side.
function placeMenu(menu: HTMLDetailsElement) {
	const panel = menu.querySelector<HTMLElement>(":scope > :not(summary)");
	if (!panel) return;
	panel.style.translate = "";
	const margin = 16;
	const box = panel.getBoundingClientRect();
	const over = Math.min(box.right - (document.documentElement.clientWidth - margin), box.left - margin);
	if (over > 0) panel.style.translate = `${-over}px`;
}
document.addEventListener(
	"toggle",
	(event) => {
		const menu = event.target;
		if (menu instanceof HTMLDetailsElement && menu.dataset.menu !== undefined && menu.open) placeMenu(menu);
	},
	// Toggle does not bubble.
	true,
);
addEventListener("resize", () => {
	for (const menu of document.querySelectorAll<HTMLDetailsElement>("details[data-menu][open]")) placeMenu(menu);
});
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") closeMenus(null);
});

// A tab strip too wide for a phone scrolls sideways, so each in `root` brings its tab in view: the one keyboard focus is
// on, else the one of this page. As the page loads, and as a live update replaces a strip, which resets its scroll.
function revealTabs(root: ParentNode) {
	for (const strip of root.querySelectorAll("nav")) {
		if (strip.scrollWidth <= strip.clientWidth) continue;
		const active = document.activeElement;
		const tab =
			active instanceof HTMLElement && strip.contains(active)
				? active
				: strip.querySelector<HTMLElement>("a[aria-current=page]");
		if (!tab) continue;
		const [box, edge] = [tab.getBoundingClientRect(), strip.getBoundingClientRect()];
		if (box.left < edge.left || box.right > edge.right)
			strip.scrollLeft += box.left - edge.left - (edge.width - box.width) / 2;
	}
}
revealTabs(document);

// The inbox's deck answers single keys: each element with `data-key` lists the keys it takes, space-separated; a key
// opens or closes a <details>, and clicks anything else. Never while typing, with a modifier held, or while the
// confirmation dialog asks, and looked up on each press, since live updates replace the deck's parts. Never for a held
// key's repeats either, which would land on the next item's page once an action redirects there and merge or answer it.
const KEYS = /^[1-9jkmse]$/;
document.addEventListener("keydown", (event) => {
	if (event.repeat || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.isComposing)
		return;
	if (!KEYS.test(event.key) || dialog?.open) return;
	const target = event.target;
	if (target instanceof Element && target.closest("input, textarea, select, [contenteditable]")) return;
	const found = document.querySelector(`[data-deck] [data-key~="${event.key}"]`);
	if (!(found instanceof HTMLElement)) return;
	event.preventDefault();
	if (found instanceof HTMLDetailsElement) found.open = !found.open;
	else found.click();
});

// The deck's `data-here` names the page as it stands now, the item after the shown one included. Kept in the address
// bar, it is what an action's `Referer` returns to, so acting moves on to the item the deck showed next, even after a
// live update reordered it.
function track() {
	const here = document.querySelector("[data-deck] [data-here]")?.getAttribute("data-here");
	if (here && here !== location.pathname + location.search) history.replaceState(history.state, "", here);
}
track();

if (document.body.dataset.live !== undefined) listen();

function listen() {
	// The fewest milliseconds between reads, so a burst of webhooks costs one read rather than one each.
	const GAP = 2000;
	const RETRY = 5000;
	/** The header `fanout.ts` names a page's kept parts in, as `KEPT_HEADER` there. */
	const KEPT = "Quest-Kept";
	/** How long a page past its person's limit waits before asking again, by when another of theirs may have closed. */
	const FULL_RETRY = 60_000;
	/** The close code `live.ts` sends a page past its person's limit, as `FULL` there. */
	const FULL = 4008;

	const regionsOf = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>("[data-live-region]")];
	const key = (region: HTMLElement) => region.dataset.liveRegion ?? "";
	const keys = (root: ParentNode) => regionsOf(root).map(key).join("\n");

	// Each region's markup as last applied, to tell a changed region from one the reader changed, such as by opening
	// its <details>.
	const shown = new Map(regionsOf(document).map((region) => [key(region), region.outerHTML]));
	// Updates held back from a busy region, by region.
	const pending = new Map<string, HTMLElement>();
	// Regions with input the person typed and hasn't sent.
	const dirty = new WeakSet<HTMLElement>();
	let reshaped = false;
	let reading = false;
	let again = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let last = 0;

	document.addEventListener("input", (event) => {
		const region = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-live-region]") : null;
		if (region) dirty.add(region);
	});
	// Leaving a field may free the regions held back for it.
	document.addEventListener("focusout", () => setTimeout(() => flush(false)));
	document.addEventListener("visibilitychange", () => {
		if (!document.hidden && again) schedule();
	});
	pill?.addEventListener("click", () => {
		if (reshaped) location.reload();
		else flush(true);
	});

	function busy(region: HTMLElement): boolean {
		// A confirmation names a form the swap would detach.
		if (dialog?.open) return true;
		if (dirty.has(region)) return true;
		const active = document.activeElement;
		return !!active && region.contains(active) && active.matches("input, textarea, select, [contenteditable]");
	}

	function apply(region: HTMLElement, next: HTMLElement) {
		// The reader's place is the content below a region that ends above the viewport, which its change would move.
		const above = region.getBoundingClientRect().bottom <= 0;
		const before = region.offsetHeight;
		// Keep what the reader opened, matched by position, as long as the region still has as many.
		const opened = [...region.querySelectorAll("details")].map((d) => d.open);
		const theirs = [...next.querySelectorAll("details")];
		if (theirs.length === opened.length) for (const [i, d] of theirs.entries()) d.open = opened[i] ?? d.open;
		// Keep the reader's focus, such as on a button they tabbed to, on the element of the new markup that does the same
		// thing to the same item, so Enter still presses what they chose and never another item's button.
		// Read before the swap, while the old buttons' `form` attributes still find their forms.
		const active = document.activeElement;
		const held =
			active instanceof HTMLElement && region.contains(active)
				? {
						tag: active.tagName,
						key: identity(active),
						peers: [...region.querySelectorAll<HTMLElement>(active.tagName)].map(identity),
					}
				: null;
		region.replaceWith(next);
		if (held)
			counterpart(held.key, held.peers, [...next.querySelectorAll<HTMLElement>(held.tag)])?.focus({
				preventScroll: true,
			});
		revealTabs(next);
		track();
		if (above) window.scrollBy(0, next.offsetHeight - before);
	}

	function flush(force: boolean) {
		for (const [id, next] of pending) {
			const region = regionsOf(document).find((r) => key(r) === id);
			if (!region) continue;
			if (!force && busy(region)) continue;
			apply(region, next);
			pending.delete(id);
		}
		if (pill) pill.hidden = pending.size === 0 && !reshaped;
	}

	function schedule() {
		again = true;
		if (document.hidden || timer !== null || reading) return;
		timer = setTimeout(read, Math.max(0, last + GAP - Date.now()));
	}

	async function read() {
		timer = null;
		reading = true;
		again = false;
		last = Date.now();
		try {
			// A failed request, a body cut off mid-read, or a server error tries again; any other answer but the page reloads.
			let page: { status: number; text: string | null } | null;
			try {
				const res = await fetch(location.href, { redirect: "manual", headers: { Accept: "text/html" } });
				page = { status: res.status, text: res.status === 200 ? await res.text() : null };
				// A slow repository gave the part it last gave, and keeps its own once read, so the page reads again.
				if (res.headers.has(KEPT)) setTimeout(schedule, RETRY);
			} catch {
				page = null;
			}
			if (page === null || page.status >= 500) {
				setTimeout(schedule, RETRY);
				return;
			}
			const doc = page.text === null ? null : new DOMParser().parseFromString(page.text, "text/html");
			if (!doc || doc.body.dataset.person !== document.body.dataset.person) {
				location.reload();
				return;
			}
			if (keys(doc) !== keys(document)) reshaped = true;
			for (const next of regionsOf(doc)) {
				const id = key(next);
				const html = next.outerHTML;
				if (shown.get(id) === html) continue;
				shown.set(id, html);
				pending.set(id, next);
			}
			flush(false);
		} finally {
			reading = false;
			if (again) schedule();
		}
	}

	function connect() {
		const socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/live`);
		// Whatever changed between the page's read and the socket opening, or while it was down, is read now.
		socket.onopen = schedule;
		socket.onmessage = schedule;
		// A person with too many pages open is asked again only now and then; anything else is an outage to retry soon.
		socket.onclose = (event) => {
			setTimeout(connect, event.code === FULL ? FULL_RETRY : RETRY);
		};
	}
	connect();
}
