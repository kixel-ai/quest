import { AsyncLocalStorage } from "node:async_hooks";

// What spends each installation's hourly GitHub REST limit. Every request the Worker makes on an installation's token
// goes through `send`, inside a `charged` scope naming its caller, which is charged the requests that cost a unit of
// the limit. Tokens outside the Worker spend the same limit, so the most a window's responses
// reported used, less the Worker's own requests in it, is kept as one remainder rather than charged to anyone.
// Each request is first admitted by its installation's `Gate`, the one place that sees every request on that token in
// flight and the most used window responses report. Membership reads are admitted until GitHub would refuse them
// anyway, and the Worker's other callers stay above the last slice kept for them, so a busy hour never locks members
// out. A person's `/forge` read stays above the reserve kept for the Worker. Review authorization can use a slice of
// that reserve, its membership reads down to the members' slice, within a per-sender hourly budget.

/** Who in the Worker made a GitHub request. */
export type Caller =
	/** A repository's read of what webhooks marked. */
	| "webhook"
	/** A repository's slow reconcile, from the cron. */
	| "reconcile"
	/** Reading a repository's Actions runs, which its marks and its daily reconcile enqueue. */
	| "runs"
	/** A repository's other work: a person's tap, starting or dropping its index. */
	| "action"
	/** Moving a repository's decision pull requests on, wherever it runs from. */
	| "decisions"
	/** Reporting a repository's release checks. */
	| "releases"
	/** Re-reading closed PRs recorded before the index read a fact, admitted only above the reserve. */
	| "backfill"
	/** A `quest` read through `/forge` the index could not answer. */
	| "forge"
	/** A base's merge queue. */
	| "queue"
	/** Listing an installation's repositories. */
	| "installation"
	/** Reading a person's membership in an allowed account. */
	| "members"
	/** Reading the tag rulesets a Nix cache push's tag needs, admitted only above the reserve. */
	| "nix";

/** A person's forge read or review permission check, charged to their GitHub id. */
export interface Asker {
	asker: number;
	review?: true;
	/** A review's membership read, which alone of review checks spends down to the members' slice. */
	members?: true;
}

/** Where a repository's webhook pass keeps its own route counts, and which work the counts cover. */
interface Webhook {
	storage: DurableObjectStorage;
	trigger: string;
}

/** The share of an installation's limit, of each resource, kept for the Worker's own callers. */
export const RESERVE = 0.25;

/**
 * The share of an installation's limit, of each resource, kept for membership reads alone: on 2026-11-30 a busy
 * organization's `members` spent 78 of 5,000 in the hour its limit ran out, refused for its last minutes, so this keeps
 * about two and a half times that.
 */
export const MEMBERS_RESERVE = 0.04;

/** Review permission checks other than membership reads keep out of the last fifth of the reserve, for internal work. */
const REVIEW_RESERVE = RESERVE * 0.8;

/** A sender can spend at most one fifth of the review allowance per clock hour, even above the reserve. */
const REVIEW_SENDER_SHARE = RESERVE / 25;

/** The hourly limit GitHub gives every installation at least, assumed for one no response has reported yet. */
const LEAST_QUOTA = 5000;

/** How long a request on an installation's token may take, its body included, before it is aborted. */
const REQUEST_LIMIT = 60_000;

/**
 * How long the gate counts an admitted request in flight without its settlement: twice what the request may take,
 * timed from before it asks to be admitted, so its ticket outlives it, and a settlement that never comes stops counting
 * by design.
 */
export const TICKET_LIFE = 2 * REQUEST_LIMIT;

/** A person's request refused before it was sent, and how many seconds until it may be sent again. */
export class Refused extends Error {
	constructor(
		readonly asker: number,
		readonly retryAfter: number,
		reason: "budget" | "reserve" | "spent",
	) {
		super(
			reason === "budget"
				? `This review uploader has used their GitHub permission-check budget; try again in ${retryAfter} seconds.`
				: `GitHub's limit for this installation is down to what Kixel Quest keeps for its own work; try again in ${retryAfter} seconds.`,
		);
	}
}

/** One window of one installation's limit, as a scope's responses reported it. */
interface Window {
	installation: number;
	resource: Resource;
	reset: number;
	quota: number;
	used: number;
	requests: number;
	/** Its requests by {@link route}: those that cost a unit, and those that cost nothing. */
	routes: Map<string, { requests: number; free: number }>;
}

/** What one scope spent, by window. */
interface Tally {
	env: Env;
	caller: Caller;
	/** The person charged as well, for a forge read or review permission check. */
	asker: number | null;
	webhook?: Webhook;
	review?: true;
	/** Admitted only above the reserve, as a person's read is. */
	background: boolean;
	/** A membership read, admitted into the slice kept for those. */
	members: boolean;
	windows: Map<string, Window>;
	/** The tickets of this scope's REST requests whose responses named no limit, until their gate places them. */
	unplaced: Set<string>;
	/** Other scopes' such requests, which a settlement here was the first to place, by window and caller. */
	placed: Map<string, Window & { caller: Caller }>;
	/** Requests still in flight, which a failed op can leave behind in a sibling of a `Promise.all`. */
	pending: Set<Promise<unknown>>;
	/** Set once the tally is being recorded: a request after that could not be counted. */
	closed: boolean;
}

const scope = new AsyncLocalStorage<Tally>();

/**
 * Runs `op`, charging `caller` for each installation request it makes, and records the spend once it ends. An asker is
 * charged as `forge`, and each of their requests is admitted against the applicable reserve and budget.
 */
