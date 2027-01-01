// Sending each session's record to Kixel Quest, for each repository it serves. The lifecycle hooks only queue it (see queue.ts);
// `quest records flush` (see flush.ts) rebuilds each queued session's record, with its sub-agents', and posts them,
// keeping what failed for the next flush, and revisits sent sessions once a new token-max or catalog may price
// what its record could not. A record replaces its earlier copy, so a resend never doubles.

import { existsSync, rmSync, statSync } from "node:fs";
import { setPriority } from "node:os";
import { join } from "node:path";
import type { Repository } from "@kixel-ai/quest-core/forge";
import type { GitHubDependencies, GitHubReader } from "@kixel-ai/quest-github/client";
import type { LoggedWait } from "../pr/waits";
import { ROUTING_AGE } from "../review/routing";
import { Interrupted } from "../sys/interrupt";
import type { Target } from "../sys/user-config";
import { prepare } from "./destinations";
import { fetchPrices, type PriceCatalog } from "./prices";
import { refusal, refuse, requestFlush, stateDirectory, writeFailure } from "./queue";
import { type QueuedStop, queuedByUrl, recorded, repricedStops, settle } from "./repricing";
import { sendTo } from "./send-group";
import { type Session, TOKEN_MAX_TIMEOUT } from "./sessions";
import { coverage, ingestTarget, Refused, telemetryRecovery, telemetryToken } from "./tokens";

export { BACKOFF_START, backOff, clearBackoff, nextRetry, readBackoff } from "./backoff";
export { HEARTBEAT_INTERVAL, heartbeat } from "./heartbeat";
export { reportIncident } from "./incident";
export { postIngest } from "./uploader";

/** What a records pass reads and posts with. */
export interface SendDependencies {
	env: NodeJS.ProcessEnv;
	github(): GitHubDependencies;
	/** Read each repository with its brokered App token when one covers it. */
	reader?: (repository: Repository) => Promise<GitHubReader>;
	/** token-max's sessions on this host since an instant, priced with `prices`, or null when it is not installed. */
	sessions(
		prices: PriceCatalog,
		since: Date,
		only?: { roots: readonly string[] },
		options?: { timeout?: number },
	): Promise<Session[] | null>;
	/** What `sessions` prices with, its token-max version and `prices`, or null when token-max is not installed. */
	pricingKey(prices: PriceCatalog): Promise<string | null>;
	waits(since: number): LoggedWait[];
	fetch: typeof globalThis.fetch;
	now(): number;
	/** A failing group's first wait. */
	interval: number;
}

/** The outcome of one upload. */
interface Sent {
	endpoint: string;
	repository: string;
	records: number;
	/** The endpoint refused the upload's token. */
	refused: boolean;
}

/**
 * Send queued sessions to their configured destination. Mismatched ingest queues wait. Other failures leave the
 * stops queued, record the failure for the stop hook, and throw. Stops queued during an upload wait for the next pass.
 * `log` is told each note left for the stop hook.
 */
