import { array, link, string } from "@kixel-ai/quest-github/client";

/** How much of a sweep's error `/api/health` reports. */
const ERROR_LIMIT = 500;
/** The first wait after a sweep fails or leaves a delivery unresolved, past GitHub's 10 s delivery timeout. */
const RETRY_CHECK_MS = 30_000;
/** The wait between sweeps once nothing is unresolved, and the longest one while something is. */
const SWEEP_INTERVAL_MS = 3_600_000;

/** What one sweep saw in its window and which retries GitHub refused. */
export interface Sweep {
	/** GUIDs with a failed attempt and no `OK` one, each queued for one new attempt. */
	failed: string[];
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
 * does; refused retries are returned.
 */
export async function redeliver(
	request: (path: string, method: string) => Promise<Response>,
	since: number,
): Promise<Sweep> {
	const failed = new Map<string, bigint>();
	const succeeded = new Set<string>();
	let path: string | undefined = "/app/hook/deliveries?per_page=100";
	while (path) {
		const response = await request(path, "GET");
		if (!response.ok) throw new Error(`list deliveries: HTTP ${response.status}`);
		let older = false;
		for (const attempt of array(parseDeliveries(await response.text()))) {
			if (Date.parse(string(attempt.delivered_at)) < since) {
				older = true;
				continue;
			}
			const guid = string(attempt.guid);
			if (attempt.status === "OK") succeeded.add(guid);
			else if (!failed.has(guid)) {
				if (typeof attempt.id !== "bigint") throw new Error("invalid delivery id");
				failed.set(guid, attempt.id);
			}
		}
		path = older ? undefined : link(response, "next");
	}
	const outstanding = [...failed].filter(([guid]) => !succeeded.has(guid));
	const refused: unknown[] = [];
	for (const [guid, id] of outstanding) {
		try {
			const response = await request(`/app/hook/deliveries/${id}/attempts`, "POST");
			await response.body?.cancel();
			if (!response.ok) throw new Error(`retry delivery ${guid}: HTTP ${response.status}`);
		} catch (error) {
			refused.push(error);
		}
	}
	return { failed: outstanding.map(([guid]) => guid), succeeded: [...succeeded], refused };
}

/** The redelivery sweeps' latest outcome, as `/api/health` reports it. */
export type RedeliveryState =
	/** No GitHub App is configured, so nothing is swept. */
	| { status: "unconfigured" }
	/** The boot sweep has not finished. */
	| { status: "pending" }
	| { status: "ok"; sweptAt: string; unresolved: string[] }
	| {
			status: "error";
			sweptAt: string;
			/** Sweeps that failed in a row. */
			failures: number;
			error: string;
			/** The unresolved GUIDs as of the last sweep whose listing succeeded. */
			unresolved: string[];
	  };

/** The sweeps and their latest outcome. */
export interface Recovery {
	state(): RedeliveryState;
	/** Run one sweep now, recording its outcome. */
	sweep(): Promise<void>;
	/**
	 * Sweep the retained history now and the elapsed window each hour thereafter. A sweep that fails or leaves a GUID
	 * unresolved is followed up after 30 s, doubling up to the hour while that lasts.
	 */
	start(): void;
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
): Recovery {
	let since = 0;
	let state: RedeliveryState = { status: "pending" };
	// Carried across sweeps: a GUID leaves only once a sweep sees it succeed, even if its failures fall out of the window.
	const unresolved = new Set<string>();
	let failures = 0;
	async function sweep() {
		const start = now();
		const sweptAt = new Date(start).toISOString();
		try {
			const { failed, succeeded, refused } = await redeliver(request, since);
			for (const guid of succeeded) unresolved.delete(guid);
			for (const guid of failed) unresolved.add(guid);
			// A refused retry keeps the window open, so the next sweep lists and retries it again.
			if (refused.length) throw new AggregateError(refused, "GitHub refused redelivery attempts");
			// Overlap the next window past GitHub's 10 s delivery timeout and clock skew, so an attempt still in flight
			// when this sweep listed is seen next time; a GUID that since succeeded is skipped.
			since = start - 300_000;
			failures = 0;
			state = { status: "ok", sweptAt, unresolved: [...unresolved] };
		} catch (error) {
			console.error("GitHub redelivery sweep failed", error);
			failures++;
			state = { status: "error", sweptAt, failures, error: summary(error), unresolved: [...unresolved] };
		}
	}
	return {
		state: () => state,
		sweep,
		start() {
			let delay = SWEEP_INTERVAL_MS;
			const loop = async () => {
				const before = [...unresolved];
				await sweep();
				// Each follow-up retries every failed GUID again, and after a refused retry relists the same window.
				const stuck = failures > 1 || before.some((guid) => unresolved.has(guid));
				if (failures === 0 && unresolved.size === 0) delay = SWEEP_INTERVAL_MS;
				else delay = stuck ? Math.min(delay * 2, SWEEP_INTERVAL_MS) : RETRY_CHECK_MS;
				setTimeout(loop, delay);
			};
			void loop();
		},
	};
}