export async function charged<T>(
	env: Env,
	caller: Exclude<Caller, "forge"> | Asker | Webhook,
	op: () => Promise<T>,
): Promise<T> {
	const tally: Tally = {
		env,
		...(typeof caller === "string"
			? { caller, asker: null }
			: "storage" in caller
				? { caller: "webhook", asker: null, webhook: { ...caller } }
				: { caller: "forge", ...caller }),
		// A Nix push's ruleset reads come from any tag run, so they spend only above what the reserve keeps.
		background: caller === "backfill" || caller === "nix",
		members: caller === "members" || (typeof caller === "object" && "members" in caller && caller.members === true),
		windows: new Map(),
		unplaced: new Set(),
		placed: new Map(),
		pending: new Set(),
		closed: false,
	};
	try {
		return await scope.run(tally, op);
	} finally {
		// The requests were spent either way, and failing to count them must not fail, or repeat, the op that spent them.
		await settle(env, tally).catch((e) => console.error("recording GitHub spend failed:", e));
	}
}

/** Labels an index pass once it has read its pending marks. A mixed burst has no single trigger to charge. */
export function webhookTriggers(triggers: readonly string[]): void {
	const webhook = scope.getStore()?.webhook;
	const [first] = triggers;
	if (webhook && first !== undefined) webhook.trigger = triggers.length === 1 ? first : "mixed";
}

/** Waits out the scope's requests still in flight, then records its spend and refuses any later request. */
async function settle(env: Env, tally: Tally): Promise<void> {
	while (tally.pending.size > 0) await Promise.allSettled([...tally.pending]);
	tally.closed = true;
	if (tally.webhook) {
		try {
			recordWebhook(tally.webhook, tally.windows.values());
		} catch (error) {
			console.error("recording repository GitHub spend failed:", error);
		}
	}
	await record(env, tally);
}

/**
 * Sends a request on `installation`'s token once its gate admits it, charging it to the caller in scope. A request
 * outside any scope is refused before it is sent, since its spend would show as outside the Worker. A person's request
 * the gate refuses throws `Refused`; one of the Worker's own is answered as GitHub would answer it, a rate limit.
 */
export async function send(installation: number, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const tally = scope.getStore();
	if (tally === undefined) {
		const url = input instanceof Request ? input.url : String(input);
		throw new Error(`a GitHub request on installation ${installation} has no caller to charge: ${url}`);
	}
	if (tally.closed) {
		const url = input instanceof Request ? input.url : String(input);
		throw new Error(`a GitHub request on installation ${installation} outlived its ${tally.caller} scope: ${url}`);
	}
	const { env, asker, background, review, members } = tally;
	const resource = resourceOf(input);
	const own = init?.signal ?? (input instanceof Request ? input.signal : null);
	/** Sends the request once the installation's gate admits it, aborting with `signal`. */
	const admitted = async (signal: AbortSignal): Promise<Response> => {
		signal.throwIfAborted();
		const gate = env.INSTALLATION.get(env.INSTALLATION.idFromName(String(installation)));
		const ask: Ask = {
			resource,
			cost: await costOf(resource, input, init),
			asker,
			background,
			review,
			...(members ? { members } : {}),
		};
		const admission = await gate.admit(ask);
		if ("refused" in admission) {
			if (asker === null) return limited(installation, resource, admission.retryAfter);
			throw new Refused(asker, admission.retryAfter, admission.refused);
		}
		// The request was sent either way, so failing to settle it must not fail the op; its ticket expires instead.
		const settle = async (report: Report) => {
			try {
				// A gate one deploy back places nothing.
				const placed = ((await gate.settle(admission.ticket, report)) as Placed[] | undefined) ?? [];
				for (const p of placed) count(tally, installation, p);
			} catch (e) {
				console.error("settling a GitHub request failed:", e);
			}
		};
		if (signal.aborted) {
			// Given up on while it waited to be admitted, so it is never sent, and GitHub charges nothing.
			await settle({ limit: null, free: true });
			throw signal.reason;
		}
		const at = Math.floor(Date.now() / 1000);
		let res: Response;
		try {
			res = await fetch(input, { ...init, signal });
		} catch (err) {
			// Whether GitHub charged it is unknown, so the person's charge stands; the next response reports the limit.
			await settle({ limit: null, free: false });
			throw err;
		}
		const report: Report = { limit: limitOf(res), free: await free(res) };
		const path = route(input, init);
		// GitHub charges its own error pages, which name no limit, so the gate places one in the window it was sent in.
		if (resource === "core" && !report.free && !res.headers.has("x-ratelimit-resource")) {
			report.unreported = { at, caller: tally.caller, route: path };
			tally.unplaced.add(admission.ticket.id);
		} else note(tally, installation, report, path);
		await settle(report);
		return res;
	};
	const sent = (async () => {
		// Timed from before it asks to be admitted, so it is aborted before its ticket expires, and a request the gate
		// stops counting is one that has ended; it bounds reading the body too. The timer is cleared once the request
		// fails or its body is read, as `AbortSignal.timeout`'s is not: each would stay active for the whole limit, and a
		// sweep's thousands of requests would exhaust the isolate's.
		const timeout = new AbortController();
		const timer = setTimeout(
			() => timeout.abort(new DOMException("The operation timed out.", "TimeoutError")),
			REQUEST_LIMIT,
		);
		let res: Response;
		try {
			res = await admitted(AbortSignal.any([timeout.signal, ...(own ? [own] : [])]));
		} catch (err) {
			clearTimeout(timer);
			throw err;
		}
		if (res.body === null) {
			clearTimeout(timer);
			return res;
		}
		// Read to its end, cancelled, or cut off, the request is over.
		const ended = () => clearTimeout(timer);
		const body = res.body.pipeThrough(new TransformStream({ flush: ended, cancel: ended }));
		return new Response(body, res);
	})();
	tally.pending.add(sent);
	try {
		return await sent;
	} finally {
		tally.pending.delete(sent);
	}
}

