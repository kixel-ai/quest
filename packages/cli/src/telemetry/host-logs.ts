// Uploading an opted-in host's gate runs and agent admission waits, which `quest gate` and `quest admit` log under
// `$XDG_STATE_HOME/quest/host-runs/`, to the ingest server's `POST /ingest/host-metrics`. Each `quest records flush`
// queues what was logged since and posts the queue, which keeps through an outage until a week old.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
	emptyHostMetrics,
	freshHostMetrics,
	HOST_METRICS_LIMITS,
	type HostLogEntry,
	type HostMetricsUpload,
	parseHostLogEntry,
	parseHostMetrics,
} from "@kixel-ai/quest-core/host-metrics";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { logDays, logDirectory } from "../pr/waits";
import { stateDirectory } from "./queue";
import { hostMetricsConsent, hostMetricsEnabled } from "./telemetry-config";
import { type Coverage, coverage, errorDetail, FLUSH_TIMEOUT, ingestTarget, Refused } from "./tokens";
import { INGEST_TOKEN, INGEST_URL } from "./variables";

const HOUR = 3_600_000;
const MIN_BACKOFF = 60_000;
const MAX_BACKOFF = 6 * HOUR;

/** What draining and posting need, replaceable in tests. */
export interface HostLogsDependencies {
	env: NodeJS.ProcessEnv;
	fetch: typeof globalThis.fetch;
	now(): number;
	/** The name this host's entries are filed under. */
	host: string;
}

/** How far a drain read into one log directory's daily files. */
interface Cursor {
	day: string;
	offset: number;
}

type Cursors = Partial<Record<"host-runs", Cursor>>;

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** Where the cursors and queues are kept, which opting out of host metrics removes. */
export const metricsDirectory = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "host-metrics");
const cursorsPath = (env: NodeJS.ProcessEnv) => join(metricsDirectory(env), "cursors.json");
// Kept per ingest URL, so an upload built for a test server is never posted to production, nor the reverse.
const destination = (env: NodeJS.ProcessEnv, url: string) => join(metricsDirectory(env), digest(url));
const queuePath = (env: NodeJS.ProcessEnv, url: string) => join(destination(env, url), "pending");
const retryPath = (env: NodeJS.ProcessEnv, url: string) => join(destination(env, url), "retry.json");
const refusedPath = (env: NodeJS.ProcessEnv, url: string, token: string) =>
	join(metricsDirectory(env), "refused", digest(`${url}\0${token}`));

function writeAtomic(path: string, text: string): void {
	const draft = `${path}.${process.pid}.tmp`;
	writeFileSync(draft, text, { mode: 0o600 });
	renameSync(draft, path);
}

function readJson<T>(path: string): T | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
		throw error;
	}
}

/** Room left in an upload under construction, by entry kind. */
type Lists = Pick<HostMetricsUpload, "gateRuns" | "admitWaits">;

/** Put `entry` into its list, or false when that list or the upload's remaining `budget` of bytes is full. */
function take(lists: Lists, entry: Lists[keyof Lists][number], budget: { bytes: number }): boolean {
	const [list, limit] =
		entry.kind === "gate"
			? [lists.gateRuns, HOST_METRICS_LIMITS.gateRuns]
			: [lists.admitWaits, HOST_METRICS_LIMITS.admitWaits];
	const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
	if (list.length >= limit || bytes > budget.bytes) return false;
	budget.bytes -= bytes;
	(list as HostLogEntry[]).push(entry);
	return true;
}

/** Where a drain stopped, and the lines it passed over as malformed, expired, or oversized, with why the first was. */
interface Drained {
	cursor: Cursor | undefined;
	skipped: number;
	reason?: string;
}

/**
 * The entries of `dir`'s daily logs past `cursor`, into `lists`, and the cursor after the last one taken. Only whole
 * lines count, so a line still being written waits for the next drain; a line that is malformed or older than a
 * week is skipped and counted, as is one too large for an upload of its own. It stops at any other entry `take` refuses,
 * which the next drain takes first.
 */
