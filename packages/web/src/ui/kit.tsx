import type { Child } from "hono/jsx";
import { NO_HISTORY } from "../coverage";

// The pieces every page is built from. Colors come only from the semantic tokens in app.css, so each piece follows
// the theme on its own. Every class is written out in full here, where Tailwind's scan finds it.

/** A status color: green is good, amber needs attention, red is bad, blue informs, violet flags a follow-up. */
export type Tone = "neutral" | "success" | "warning" | "danger" | "info" | "accent";

const SOFT: Record<Tone, string> = {
	neutral: "border-line bg-sunken text-muted",
	success: "border-success-line bg-success-soft text-success-ink",
	warning: "border-warning-line bg-warning-soft text-warning-ink",
	danger: "border-danger-line bg-danger-soft text-danger-ink",
	info: "border-info-line bg-info-soft text-info-ink",
	accent: "border-accent-line bg-accent-soft text-accent-ink",
};

/** A small rounded label in a tone, cut with an ellipsis where its line is too narrow, `title` then holding it whole. */
export function Badge(props: { tone: Tone; children: Child; title?: string }) {
	return (
		<span
			class={`inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border px-2 py-px text-xs leading-5 font-medium whitespace-nowrap ${SOFT[props.tone]}`}
			title={props.title}
		>
			<span class="truncate">{props.children}</span>
		</span>
	);
}

/** A quest's sizes, smallest first. */
export const SIZES = ["XS", "S", "M", "L", "XL"] as const;
export type Size = (typeof SIZES)[number];

const SIZE_TONES: Record<Size, Tone> = { XS: "success", S: "success", M: "info", L: "warning", XL: "danger" };

/** A size's tone, greener the smaller. */
export const sizeTone = (size: Size): Tone => SIZE_TONES[size];

/** A quest's size, greener the smaller. */
export function SizeBadge(props: { size: Size }) {
	return (
		<Badge tone={SIZE_TONES[props.size]} title="Size">
			{props.size}
		</Badge>
	);
}

/** A risk tier's tone: low green, medium amber, high red, anything else unclassified. */
export function riskTone(tier: string | null): Tone {
	return tier === "low" ? "success" : tier === "medium" ? "warning" : tier === "high" ? "danger" : "neutral";
}

/** A risk tier, or that none was recorded. */
export function RiskBadge(props: { tier: string | null }) {
	const { tier } = props;
	return (
		<Badge tone={riskTone(tier)}>
			{tier === null ? "Unclassified" : `${tier[0]?.toUpperCase()}${tier.slice(1)} risk`}
		</Badge>
	);
}

/** How a review came out: passing, with findings to read, failing, or missing where one is needed. */
export type Outcome = "passing" | "attention" | "failing" | "missing";

const OUTCOME_TONES: Record<Outcome, Tone> = {
	passing: "success",
	attention: "warning",
	failing: "danger",
	missing: "danger",
};

/** A GitHub review state as an outcome; null for one that says nothing yet, such as a pending review. */
export function reviewOutcome(state: string): Outcome | null {
	switch (state.toUpperCase()) {
		case "APPROVED":
			return "passing";
		case "COMMENTED":
			return "attention";
		case "CHANGES_REQUESTED":
			return "failing";
		default:
			return null;
	}
}

/** One review's outcome, labelled. */
export function ReviewBadge(props: { outcome: Outcome | null; children: string }) {
	return (
		<Badge tone={props.outcome === null ? "neutral" : OUTCOME_TONES[props.outcome]} title={props.children}>
			{props.children}
		</Badge>
	);
}

/** A boxed note in a tone, such as an error, a health alert, or a card's follow-ups. */
export function Callout(props: { tone: Tone; title?: Child; children?: Child; id?: string }) {
	return (
		<div id={props.id} class={`my-3 rounded-lg border px-3.5 py-3 text-sm wrap-anywhere ${SOFT[props.tone]}`}>
			{props.title && <p class="my-0 font-semibold">{props.title}</p>}
			{props.children && <div class="text-fg [&>:first-child]:mt-0 [&>:last-child]:mb-0">{props.children}</div>}
		</div>
	);
}

/** A raised panel holding one thing, such as a merge card or a prompt. */
export function Card(props: { children: Child; id?: string; tone?: Tone }) {
	// A tone marks the card's edge, so a column of them scans by color.
	const edge = props.tone === undefined ? "" : EDGES[props.tone];
	return (
		<section
			id={props.id}
			class={`my-4 rounded-xl border border-line bg-surface p-4 shadow-xs wrap-anywhere sm:p-5 ${edge} [&>:first-child]:mt-0 [&>:last-child]:mb-0`}
		>
			{props.children}
		</section>
	);
}