/**
 * The shapes of GitHub's REST paths the Worker requests: `:x` is one segment, a name or an id, and `*` is the rest of a
 * path, as a branch's or a file's slashes. A repository's are under `/repos/:owner/:repo`, or `/repositories/:x` for one named by its id. The first to
 * match names a request's route, so a branch or file spelled like a word never changes it.
 */
const SHAPES = [
	"",
	"/pulls",
	"/pulls/:x",
	"/pulls/:x/files",
	"/pulls/:x/reviews",
	"/pulls/:x/comments",
	"/pulls/:x/commits",
	"/issues/:x",
	"/issues/:x/comments",
	"/issues/:x/events",
	"/issues/:x/timeline",
	"/collaborators/:x/permission",
	"/activity",
	"/commits",
	"/commits/:x",
	"/commits/:x/pulls",
	"/commits/:x/status",
	"/commits/:x/statuses",
	"/commits/:x/check-runs",
	"/compare/:x",
	"/check-runs",
	"/merges",
	"/branches/*/protection",
	"/branches/*",
	"/rules/branches/*",
	"/rulesets",
	"/rulesets/:x",
	"/git/commits",
	"/git/commits/:x",
	"/git/trees",
	"/git/trees/:x",
	"/git/trees/refs/heads/*",
	"/git/blobs/:x",
	"/git/refs",
	"/git/refs/heads/*",
	"/git/ref/heads/*",
	"/git/matching-refs/heads/*",
	"/contents/*",
	"/actions/runs",
	"/actions/runs/:x",
	"/actions/runs/:x/cancel",
	"/actions/runs/:x/artifacts",
	"/actions/runs/:x/attempts/:x",
	"/actions/runs/:x/attempts/:x/jobs",
	"/actions/jobs/:x/logs",
	"/check-runs/:x/annotations",
	"/actions/artifacts/:x/zip",
	"/actions/workflows/:x",
	"/actions/workflows/:x/dispatches",
]
	.map((rest) => `/repos/:owner/:repo${rest}`)
	.concat([
		"/app",
		"/app/installations",
		"/app/installations/:x",
		"/app/installations/:x/access_tokens",
		"/installation/repositories",
		"/user/:x",
		"/user/installations/:x/repositories",
		"/users/:x",
		"/apps/:x",
		"/applications/:x/token",
		"/applications/:x/grant",
		"/app-manifests/:x/conversions",
	])
	.map((shape) => ({
		shape,
		// A repository's path may name it by id, as a pagination link does, so its shapes match both.
		match: new RegExp(
			`^${shape
				.replace("/repos/:owner/:repo", "(?:/repos/[^/]+/[^/]+|/repositories/[^/]+)")
				.replace(/:x/g, "[^/]+")
				.replace("*", ".+")}$`,
		),
	}));

/**
 * A request's route, as spend is attributed to it: its method, the shape its path matches with each name, number, and
 * SHA as `:x`, and the names of its query's parameters without their values, so
 * `GET /repos/:owner/:repo/pulls?head,state` and `GET /repos/:owner/:repo/pulls?since` stay apart however many
 * repositories or branches they read. A path no shape matches keeps its first segment after the repository and ends
 * in `UNKNOWN`, so a new read stands out and can join `SHAPES`.
 */
export function route(input: RequestInfo | URL, init?: RequestInit): string {
	const url = new URL(input instanceof Request ? input.url : String(input));
	const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
	const path = url.pathname.replace(/\/+$/, "");
	let shape = SHAPES.find(({ match }) => match.test(path))?.shape;
	if (shape === undefined) {
		const [, root, owner, repo, first] = path.split("/");
		shape =
			root === "repos" && owner && repo && first ? `/repos/:owner/:repo/${first}/UNKNOWN` : `/${root ?? ""}/UNKNOWN`;
	}
	const params = [...new Set(url.searchParams.keys())].sort();
	return `${method} ${shape}${params.length > 0 ? `?${params.join(",")}` : ""}`;
}

/** Which of GitHub's hourly limits a request spends. */
type Resource = "core" | "graphql";

function resourceOf(input: RequestInfo | URL): Resource {
	const url = new URL(input instanceof Request ? input.url : String(input));
	return url.pathname === "/graphql" ? "graphql" : "core";
}

/** The points of its limit a request costs: one for REST, and for GraphQL what GitHub's formula gives its query. */
async function costOf(resource: Resource, input: RequestInfo | URL, init?: RequestInit): Promise<number> {
	if (resource === "core") return 1;
	if (init?.body !== undefined && init.body !== null) {
		if (typeof init.body !== "string") throw new Error("a GraphQL request's body must be a string, to be priced");
		return points(init.body);
	}
	if (input instanceof Request) return points(await input.clone().text());
	throw new Error("a GraphQL request has no query to price");
}

/**
 * The points GitHub charges a GraphQL query, by its published formula: every connection is assumed to fill the `first`
 * or `last` it asks for, from a literal or the request's variables, else GitHub's most, 100; each costs one request for
 * every page of the connections it is nested in; and the total is divided by 100, rounded, and at least one. A
 * connection a directive may skip is counted anyway, so the price is never below GitHub's.
 */
