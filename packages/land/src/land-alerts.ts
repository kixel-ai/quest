// The watcher's webhook alerts: each outage only a person or an agent can clear, posted once to the receiver
// `--alert-url` names, without queue progress ever waiting on it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { httpsOrigin, isObject } from "@kixel-ai/quest-cli/sys/user-config";
import { requestSignal } from "@kixel-ai/quest-protocol/request";
import { redactTokens } from "./land-checks";
import { IDLE_DELAY, interrupted, save } from "./land-daemon";

/** The variable holding the bearer token `--alert-url` takes. */
export const ALERT_TOKEN = "QUEST_ALERT_TOKEN";

/** An alert's `POST /alerts` body, the contract the receiver shares with CI's own alerts. */
export interface Alert {
	source: "queue";
	/** What the receiver threads by, so alerts about one failure share a thread. */
	key: string;
	title: string;
	/** `owner/repo`. */
	repo: string;
	body: string;
	url: string;
	/** The base branch. */
	ref: string;
	/** What happened, such as `restore_refused`. */
	event: string;
	/** The pull request's head as GitHub shows it, which the receiver checks is still stuck. */
	candidate_sha?: string;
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
const BODY = 16 * 1024;

/** `text` with its tokens redacted, cut to the receiver's room. */
export const alertBody = (text: string): string => redactTokens(text).slice(0, BODY);

/** How long a sent alert is remembered: its failure is not raised again within this. */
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
		private readonly deps: {
			signal?: AbortSignal;
			fetch: typeof fetch;
			now(): number;
			warn(line: string): void;
		},
	) {
		this.path = join(state, "alerts.json");
		this.records = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : {};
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

	/** Identities still awaiting acknowledgement, including deliveries due on a later pass. */
	get pending(): string[] {
		return Object.values(this.records).flatMap(({ pending }) => (pending ? [pending.alert.key] : []));
	}

	/** Wait for the deliveries under way. */
	async settled(): Promise<void> {
		await Promise.all(this.sending.values());
	}

	private async deliver(id: string, pending: NonNullable<Raised["pending"]>): Promise<void> {
		const record = this.records[id]!;
		try {
			await this.post(pending.alert);
			delete record.pending;
		} catch (error) {
			// The daemon is stopping, so its next start delivers this.
			if (this.deps.signal?.aborted || interrupted(error)) return;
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
			signal: requestSignal(30_000, this.deps.signal),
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
