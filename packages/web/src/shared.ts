import { bounded } from "./bounded";
import type { Api } from "./github";
import { FRESH } from "./reads";
import * as spend from "./spend";
import { Refused } from "./spend";

// The GitHub answers people's `/forge` reads share, held by the repository's object, which hears every webhook for it.
// Identical requests in flight make one, and an answer is served again without a request until a webhook touches what
// it read or it is `FRESH` old. A REST answer a webhook touched is revalidated by its ETag, which GitHub does not charge
// when it answers 304. Only answers younger than `FRESH` are kept, so what a peer can make this hold is bounded by the
// requests their budget lets them send in that time, not by memory. Each request is a spend scope of its own, charged to
// the person who sent it, so it outlives no one waiting for it and holds up no one who stopped waiting.

/** What a request read, as its URL or GraphQL query names it: a repository, and in it only some pull requests, or all. */
interface Tag {
	/** `owner/name` lowercased, or `#id` for a repository a pagination link names by id; null for none. */
	repository: string | null;
	/** The pull requests it read alone, or null when it may have read anything in the repository. */
	pulls: number[] | null;
}

/**
 * A response, read whole so any number of reads can each be handed a copy, unless it is too long to read whole: then
 * its body streams to the one read that takes it, never kept.
 */
interface Answer {
	status: number;
	headers: [string, string][];
	body: string | Streamed;
	/** When the request that read it, or last confirmed it unchanged, was sent: what its age is told from. */
	at: number;
}

/** A body too long to read whole, which only the first read to take it is served. */
class Streamed {
	#stream: ReadableStream<Uint8Array> | null;

	constructor(stream: ReadableStream<Uint8Array>) {
		this.#stream = stream;
	}

	/** The body, to the first read that asks for it; null to any after. */
	take(): ReadableStream<Uint8Array> | null {
		const stream = this.#stream;
		this.#stream = null;
		return stream;
	}
}

interface Kept {
	answer: Answer & { body: string };
	tag: Tag;
	/** When the request that read it whole was sent: it is dropped `FRESH` after. */
	read: number;
	/** A webhook touched what it read since, so it is served only once its ETag confirms it. */
	stale: boolean;
}

/** A request being sent. */
interface Sending {
	tag: Tag;
	/** A webhook touched what it reads after it was sent, so its answer may predate that and is not kept. */
	dropped: boolean;
	/** Aborts its request. */
	signal: AbortSignal | undefined;
}

/** A request being sent that identical requests join. */
interface Flight extends Sending {
	answer: Promise<Answer>;
	/** The reads still waiting for its answer: once every one has given up, the request is aborted. */
	waiting: number;
	abort: AbortController;
}

/** One person's read: what it was served, so its own age can be told, and whether a request of it was refused. */
export class Reading {
	/**
	 * When the oldest answer it was served from memory, or from another's request, was read, or Infinity when every
	 * answer was its own.
	 */
	oldest = Number.POSITIVE_INFINITY;
	/** The keys it asked for, so a read asking again, as a poll does, is answered anew. */
	readonly asked = new Set<string>();
	/** Its first request its asker's budget or the reserve refused; every later one fails with it too. */
	refused: Refused | null = null;

	/**
	 * `live` reads are a watch's: it compares what it reads against a digest of what it saw, so every answer it is given
	 * must be from after it asked. It is sent anew, still revalidating a kept answer by its ETag, and shares nothing.
	 */
	constructor(
		readonly asker: number,
		readonly live = false,
	) {}
}

/** The answers a repository's object shares among people's reads. */
export class Shared {
	readonly #kept = new Map<string, Kept>();
	readonly #flights = new Map<string, Flight>();

	constructor(readonly env: Env) {}