const EDGES: Record<Tone, string> = {
	neutral: "border-s-4 border-s-line-strong",
	success: "border-s-4 border-s-success",
	warning: "border-s-4 border-s-warning",
	danger: "border-s-4 border-s-danger",
	info: "border-s-4 border-s-info",
	accent: "border-s-4 border-s-accent",
};

/** A row of tiles that wraps to two columns on a phone. */
export function Tiles(props: { children: Child }) {
	return (
		<div class="my-4 grid grid-cols-2 gap-3 sm:grid-cols-[repeat(auto-fit,minmax(10rem,1fr))]">{props.children}</div>
	);
}

/**
 * One headline number and what it counts, opening its list; muted at zero so only what needs steering stands out.
 * `detail` is a smaller line under it, such as its trend or the longer span's number.
 */
export function Tile(props: { value: number | string; label: Child; href?: string; tone?: Tone; detail?: Child }) {
	const quiet = props.value === 0;
	const tone = quiet ? "neutral" : (props.tone ?? "neutral");
	const body = (
		<>
			<span class={`block text-2xl font-semibold tracking-tight tabular-nums ${quiet ? "text-faint" : TILE_INK[tone]}`}>
				{props.value}
			</span>
			<span class="block text-sm text-muted">{props.label}</span>
			{props.detail !== undefined && (
				<span class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted tabular-nums">
					{props.detail}
				</span>
			)}
		</>
	);
	const style = `block rounded-xl border border-line bg-surface p-3.5 shadow-xs ${quiet ? "" : EDGES[tone]}`;
	if (props.href === undefined) return <div class={style}>{body}</div>;
	return (
		<a class={`${style} no-underline transition-colors hover:border-line-strong hover:no-underline`} href={props.href}>
			{body}
		</a>
	);
}

const TILE_INK: Record<Tone, string> = {
	neutral: "text-fg",
	success: "text-success-ink",
	warning: "text-warning-ink",
	danger: "text-danger-ink",
	info: "text-info-ink",
	accent: "text-accent-ink",
};

/** Which way a number moving is good news, or that neither is, as for spend. */
export type Better = "up" | "down" | "neither";

/**
 * How a number moved against the period before, as a small pill: green when it moved the good way, red the bad way,
 * grey when neither is better or nothing moved, or when the period before has no history (null) to compare; nothing at
 * all when both are zero, which says nothing.
 */
export function Delta(props: { now: number; before: number | null; better: Better }) {
	const { now, before } = props;
	if (before === null)
		return (
			<Badge tone="neutral" title="Kixel Quest did not read the whole period before">
				{NO_HISTORY}
			</Badge>
		);
	if (now === 0 && before === 0) return null;
	const moved = now === before ? 0 : now > before ? 1 : -1;
	const percent = before === 0 ? 0 : Math.round(((now - before) / before) * 100);
	const text =
		moved === 0
			? "same"
			: before === 0
				? "new"
				: percent === 0
					? `${moved > 0 ? "+" : "−"}<1%`
					: `${moved > 0 ? "+" : ""}${percent}%`;
	const good = props.better === "neither" || moved === 0 ? null : moved > 0 === (props.better === "up");
	return (
		<Badge tone={good === null ? "neutral" : good ? "success" : "danger"} title="Against the period before">
			{moved !== 0 && <span aria-hidden="true">{moved > 0 ? "▲ " : "▼ "}</span>}
			{text}
		</Badge>
	);
}

/** The longest {@link headline}, in characters. */
export const HEADLINE_LIMIT = 160;

/**
 * An error message's gist, for one line: GitHub's own words from a response body it quotes, without the request id it
 * asks to be quoted, cut at its first line. The whole message stays behind {@link Failure}'s disclosure.
 */