export function points(body: string): number {
	const { query, variables = {} } = JSON.parse(body) as { query: string; variables?: Record<string, unknown> };
	// A string argument may hold braces or parentheses, and names no connection.
	let text = query.replace(/"""[\s\S]*?"""|"(?:[^"\\]|\\.)*"/g, '""');
	// Each named fragment is spread in place, so its connections count under every spread of it.
	const fragments = new Map<string, string>();
	for (let at = text.search(/\bfragment\s/); at >= 0; at = text.search(/\bfragment\s/)) {
		const head = /^fragment\s+(\w+)\s+on\s+\w+\s*\{/.exec(text.slice(at));
		if (!head) throw new Error("a GraphQL fragment without a body");
		const end = closing(text, at + head[0].length - 1);
		fragments.set(head[1] as string, text.slice(at + head[0].length - 1, end + 1));
		text = text.slice(0, at) + text.slice(end + 1);
	}
	for (let spreads = 0; /\.\.\.\s*(?!on\b)\w/.test(text); spreads++) {
		// GraphQL forbids a fragment spreading itself, so a query still spreading after every one was inlined is invalid.
		if (spreads > fragments.size) throw new Error("a GraphQL fragment spreads itself");
		text = text.replace(/\.\.\.\s*(?!on\b)(\w+)/g, (_, name: string) => {
			const fragment = fragments.get(name);
			if (fragment === undefined) throw new Error(`a GraphQL query spreads an unknown fragment: ${name}`);
			return fragment;
		});
	}
	let requests = 0;
	/** The pages the enclosing connections may read, at each depth of the selection. */
	const pages = [1];
	let next = 1;
	for (const [token, field, args] of text.matchAll(/@\w+\s*(?:\([^)]*\))?|(\w+)\s*(\([^)]*\))?|[{}]/g)) {
		const outer = pages.at(-1) as number;
		if (token === "{") pages.push(next);
		else if (token === "}") {
			pages.pop();
			if (pages.length === 0) throw new Error("a GraphQL query closes more selections than it opens");
		} else if (field !== undefined) {
			const size = /(?<![$\w])(?:first|last)\s*:\s*(?:(\d+)|\$(\w+))/.exec(args ?? "");
			if (size === null) next = outer;
			else {
				const value = size[1] !== undefined ? Number(size[1]) : variables[size[2] as string];
				requests += outer;
				next = outer * (typeof value === "number" ? value : 100);
			}
		}
	}
	return Math.max(1, Math.round(requests / 100));
}

/** The index of the brace that closes the one at `open`. */
function closing(text: string, open: number): number {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		if (text[i] === "{") depth++;
		else if (text[i] === "}" && --depth === 0) return i;
	}
	throw new Error("a GraphQL query opens a selection it never closes");
}

/** Whether GitHub charged nothing for `res`: a `304`, or a refusal for the limit, which GraphQL may answer with a `200`. */
async function free(res: Response): Promise<boolean> {
	if (res.status === 304) return true;
	if (res.headers.get("x-ratelimit-remaining") !== "0") return false;
	if (res.status === 403 || res.status === 429) return true;
	if (res.status !== 200 || res.headers.get("x-ratelimit-resource") !== "graphql") return false;
	// A query that spent the last point is answered too, so only the errors tell a refusal. A body that is not JSON
	// is no refusal, and its reader fails on it.
	const body = (await res
		.clone()
		.json()
		.catch(() => null)) as { errors?: { type?: string }[] } | null;
	return body?.errors?.some((e) => e.type === "RATE_LIMITED") ?? false;
}

/** One resource of one installation's limit, as a response reported it. */
interface Limit {
	resource: Resource;
	reset: number;
	quota: number;
	used: number;
}

/** What one response reported of its limit, if it named one. */
function limitOf(res: Response): Limit | null {
	const headers = res.headers;
	const resource = headers.get("x-ratelimit-resource");
	// A header missing is no number, not `Number(null)`'s zero.
	const number = (name: string) => Number(headers.get(name) || Number.NaN);
	const reset = number("x-ratelimit-reset");
	const used = number("x-ratelimit-used");
	const quota = number("x-ratelimit-limit");
	if ((resource !== "core" && resource !== "graphql") || ![reset, used, quota].every(Number.isSafeInteger)) return null;
	return { resource, reset, quota, used };
}

/**
 * A rate limit refusal as GitHub answers one, for a request of the Worker's own the gate holds back: a primary limit's,
 * which names its reset and no `retry-after`, so a reader told to fail on a spent limit fails at once.
 */
function limited(installation: number, resource: Resource, retryAfter: number): Response {
	return Response.json(
		{ message: `API rate limit exceeded for installation ID ${installation}, by Kixel Quest's count` },
		{
			status: 403,
			headers: {
				"x-ratelimit-resource": resource,
				"x-ratelimit-remaining": "0",
				"x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + retryAfter),
			},
		},
	);
}

/** A request to admit: what it spends, and for a person's, whose. */
export interface Ask {
	resource: Resource;
	cost: number;
	/** The person whose read it is, or null for the Worker's own callers. */
	asker: number | null;
	/** One of the Worker's that keeps out of the reserve, as a person's does; absent from a Worker one deploy back. */
	background?: boolean;
	/** A person's review authorization request, allowed to use part of the reserve. */
	review?: true;
	/**
	 * A membership read: the Worker's is admitted into the slice of the limit kept for those, and a review's down to it.
	 * Absent from a Worker one deploy back, whose membership reads then stay above that slice with its other callers, and
	 * whose review membership reads stay above `REVIEW_RESERVE`.
	 */
	members?: true;
}

/** An admitted request, which its sender hands back to settle it: what it spends, whose, and in which hour. */
export interface Ticket extends Ask {
	/** Unique across the gate's restarts, so a settlement never settles another request. */
	id: string;
	hour: number;
	/** Whether this gate charged the review allowance. A gate one deploy back omits it. */
	reviewCharged?: true;
}

/** An admitted request's ticket to settle, or why it was refused and how many seconds until it may be sent. */
export type Admission = { ticket: Ticket } | { refused: "budget" | "reserve" | "spent"; retryAfter: number };