export async function sendPass(deps: SendDependencies, log: (line: string) => void = () => {}): Promise<Sent[]> {
	const dir = stateDirectory(deps.env);
	try {
		return await sendOnce(deps, dir, log);
	} catch (error) {
		if (error instanceof Interrupted) throw error;
		writeFailure(
			deps.env,
			`session record processing failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		throw error;
	}
}

/** The sessions this host has stops queued for, as `harness\0session`. */
export function queuedSessions(env: NodeJS.ProcessEnv): Set<string> {
	const dir = stateDirectory(env);
	// A host that never flushed has no queue yet.
	if (!existsSync(join(dir, "pending"))) return new Set();
	const { byUrl, corrupt } = queuedByUrl(dir);
	if (corrupt.length) writeFailure(env, corrupt.join("; "));
	const stops = [...byUrl.values()].flat();
	return new Set(stops.map(({ pending }) => `${pending.harness}\0${pending.session}`));
}

/** What a pass prices sessions with, each looked up on first use and then kept, so one pass uses one catalog. */
export interface Pricing {
	catalog(): Promise<PriceCatalog>;
	/** Its {@link SendDependencies.pricingKey}, or null after reporting why it is unknown. */
	key(): Promise<string | null>;
}

export interface Pass {
	fresh: Set<string>;
	missingTokenMax: boolean;
	sent: Sent[];
	failures: (string | { message: string; deadline: number })[];
	notes: string[];
}

async function sendOnce(deps: SendDependencies, dir: string, log: (line: string) => void): Promise<Sent[]> {
	const out: Pass = { fresh: new Set(), missingTokenMax: false, sent: [], failures: [], notes: [] };
	let due = false;
	// One read of the ingest settings routes and authorizes the whole pass, so an `ingest.json` edit mid-pass cannot
	// pair one version's destination with another's token; the next pass follows the edit.
	const target = ingestTarget(deps.env);
	const { byUrl, corrupt } = queuedByUrl(dir);
	out.notes.push(...corrupt);
	for (const url of byUrl.keys()) {
		if (target && url === `${target.url}/ingest`) continue;
		out.notes.push(
			`session records queued for ${url} wait, since this flush posts to ${target ? `${target.url}/ingest` : "no ingest server"}; give every flush the same QUEST_INGEST_URL and QUEST_INGEST_TOKEN as the hooks, or set neither and use ingest.json`,
		);
	}
	if (target) {
		const url = `${target.url}/ingest`;
		const queued = byUrl.get(url) ?? [];
		if (existsSync(refusal(deps.env, url, target.token))) {
			// Kept for the replacement token as long as the routing their records need is.
			for (const q of queued) if (deps.now() - statSync(q.path).mtimeMs > ROUTING_AGE) settle(q);
		} else {
			due = await sendLanes(deps, target, queued, out, log);
		}
	}
	// A pass with nothing to say leaves the last failure for the stop hook, which a quiet group's backoff still owes.
	return due || out.failures.length || out.notes.length ? finish(deps, dir, out, log) : out.sent;
}

async function sendLanes(
	deps: SendDependencies,
	target: Target,
	queued: QueuedStop[],
	out: Pass,
	log: (line: string) => void,
): Promise<boolean> {
	const passDeadline = deps.now() + TOKEN_MAX_TIMEOUT;
	const url = `${target.url}/ingest`;
	const { token } = target;
	const served = coverage(target, deps.fetch);
	let catalog: Promise<PriceCatalog> | undefined;
	let key: Promise<string | null> | undefined;
	const prices: Pricing = {
		catalog: () => (catalog ??= fetchPrices(deps, target, log)),
		// A failed version probe must not prevent an otherwise working sessions export.
		key: () =>
			(key ??= prices
				.catalog()
				.then(deps.pricingKey)
				.catch((error) => {
					if (error instanceof Interrupted || (error instanceof Refused && error.status === 401)) throw error;
					out.failures.push(String(error));
					return null;
				})),
	};
	let refused = false;
	const refuseAll = (repository?: string, records = 0) => {
		refused = true;
		if (telemetryToken(url, deps.env) !== token) return;
		refuse(deps.env, url, token);
		out.notes.push(
			`${url} refused this host's token (401), so it is sent no more session records until ${telemetryRecovery}`,
		);
		if (repository) out.sent.push({ endpoint: `${url}/records`, repository, records, refused: true });
	};

	// A legacy resend must not overwrite a newer stop for the same session and route after
	// the first upload. Keep its review pin, but never use its start to widen the fresh scan.
	const sessionKey = ({ groupId, pending }: QueuedStop) => JSON.stringify([groupId, pending.harness, pending.session]);
	const fresh = queued.filter((q) => q.lane === "fresh");
	const byKey = new Map(fresh.map((q) => [sessionKey(q), q]));
	const legacy = queued.filter((q) => {
		if (q.lane === "fresh") return false;
		const newer = byKey.get(sessionKey(q));
		if (!newer) return true;
		if (recorded(q.pending) && !recorded(newer.pending)) newer.pending.reviewed = q.pending.reviewed;
		newer.superseded ??= [];
		newer.superseded.push(q.path);
		return false;
	});
	let due = false;
	for (const lane of ["fresh", "reprice"] as const) {
		if (refused || out.missingTokenMax || existsSync(refusal(deps.env, url, token))) break;
		let stops = fresh;
		try {
			if (lane === "reprice") {
				stops = legacy.concat(await repricedStops(deps, url, prices, queued, out));
				if (stops.length && deps.now() >= passDeadline) {
					requestFlush(deps.env);
					break;
				}
			}
			if (!stops.length) continue;
			const ready = await prepare(deps, { url, token, served, refuseAll, lane }, stops, out);
			if (ready) {
				due = true;
				await sendTo(deps, ready, prices, out, passDeadline);
			}
		} catch (error) {
			if (error instanceof Interrupted) throw error;
			if (error instanceof Refused && error.status === 401) refuseAll();
			else out.failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return due;
}

function failureText(failures: Pass["failures"], now: number): string {
	return failures
		.map((failure) => {
			if (typeof failure === "string") return failure;
			const minutes = Math.max(1, Math.ceil((failure.deadline - now) / 60_000));
			return `${failure.message} (tried again by the first flush after ${minutes} minute${minutes === 1 ? "" : "s"})`;
		})
		.join("; ");
}

/** End a pass: throw its failures, else leave its notes for the stop hook to say, or clear the last failure. */
function finish(
	deps: SendDependencies,
	dir: string,
	{ sent, failures, notes }: Pass,
	log: (line: string) => void,
): Sent[] {
	if (failures.length) throw new Error([...notes, failureText(failures, deps.now())].join("; "));
	if (notes.length) writeFailure(deps.env, notes.join("; "));
	else rmSync(join(dir, "failure"), { force: true });
	for (const note of notes) log(note);
	return sent;
}

/** Lower this process's priority, since a flush works in the background. */
export function background(): void {
	try {
		setPriority(19);
	} catch {
		// A host that refuses only leaves it at normal priority.
	}
}