export function headline(error: string): string {
	let text = error.trim();
	const http = /^GitHub (\S+) (\S+): (\d{3}) ([\s\S]*)$/.exec(text);
	if (http) {
		const [, method, path, status, body = ""] = http;
		const words = said(body);
		text = `GitHub ${status} on ${method} ${path.split("?")[0]}${words ? `: ${words}` : ""}`;
	}
	text = (text.split("\n")[0] ?? "")
		.replace(/\s*Please include `[^`]*` when reporting this issue\.?/gi, "")
		.replace(/\s*\(?\brequest id:? [\w:-]+\)?/gi, "")
		.trim();
	const chars = [...text];
	return chars.length <= HEADLINE_LIMIT ? text : `${chars.slice(0, HEADLINE_LIMIT - 1).join("")}…`;
}

/** What a GitHub response body says: the message or messages of its JSON, else the body itself. */
function said(body: string): string {
	try {
		const parsed = JSON.parse(body) as { message?: unknown; errors?: { message?: unknown }[] };
		const messages = [parsed.message, ...(Array.isArray(parsed.errors) ? parsed.errors.map((e) => e?.message) : [])];
		const found = messages.filter((m): m is string => typeof m === "string" && m !== "");
		if (found.length > 0) return found.join("; ");
	} catch {
		// Not JSON, such as an HTML error page's text: shown as it came.
	}
	return body.trim();
}

/** An error as one readable line, with the message as it came one tap away when the line leaves anything out. */
export function Failure(props: { error: string }) {
	const line = headline(props.error);
	return (
		<div class="min-w-0">
			<p class="my-0">{line}</p>
			{line !== props.error.trim() && (
				<details class="mt-1 text-xs">
					<summary class="text-muted">Full error</summary>
					<pre class="my-1 max-h-48 overflow-auto text-[0.75rem] whitespace-pre-wrap break-all">{props.error}</pre>
				</details>
			)}
		</div>
	);
}

/** One tab or pill: where it goes, what it says, an optional count, and whether it is the page shown. */
export interface Choice {
	href: string;
	label: Child;
	count?: number;
	current: boolean;
}

/** Tabs across a page's views, scrolling sideways on a phone rather than wrapping. */
export function Tabs(props: { label: string; tabs: Choice[] }) {
	return (
		<nav
			aria-label={props.label}
			class="my-4 -mx-4 overflow-x-auto overflow-y-hidden border-b border-line px-4 sm:mx-0 sm:px-0"
		>
			<ul class="my-0 flex list-none gap-1 ps-0">
				{props.tabs.map((tab) => (
					<li class="my-0">
						<a
							href={tab.href}
							aria-current={tab.current ? "page" : undefined}
							class={`-mb-px flex items-center gap-2 border-b-2 px-3 py-2 text-sm font-medium whitespace-nowrap no-underline hover:no-underline ${tab.current ? "border-brand text-fg" : "border-transparent text-muted hover:text-fg"}`}
						>
							{tab.label}
							{tab.count !== undefined && <Count n={tab.count} />}
						</a>
					</li>
				))}
			</ul>
		</nav>
	);
}

/** A count beside a label, such as a tab's or the inbox link's. */
export function Count(props: { n: number | null }) {
	// Null when the count could not be read, which shows as such rather than as a number.
	if (props.n === null)
		return (
			<span
				class="rounded-full bg-danger-soft px-1.5 text-xs leading-5 font-semibold text-danger-ink"
				title="Could not be counted"
			>
				?
			</span>
		);
	return (
		<span
			class={`rounded-full px-1.5 text-xs leading-5 font-semibold tabular-nums ${props.n === 0 ? "bg-sunken text-faint" : "bg-brand text-brand-ink"}`}
		>
			{props.n}
		</span>
	);
}

/** Filter pills, such as a span or a repository, the current one filled. */
export function Pills(props: { label: string; pills: Choice[] }) {
	return (
		<nav aria-label={props.label} class="my-3 flex flex-wrap gap-1.5">
			{props.pills.map((pill) => (
				<a
					href={pill.href}
					aria-current={pill.current ? "true" : undefined}
					class={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm no-underline hover:no-underline ${pill.current ? "border-fg bg-fg text-canvas" : "border-line-strong bg-surface text-fg hover:bg-sunken"}`}
				>
					{pill.label}
					{pill.count !== undefined && <span class="tabular-nums opacity-70">{pill.count}</span>}
				</a>
			))}
		</nav>
	);
}

/** A table that scrolls sideways inside its own box, so a wide one never widens the page. */
export function Table(props: { children: Child }) {
	return (
		<div class="my-3 -mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
			<table>{props.children}</table>
		</div>
	);
}

/** A button's weight: the one action a card leads with, an ordinary one, one that can't be undone, or a quiet one. */
export type Variant = "primary" | "secondary" | "danger" | "ghost";

/** The classes for a `<button>` of a variant; a bare `<button>` is already secondary. */
export const BUTTON: Record<Variant, string> = {
	primary: "border-transparent bg-fg text-canvas hover:bg-fg/85",
	secondary: "",
	danger: "border-danger-line bg-surface text-danger-ink hover:bg-danger-soft",
	ghost: "border-transparent bg-transparent shadow-none hover:bg-sunken",
};

/** A part of the page that live updates replace when its markup changes; its id must be unique on the page. */
export function Live(props: { id: string; children: Child }) {
	return <div data-live-region={props.id}>{props.children}</div>;
}

