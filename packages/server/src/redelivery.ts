import { array, link, string } from "@kixel-ai/quest-github/client";
import { type Loop, repeat } from "./shared/background";
import { type Connection, insert, rows } from "./shared/clickhouse";

/** How much of a sweep's error `/api/health` reports. */
const ERROR_LIMIT = 500;
/** The first wait after a sweep fails or leaves a delivery unresolved, past GitHub's 10 s delivery timeout. */
const RETRY_CHECK_MS = 30_000;
/** The wait between sweeps once nothing is unresolved, and the longest one while something is. */
const SWEEP_INTERVAL_MS = 3_600_000;
/**
 * How long GitHub lists a delivery and lets it be redelivered: three days.
 * https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks
 */
const RETENTION_MS = 3 * 24 * 3_600_000;

/** What one sweep saw in its window and which retries GitHub refused. */
interface Sweep {
	/**
	 * GUIDs with a failed attempt and no `OK` one, each with when its earliest listed attempt was made (epoch ms), or
	 * -Infinity once GitHub lists only retries of it, its original attempt having left the retained history.
	 */
	failed: Map<string, number>;
	/** GUIDs with an `OK` attempt. */
	succeeded: string[];
	refused: unknown[];
}

/** Positive decimal integer JSON token for a GitHub webhook delivery ID. */
const DELIVERY_ID = /^[1-9]\d*$/;

function parseDeliveries(text: string): unknown {
	// GitHub's 64-bit delivery IDs exceed Number.MAX_SAFE_INTEGER, so preserve raw integer tokens as bigint before
	// IEEE-754 number parsing rounds the low digits.
	return JSON.parse(text, (key, value, context?: { source?: string }) => {
		if (
			key === "id" &&
			typeof value === "number" &&
			typeof context?.source === "string" &&
			DELIVERY_ID.test(context.source)
		) {
			return BigInt(context.source);
		}
		return value;
	});
}

/**
 * Queue one new attempt per unsuccessful GUID since the last sweep, including failed retries. A queued retry only
 * enqueues, so the caller keeps its GUID unresolved until a later sweep sees it succeed. Fails only when the listing
 * does; refused retries are returned. A GUID that `expired`, given its earliest listed attempt, says is lost is not retried.
 */
export async function redeliver(
	request: (path: string, method: string) => Promise<Response>,
	since: number,
	expired: (guid: string, at: number) => boolean = () => false,
): Promise<Sweep> {
	const attempts = new Map<string, { id: bigint; at: number; original: boolean }>();
	const succeeded = new Set<string>();
	let complete = true;
	let path: string | undefined = "/app/hook/deliveries?per_page=100";
	while (path) {
		const response = await request(path, "GET");
		if (!response.ok) throw new Error(`list deliveries: HTTP ${response.status}`);
		let older = false;
		for (const attempt of array(parseDeliveries(await response.text()))) {
			const at = Date.parse(string(attempt.delivered_at));
			if (Number.isNaN(at)) throw new Error("invalid delivery time");
			if (at < since) {
				older = true;
				complete = false;
				continue;
			}
			const guid = string(attempt.guid);
			if (attempt.status === "OK") succeeded.add(guid);
			else {
				if (typeof attempt.id !== "bigint") throw new Error("invalid delivery id");
				// Listed latest first: retry the latest attempt, dated by the earliest.
				const latest = attempts.get(guid);
				attempts.set(guid, {
					id: latest?.id ?? attempt.id,
					at: Math.min(latest?.at ?? at, at),
					original: latest?.original || attempt.redelivery !== true,
				});
			}
		}
		path = older ? undefined : link(response, "next");
	}
	const failed = new Map<string, number>();
	const refused: unknown[] = [];
	for (const [guid, { id, at: earliest, original }] of attempts) {
		if (succeeded.has(guid)) continue;
		const at = complete && !original ? Number.NEGATIVE_INFINITY : earliest;
		failed.set(guid, at);
		if (expired(guid, at)) continue;
		try {
			const response = await request(`/app/hook/deliveries/${id}/attempts`, "POST");
			await response.body?.cancel();
			if (!response.ok) throw new Error(`retry delivery ${guid}: HTTP ${response.status}`);
		} catch (error) {
			refused.push(error);
		}
	}
	return { failed, succeeded: [...succeeded], refused };
}

/** The redelivery sweeps' latest outcome, as `/api/health` reports it. */
export type RedeliveryState =
	/** No GitHub App is configured, so nothing is swept. */
	| { status: "unconfigured" }
	/** The boot sweep has not finished. */
	| { status: "pending" }
	| {
			status: "ok";
			sweptAt: string;
			unresolved: string[];
			/** GUIDs that failed for GitHub's whole retention window and so are given up as lost. */
			expiredCount: number;
	  }
	| {
			status: "error";
			sweptAt: string;
			/** Sweeps that failed in a row. */
			failures: number;
			error: string;
			/** The unresolved GUIDs as of the last sweep whose listing succeeded. */
			unresolved: string[];
			/** As when `ok`. */
			expiredCount: number;
	  };