/** What a request admitted came to. */
export interface Report {
	/** What its response said of its limit, or null when it said nothing or never came. */
	limit: Limit | null;
	/** GitHub charged nothing for it: a 304, or a refusal for the limit. */
	free: boolean;
	/**
	 * A REST request GitHub charged though its response named no limit, as its own error pages do: when it was sent,
	 * epoch seconds, and whose and which route it was, for the gate to place in the window it was sent in.
	 */
	unreported?: { at: number; caller: Caller; route: string };
}

/** A request whose response named no limit, as its gate placed it: its ticket, whose it was, and its window. */
export interface Placed {
	id: string;
	caller: Caller;
	route: string;
	reset: number;
	quota: number;
	used: number;
}

/**
 * One installation's gatekeeper, held by its Durable Object, which every request on the installation's token passes
 * through: the limit as the most used window its responses reported, the points of every request admitted and not yet settled,
 * each person's points this hour, and the requests GitHub charged whose responses named no limit until it can place them. What tokens outside the Worker spend shows only in the next response.
 */
export class Gate {
	readonly #sql: SqlStorage;

	constructor(sql: SqlStorage) {
		this.#sql = sql;
		// Every window responses reported that has yet to reset, since an installation's responses report more than one at
		// once: a small one beside the one its callers fill, and windows with nothing used whose reset moves with the clock.
		// Only the most used tells what GitHub will refuse.
		sql.exec("DROP TABLE IF EXISTS gate_limits");
		sql.exec(`CREATE TABLE IF NOT EXISTS gate_windows (
			resource TEXT NOT NULL, reset INTEGER NOT NULL, quota INTEGER NOT NULL, used INTEGER NOT NULL,
			PRIMARY KEY (resource, reset))`);
		sql.exec(`CREATE TABLE IF NOT EXISTS gate_spend (
			github_id INTEGER NOT NULL, resource TEXT NOT NULL, hour INTEGER NOT NULL, points INTEGER NOT NULL,
			PRIMARY KEY (github_id, resource, hour))`);
		if (sql.exec("SELECT 1 FROM pragma_table_info('gate_spend') WHERE name = 'review_points'").toArray().length === 0)
			sql.exec("ALTER TABLE gate_spend ADD COLUMN review_points INTEGER NOT NULL DEFAULT 0");
		// The requests admitted and not yet settled. Each counts until it settles or `TICKET_LIFE` passes, by when its
		// request has been aborted. Stored rather than held in memory, since the Durable Object idles while they fly, and
		// an eviction or restart then would let people's requests spend what those already have.
		sql.exec(`CREATE TABLE IF NOT EXISTS gate_tickets (
			id TEXT PRIMARY KEY, resource TEXT NOT NULL, cost INTEGER NOT NULL, at INTEGER NOT NULL)`);
		// REST windows that used something, kept past their reset for as long as `#place` may look one up.
		sql.exec(`CREATE TABLE IF NOT EXISTS gate_used (
			reset INTEGER PRIMARY KEY, quota INTEGER NOT NULL, used INTEGER NOT NULL)`);
		// Requests GitHub charged whose responses named no limit, by ticket, until `#place` places or drops them.
		sql.exec(`CREATE TABLE IF NOT EXISTS gate_unplaced (
			id TEXT PRIMARY KEY, at INTEGER NOT NULL, caller TEXT NOT NULL, route TEXT NOT NULL)`);
	}