	/**
	 * `api.fetch(input, init)` for `reading`, sharing the answer with every identical request on the same installation:
	 * joining one in flight, serving one kept, or revalidating one a webhook touched by its ETag. A read's second ask for
	 * the same request is sent again rather than served from memory.
	 */
	async fetch(reading: Reading, api: Api, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		if (reading.refused !== null) throw reading.refused;
		const request = new Request(input, init);
		const body = request.method === "GET" ? "" : await request.text();
		const key = JSON.stringify([api.installation, request.method, request.url, request.headers.get("Accept"), body]);
		const tag = tagOf(new URL(request.url), body);
		const again = reading.asked.has(key);
		reading.asked.add(key);
		if (reading.live) {
			// Its own, so it is never kept: a webhook never reaches it to say its answer may be stale.
			const own: Sending = { tag, dropped: true, signal: init?.signal ?? undefined };
			try {
				const answer = await this.#read(reading.asker, api, key, request, body, this.#kept.get(key), own);
				return respond(answer) ?? (await this.#alone(reading, api, request, body, init?.signal));
			} catch (err) {
				if (err instanceof Refused) reading.refused = err;
				throw err;
			}
		}
		for (;;) {
			// Anew each time round, as a flight refused for another's budget may have outlasted a kept answer's age.
			const now = Date.now();
			this.#expire(now);
			const joined = this.#flights.get(key);
			let flight = joined;
			if (flight === undefined) {
				const kept = this.#kept.get(key);
				if (kept !== undefined && !kept.stale && !again && now - kept.read < FRESH) {
					reading.oldest = Math.min(reading.oldest, kept.answer.at);
					return respond(kept.answer);
				}
				// In flight before it is sent, so a webhook from then on drops it.
				const { promise, resolve } = Promise.withResolvers<Answer>();
				const abort = new AbortController();
				const sending: Flight = { answer: promise, tag, dropped: false, waiting: 0, abort, signal: abort.signal };
				this.#flights.set(key, sending);
				resolve(this.#send(reading.asker, api, key, request, body, kept, sending));
				flight = sending;
			}
			try {
				const answer = await this.#wait(key, flight, init?.signal);
				// One too long to read whole streams to one read, so any other that joined it sends its own.
				const served = respond(answer);
				if (served === null) return await this.#alone(reading, api, request, body, init?.signal);
				// Sent by someone else, perhaps before this read began.
				if (joined !== undefined) reading.oldest = Math.min(reading.oldest, answer.at);
				return served;
			} catch (err) {
				if (err instanceof Refused) reading.refused = err;
				throw err;
			}
		}
	}

	/** Sends `request` for `reading` alone, charged to its asker, as for an answer another read took the stream of. */
	#alone(
		reading: Reading,
		api: Api,
		request: Request,
		body: string,
		signal: AbortSignal | null | undefined,
	): Promise<Response> {
		return spend.charged(this.env, { asker: reading.asker }, () =>
			api.fetch(request.url, {
				method: request.method,
				headers: request.headers,
				...(signal ? { signal } : {}),
				...(request.method === "GET" ? {} : { body }),
			}),
		);
	}

	/**
	 * `flight`'s answer, or a failure with `signal`'s reason once it aborts. The asker's own deadline, as a watch's, gives
	 * up on the answer for it alone, and on the request too once no one else waits for it.
	 */
	#wait(key: string, flight: Flight, signal: AbortSignal | null | undefined): Promise<Answer> {
		flight.waiting++;
		if (!signal) return flight.answer;
		const leave = () => {
			if (--flight.waiting > 0) return;
			// Out of reach of the webhooks from now on, so whatever it still reads is not kept.
			flight.dropped = true;
			if (this.#flights.get(key) === flight) this.#flights.delete(key);
			flight.abort.abort(signal.reason);
		};
		if (signal.aborted) {
			leave();
			return Promise.reject(signal.reason);
		}
		return new Promise((resolve, reject) => {
			const abort = () => {
				reject(signal.reason);
				leave();
			};
			signal.addEventListener("abort", abort, { once: true });
			flight.answer.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
		});
	}

	/** Sends `request` as `flight` and ends the flight with it, however many still wait for its answer. */
	async #send(
		asker: number,
		api: Api,
		key: string,
		request: Request,
		body: string,
		kept: Kept | undefined,
		flight: Flight,
	): Promise<Answer> {
		try {
			return await this.#read(asker, api, key, request, body, kept, flight);
		} finally {
			if (this.#flights.get(key) === flight) this.#flights.delete(key);
		}
	}

	/**
	 * Sends `request` charged to `asker`, revalidating `kept` by its ETag when a 304 can show it is still whole, and
	 * keeps a 200 still current.
	 */
	async #read(
		asker: number,
		api: Api,
		key: string,
		request: Request,
		body: string,
		kept: Kept | undefined,
		flight: Sending,
	): Promise<Answer> {
		const headers = new Headers(request.headers);
		const etag =
			request.method === "GET" && kept !== undefined && whole(kept.answer, request.url)
				? new Headers(kept.answer.headers).get("ETag")
				: null;
		if (etag !== null) headers.set("If-None-Match", etag);
		const at = Date.now();
		const { signal } = flight;
		const { res, read } = await spend.charged(this.env, { asker }, async () => {
			const res = await api.fetch(request.url, {
				method: request.method,
				headers,
				...(signal === undefined ? {} : { signal }),
				...(request.method === "GET" ? {} : { body }),
			});
			return { res, read: await bounded(res.body) };
		});
		if (res.status === 304 && kept !== undefined) {
			// Unchanged as of when this was sent: fresh again, unless a webhook came meanwhile.
			const answer = { ...kept.answer, headers: merged(kept.answer.headers, res.headers), at };
			if (!flight.dropped && this.#kept.get(key) === kept) this.#kept.set(key, { ...kept, answer, stale: false });
			return answer;
		}
		const answered = [...res.headers];
		if ("stream" in read) {
			// Never served again, as an answer kept from before would be in its place.
			if (res.status === 200) this.#kept.delete(key);
			return { status: res.status, headers: answered, body: new Streamed(read.stream), at };
		}
		const answer = { status: res.status, headers: answered, body: new TextDecoder().decode(read.whole), at };
		if (res.status === 200 && !flight.dropped && !failed(request.url, answer.body)) {
			// Deleted first, so the map stays oldest first for `#expire`.
			this.#kept.delete(key);
			this.#kept.set(key, { answer, tag: flight.tag, read: at, stale: false });
		}
		return answer;
	}

	/**
	 * Forgets the answers read whole `FRESH` ago or longer, in the order they were kept, up to the first younger one: one
	 * whose request took longer than the next may outlast its age by that difference, but is never served past it.
	 */
	#expire(now: number): void {
		for (const [key, kept] of this.#kept) {
			if (now - kept.read < FRESH) break;
			this.#kept.delete(key);
		}
	}

