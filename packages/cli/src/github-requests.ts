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

/** A request's route without IDs, such as `GET /repos/kixel-ai/quest/pulls/:n`, or a GraphQL query's first fields. */
export function requestRoute(input: string | URL | Request, init?: RequestInit): string {
	const url = new URL(input instanceof Request ? input.url : input);
	const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
	if (url.pathname === "/graphql" && typeof init?.body === "string") {
		let query = "";
		try {
			query = String((JSON.parse(init.body) as { query?: unknown }).query ?? "");
		} catch {}
		// Skip the operation's own header, `query($owner: String!) {`, to name the fields it reads.
		const fields = [...query.replace(/^[^{]*\{/, "").matchAll(/(\w+)\s*(?:\([^)]*\))?\s*\{/g)]
			.slice(0, 2)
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
 * Count API attempts at the transport boundary, where retries and conditional requests each reach GitHub: a byte in
 * the hour's file, which the sender uploads, and a `<command>\t<route>` line in its `.routes` file, which says what
 * made them.
 */
export function countGitHubRequests(
	fetch: typeof globalThis.fetch,
	env: NodeJS.ProcessEnv,
	now: () => number,
	warn: (message: string) => void,
): typeof globalThis.fetch {
	const dir = directory(env);
	let lastHour: number | undefined;
	let warned = false;
	return ((input, init) => {
		try {
			const at = now();
			const hour = Math.floor(at / REQUEST_HOUR);
			const path = join(dir, String(hour));
			if (lastHour !== hour) {
				observe(dir, at);
				// An older quest on the host may have started the hour's counter, so the routes file marks the hour.
				if (!existsSync(`${path}.routes`)) {
					for (const name of readdirSync(dir)) {
						const named = /^(\d+)(?:\.routes)?$/.exec(name);
						if (named && Number(named[1]) < hour - QUOTA_AGE / REQUEST_HOUR)
							rmSync(join(dir, name), { force: true });
					}
				}
				lastHour = hour;
			}
			// One byte with O_APPEND lets concurrent CLI processes increment without a read-modify-write race, and one
			// short line appends the same way. The count stays a byte per attempt for an older sender on the host.
			appendFileSync(path, ".", { mode: 0o600 });
			appendFileSync(`${path}.routes`, `${command}\t${requestRoute(input, init)}`.slice(0, LINE - 1) + "\n", {
				mode: 0o600,
			});
		} catch (error) {
			if (!warned)
				warn(`could not count GitHub requests: ${error instanceof Error ? error.message : String(error)}`);
			warned = true;
		}
		return fetch(input, init);
	}) as typeof globalThis.fetch;
}

/** Read the completed clock hour before the sample time in epoch milliseconds. */
export function previousGitHubRequests(
	env: NodeJS.ProcessEnv,
	at: number,
): { requests: number; partial?: true } | undefined {
	const dir = directory(env);
	const hour = Math.floor(at / REQUEST_HOUR) - 1;
	const started = observe(dir, at);
	const bytes = statSync(join(dir, String(hour)), { throwIfNoEntry: false })?.size ?? 0;
	const requests = Math.min(bytes, QUOTA_REQUEST_LIMIT);
	if (started <= hour * REQUEST_HOUR) return { requests };
	return requests > 0 ? { requests, partial: true } : undefined;
}
