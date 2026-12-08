import { array, link, string } from "@kixel-ai/quest-core/github/client";

/** How much of a sweep's error `/api/health` reports. */
const ERROR_LIMIT = 500;

/**
 * Queue one new attempt per unsuccessful GUID since the last sweep, including failed retries, returning every GUID in
 * the window with a failed attempt and no `OK` one. A queued retry only enqueues, so its GUID stays unresolved until a
 * later sweep sees it succeed.
 */
export async function redeliver(
	request: (path: string, method: string) => Promise<Response>,
	since: number,
): Promise<string[]> {
	const failed = new Map<string, number>();
	const succeeded = new Set<string>();
	let path: string | undefined = "/app/hook/deliveries?per_page=100";
	while (path) {
		const response = await request(path, "GET");
		if (!response.ok) throw new Error(`list deliveries: HTTP ${response.status}`);
		let older = false;
		for (const attempt of array(await response.json())) {
			if (Date.parse(string(attempt.delivered_at)) < since) {
				older = true;
				continue;
			}
			const guid = string(attempt.guid);
			if (attempt.status === "OK") succeeded.add(guid);
			else if (!failed.has(guid)) {
				if (typeof attempt.id !== "number" || !Number.isSafeInteger(attempt.id))
					throw new Error("invalid delivery id");
				failed.set(guid, attempt.id);
			}
		}
		path = older ? undefined : link(response, "next");
	}
	const unresolved = [...failed].filter(([guid]) => !succeeded.has(guid));
	const failures: unknown[] = [];
	for (const [guid, id] of unresolved) {
		try {
			const response = await request(`/app/hook/deliveries/${id}/attempts`, "POST");
			await response.body?.cancel();
			if (!response.ok) throw new Error(`retry delivery ${guid}: HTTP ${response.status}`);
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length) throw new AggregateError(failures, "GitHub refused redelivery attempts");
	return unresolved.map(([guid]) => guid);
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
			/** The unresolved GUIDs the last successful sweep saw. */
			unresolved: string[];
	  };

/** The sweeps and their latest outcome. */
export interface Recovery {
	state(): RedeliveryState;
	/** Run one sweep now, recording its outcome. */
	sweep(): Promise<void>;
	/** Sweep the retained history now and the elapsed window each hour thereafter. */
	start(): void;
}

const summary = (error: unknown): string => {
	const parts = error instanceof AggregateError ? [error.message, ...error.errors] : [error];
	const text = parts.map((part) => (part instanceof Error ? part.message : String(part))).join("; ");
	return text.length > ERROR_LIMIT ? `${text.slice(0, ERROR_LIMIT)}…` : text;
};

/** Redeliver failed webhook deliveries through the App's `request`. */
export function recovery(request: (path: string, method: string) => Promise<Response>): Recovery {
	let since = 0;
	let state: RedeliveryState = { status: "pending" };
	let unresolved: string[] = [];
	let failures = 0;
	async function sweep() {
		const start = Date.now();
		const sweptAt = new Date(start).toISOString();
		try {
			unresolved = await redeliver(request, since);
			failures = 0;
			state = { status: "ok", sweptAt, unresolved };
			// Overlap the next window past GitHub's 10 s delivery timeout and clock skew, so an attempt still in flight
			// when this sweep listed is seen next time; a GUID that since succeeded is skipped.
			since = start - 300_000;
		} catch (error) {
			console.error("GitHub redelivery sweep failed", error);
			failures++;
			state = {
				status: "error",
				sweptAt,
				failures,
				error: summary(error),
				unresolved,
			};
		}
	}
	return {
		state: () => state,
		sweep,
		start() {
			const loop = () => void sweep().finally(() => setTimeout(loop, 3_600_000));
			loop();
		},
	};
}