	/**
	 * Admits `ask` or refuses it. A membership read comes first: it is refused only once the limit as reported cannot pay
	 * for it, as GitHub would refuse it, since a request in flight may already count in that report. The Worker's other
	 * callers and a review's membership read stay above `MEMBERS_RESERVE` of the limit, a review's other permission checks
	 * above `REVIEW_RESERVE`, every review check also within its per-sender hourly limit, and a background or forge read
	 * stays above `RESERVE`. Every reserve threshold counts in-flight requests.
	 */
	admit(ask: Ask): Admission {
		const now = Date.now();
		const seconds = Math.floor(now / 1000);
		const hour = Math.floor(now / HOUR);
		// Every admission forgets the tickets whose requests have ended, so those never settled are bounded by its rate.
		this.#sql.exec("DELETE FROM gate_tickets WHERE at <= ?", now - TICKET_LIFE);
		// A window that has reset starts again from nothing used, as does one never reported.
		this.#sql.exec("DELETE FROM gate_windows WHERE reset <= ?", seconds);
		const limit = this.#sql
			.exec<{ reset: number; quota: number; used: number }>(
				"SELECT reset, quota, used FROM gate_windows WHERE resource = ? ORDER BY used DESC, reset DESC LIMIT 1",
				ask.resource,
			)
			.toArray()[0];
		const quota = limit?.quota ?? LEAST_QUOTA;
		const running = limit !== undefined;
		const left = quota - (running ? limit.used : 0) - ask.cost;
		const review = ask.asker !== null && ask.review === true;
		if (ask.asker === null && ask.members === true) {
			if (running && left < 0) return { refused: "spent", retryAfter: limit.reset - seconds };
		} else {
			const own = ask.asker === null && ask.background !== true;
			const share = own || (review && ask.members === true) ? MEMBERS_RESERVE : review ? REVIEW_RESERVE : RESERVE;
			const reserve = quota * share;
			// Short of the reserve as reported, it waits for the window to reset, or a window's length before any report.
			if (left < reserve) return { refused: "reserve", retryAfter: running ? limit.reset - seconds : HOUR / 1000 };
			// Short only through what is in flight, it waits until every such request has ended.
			const flying = this.#flying(ask.resource);
			if (left - flying.points < reserve)
				return { refused: "reserve", retryAfter: Math.ceil((flying.ended - now) / 1000) };
		}
		if (ask.asker !== null) {
			if (review) {
				const spent =
					this.#sql
						.exec<{ review_points: number }>(
							"SELECT review_points FROM gate_spend WHERE github_id = ? AND resource = ? AND hour = ?",
							ask.asker,
							ask.resource,
							hour,
						)
						.toArray()[0]?.review_points ?? 0;
				if (spent + ask.cost > Math.max(1, Math.floor(quota * REVIEW_SENDER_SHARE)))
					return { refused: "budget", retryAfter: ((hour + 1) * HOUR) / 1000 - seconds };
			}
			this.#sql.exec(
				`INSERT INTO gate_spend (github_id, resource, hour, points, review_points) VALUES (?1, ?2, ?3, ?4, ?5)
				ON CONFLICT (github_id, resource, hour) DO UPDATE SET points = points + ?4, review_points = review_points + ?5`,
				ask.asker,
				ask.resource,
				hour,
				ask.cost,
				review ? ask.cost : 0,
			);
			this.#sql.exec("DELETE FROM gate_spend WHERE hour <= ?", hour - 24);
		}
		const ticket: Ticket = { ...ask, id: crypto.randomUUID(), hour, ...(review ? { reviewCharged: true } : {}) };
		this.#sql.exec(
			"INSERT INTO gate_tickets (id, resource, cost, at) VALUES (?, ?, ?, ?)",
			ticket.id,
			ask.resource,
			ask.cost,
			now,
		);
		return { ticket };
	}

	/** The points of `resource` in flight, and when every request holding them has ended. */
	#flying(resource: Resource): { points: number; ended: number } {
		const [flying] = this.#sql
			.exec<{ points: number; at: number }>(
				"SELECT coalesce(sum(cost), 0) AS points, coalesce(max(at), 0) AS at FROM gate_tickets WHERE resource = ?",
				resource,
			)
			.toArray();
		return { points: flying?.points ?? 0, ended: (flying?.at ?? 0) + TICKET_LIFE };
	}

	/**
	 * Settles an admitted request: it is no longer in flight, its window is as reported, and a free one is refunded. One
	 * admitted before a restart still reports its limit and gets its refund. Returns every request whose response named
	 * no limit that what this gate has now seen places, this one's or any earlier's, for the settling scope to count.
	 */
	settle(admitted: Ticket, report: Report): Placed[] {
		this.#sql.exec("DELETE FROM gate_tickets WHERE id = ?", admitted.id);
		const { limit } = report;
		if (limit !== null)
			this.#sql.exec(
				`INSERT INTO gate_windows (resource, reset, quota, used) VALUES (?1, ?2, ?3, ?4)
				ON CONFLICT (resource, reset) DO UPDATE SET quota = ?3, used = max(used, ?4)`,
				limit.resource,
				limit.reset,
				limit.quota,
				limit.used,
			);
		// Empty windows move with the clock, so only one that used something tells which hour a request was sent in.
		if (limit?.resource === "core" && limit.used > 0 && limit.quota > 0)
			this.#sql.exec(
				`INSERT INTO gate_used (reset, quota, used) VALUES (?1, ?2, ?3)
				ON CONFLICT (reset) DO UPDATE SET quota = ?2, used = max(used, ?3)`,
				limit.reset,
				limit.quota,
				limit.used,
			);
		if (report.unreported !== undefined) {
			const { at, caller, route } = report.unreported;
			this.#sql.exec(
				"INSERT INTO gate_unplaced (id, at, caller, route) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
				admitted.id,
				at,
				caller,
				route,
			);
		}
		if (report.free && admitted.asker !== null)
			this.#sql.exec(
				`UPDATE gate_spend SET points = max(0, points - ?1), review_points = max(0, review_points - ?5)
				WHERE github_id = ?2 AND resource = ?3 AND hour = ?4`,
				admitted.cost,
				admitted.asker,
				admitted.resource,
				admitted.hour,
				admitted.reviewCharged ? admitted.cost : 0,
			);
		return this.#place();
	}

	/**
	 * Places each request whose response named no limit in the window it was sent in: the first that used something to
	 * reset after it was sent, its resets grouped as `runs` does, once that is sure. It is when that window's last reset
	 * comes within the hour after the send by more than `JITTER`, since any later window resets later than that, or when
	 * the window before it last reset at least `JITTER` before the send, since a reset seen within that may be a jittered
	 * report of one that really comes after it. Otherwise an unreported window may have held it, so it waits for more
	 * reports, and is dropped once every window that could have held it would have been reported.
	 */
	#place(): Placed[] {
		const seconds = Math.floor(Date.now() / 1000);
		this.#sql.exec("DELETE FROM gate_used WHERE reset <= ?", seconds - PLACEABLE - HOUR / 1000 - JITTER);
		const unplaced = this.#sql
			.exec<{ id: string; at: number; caller: Caller; route: string }>(
				"SELECT id, at, caller, route FROM gate_unplaced ORDER BY at",
			)
			.toArray();
		if (unplaced.length === 0) return [];
		const windows = this.#sql
			.exec<{ reset: number; quota: number; used: number }>("SELECT reset, quota, used FROM gate_used ORDER BY reset")
			.toArray();
		// Each window as its last reset, with what that reset reported, since the charts show each reset as reported.
		const merged = runs(windows).map((run) => ({ first: run[0].reset, ...run[run.length - 1] }));
		const placed: Placed[] = [];
		for (const request of unplaced) {
			const { at } = request;
			const i = merged.findIndex((w) => w.reset > at);
			const window = merged[i];
			const before = merged[i - 1];
			const sure =
				window !== undefined &&
				(window.reset <= at + HOUR / 1000 - JITTER ||
					(before !== undefined && before.reset <= at - JITTER && before.reset >= window.first - HOUR / 1000 - JITTER));
			if (sure) placed.push({ ...request, reset: window.reset, quota: window.quota, used: window.used });
			else if (at > seconds - PLACEABLE) continue;
			else
				console.warn(
					`a GitHub request naming no limit, sent at ${at}, has no sure window to count in: ${request.route}`,
				);
			this.#sql.exec("DELETE FROM gate_unplaced WHERE id = ?", request.id);
		}
		return placed;
	}

	/** Each person's points of this installation's limits this clock hour, and over the last day. */
	people(): { githubId: number; hour: number; day: number }[] {
		const hour = Math.floor(Date.now() / HOUR);
		return this.#sql
			.exec<{ github_id: number; hour: number; day: number }>(
				`SELECT github_id, SUM(CASE WHEN hour = ?1 THEN points ELSE 0 END) AS hour, SUM(points) AS day
				FROM gate_spend WHERE hour > ?1 - 24 GROUP BY github_id HAVING day > 0`,
				hour,
			)
			.toArray()
			.map((row) => ({ githubId: row.github_id, hour: row.hour, day: row.day }));
	}
}

