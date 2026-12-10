import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { Child } from "hono/jsx";
import type { Person } from "../auth";
import * as overview from "../overview";
import * as timing from "../timing";
import { ASSETS } from "./assets.gen";
import { BUTTON, Count, Live } from "./kit";
import { Mark } from "./mark";

/** A request to a page, with the signed-in person once a route's check has read them. */
export type Ctx = Context<{ Bindings: Env; Variables: { person: Person } }>;

/** The cookie holding a theme picked in the account menu; without one, pages follow the system's. */
export const THEME = "theme";
/** The themes a person can pick, beside following the system. */
export const THEMES = ["light", "dark"] as const;
export type Theme = (typeof THEMES)[number];

/** The theme the request's cookie picks, or null to follow the system. */
export function theme(c: Ctx): Theme | null {
	const picked = getCookie(c, THEME, "host");
	return THEMES.find((t) => t === picked) ?? null;
}

/**
 * The primary routes, each owning the paths under it; Overview owns the lists its numbers open. Who sees each: anyone,
 * signed out included, anyone signed in, or only a maintainer of some repository.
 */
const ROUTES = [
	{ href: "/", label: "Overview", owns: ["/", "/list"], for: "anyone" },
	{ href: "/inbox", label: "Inbox", owns: ["/inbox"], for: "person" },
	{ href: "/factory", label: "Factory", owns: ["/factory"], for: "anyone" },
	{ href: "/queue", label: "Queue", owns: ["/queue"], for: "maintainer" },
] as const;

/** The account menu's routes, which the menu's button shows as current. */
const ACCOUNT = [
	{ href: "/tokens", label: "Tokens", admin: false },
	{ href: "/people", label: "People", admin: true },
	{ href: "/repos", label: "Repositories", admin: true },
] as const;

const owns = (path: string, prefix: string) =>
	prefix === "/" ? path === "/" : path === prefix || path.startsWith(`${prefix}/`);

/**
 * How many things wait in the signed-in person's inbox, as every page's header counts them, timed as its `header` part;
 * a slow or failing repository counts as it last did, as `fanout.latest` keeps it, and null when one with no recent
 * count failed, so the count shows as unknown rather than failing pages that show none of its rows (/inbox itself
 * still fails). A page starts it beside its own reads.
 */
export function waiting(c: Ctx): Promise<number | null> {
	const person = c.var.person as Person | undefined;
	if (!person?.member) return Promise.resolve(0);
	return timing
		.part("header", () => overview.tally(c.env, person.githubId, Date.now()))
		.then(
			(tally) => overview.waiting(tally.total),
			(err) => {
				console.error("counting the inbox failed:", err);
				return null;
			},
		);
}

/**
 * The shell every page renders in: the header with its routes and account menu, the page's own content, and the
 * confirmation dialog and live-update pill the browser script drives. `live` keeps the page's live regions current for
 * a signed-in person, since updates come over their socket; a signed-out page shows what it read. `bare` leaves out the
 * routes and signing in, as on a deployment with no App yet. `waiting` is the inbox's count for the header, as
 * {@link waiting} reads it or the page counted it itself, or false to leave it out; a page that gives none has it read
 * once the page's own reads are done.
 */
export async function Page(props: {
	c: Ctx;
	children: Child;
	live?: boolean;
	title?: string;
	bare?: boolean;
	waiting?: number | null | false | Promise<number | null>;
	alternate?: string;
	canonical?: string;
}) {
	const { c } = props;
	const person = c.var.person as Person | undefined;
	const path = c.req.path;
	const routes =
		props.bare || (person && !person.member)
			? []
			: ROUTES.filter((r) => r.for === "anyone" || (person && (r.for === "person" || person.maintains.size > 0)));
	const route = routes.find((r) => r.owns.some((prefix) => owns(path, prefix)));
	const account = person && ACCOUNT.find((r) => owns(path, r.href));
	const title = props.title ?? route?.label ?? account?.label;
	const count = await (props.waiting === undefined ? waiting(c) : props.waiting);
	const { pathname, search } = new URL(c.req.url);
	const back = pathname + search;
	return (
		<html lang="en" data-theme={theme(c) ?? undefined}>
			<head>
				<meta charset="utf-8" />
				<meta name="viewport" content="width=device-width, initial-scale=1" />
				<title>{title ? `${title} · Kixel Quest` : "Kixel Quest"}</title>
				{props.canonical && <link rel="canonical" href={props.canonical} />}
				{props.alternate && <link rel="alternate" type="text/markdown" href={props.alternate} />}
				<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
				<link rel="stylesheet" href={ASSETS.css} />
				<script type="module" src={ASSETS.js} />
			</head>
			<body data-person={person?.githubId} data-live={props.live && person ? "" : undefined}>
				<header class="sticky top-0 z-20 border-b border-line bg-canvas/85 backdrop-blur-md">
					<div class="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 px-4 sm:h-14 sm:flex-nowrap">
						<a
							href="/"
							class="flex h-14 shrink-0 items-center gap-2.5 font-semibold text-fg no-underline hover:no-underline"
						>
							<Mark class="size-8" />
							<span class="tracking-tight">Kixel Quest</span>
						</a>
						{routes.length > 0 && (
							<nav
								aria-label="Primary"
								class="order-last -mx-4 w-[calc(100%+2rem)] overflow-x-auto border-t border-line px-4 sm:order-none sm:mx-0 sm:w-auto sm:flex-1 sm:border-t-0 sm:px-0"
							>
								<Live id="nav">
									<ul class="flex gap-1 sm:h-14">
										{routes.map((r) => (
											<li class="flex">
												<a
													href={r.href}
													aria-current={r === route ? "page" : undefined}
													class={`flex items-center gap-2 border-b-2 px-2.5 py-2.5 text-sm font-medium whitespace-nowrap no-underline hover:no-underline ${r === route ? "border-brand text-fg" : "border-transparent text-muted hover:text-fg"}`}
												>
													{r.label}
													{r.href === "/inbox" && count !== false && <Count n={count} />}
												</a>
											</li>
										))}
									</ul>
								</Live>
							</nav>
						)}
						<div class="ms-auto">
							{person ? (
								<Account c={c} person={person} current={account?.href} />
							) : props.bare ? null : (
								<a
									href={`/sign-in?back=${encodeURIComponent(back)}`}
									class={`${BUTTON.primary} inline-flex min-h-10 items-center rounded-md border px-4 text-sm font-medium whitespace-nowrap no-underline hover:no-underline`}
								>
									Sign in with GitHub
								</a>
							)}
						</div>
					</div>
				</header>
				<main class="mx-auto max-w-6xl px-4 pt-6 pb-16 wrap-break-word">{props.children}</main>
				<dialog
					id="confirm"
					aria-labelledby="confirm-message"
					class="m-auto w-[min(28rem,calc(100%-2rem))] rounded-xl border border-line bg-surface p-5 text-fg shadow-xl backdrop:bg-black/50"
				>
					<form method="dialog">
						<p id="confirm-message" data-confirm-message class="my-0 text-base" />
						<div class="mt-5 flex flex-wrap justify-end gap-2">
							<button type="submit" value="cancel" autofocus>
								Cancel
							</button>
							<button type="submit" value="confirm" class="border-transparent bg-danger text-white hover:bg-danger/90">
								Confirm
							</button>
						</div>
					</form>
				</dialog>
				<button
					id="live-pill"
					type="button"
					hidden
					class={`fixed bottom-5 left-1/2 z-30 -translate-x-1/2 rounded-full shadow-lg ${BUTTON.primary}`}
				>
					New updates · Show
				</button>
			</body>
		</html>
	);
}

