import {
	appendFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { QUOTA_AGE, QUOTA_REQUEST_LIMIT } from "@kixel-ai/quest-core/core";
import { type Isolation, repositoryMetadata, sensitive, uncharged } from "@kixel-ai/quest-core/github/client";
import { points } from "@kixel-ai/quest-core/github/points";

export const REQUEST_HOUR = 3_600_000;

/** A route line's length cap, so each stays one short append. */
const LINE = 256;

const directory = (env: NodeJS.ProcessEnv) =>
	join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "quest", "github-requests");

function observe(dir: string, at: number): number {
	const marker = join(dir, "started");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!existsSync(marker)) {
		const staged = join(dir, `started.${process.pid}.new`);
		writeFileSync(staged, String(at), { mode: 0o600 });
		try {
			linkSync(staged, marker);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		} finally {
			rmSync(staged, { force: true });
		}
	}
	return Number.parseInt(readFileSync(marker, "utf8"));
}

let command = "-";

/** Name the running command, such as `pr view`, in each request line it records from now on. */
export function attributeGitHubRequests(name: string): void {
	command = name.replace(/\s+/g, " ");
}

/**
 * A request's route without IDs, such as `GET /repos/kixel-ai/quest/pulls/:n`, or a GraphQL query's operation name,
 * else its first three nested fields, so the same repository's queries stay apart.
 */
function requestRoute(input: string | URL | Request, init?: RequestInit): string {
	const url = new URL(input instanceof Request ? input.url : input);
	const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
	if (url.pathname === "/graphql" && typeof init?.body === "string") {
		let query = "";
		try {
			query = String((JSON.parse(init.body) as { query?: unknown }).query ?? "");
		} catch {}
		const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
		if (name) return `${method} /graphql ${name}`;
		// Skip the operation's own header, `query($owner: String!) {`, to name the fields it reads.
		const fields = [...query.replace(/^[^{]*\{/, "").matchAll(/(\w+)\s*(?:\([^)]*\))?\s*\{/g)]
			.slice(0, 3)
			.map((m) => m[1]);
		return `${method} /graphql ${fields.join(".") || "-"}`;
	}
	const parts = url.pathname.split("/");
	const path = parts
		.map((part, i) =>
			/^\d+$/.test(part)
				? ":n"
				: /^[a-f\d]{40}$/i.test(part)
					? ":sha"
					: i === 5 && parts[1] === "repos" && parts[4] === "compare"
						? ":base...:head"
						: part,
		)
		.join("/");
	return `${method} ${path}`;
}

/**
 * What an answer cost: its status and the rate limit GitHub charged it to, such as `200 core`, then a GraphQL query's
 * points by GitHub's formula, as `200 graphql 3`, or ` refused` when GitHub refused it for that spent limit. A 304 and a
 * refusal cost nothing, and an answer without the header names no limit.
 */
async function charge(response: Response, cost: number | undefined): Promise<string> {
	const resource = response.headers.get("x-ratelimit-resource") ?? "-";
	const charged = `${response.status} ${resource}`;
	if (response.status === 304) return charged;
	if (await uncharged(response)) return `${charged} refused`;
	return resource === "graphql" && cost !== undefined ? `${charged} ${cost}` : charged;
}

/**
 * Count API attempts at the transport boundary, where retries and conditional requests each reach GitHub: a byte in
 * the hour's file, which the sender uploads, and, once answered, a `<command>\t<route>\t<status> <resource>` line in
 * its `.routes` file, which says what made them and which were charged (a 304 or a refusal is free), or `error` for
 * no answer, which GitHub may still have charged, as when a timeout aborts a query it already ran. A process that exits
 * mid-request counts the attempt without its line.
 */
export function countGitHubRequests(
	fetch: typeof globalThis.fetch,
	env: NodeJS.ProcessEnv,
	now: () => number,
	warn: (message: string) => void,
	isolation: Isolation = new Map(),
): typeof globalThis.fetch {
	const dir = directory(env);
	let lastHour: number | undefined;
	let warned = false;
	const failed = (error: unknown) => {
		if (!warned) warn(`could not count GitHub requests: ${error instanceof Error ? error.message : String(error)}`);
		warned = true;
	};
	return ((input, init) => {
		let routes: string | undefined;
		try {
			const at = now();
			const hour = Math.floor(at / REQUEST_HOUR);
			const path = join(dir, String(hour));
			if (lastHour !== hour) {
				observe(dir, at);
				// The first process to count in an hour prunes the hours past the quota's age.
				if (!existsSync(path))
					for (const name of readdirSync(dir)) {
						const named = /^(\d+)(?:\.routes)?$/.exec(name);
						if (named && Number(named[1]) < hour - QUOTA_AGE / REQUEST_HOUR)
							rmSync(join(dir, name), { force: true });
					}
				lastHour = hour;
			}
			// One byte with O_APPEND lets concurrent CLI processes increment without a read-modify-write race, and one
			// short line appends the same way. The count stays a byte per attempt for an older sender on the host.
			appendFileSync(path, ".", { mode: 0o600 });
			routes = `${path}.routes`;
		} catch (error) {
			failed(error);
		}
		const by = command;
		const url = new URL(input instanceof Request ? input.url : input);
		const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
		let cost: number | undefined;
		if (routes !== undefined && typeof init?.body === "string" && url.pathname === "/graphql") {
			try {
				cost = points(init.body);
			} catch (error) {
				failed(error);
			}
		}
		const answered = fetch(input, init);
		if (routes === undefined) return answered;
		const file = routes;
		const record = (outcome: string, hidden: boolean) => {
			// A security advisory or a private fork of a public repository is counted without naming it.
			const route = `${by}\t${hidden ? `${method} :private` : requestRoute(input, init)}`;
			try {
				appendFileSync(file, `${route.slice(0, LINE - 2 - outcome.length)}\t${outcome}\n`, { mode: 0o600 });
			} catch (error) {
				failed(error);
			}
		};
		return answered.then(
			async (response) => {
				// A repository's own metadata is what shows it private with a public parent.
				const metadata = method === "GET" && response.ok && repositoryMetadata(url);
				const outcome = await charge(response, cost);
				let body: string | undefined;
				if (metadata) {
					try {
						body = await response.clone().text();
					} catch (error) {
						record("error", true);
						throw error;
					}
				}
				record(outcome, sensitive(url, isolation, body));
				return response;
			},
			(error: unknown) => {
				record("error", sensitive(url, isolation));
				throw error;
			},
		);
	}) as typeof globalThis.fetch;
}

/** Read clock hour `hour` (counted from the epoch), once it has completed, at `now`, epoch ms. */
export function gitHubRequests(
	env: NodeJS.ProcessEnv,
	hour: number,
	now: number,
): { requests: number; partial?: true } | undefined {
	const dir = directory(env);
	const started = observe(dir, now);
	const bytes = statSync(join(dir, String(hour)), { throwIfNoEntry: false })?.size ?? 0;
	const requests = Math.min(bytes, QUOTA_REQUEST_LIMIT);
	if (started <= hour * REQUEST_HOUR) return { requests };
	return requests > 0 ? { requests, partial: true } : undefined;
}