	/**
	 * A webhook for the repository `own` names, as `owner/name` and `#id`, touched `pulls`, or with "all" every pull
	 * request. Each answer it may have changed, and every request in flight that reads it, stops being served: those
	 * about the pull requests it names, any about the repository as a whole, and every answer from another repository,
	 * such as a pull request's head fork, whose webhooks never come here.
	 */
	drop(own: { name: string; id: number }, pulls: number[] | "all"): void {
		const names = [own.name.toLowerCase(), `#${own.id}`];
		const touched = (tag: Tag) =>
			pulls === "all" ||
			tag.repository === null ||
			!names.includes(tag.repository) ||
			tag.pulls === null ||
			tag.pulls.some((pull) => pulls.includes(pull));
		for (const [key, flight] of this.#flights)
			if (touched(flight.tag)) {
				flight.dropped = true;
				this.#flights.delete(key);
			}
		for (const kept of this.#kept.values()) if (touched(kept.tag)) kept.stale = true;
		this.#expire(Date.now());
	}
}

/** Whether `body` answers a GraphQL query with errors, which GitHub sends as a 200 and may pass, so is never kept. */
function failed(url: string, body: string): boolean {
	if (new URL(url).pathname !== "/graphql") return false;
	try {
		return (JSON.parse(body) as { errors?: unknown }).errors !== undefined;
	} catch {
		return true;
	}
}

/**
 * Whether a 304 can show `answer`, read from `url`, is still whole. A 304 carries no Link header and its ETag covers
 * only the body, so a full last page of a listing, whose next page may since have appeared without changing it, is read
 * whole again instead; a page not full changes when anything joins it.
 */
function whole(answer: Kept["answer"], url: string): boolean {
	if (/<[^>]*>;\s*rel="next"/.test(new Headers(answer.headers).get("Link") ?? "")) return true;
	let rows: unknown;
	try {
		rows = JSON.parse(answer.body);
	} catch {
		return true;
	}
	// GitHub pages 30 rows by default, and at most 100.
	return !Array.isArray(rows) || rows.length < Math.min(Number(new URL(url).searchParams.get("per_page") ?? 30), 100);
}

/** A copy of `answer` as a response of its own, or null for a streamed body another read already took. */
function respond(answer: Kept["answer"]): Response;
function respond(answer: Answer): Response | null;
function respond(answer: Answer): Response | null {
	const body = typeof answer.body === "string" ? answer.body : answer.body.take();
	if (body === null) return null;
	return new Response(answer.status === 204 || answer.status === 205 ? null : body, {
		status: answer.status,
		headers: answer.headers,
	});
}

/** `kept`'s headers under a 304's own, as GitHub's rate limit headers come with it. */
function merged(kept: [string, string][], fresh: Headers): [string, string][] {
	const headers = new Headers(kept);
	fresh.forEach((value, name) => {
		headers.set(name, value);
	});
	return [...headers];
}

/**
 * What a request reads: a REST path's repository, by name or by id, and its pull request or issue; or a GraphQL query's
 * `owner` and `repo` or `name` variables, and the pull requests it names, by a `number` variable or a literal
 * `pullRequest(number: N)`, unless it also lists them. Anything else reads no one repository.
 */
function tagOf(url: URL, body: string): Tag {
	const named = /^\/repos\/([^/]+)\/([^/]+)(?:\/(?:pulls|issues)\/(\d+)(?:\/|$))?/.exec(url.pathname);
	if (named)
		return {
			repository: `${decodeURIComponent(named[1] as string)}/${decodeURIComponent(named[2] as string)}`.toLowerCase(),
			pulls: named[3] === undefined ? null : [Number(named[3])],
		};
	const byId = /^\/repositories\/(\d+)(?:\/|$)/.exec(url.pathname);
	if (byId) return { repository: `#${byId[1]}`, pulls: null };
	if (url.pathname !== "/graphql") return { repository: null, pulls: null };
	const { query, variables = {} } = JSON.parse(body) as { query: string; variables?: Record<string, unknown> };
	const name = variables.repo ?? variables.name;
	const pulls = [...query.matchAll(/\bpullRequest\(number: (\d+)\)/g)].map((match) => Number(match[1]));
	if (typeof variables.number === "number") pulls.push(variables.number);
	return {
		repository:
			typeof variables.owner === "string" && typeof name === "string"
				? `${variables.owner}/${name}`.toLowerCase()
				: null,
		pulls: pulls.length === 0 || !onlyPulls(query) ? null : pulls,
	};
}

/** Whether every field each `repository` in `query` selects is a single pull request, by `pullRequest(number: ...)`. */
function onlyPulls(query: string): boolean {
	// A string argument may hold braces or parentheses, and names no field.
	const text = query.replace(/"""[\s\S]*?"""|"(?:[^"\\]|\\.)*"/g, '""');
	const selections = [...text.matchAll(/\brepository\s*(?:\([^)]*\))?\s*\{/g)];
	if (selections.length === 0) return false;
	return selections.every((selection) => {
		let depth = 0;
		let top = "";
		for (let i = (selection.index as number) + selection[0].length - 1; i < text.length; i++) {
			const c = text[i] as string;
			if (c === "{") depth++;
			else if (c === "}" && --depth === 0) break;
			else if (depth === 1) top += c;
		}
		const fields = top.replace(/\([^)]*\)/g, "").match(/(?:\w+\s*:\s*)?\w+/g) ?? [];
		return fields.length > 0 && fields.every((field) => /^(?:\w+\s*:\s*)?pullRequest$/.test(field));
	});
}