/** One part of a bar: how much it is, its tone, and what it is, which hovering it says. */
export interface Segment {
	value: number;
	tone: Tone;
	label: string;
}

const FILL: Record<Tone, string> = {
	neutral: "fill-line-strong",
	success: "fill-success",
	warning: "fill-warning",
	danger: "fill-danger",
	info: "fill-info",
	accent: "fill-accent",
};

/**
 * A thin bar of segments scaled to `max`, their sum unless given, so the largest of a column stands out without
 * reading its numbers, or a whole's parts show at a glance. SVG, which the page's style policy draws without inline
 * styles.
 */
export function Bar(props: { segments: Segment[]; max?: number; label: string }) {
	const values = props.segments.map((s) => (Number.isFinite(s.value) && s.value > 0 ? s.value : 0));
	const sum = values.reduce((a, b) => a + b, 0);
	const max = Math.max(props.max ?? sum, sum);
	let x = 0;
	return (
		<svg
			viewBox="0 0 1000 8"
			preserveAspectRatio="none"
			class="block h-2 w-full min-w-12 overflow-hidden rounded-full"
			role="img"
			aria-label={props.label}
		>
			<rect width="1000" height="8" class="fill-sunken" />
			{props.segments.map((s, i) => {
				const width = max === 0 ? 0 : ((values[i] ?? 0) / max) * 1000;
				const rect = (
					<rect x={x.toFixed(1)} width={width.toFixed(1)} height="8" class={FILL[s.tone]}>
						<title>{s.label}</title>
					</rect>
				);
				x += width;
				return rect;
			})}
		</svg>
	);
}

/**
 * Links to a list's previous and next pages and where this one sits, as `?page=` counted from 1 on `path` with `query`;
 * nothing when the list fits one page.
 */
export function Pager(props: { path: string; query: Record<string, string>; page: number; pages: number }) {
	if (props.pages <= 1) return null;
	const to = (page: number) => {
		const query = new URLSearchParams(props.query);
		if (page > 0) query.set("page", String(page + 1));
		const search = query.toString();
		return search === "" ? props.path : `${props.path}?${search}`;
	};
	const link = "inline-flex min-h-9 items-center rounded-md border border-line-strong bg-surface px-3 no-underline";
	return (
		<nav aria-label="Pages" class="my-4 flex items-center justify-between gap-2 text-sm">
			{props.page > 0 ? (
				<a href={to(props.page - 1)} rel="prev" class={link}>
					← Previous
				</a>
			) : (
				<span />
			)}
			<span class="text-muted tabular-nums">
				Page {props.page + 1} of {props.pages}
			</span>
			{props.page + 1 < props.pages ? (
				<a href={to(props.page + 1)} rel="next" class={link}>
					Next →
				</a>
			) : (
				<span />
			)}
		</nav>
	);
}

/** A dropdown of choices, for a filter with too many for pills, its button naming the current one. */
export function Menu(props: { label: string; current: Child; choices: Choice[] }) {
	return (
		<details data-menu class="group relative my-3 inline-block max-w-full">
			<summary class="flex min-h-9 max-w-full list-none items-center gap-2 rounded-full border border-line-strong bg-surface px-3 text-sm hover:bg-sunken [&::-webkit-details-marker]:hidden">
				<span class="shrink-0 text-muted">{props.label}:</span>
				<span class="min-w-0 truncate font-medium">{props.current}</span>
				<svg
					viewBox="0 0 16 16"
					class="size-3.5 shrink-0 text-muted transition-transform group-open:rotate-180"
					aria-hidden="true"
				>
					<path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
				</svg>
			</summary>
			{/* On a phone the choices open in place below the button, so they stay on screen without the script; wider, they
			hang from it, and src/client/app.ts slides them back inside the page from a button near its edge. */}
			<ul class="z-30 my-0 mt-2 max-h-80 w-72 max-w-full list-none overflow-y-auto rounded-xl border border-line bg-surface p-2 ps-2 shadow-xl sm:absolute sm:start-0 sm:max-w-[calc(100vw-2rem)]">
				{props.choices.map((choice) => (
					<li class="my-0">
						<a
							href={choice.href}
							aria-current={choice.current ? "true" : undefined}
							class={`flex items-center justify-between gap-2 rounded-md px-2.5 py-2 text-sm text-fg no-underline hover:bg-sunken hover:no-underline ${choice.current ? "font-semibold" : ""}`}
						>
							<span class="min-w-0 wrap-anywhere">{choice.label}</span>
							{choice.count !== undefined && (
								<span class="text-muted tabular-nums">{choice.count.toLocaleString("en-US")}</span>
							)}
						</a>
					</li>
				))}
			</ul>
		</details>
	);
}