/**
 * The sweeps and their latest outcome. They resume the last saved window (initially the retained history) and sweep hourly
 * thereafter. A sweep that fails or leaves a GUID unresolved is followed up after 30 s, doubling up to the hour while
 * that lasts.
 */
export interface Recovery extends Loop {
	state(): RedeliveryState;
	/** Run one sweep now, recording its outcome. */
	sweep(): Promise<void>;
}

const summary = (error: unknown): string => {
	const parts = error instanceof AggregateError ? [error.message, ...error.errors] : [error];
	const text = parts.map((part) => (part instanceof Error ? part.message : String(part))).join("; ");
	return text.length > ERROR_LIMIT ? `${text.slice(0, ERROR_LIMIT)}…` : text;
};

/** Redeliver failed webhook deliveries through the App's `request`. */
export function recovery(
	request: (path: string, method: string) => Promise<Response>,
	now: () => number = Date.now,
	store?: { db: Connection; appId: number },
): Recovery {
	let since = 0;
	let loaded = false;
	let state: RedeliveryState = { status: "pending" };
	// Each GUID's earliest attempt, carried across sweeps: one leaves only once a sweep sees it succeed or it expires,
	// even if its failures fall out of the window.
	const unresolved = new Map<string, number>();
	// Each expired GUID's last sighting. A failed retry made just before a GUID expired is listed after it, so the GUID is
	// remembered until GitHub can no longer list any attempt, which also bounds the map.
	const expired = new Map<string, number>();
	let failures = 0;
	async function load() {
		if (!store || loaded) return;
		const [saved] = await rows<{ since: number; unresolved: Record<string, number>; expired: Record<string, number> }>(
			store.db,
			"SELECT since, unresolved, expired FROM webhook_redelivery_state FINAL WHERE app_id = {app:UInt64}",
			{ param_app: String(store.appId), output_format_json_quote_64bit_integers: "0" },
		);
		if (saved) {
			since = saved.since;
			for (const [guid, at] of Object.entries(saved.unresolved)) unresolved.set(guid, at);
			for (const [guid, seen] of Object.entries(saved.expired)) expired.set(guid, seen);
		}
		loaded = true;
	}
	async function sweep() {
		const start = now();
		const sweptAt = new Date(start).toISOString();
		try {
			await load();
			const cutoff = start - RETENTION_MS;
			const first = (guid: string, at: number) => Math.min(unresolved.get(guid) ?? at, at);
			const { failed, succeeded, refused } = await redeliver(
				request,
				since,
				(guid, at) => expired.has(guid) || first(guid, at) <= cutoff,
			);
			for (const guid of succeeded) {
				unresolved.delete(guid);
				expired.delete(guid);
			}
			for (const [guid, at] of failed)
				if (expired.has(guid)) expired.set(guid, start);
				else unresolved.set(guid, first(guid, at));
			for (const [guid, at] of unresolved) {
				if (at > cutoff) continue;
				unresolved.delete(guid);
				expired.set(guid, start);
				console.error(`giving up webhook delivery ${guid}, which failed until GitHub's redelivery window closed`);
			}
			for (const [guid, seen] of expired) if (seen <= cutoff) expired.delete(guid);
			// Persist even a refused retry's earliest attempt, keeping its listing window open. Otherwise
			// overlap GitHub's 10 s delivery timeout and clock skew so attempts in flight are seen next time.
			const next = refused.length ? since : start - 300_000;
			if (store)
				await insert(store.db, "webhook_redelivery_state", [
					{
						app_id: store.appId,
						since: next,
						unresolved: Object.fromEntries(unresolved),
						expired: Object.fromEntries(expired),
						version: start,
					},
				]);
			if (refused.length) throw new AggregateError(refused, "GitHub refused redelivery attempts");
			since = next;
			failures = 0;
			state = { status: "ok", sweptAt, unresolved: [...unresolved.keys()], expiredCount: expired.size };
		} catch (error) {
			console.error("GitHub redelivery sweep failed", error);
			failures++;
			state = {
				status: "error",
				sweptAt,
				failures,
				error: summary(error),
				unresolved: [...unresolved.keys()],
				expiredCount: expired.size,
			};
		}
	}
	let delay = SWEEP_INTERVAL_MS;
	const sweeps = repeat(async () => {
		const before = [...unresolved.keys()];
		await sweep();
		// Each follow-up retries every failed GUID again, and after a refused retry relists the same window.
		const stuck = failures > 1 || before.some((guid) => unresolved.has(guid));
		if (failures === 0 && unresolved.size === 0) delay = SWEEP_INTERVAL_MS;
		else delay = stuck ? Math.min(delay * 2, SWEEP_INTERVAL_MS) : RETRY_CHECK_MS;
		return delay;
	});
	return { state: () => state, sweep, ...sweeps };
}