/** Counts a response toward its window of the limit it names, unless it cost nothing. */
function note(tally: Tally, installation: number, report: Report, route: string): void {
	const { limit } = report;
	// A limit of zero is no window the charts can divide by; the gate still reads it.
	if (limit === null || limit.quota <= 0) return;
	const window = windowOf(tally.windows, { installation, ...limit, requests: 0, routes: new Map() });
	window.quota = limit.quota;
	tick(window, route, report.free);
}

/** Counts a request its gate placed: toward this scope's window when it was this scope's, else toward its own caller's. */
function count(tally: Tally, installation: number, { id, caller, route, reset, quota, used }: Placed): void {
	const fresh = { installation, resource: "core" as const, reset, quota, used, requests: 0, routes: new Map() };
	const window = tally.unplaced.delete(id)
		? windowOf(tally.windows, fresh)
		: windowOf(tally.placed, { ...fresh, caller }, `:${caller}`);
	tick(window, route, false);
}

/** The window of `windows` that `fresh` names, added if missing, having used the most either reported. */
function windowOf<W extends Window>(windows: Map<string, W>, fresh: W, suffix = ""): W {
	const key = `${fresh.installation}:${fresh.resource}:${fresh.reset}${suffix}`;
	const window = windows.get(key) ?? fresh;
	window.used = Math.max(window.used, fresh.used);
	windows.set(key, window);
	return window;
}

/** Counts one request on `route` toward `window`. */
function tick(window: Window, route: string, free: boolean): void {
	const counts = window.routes.get(route) ?? { requests: 0, free: 0 };
	if (free) counts.free++;
	else {
		window.requests++;
		counts.requests++;
	}
	window.routes.set(route, counts);
}

