import { ingestTarget } from "@kixel-ai/quest-cli/telemetry/tokens";
import { parseCheckSpec } from "@kixel-ai/quest-github/checks";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import {
	QUEUE_FAILURE_LIMIT,
	QUEUE_NAME_LIMIT,
	QUEUE_REASON_LIMIT,
	type QueueEvent,
	type QueueFailure,
	type QueueSnapshot,
	type QueueUpload,
} from "@kixel-ai/quest-protocol/queue";
import { requestSignal } from "@kixel-ai/quest-protocol/request";
import { IDLE_DELAY, interrupted } from "./land-daemon";
import type { FailedJob } from "./land-watch";

/** The longest wait before trying a refused token again unchanged, as after the server lost and regained it. */
const REFUSED_MAX_DELAY = 60 * IDLE_DELAY;

const cut = (name: string) => name.slice(0, QUEUE_NAME_LIMIT);

/** A build's failing jobs as a dropped event carries them, cut to the post's limits. */
const failures = (jobs: FailedJob[], extra: QueueFailure[] = []): QueueFailure[] =>
	[
		...jobs.map(({ workflow, name, step, units = [], telemetryUnits }) => ({
			workflow: cut(workflow),
			job: cut(name),
			step: step ? cut(step) : null,
			units: (telemetryUnits ?? units).slice(0, QUEUE_FAILURE_LIMIT).map(cut),
		})),
		...extra,
	].slice(0, QUEUE_FAILURE_LIMIT);

/** A required check with no Actions job, represented only in queue telemetry. */
export const requiredCheckFailures = (names: string[], jobs: Pick<FailedJob, "name">[] = []): QueueFailure[] => {
	const normalize = (name: string) =>
		parseCheckSpec(name.replace(/ \((?:failure|neutral|skipped), not success\)$/, "")).name;
	const reported = new Set(jobs.map(({ name }) => normalize(name)));
	return names
		.filter((name) => {
			const check = normalize(name);
			if (reported.has(check)) return false;
			const listed = /^.+?\.ya?ml \((.+)\)$/.exec(check)?.[1];
			return !listed || !(reported.has(listed) || listed.split(", ").every((job) => reported.has(job)));
		})
		.map((name) => ({ workflow: "Required checks", job: cut(name), step: null, units: [cut(name)] }));
};

/**
 * Report observed transitions without making queue progress depend on the visibility server. `repositoryId` reads the
 * repository's GitHub ID, once, when the first event posts, so landing never waits on it.
 */
