// The watcher's webhook alerts: each dropped pull request and each red or regressed landing's quest it files, posted
// once to the receiver `--alert-url` names, without queue progress ever waiting on it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { httpsOrigin, isObject } from "@kixel-ai/quest-cli/sys/user-config";
import { redactTokens } from "@kixel-ai/quest-protocol/redact";
import { IDLE_DELAY, interrupted, save } from "./land-daemon";

/** The variable holding the bearer token `--alert-url` takes. */
export const ALERT_TOKEN = "QUEST_ALERT_TOKEN";

/** The drops that alert: each a failure an agent can fix, unlike a person's removal or a missing review. */
const ALERT_REASONS = ["merge_conflict", "failed_checks", "checks_timed_out", "caused_by", "unanswered_signal"];

/** An alert's `POST /alerts` body, the contract the receiver shares with CI's own alerts. */
export interface Alert {
	source: "queue" | "red_suite" | "landing_check";
	/** What the receiver threads by, so alerts about one failure share a thread. */
	key: string;
	title: string;
	/** `owner/repo`. */
	repo: string;
	body: string;
	url: string;
	/** The base branch. */
	ref: string;
	/** The drop's reason, or the event of the run that found the failure. */
	event: string;
}

/** Where alerts go. */
interface AlertTarget {
	url: string;
	token: string;
}

/** `url` with its token from the environment or the `alert-token` systemd credential, failing when either is unusable. */
export function alertTarget(url: string, env: NodeJS.ProcessEnv): AlertTarget {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error("--alert-url is not a URL");
	}
	httpsOrigin("--alert-url", parsed.origin);
	if (parsed.username || parsed.password) throw new Error("--alert-url must not carry credentials");
	const path = env.CREDENTIALS_DIRECTORY && join(env.CREDENTIALS_DIRECTORY, "alert-token");
	const token = env[ALERT_TOKEN]?.trim() || (path && existsSync(path) ? readFileSync(path, "utf8").trim() : "");
	if (!token) throw new Error(`--alert-url needs ${ALERT_TOKEN} or the alert-token systemd credential`);
	return { url, token };
}

/** The receiver keeps a body's last 16 Ki characters. */
export const BODY = 16 * 1024;

/** One failing job in an alert: what failed, and the end of its failing step's log. */
export interface JobExcerpt {
	title: string;
	log: string;
}

/** `text`, then in the room left the end of `log`, or each job's title and the end of its log in an equal share. */
export function alertBody(text: string, log: string | JobExcerpt[] = ""): string {
	const head = redactTokens(text).slice(0, BODY);
	const room = BODY - head.length - 2;
	if (typeof log === "string") return log && room > 0 ? `${head}\n\n${redactTokens(log).trimEnd().slice(-room)}` : head;
	// Each job's share pays for the blank line before the next.
	const share = Math.floor((room + 2) / log.length) - 2;
	if (log.length === 0 || share < 4) return head;
	const blocks = log.map((job) => {
		// A long name never takes the error's room.
		const title = redactTokens(job.title).slice(0, share / 2);
		return `${title}\n${redactTokens(job.log).slice(-(share - title.length - 1))}`.trimEnd();
	});
	return [head, ...blocks].join("\n\n");
}

/** How long a sent alert is remembered: the watcher rereads no drop or run older than this. */
const REMEMBER = 14 * 24 * 60 * 60_000;
/** Deliveries tried a doubling minute apart, over an hour in all, to outlast the receiver's hourly storm cap. */
const ATTEMPTS = 7;

/**
 * How long a `queue` alert waits before its first send. Authors, retries, and workers were seen taking a dropped pull
 * request back within 0.5 to 4 minutes (https://github.com/kixel-ai/quest/pull/2508).
 */
export const QUEUE_GRACE = 5 * 60_000;

/** The drop a `queue` alert is about, kept with it so each send can check that nobody took the pull request back. */
export interface QueueAlertCheck {
	/** The pull request's node ID. */
	id: string;
	/** The head the queue dropped. */
	head: string;
	/** The watcher's own repair of `head`, which it may have pushed before handing back. */
	repairHead?: string;
	/** When the pick ended, or when it was armed: a request enabled later is a new pick. */
	since: string;
}

/** One alert in `alerts.json`: what is left to deliver, or only when it was raised once it is settled. */
interface Raised {
	at: number;
	pending?: { alert: Alert; attempts: number; next: number; check?: QueueAlertCheck };
}

/** The alerts one daemon raises, each at most once, kept in its state so a restart neither repeats nor loses one. */
export class Alerts {
	private readonly path: string;
	private readonly records: Record<string, Raised>;
	private readonly sending = new Map<string, Promise<void>>();