async function record(env: Env, tally: Tally): Promise<void> {
	const windows = [
		...[...tally.windows.values()].map((w) => ({ ...w, caller: tally.caller })),
		...tally.placed.values(),
	];
	if (windows.length === 0) return;
	await env.DB.batch(
		windows.flatMap((w) => [
			env.DB.prepare(
				`INSERT INTO ${w.resource === "core" ? "github_windows" : "github_graphql_windows"} (installation_id, reset, quota, used)
				VALUES (?1, ?2, ?3, ?4) ON CONFLICT (installation_id, reset) DO UPDATE SET quota = ?3, used = max(used, ?4)`,
			).bind(w.installation, w.reset, w.quota, w.used),
			// Requests are counted against REST's limit alone: a GraphQL query costs points the gate prices, not requests.
			...(w.resource === "core"
				? [
						env.DB.prepare(
							`INSERT INTO github_spend (installation_id, reset, caller, requests) VALUES (?1, ?2, ?3, ?4)
							ON CONFLICT (installation_id, reset, caller) DO UPDATE SET requests = requests + ?4`,
						).bind(w.installation, w.reset, w.caller, w.requests),
						...[...w.routes].map(([path, counts]) =>
							env.DB.prepare(
								`INSERT INTO github_routes (installation_id, reset, caller, route, requests, free) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
								ON CONFLICT (installation_id, reset, caller, route) DO UPDATE SET requests = requests + ?5, free = free + ?6`,
							).bind(w.installation, w.reset, w.caller, path, counts.requests, counts.free),
						),
					]
				: []),
		]),
	);
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** How long spend is kept. */
export const RETENTION = 7 * DAY;

function recordWebhook({ storage, trigger }: Webhook, windows: Iterable<Window>): void {
	const core = [...windows].filter((window) => window.resource === "core");
	if (core.length === 0) return;
	storage.transactionSync(() => {
		const sql = storage.sql;
		sql.exec("DELETE FROM github_webhook_routes WHERE reset < ?", Math.floor((Date.now() - RETENTION) / 1000));
		for (const window of core)
			for (const [route, { requests, free }] of window.routes)
				sql.exec(
					`INSERT INTO github_webhook_routes (reset, installation_id, trigger, route, requests, free)
					VALUES (?1, ?2, ?3, ?4, ?5, ?6)
					ON CONFLICT DO UPDATE SET requests = requests + ?5, free = free + ?6`,
					window.reset,
					window.installation,
					trigger,
					route,
					requests,
					free,
				);
	});
}

/** Forgets windows that reset longer ago than spend is kept, and the samples and hosts of a person's token older than it. */
export async function prune(env: Env, now: number): Promise<void> {
	const before = Math.floor((now - RETENTION) / 1000);
	await env.DB.batch([
		env.DB.prepare("DELETE FROM github_windows WHERE reset < ?").bind(before),
		env.DB.prepare("DELETE FROM github_spend WHERE reset < ?").bind(before),
		env.DB.prepare("DELETE FROM github_routes WHERE reset < ?").bind(before),
		env.DB.prepare("DELETE FROM github_graphql_windows WHERE reset < ?").bind(before),
		env.DB.prepare("DELETE FROM github_samples WHERE hour < ?").bind(Math.floor((now - RETENTION) / HOUR)),
		env.DB.prepare("DELETE FROM github_request_counts WHERE hour < ?").bind(Math.floor((now - RETENTION) / HOUR)),
	]);
}

/** One installation's spend over a span of windows: each caller's requests, and the requests no caller made. */
export interface Spend {
	installationId: number;
	account: string;
	/** The most used window still running, else the newest. */
	latest: { reset: number; quota: number; used: number } | null;
	/** Requests by caller over every window that reset within the span, or is still running. */
	callers: { caller: Caller; requests: number }[];
	/** Requests the windows reported used beyond the Worker's own: tokens outside the Worker, never below zero. */
	outside: number;
}

/** Each installation's spend in the windows that reset within the last day, or have yet to. */
export async function spent(env: Env, now: number): Promise<Spend[]> {
	const since = Math.floor((now - DAY) / 1000);
	const [installations, windowRows, callerRows] = await Promise.all([
		env.DB.prepare(`SELECT id, account FROM installations ORDER BY account COLLATE NOCASE`)
			.all<{ id: number; account: string }>()
			.then((r) => r.results),
		env.DB.prepare(
			`SELECT w.installation_id, w.reset, w.quota, w.used,
				(SELECT COALESCE(SUM(s.requests), 0) FROM github_spend s
				WHERE s.installation_id = w.installation_id AND s.reset = w.reset) AS counted
			FROM github_windows w WHERE w.reset >= ? ORDER BY w.reset`,
		)
			.bind(since)
			.all<WindowRow>()
			.then((r) => r.results),
		env.DB.prepare(
			`SELECT installation_id, caller, SUM(requests) AS requests FROM github_spend WHERE reset >= ?
			GROUP BY installation_id, caller ORDER BY requests DESC, caller`,
		)
			.bind(since)
			.all<{ installation_id: number; caller: Caller; requests: number }>()
			.then((r) => r.results),
	]);
	return installations.map(({ id, account }) => {
		const own = windowRows.filter((w) => w.installation_id === id);
		// The most used window still running, the later on a tie, as the gate admits against, since some responses
		// report a window with nothing used beside it; else the newest.
		const running = own.filter((w) => w.reset * 1000 > now);
		const last = running.length > 0 ? running.reduce((a, b) => (b.used >= a.used ? b : a)) : own.at(-1);
		return {
			installationId: id,
			account,
			latest: last === undefined ? null : { reset: last.reset, quota: last.quota, used: last.used },
			callers: callerRows
				.filter((row) => row.installation_id === id)
				.map(({ caller, requests }) => ({ caller, requests })),
			// Each window used the most any of its resets reported, and the Worker made the requests counted under any of them.
			outside: runs(own.filter((w) => w.used > 0)).reduce(
				(sum, run) => sum + Math.max(0, Math.max(...run.map((w) => w.used)) - run.reduce((n, w) => n + w.counted, 0)),
				0,
			),
		};
	});
}

/**
 * How far apart, in seconds, GitHub reports resets of one hourly window: its responses name a reset a second or so on
 * from the last, and windows with nothing used whose reset moves with the clock sit beside them, while two windows of
 * one limit reset at least an hour apart. On 2026-12-01 kixel-ai's day of windows came under 941 resets, 42 windows
 * once merged within this.
 */
const JITTER = 120;

/**
 * How long, in seconds after it was sent, a request whose response named no limit may wait for its window: by then
 * every window that could have held it has reset, and every response reporting one has come.
 */
const PLACEABLE = HOUR / 1000 + JITTER + TICKET_LIFE / 1000;

/**
 * `windows`, sorted by reset, grouped as the windows GitHub ran: each run of resets no more than `JITTER` apart is one
 * window. Pass only windows that used something: the empty ones that move with the clock could chain two hours into one.
 */
function runs<W extends { reset: number }>(windows: W[]): W[][] {
	const out: W[][] = [];
	for (const w of windows) {
		const run = out.at(-1);
		if (run !== undefined && w.reset - run[run.length - 1].reset <= JITTER) run.push(w);
		else out.push([w]);
	}
	return out;
}

interface WindowRow {
	installation_id: number;
	reset: number;
	quota: number;
	used: number;
	/** The Worker's own requests in the window. */
	counted: number;
}

/** The points of installations' limits each person's `/forge` reads spent this clock hour and over the last day. */
export async function asked(env: Env): Promise<{ login: string; hour: number; day: number }[]> {
	const installations = await env.DB.prepare(`SELECT id FROM installations`).all<{
		id: number;
	}>();
	const gates = installations.results.map(({ id }) => env.INSTALLATION.get(env.INSTALLATION.idFromName(String(id))));
	const spent = await Promise.all(gates.map((gate) => gate.people()));
	// Only the people who spent, since anyone can sign in.
	const people = await env.DB.prepare(
		"SELECT github_id, login FROM people WHERE github_id IN (SELECT value FROM json_each(?))",
	)
		.bind(JSON.stringify([...new Set(spent.flat().map((s) => s.githubId))]))
		.all<{ github_id: number; login: string }>();
	const logins = new Map(people.results.map((p) => [p.github_id, p.login]));
	const sums = new Map<string, { login: string; hour: number; day: number }>();
	for (const spends of spent)
		for (const { githubId, hour, day } of spends) {
			const login = logins.get(githubId) ?? `#${githubId}`;
			const sum = sums.get(login) ?? { login, hour: 0, day: 0 };
			sum.hour += hour;
			sum.day += day;
			sums.set(login, sum);
		}
	return [...sums.values()].sort((a, b) => b.day - a.day || a.login.localeCompare(b.login));
}