export function queueReporter(
	repository: string,
	repositoryId: () => Promise<number>,
	base: string,
	env: NodeJS.ProcessEnv,
	deps: { signal?: AbortSignal; fetch: typeof fetch; now(): number; warn(line: string): void },
) {
	const configured = ingestTarget(env);
	if (!configured) return undefined;
	let target = configured;
	const active = new Map<number, { candidate: string; state: QueueEvent["state"]; since: number }>();
	/** Set while the server refuses the token: when to try it again unchanged, after a wait doubling each time. */
	let refused: { until: number; delay: number } | undefined;
	/** The token the server lets post events but no snapshots. */
	let snapshotRefused: string | undefined;
	let id: Promise<number> | undefined;
	/** Read the token again, as one rotated in `ingest.json`. Returns whether it changed, which lifts every refusal. */
	const reload = (): boolean => {
		let next: typeof target | null;
		try {
			next = ingestTarget(env);
		} catch {
			// Caught mid-write or misconfigured since: the token in use stays until a good one replaces it.
			return false;
		}
		if (!next || (next.url === target.url && next.token === target.token)) return false;
		target = next;
		refused = snapshotRefused = undefined;
		return true;
	};
	/** Whether a post may be tried: always, unless the server refused this token and its wait is not over. */
	const open = (): boolean => !deps.signal?.aborted && (!refused || reload() || deps.now() >= refused.until);
	/** Post `body`, warning of a failure, and return whether the server took it. */
	const post = (body: Omit<QueueUpload, "repositoryId">): Promise<boolean> =>
		(async () => {
			// A failed read is read again by the next event, rather than failing every post until a restart.
			id ??= repositoryId().catch((error: unknown) => {
				id = undefined;
				throw error;
			});
			const posted = { repositoryId: await id, ...body };
			const send = () => {
				used = target;
				return deps.fetch(used.url + INGEST.queue.path, {
					method: "POST",
					redirect: "error",
					signal: requestSignal(10_000, deps.signal),
					headers: { authorization: `Bearer ${used.token}`, "content-type": "application/json" },
					body: JSON.stringify(posted),
				});
			};
			let used = target;
			let response = await send();
			// A token rotated since the last post delivers this one too, whichever post noticed first.
			if (response.status === 401 && (used !== target || reload())) {
				await response.body?.cancel();
				response = await send();
			}
			if (used === target) {
				if (response.status === 401) {
					// Posts sent together are one refusal.
					const waiting = refused && deps.now() < refused.until;
					const delay = refused ? Math.min(refused.delay * 2, REFUSED_MAX_DELAY) : IDLE_DELAY;
					if (!waiting) refused = { until: deps.now() + delay, delay };
				} else if (response.ok) refused = undefined;
				if (response.status === 403 && body.snapshot) snapshotRefused = used.token;
			}
			await response.body?.cancel();
			if (response.status === 422) {
				deps.warn(`quest land: posting queue ${body.snapshot ? "snapshot" : "event"} refused permanently (HTTP 422)`);
				return true;
			}
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			return true;
		})().catch((error: unknown) => {
			if (deps.signal?.aborted && interrupted(error)) return false;
			deps.warn(`quest land: posting queue ${body.snapshot ? "snapshot" : "event"} failed: ${String(error)}`);
			return false;
		});
	/** Move `number` to `state` in the timings, returning the event that says so. */
	const transition = (number: number, candidate: string, state: QueueEvent["state"]): QueueEvent => {
		const last = active.get(number);
		const now = deps.now();
		// An older candidate's outcome, resolved late, leaves a newer candidate's timing alone.
		if (state !== "landed" && state !== "dropped") active.set(number, { candidate, state, since: now });
		else if (last?.candidate === candidate) active.delete(number);
		return {
			repository: repository.toLowerCase(),
			base,
			number,
			candidate,
			state,
			at: new Date(now).toISOString(),
			durationMs: last?.candidate === candidate ? Math.max(0, now - last.since) : null,
			reason: null,
		};
	};
	/**
	 * Post a candidate's change of state. A drop returns a function that adds failing jobs read after it: the same event
	 * posted again once the first post settles, since `queue_events` keeps the newest row for a key.
	 */
	const report = (
		number: number,
		candidate: string,
		state: QueueEvent["state"],
		{
			reason,
			jobs = [],
			failures: extra = [],
		}: { reason?: string; jobs?: FailedJob[]; failures?: QueueFailure[] } = {},
	): ((jobs: FailedJob[]) => Promise<void>) | undefined => {
		if (!open()) return;
		const last = active.get(number);
		if (last?.candidate === candidate && last.state === state) return;
		const event: QueueEvent = {
			...transition(number, candidate, state),
			reason: reason?.slice(0, QUEUE_REASON_LIMIT) ?? null,
			...(jobs.length || extra.length ? { failures: failures(jobs, extra) } : {}),
		};
		const sent = post({ events: [event] });
		if (state !== "dropped") return;
		return async (late) => {
			if (!late.length) return;
			await sent;
			if (open()) await post({ events: [{ ...event, failures: failures(late, extra) }] });
		};
	};
	/** The landing of `candidate` as `commit`, for the queue to keep until {@link deliver} says the server took it. */
	const landed = (number: number, candidate: string, commit: string): QueueEvent => ({
		...transition(number, candidate, "landed"),
		commit,
	});
	const landingKey = ({ number, candidate, at }: QueueEvent) => `${number} ${candidate} ${at}`;
	const taken = new Set<string>();
	let delivering = false;
	/**
	 * Post `landings` in the background, unless an earlier call still does, and return those the server has not taken
	 * yet, for the caller to pass again. Each posts alone, so one the server refuses holds up no other.
	 */
	const deliver = (landings: QueueEvent[]): QueueEvent[] => {
		const left = landings.filter((event) => !taken.has(landingKey(event)));
		taken.clear();
		if (left.length === 0 || delivering) return left;
		delivering = true;
		void (async () => {
			for (const event of left) {
				if (!open()) break;
				if (await post({ events: [event] })) taken.add(landingKey(event));
			}
			delivering = false;
		})();
		return left;
	};
	// Full passes run at least once a minute. A fast active poll only posts changes.
	let last: { at: number; key: string } | undefined;
	let eligible = new Map<number, { pick: string; since: number }>();
	const snapshot = (
		picks: ({ number: number; testing: boolean } & ({ enqueuedAt: string } | { pick: string; started?: string }))[],
	) => {
		if (!open() || (snapshotRefused !== undefined && !reload())) return;
		const now = deps.now();
		const observed = new Map<number, { pick: string; since: number }>();
		const entries = picks.map<QueueSnapshot["entries"][number]>((pick) => {
			const { number, testing } = pick;
			// Native auto-merge can be armed long before approval. Only age a continuous eligible pick.
			const prior = eligible.get(number);
			const started = "started" in pick && pick.started ? Date.parse(pick.started) : undefined;
			let queued: number;
			if ("enqueuedAt" in pick) queued = Math.min(now, Date.parse(pick.enqueuedAt));
			else {
				queued = Math.min(now, prior?.pick === pick.pick ? prior.since : (started ?? now));
				observed.set(number, { pick: pick.pick, since: queued });
			}
			const entry = { number, enqueuedAt: new Date(queued).toISOString() };
			if (!testing) return { ...entry, state: "queued" };
			const since = started ?? active.get(number)?.since ?? now;
			return {
				...entry,
				state: "testing",
				testingSince: new Date(Math.max(queued, Math.min(now, since))).toISOString(),
			};
		});
		eligible = observed;
		const key = JSON.stringify(entries);
		if (last && last.key === key && now >= last.at && now - last.at < 60_000) return;
		last = { key, at: now };
		void post({
			events: [],
			snapshot: { repository: repository.toLowerCase(), base, at: new Date(now).toISOString(), entries },
		});
	};
	return Object.assign(report, { landed, deliver, snapshot });
}

/** The queue transition sink shared by the native and GitHub queues. */
export type QueueReporter = NonNullable<ReturnType<typeof queueReporter>>;
