// The watcher's webhook alerts: each dropped pull request and each red or regressed landing's quest it files, posted
// once to the receiver `--alert-url` names, without queue progress ever waiting on it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { httpsOrigin, isObject } from "@kixel-ai/quest-cli/sys/user-config";
import { redactTokens } from "./land-checks";
import { IDLE_DELAY, save } from "./land-daemon";

/** The variable holding the bearer token `--alert-url` takes. */
export const ALERT_TOKEN = "QUEST_ALERT_TOKEN";

/** The drops that alert: each a failure an agent can fix, unlike a person's removal or a missing review. */
export const ALERT_REASONS = ["merge_conflict", "failed_checks", "checks_timed_out", "caused_by", "unanswered_signal"];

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
export interface AlertTarget {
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
const BODY = 16 * 1024;

/** `text`, then the end of `log` in the room left. */
export function alertBody(text: string, log = ""): string {
	const head = redactTokens(text).slice(0, BODY);
	const room = BODY - head.length - 2;
	return log && room > 0 ? `${head}\n\n${redactTokens(log).trimEnd().slice(-room)}` : head;
}

/** How long a sent alert is remembered: the watcher rereads no drop or run older than this. */
const REMEMBER = 14 * 24 * 60 * 60_000;
/** Deliveries tried a doubling minute apart, over an hour in all, to outlast the receiver's hourly storm cap. */
const ATTEMPTS = 7;

/** One alert in `alerts.json`: what is left to deliver, or only when it was raised once it is settled. */
interface Raised {
	at: number;
	pending?: { alert: Alert; attempts: number; next: number };
}

/** The alerts one daemon raises, each at most once, kept in its state so a restart neither repeats nor loses one. */
export class Alerts {
	private readonly path: string;
	private readonly records: Record<string, Raised>;
	private readonly sending = new Map<string, Promise<void>>();

	constructor(
		private readonly target: AlertTarget,
		state: string,
		private readonly deps: { fetch: typeof fetch; now(): number; warn(line: string): void },
	) {
		this.path = join(state, "alerts.json");
		this.records = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : {};
	}

	/** Raise a dropped pull request's alert, once per head and reason, when its reason is one of {@link ALERT_REASONS}. */
	drop(
		pull: { repository: string; base: string; number: number; url: string; head: string },
		reason: string,
		text: string,
		log?: string,
	): void {
		if (!ALERT_REASONS.includes(reason)) return;
		const { repository, base, number, url, head } = pull;
		this.raise([repository, number, head, reason], {
			source: "queue",
			key: `queue:${repository.toLowerCase()}:${number}`,
			title: `${repository}#${number} dropped from the merge queue: ${reason}`,
			repo: repository,
			body: alertBody(`The merge queue on ${base} dropped ${url} at ${head} (${reason}).\n\n${text}`, log),
			url,
			ref: base,
			event: reason,
		});
	}

	/** Record `alert` and start delivering it, unless one with the same `identity` was raised before. */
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
		try {
			await this.post(pending.alert);
			delete this.records[id]!.pending;
		} catch (error) {
			const last = ++pending.attempts >= ATTEMPTS;
			pending.next = this.deps.now() + IDLE_DELAY * 2 ** (pending.attempts - 1);
			if (last) delete this.records[id]!.pending;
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