export function drainLog(
	dir: string,
	cursor: Cursor | undefined,
	now: number,
	lists: Lists,
	budget = { bytes: INGEST["host-metrics"].limit },
): Drained {
	const drained: Drained = { cursor, skipped: 0 };
	for (const day of logDays(dir)) {
		const at = drained.cursor;
		if (at !== undefined && day < at.day) continue;
		let text: Buffer;
		try {
			text = readFileSync(join(dir, `${day}.jsonl`));
		} catch (error) {
			// Past the log's retention since the listing.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		let offset = at?.day === day && at.offset <= text.length ? at.offset : 0;
		for (let end = text.indexOf(10, offset); end !== -1; end = text.indexOf(10, offset)) {
			const line = text.subarray(offset, end).toString("utf8").trim();
			if (line !== "") {
				let entry: HostLogEntry | undefined;
				try {
					entry = parseHostLogEntry(JSON.parse(line), now);
				} catch (error) {
					drained.skipped++;
					drained.reason ??= (error as Error).message;
				}
				// Advance past older cache-savings lines without spending the upload budget.
				if (entry && entry.kind !== "run" && !take(lists, entry, budget)) {
					// With nothing taken, no later drain has more room for it.
					if (lists.gateRuns.length > 0 || lists.admitWaits.length > 0) return { ...drained, cursor: { day, offset } };
					drained.skipped++;
					drained.reason ??= `its ${end - offset} bytes are over the ${budget.bytes} an upload has room for`;
				}
			}
			offset = end + 1;
		}
		drained.cursor = { day, offset };
	}
	return drained;
}

/** What `deps.fetch`'s answer did to the queue. */
type Posted = "sent" | "dropped" | "refused" | "retry";

async function post(
	deps: HostLogsDependencies,
	target: { url: string; token: string },
	body: string,
	lines: string[],
): Promise<{ outcome: Posted; retryAfter?: number }> {
	const endpoint = target.url + INGEST["host-metrics"].path;
	let response: Response;
	try {
		response = await deps.fetch(endpoint, {
			method: "POST",
			headers: { authorization: `Bearer ${target.token}`, "content-type": "application/json" },
			body,
			redirect: "error",
			signal: AbortSignal.timeout(FLUSH_TIMEOUT),
		});
	} catch (error) {
		lines.push(
			`${endpoint} is unreachable, so host metrics stay queued: ${error instanceof Error ? error.message : String(error)}`,
		);
		return { outcome: "retry" };
	}
	if (response.ok) {
		await response.body?.cancel();
		return { outcome: "sent" };
	}
	if (response.status === 401) return { outcome: "refused" };
	if ([400, 409, 413, 422].includes(response.status)) {
		lines.push(
			`${endpoint} refused host metrics (${response.status}), so the upload was dropped${await errorDetail(response)}`,
		);
		return { outcome: "dropped" };
	}
	// A 404 is an ingest server that does not serve host metrics yet; a 5xx or 429, one that cannot now; a 403, a proxy
	// before it, which says nothing of the upload.
	lines.push(`${endpoint} answered ${response.status}, so host metrics stay queued`);
	const after = Number(response.headers.get("retry-after"));
	return { outcome: "retry", retryAfter: Number.isFinite(after) && after > 0 ? after * 1000 : undefined };
}

/** What a coverage list that cannot be read, or cannot answer for a repository named, does to the queue: nothing is posted, since its runs would go unnamed. */
function uncovered(error: Error, lines: string[]): { outcome: Posted } {
	if (error instanceof Refused && error.status === 401) return { outcome: "refused" };
	lines.push(`cannot read which repositories may be named, so host metrics stay queued: ${error.message}`);
	return { outcome: "retry" };
}

/**
 * `upload` with each repository not in `covered`, the lowercase `owner/repo` names the ingest server covers, nulled: only
 * those may be named in host metrics others can read, so an unserved one, such as a private fork's, never leaks. Throws
 * where that is unknown.
 */
function coveredOnly(upload: HostMetricsUpload, covered: Coverage): HostMetricsUpload {
	const name = (repository: string | null) =>
		repository !== null && covered.has(repository.toLowerCase()) ? repository : null;
	return {
		...upload,
		gateRuns: upload.gateRuns.map((run) => ({ ...run, repository: name(run.repository) })),
	};
}

/**
 * Post each queued upload, oldest first, naming only repositories the ingest server covers, after dropping its entries
 * older than a week. A 401 stops posting until the token changes, keeping the queue; another refusal drops that upload;
 * anything else, a coverage list that cannot be read included, backs off, doubling from a minute to six hours or as
 * `Retry-After` says.
 */
async function drainQueue(deps: HostLogsDependencies, target: { url: string; token: string }): Promise<string[]> {
	const { env } = deps;
	const lines: string[] = [];
	const consent = hostMetricsConsent(env);
	if (consent === undefined) return lines;
	const queue = queuePath(env, target.url);
	if (!existsSync(queue)) return lines;
	let retry = readJson<{ next: number; backoff: number }>(retryPath(env, target.url));
	if (retry !== undefined && deps.now() < retry.next) return lines;
	const names = readdirSync(queue)
		.filter((name) => name.endsWith(".json"))
		.sort();
	// Read once a pass, as each upload posts, so a slug logged before its repository's coverage changed follows it.
	const covered = coverage(target, deps.fetch);
	for (const name of names) {
		const path = join(queue, name);
		let upload: HostMetricsUpload;
		try {
			// A previous version may have queued other fields before the upgrade.
			const { host, at, gateRuns, admitWaits } = JSON.parse(readFileSync(path, "utf8")) as HostMetricsUpload;
			const now = deps.now();
			upload = parseHostMetrics(freshHostMetrics({ host, at, gateRuns, admitWaits }, now), now);
		} catch (error) {
			rmSync(path, { force: true });
			lines.push(`dropped the queued host metrics ${name}: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		if (emptyHostMetrics(upload)) {
			rmSync(path, { force: true });
			lines.push(`dropped the queued host metrics ${name}: no recent gate runs or admission waits`);
			continue;
		}
		let body: string | Error;
		try {
			body = JSON.stringify(coveredOnly(upload, await covered()));
		} catch (error) {
			body = error as Error;
		}
		let pending: ReturnType<typeof post> | undefined;
		await consent(() => {
			pending = body instanceof Error ? Promise.resolve(uncovered(body, lines)) : post(deps, target, body, lines);
			void pending.catch(() => {});
		});
		if (!pending) return lines;
		const { outcome, retryAfter } = await pending;
		const settled = outcome === "sent" || outcome === "dropped";
		await consent(() => {
			if (settled) {
				rmSync(path, { force: true });
				rmSync(retryPath(env, target.url), { force: true });
				retry = undefined;
				if (outcome === "sent") lines.push(`sent host metrics ${name} to ${target.url}/ingest/host-metrics`);
			} else if (outcome === "refused") {
				// A target replaced while the post was in flight, by a new token or another server, keeps the queue for when
				// this server and a working token return.
				const now = ingestTarget(env);
				if (now?.url !== target.url || now.token !== target.token) return;
				mkdirSync(join(metricsDirectory(env), "refused"), { recursive: true, mode: 0o700 });
				writeFileSync(refusedPath(env, target.url, target.token), "");
				rmSync(retryPath(env, target.url), { force: true });
				lines.push(
					`${target.url} refused this host's ingest token (401), so host metrics stay queued until the ingest token (QUEST_INGEST_TOKEN or ingest.json) changes`,
				);
			} else {
				const backoff = Math.min(MAX_BACKOFF, retry === undefined ? MIN_BACKOFF : retry.backoff * 2);
				writeAtomic(
					retryPath(env, target.url),
					JSON.stringify({ next: deps.now() + Math.max(backoff, retryAfter ?? 0), backoff }),
				);
			}
		});
		if (!settled) break;
	}
	return lines;
}