	constructor(
		private readonly target: AlertTarget,
		state: string,
		private readonly deps: {
			fetch: typeof fetch;
			now(): number;
			warn(line: string): void;
			/** Whether a dropped pull request still waits for someone to pick it up, read before every send. */
			stillDue(check: QueueAlertCheck): Promise<boolean>;
		},
	) {
		this.path = join(state, "alerts.json");
		this.records = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : {};
	}

	/**
	 * Raise a dropped pull request's alert, once per head and reason, when its reason is one of {@link ALERT_REASONS}.
	 * It waits {@link QUEUE_GRACE}, and is cancelled once the pull request no longer needs it.
	 */
	drop(
		pull: { repository: string; base: string; number: number; url: string } & QueueAlertCheck,
		reason: string,
		text: string,
		log?: string | JobExcerpt[],
	): void {
		if (!ALERT_REASONS.includes(reason)) return;
		const { repository, base, number, url, id, head, repairHead, since } = pull;
		const identity = JSON.stringify([repository, number, head, reason]);
		const prior = this.records[identity];
		// Dropped again while its alert waits: the older drop's check would read the pick between them as a requeue.
		if (prior && !(prior.pending?.check && prior.pending.check.since < since)) return;
		const alert: Alert = {
			source: "queue",
			key: `queue:${repository.toLowerCase()}:${number}`,
			title: `${repository}#${number} dropped from the merge queue: ${reason}`,
			repo: repository,
			body: alertBody(`The merge queue on ${base} dropped ${url} at ${head} (${reason}).\n\n${text}`, log),
			url,
			ref: base,
			event: reason,
		};
		const now = this.deps.now();
		const check = { id, head, ...(repairHead === undefined ? {} : { repairHead }), since };
		this.records[identity] = { at: now, pending: { alert, attempts: 0, next: now + QUEUE_GRACE, check } };
		save(this.path, this.records);
	}

	/** Record `alert` and start delivering it at once, unless one with the same `identity` was raised before. */
	raise(identity: (string | number)[], alert: Alert): void {
		const id = JSON.stringify(identity);
		if (id in this.records) return;
		const now = this.deps.now();
		this.records[id] = { at: now, pending: { alert, attempts: 0, next: now } };
		save(this.path, this.records);
		this.flush();
	}

	/** Start each delivery that is due, and forget old settled alerts. Never waits on the receiver. */
	flush(): void {
		const now = this.deps.now();
		for (const [id, { at, pending }] of Object.entries(this.records)) {
			if (!pending) {
				if (now - at > REMEMBER) delete this.records[id];
			} else if (pending.next <= now && !this.sending.has(id))
				this.sending.set(
					id,
					this.deliver(id, pending).finally(() => this.sending.delete(id)),
				);
		}
	}

	/** Wait for the deliveries under way. */
	async settled(): Promise<void> {
		await Promise.all(this.sending.values());
	}

	private async deliver(id: string, pending: NonNullable<Raised["pending"]>): Promise<void> {
		const record = this.records[id]!;
		try {
			if (pending.check && !(await this.deps.stillDue(pending.check))) {
				// Forgotten rather than settled, so a later drop at this head alerts. One raised meanwhile stays.
				if (this.records[id] === record) delete this.records[id];
				this.deps.warn(
					`quest land: cancelled the alert ${pending.alert.key} (${pending.alert.event}): its pull request was closed, pushed, picked again, or held`,
				);
			} else {
				await this.post(pending.alert);
				delete this.records[id]!.pending;
			}
		} catch (error) {
			// The daemon is stopping, so its next start delivers this.
			if (interrupted(error)) return;
			const last = ++pending.attempts >= ATTEMPTS;
			pending.next = this.deps.now() + IDLE_DELAY * 2 ** (pending.attempts - 1);
			if (last) delete record.pending;
			this.deps.warn(
				`quest land: ${last ? "gave up on" : "will retry"} the alert ${pending.alert.key} after attempt ${pending.attempts}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		try {
			save(this.path, this.records);
		} catch (error) {
			this.deps.warn(`quest land: saving alerts failed: ${String(error)}`);
		}
	}

	/** Post `alert`, failing unless the receiver acknowledges it, since a proxy's own page can answer 200. */
	private async post(alert: Alert): Promise<void> {
		const response = await this.deps.fetch(this.target.url, {
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(30_000),
			headers: { authorization: `Bearer ${this.target.token}`, "content-type": "application/json" },
			body: JSON.stringify(alert),
		});
		if (response.status !== 200 && response.status !== 201) {
			await response.body?.cancel();
			throw new Error(`HTTP ${response.status}`);
		}
		const ack: unknown = await response.json().catch(() => null);
		if (!isObject(ack) || typeof ack.action !== "string" || typeof ack.threadId !== "string")
			throw new Error("the receiver sent no {action, threadId} acknowledgement");
	}
}
