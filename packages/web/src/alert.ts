import { DurableObject, env, waitUntil } from "cloudflare:workers";

// Paging: an error the Worker logs that means D1 is overloaded, and a request that fails with an error no route handled,
// post to the maintainer's alert channel, each kind at most once an hour. Watching the log catches an overload wherever it
// surfaces, a request's error handler or a background job that logs and retries; the page goes through a Durable Object,
// not D1, which is the store that is down.

/** How long after a page another of its kind stays quiet: a failure lasts seconds, but the loads that cause it repeat. */
export const QUIET = 60 * 60 * 1000;

/** D1's error when a database spent its resources for a 10 second window, as of 2026-11; anchored, since other logged
 * errors carry text from GitHub or a mirror target, which could otherwise fake a page and mute the real one. */
const OVERLOADED = /^D1_ERROR: D1 DB is overloaded/;

/** The error, among `err` and those it wraps, that says D1 is overloaded; null when none does. */
export function overloaded(err: unknown, depth = 0): Error | null {
	if (depth > 8) return null;
	if (Array.isArray(err)) {
		for (const inner of err) {
			const found = overloaded(inner, depth + 1);
			if (found) return found;
		}
		return null;
	}
	if (!(err instanceof Error)) return null;
	if (OVERLOADED.test(err.message)) return err;
	for (const inner of err instanceof AggregateError ? [err.cause, ...err.errors] : [err.cause]) {
		const found = overloaded(inner, depth + 1);
		if (found) return found;
	}
	return null;
}

const log = console.error.bind(console);

/** Makes every error the Worker logs page when it says D1 is overloaded, and keep its message; call once, as the Worker
 * loads. */
export function watch(): void {
	console.error = (...args: unknown[]) => {
		log(...args.map((arg) => (arg instanceof Error ? describe(arg) : arg)));
		for (const arg of args) report(arg);
	};
}

/** An error as text: its name and message, its stack frames, then each error it wraps or aggregates the same way.
 * Workers Logs keeps only the frames of an Error logged as an object, which leaves out what failed. */
export function describe(err: Error, depth = 0): string {
	const frames = (err.stack ?? "").split("\n").filter((line) => line.trimStart().startsWith("at "));
	const lines = [`${err.name}: ${err.message}`, ...frames];
	if (depth < 8) {
		const inner = err instanceof AggregateError ? [err.cause, ...err.errors] : [err.cause];
		for (const e of inner) if (e instanceof Error) lines.push(`caused by ${describe(e, depth + 1)}`);
	}
	return lines.join("\n");
}

/** Pages, beside the work under way, when an error says D1 is overloaded; never throws, as the work already failed. */
export function report(err: unknown): void {
	const found = overloaded(err);
	if (!found) return;
	try {
		const pager = env.PAGER.get(env.PAGER.idFromName("pager"));
		waitUntil(pager.page("overload", found.message, Date.now()).catch((e) => log("paging a D1 overload failed:", e)));
	} catch (e) {
		log("paging a D1 overload failed:", e);
	}
}

/** What a failed request tells the maintainer: enough to find it in the Worker's logs, never sent to the client. */
export type Failure = {
	route: string;
	version: string;
	ray: string | undefined;
	error: unknown;
	/** Which pager it goes to: the Nix cache's has a quiet hour of its own, so an outage of one never mutes the other. */
	pager?: "site" | "nix";
};

/** Pages, beside the request, that it failed with an error no route handled, unless D1 is overloaded, which logging the
 * error already pages; never throws, as the request already failed. */
export function reportRequest(failure: Failure): void {
	if (overloaded(failure.error)) return;
	const { route, version, ray, error, pager: which = "site" } = failure;
	const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	try {
		const pager = env.PAGER.get(env.PAGER.idFromName(which === "nix" ? "pager:nix" : "pager"));
		const detail = `route ${route}, version ${version}, ray ${ray ?? "none"}\n${text}`;
		waitUntil(pager.page("request", detail, Date.now()).catch((e) => log("paging a failed request failed:", e)));
	} catch (e) {
		log("paging a failed request failed:", e);
	}
}

/** Pages when `work` rejects because D1 is overloaded, then rejects the same way: for work whose failure the runtime logs
 * without `console.error`, such as a Durable Object alarm. */
export function checked<T>(work: Promise<T>): Promise<T> {
	return work.catch((err) => {
		report(err);
		throw err;
	});
}

const HEADLINES = {
	overload: "D1 is overloaded**, so every page and webhook fails until the window passes.",
	request:
		"a request failed with an error no route handled**, so a route or an object is broken until the next deploy fixes it.",
} as const;

/** What a page is about; each kind has its own quiet hour, so one never mutes the other. */
export type Kind = keyof typeof HEADLINES;

/**
 * An object that remembers when it last paged each kind, so a burst of failed requests sends one message: the site's,
 * or the Nix cache's, kept apart so an outage of one never mutes the other.
 */
export class Pager extends DurableObject<Env> {
	/** Posts the detail to the alert webhook unless a page of the kind went out within `QUIET`; returns whether it posted. */
	async page(kind: Kind, detail: string, now: number): Promise<boolean> {
		const kv = this.ctx.storage.kv;
		// The overload's key predates the kinds, so its quiet hour survives the deploy that added them.
		const key = kind === "overload" ? "last" : `last:${kind}`;
		const last = kv.get<number>(key);
		if (last !== undefined && now - last < QUIET) return false;
		// Taken before posting, so errors arriving while the post is in flight stay quiet.
		kv.put(key, now);
		try {
			await post(this.env.ALERT_WEBHOOK, kind, detail);
		} catch (err) {
			if (last === undefined) kv.delete(key);
			else kv.put(key, last);
			throw err;
		}
		return true;
	}
}

/** Sends one message to a Discord webhook. */
async function post(webhook: string | undefined, kind: Kind, detail: string): Promise<void> {
	if (!webhook?.startsWith("https://")) throw new Error("ALERT_WEBHOOK is not set to an https Discord webhook URL");
	const content = `**kixel.quest: ${HEADLINES[kind]}\n\`\`\`\n${detail.slice(0, 1500).replaceAll("`", "'")}\n\`\`\``;
	const res = await fetch(webhook, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
	});
	if (!res.ok) throw new Error(`the alert webhook answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
}