/**
 * With host metrics on and an ingest server named, queue the entries logged since the last pass, then post what is
 * queued. With host metrics off it does nothing but remove what an earlier pass queued. Returns what happened, a line
 * each, for the flush's log.
 */
export async function hostLogsPass(deps: HostLogsDependencies): Promise<string[]> {
	const { env } = deps;
	const consent = hostMetricsConsent(env);
	if (consent === undefined) {
		// A config.json that cannot be read throws here instead of reading as an opt-out, which would drop the cursors
		// and resend every logged entry once fixed. Opting out through setup clears the logs with them.
		if (hostMetricsEnabled(env)) return [];
		rmSync(metricsDirectory(env), { recursive: true, force: true });
		return [];
	}
	const target = ingestTarget(env);
	if (target === null) {
		const marker = join(metricsDirectory(env), "untargeted");
		if (existsSync(marker)) return [];
		mkdirSync(metricsDirectory(env), { recursive: true, mode: 0o700 });
		writeFileSync(marker, "");
		return [
			`host metrics are on, but neither ${INGEST_URL} and ${INGEST_TOKEN} in the flush's environment nor ingest.json name an ingest server, so gate runs and admission waits stay logged on this host`,
		];
	}
	rmSync(join(metricsDirectory(env), "untargeted"), { force: true });
	if (existsSync(refusedPath(env, target.url, target.token))) return [];
	const now = deps.now();
	const cursors = readJson<Cursors>(cursorsPath(env)) ?? {};
	const upload: HostMetricsUpload = { host: deps.host, at: new Date(now).toISOString(), gateRuns: [], admitWaits: [] };
	const budget = { bytes: INGEST["host-metrics"].limit - Buffer.byteLength(JSON.stringify(upload)) };
	const { cursor, skipped, reason } = drainLog(
		logDirectory("host-runs", env),
		cursors["host-runs"],
		now,
		upload,
		budget,
	);
	cursors["host-runs"] = cursor;
	await consent(() => {
		mkdirSync(metricsDirectory(env), { recursive: true, mode: 0o700 });
		if (!emptyHostMetrics(upload)) {
			const queue = queuePath(env, target.url);
			mkdirSync(queue, { recursive: true, mode: 0o700 });
			// Sorts by when it was queued, and never replaces one queued in the same millisecond.
			writeAtomic(join(queue, `${now}-${randomUUID()}.json`), JSON.stringify(upload));
		}
		writeAtomic(cursorsPath(env), JSON.stringify(cursors));
	});
	const lines = await drainQueue(deps, target);
	if (skipped > 0)
		lines.unshift(`skipped ${skipped} malformed, expired, or oversized host-runs log lines, the first since ${reason}`);
	return lines;
}