const ITEM =
	"flex w-full items-center justify-start rounded-md px-2.5 py-2 text-sm text-fg no-underline hover:bg-sunken hover:no-underline";

/**
 * Who is signed in, the theme, the account's pages, and signing out, folded behind one button so no destructive tap
 * sits in the header; signing out everywhere asks first, since it also revokes every host's token.
 */
function Account(props: { c: Ctx; person: Person; current: string | undefined }) {
	const { c, person } = props;
	const picked = theme(c);
	const { pathname, search } = new URL(c.req.url);
	const back = pathname + search;
	return (
		<details data-menu class="group relative">
			<summary
				aria-label="Account"
				class={`flex h-10 list-none items-center gap-2 rounded-full border px-1.5 pe-3 text-sm font-medium hover:bg-sunken [&::-webkit-details-marker]:hidden ${props.current ? "border-brand" : "border-line"}`}
			>
				<span class="grid size-7 place-items-center rounded-full bg-sunken text-xs font-semibold uppercase">
					{person.login.slice(0, 1)}
				</span>
				<span class="max-w-32 truncate max-sm:hidden">{person.login}</span>
				<svg
					viewBox="0 0 16 16"
					class="size-3.5 text-muted transition-transform group-open:rotate-180"
					aria-hidden="true"
				>
					<path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
				</svg>
			</summary>
			<div class="absolute end-0 z-30 mt-2 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-surface p-2 shadow-xl">
				<p class="my-0 px-2.5 py-2 text-sm text-muted">
					Signed in as <strong class="text-fg">{person.login}</strong>
					{person.admin && " (admin)"}
				</p>
				<form method="post" action="/theme" class="px-2.5 py-2">
					<input type="hidden" name="back" value={back} />
					<fieldset class="m-0 flex rounded-lg border-0 bg-sunken p-0.5">
						<legend class="sr-only">Theme</legend>
						{(["system", ...THEMES] as const).map((t) => {
							const on = (picked ?? "system") === t;
							return (
								<button
									type="submit"
									name="theme"
									value={t}
									aria-pressed={on ? "true" : "false"}
									class={`min-h-8 flex-1 border-transparent capitalize shadow-none ${on ? "bg-surface text-fg shadow-xs" : "bg-transparent text-muted"}`}
								>
									{t}
								</button>
							);
						})}
					</fieldset>
				</form>
				<ul class="my-1 border-y border-line py-1">
					{ACCOUNT.filter((r) => !r.admin || person.admin).map((r) => (
						<li>
							<a href={r.href} class={ITEM} aria-current={props.current === r.href ? "page" : undefined}>
								{r.label}
							</a>
						</li>
					))}
				</ul>
				<form method="post" action="/sign-out">
					<button type="submit" class={`${ITEM} min-h-0 border-0 bg-transparent font-normal shadow-none`}>
						Sign out
					</button>
				</form>
				<form
					method="post"
					action="/sign-out/everywhere"
					data-confirm="Sign out of every browser, and revoke every token your hosts use? They stop sending session records until each runs quest login again."
					data-confirm-label="Sign out everywhere"
				>
					<button
						type="submit"
						class={`${ITEM} min-h-0 border-0 bg-transparent font-normal text-danger-ink shadow-none hover:bg-danger-soft`}
					>
						Sign out everywhere…
					</button>
				</form>
			</div>
		</details>
	);
}
