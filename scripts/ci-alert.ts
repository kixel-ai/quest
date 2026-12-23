// Forward one failed workflow run to an alert receiver, or to Discord when no receiver takes it. ci-alert.yml runs it.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { httpsOrigin } from "../packages/cli/src/sys/user-config";
import { redactTokens } from "../packages/land/src/land-checks";
import { type Api, api } from "./nightly/github";

const BRANCHES = ["main", "stable"];
/** What only landed code or a writer triggers. An outsider's comment also runs on `main`, and its text can reach the log. */
const EVENTS = ["schedule", "push", "deployment", "workflow_dispatch", "workflow_run"];
const FAILURES = ["failure", "timed_out", "startup_failure"];
/** The receiver keeps this much of a body, and with control characters gone its JSON fits the receiver's 64 KiB. */
const MAX_LOG_BYTES = 16 * 1024;

interface Run {
	id: number;
	workflow_id: number;
	event: string;
	conclusion: string | null;
	head_branch: string | null;
	html_url: string;
	repository: { full_name: string };
	head_repository: { full_name: string } | null;
	triggering_actor: { login: string } | null;
}

/** The `POST /alerts` contract. `quest-land` sends the same `key` for a scheduled run's `red/` quest. */
export interface Alert {
	source: "ci";
	key: string;
	title: string;
	repo: string;
	workflow: string;
	conclusion: string;
	ref: string;
	event: string;
	actor: string;
	url: string;
	body: string;
}

/**
 * The run's alert without its log, or null once a rerun has replaced the failure. Everything comes from GitHub's
 * record of the run, never the caller. Throws unless the run's code had landed, since a receiver acts on its logs.
 */
export async function describe(request: Api, id: string): Promise<Omit<Alert, "body"> | null> {
	if (!/^\d+$/.test(id)) throw new Error(`Invalid run id ${JSON.stringify(id)}`);
	const run = (await request(`actions/runs/${id}`)) as Run;
	const repo = run.repository.full_name;
	const ref = run.head_branch;
	if (!EVENTS.includes(run.event)) throw new Error(`Refusing run ${id}: its event is ${run.event}`);
	if (run.head_repository?.full_name !== repo)
		throw new Error(`Refusing run ${id}: its head repository is ${run.head_repository?.full_name ?? "gone"}`);
	if (!ref || !BRANCHES.includes(ref)) throw new Error(`Refusing run ${id}: ${ref} is not ${BRANCHES.join(" or ")}`);
	const { conclusion } = run;
	if (!conclusion || !FAILURES.includes(conclusion)) return null;
	// The run's own `name` is its expanded `run-name`, which would give every run its own key.
	const { name } = (await request(`actions/workflows/${run.workflow_id}`)) as { name: string };
	return {
		source: "ci",
		key: `ci:${repo.toLowerCase()}:${name}:${ref}`,
		title: `${name} ${conclusion.replaceAll("_", " ")} on ${repo} ${ref}`,
		repo,
		workflow: name,
		conclusion,
		ref,
		event: run.event,
		actor: run.triggering_actor?.login ?? "",
		url: run.html_url,
	};
}

/**
 * The last 16 KiB of log up to its last `##[error]` line. `gh` prints a whole job when it cannot match the failed step,
 * and cleanup after the failure would otherwise fill the tail. GitHub masks only the tokens it knows.
 */
export async function failureTail(lines: AsyncIterable<string>): Promise<string> {
	let tail: string[] = [];
	let size = 0;
	let failure: string[] | undefined;
	for await (const raw of lines) {
		// biome-ignore lint/suspicious/noControlCharactersInRegex: escapes and control characters are what this strips.
		const clean = redactTokens(raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f]/g, ""));
		// Cutting inside a character leaves a replacement character, dropped here.
		const line = Buffer.from(clean)
			.subarray(-MAX_LOG_BYTES)
			.toString()
			.replace(/^\ufffd+/, "");
		tail.push(line);
		size += Buffer.byteLength(line) + 1;
		let drop = 0;
		while (size > MAX_LOG_BYTES + 1) size -= Buffer.byteLength(tail[drop++]) + 1;
		if (drop) tail = tail.slice(drop);
		if (line.includes("##[error]")) failure = [...tail];
	}
	return (failure ?? tail).join("\n");
}

/** The run's failed-step log, or why there is none: a run that never started has no log and still alerts. */
async function failedLog(id: string): Promise<string> {
	const gh = spawn("gh", ["run", "view", id, "--repo", process.env.GITHUB_REPOSITORY!, "--log-failed"], {
		stdio: ["ignore", "pipe", "inherit"],
		timeout: 120_000,
	});
	const closed = new Promise<string>((resolve) => {
		gh.on("error", (error) => resolve(error.message));
		gh.on("close", (code, signal) => resolve(code === 0 ? "it is empty" : `gh ended with ${signal ?? code}`));
	});
	const log = await failureTail(createInterface({ input: gh.stdout }));
	const ended = await closed;
	return log || `No failed-step log: ${ended}.`;
}

async function post(url: string, body: object, timeout: number, headers: Record<string, string> = {}) {
	const response = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
		redirect: "manual",
		signal: AbortSignal.timeout(timeout),
	});
	return { status: response.status, text: await response.text() };
}

/** Why the receiver did not take the alert, or undefined once it acknowledged it. */
async function refusal(alert: Alert, url: string, token: string, timeout: number): Promise<string | undefined> {
	if (!token) return "ALERT_TOKEN is not set";
	try {
		httpsOrigin("alert_url", new URL(url).origin);
		const { status, text } = await post(url, alert, timeout, { Authorization: `Bearer ${token}` });
		if (status !== 200 && status !== 201) return `the receiver answered HTTP ${status}`;
		const ack = JSON.parse(text);
		if (typeof ack?.action === "string" && typeof ack.threadId === "string") return;
		return "the receiver sent no {action, threadId} acknowledgement";
	} catch (error) {
		return `the receiver failed: ${(error as Error).message}`;
	}
}

export interface Targets {
	alertUrl: string;
	token: string;
	webhook: string;
}

/** Deliver to the receiver, else to Discord, returning why the receiver did not take it. Throws when neither did. */
export async function deliver(alert: Alert, targets: Targets, timeout = 30_000): Promise<string | undefined> {
	const reason = await refusal(alert, targets.alertUrl, targets.token, timeout);
	if (!reason) return;
	if (!targets.webhook) throw new Error(`Alert not sent: ${reason}, and DISCORD_WEBHOOK is not set`);
	const { status } = await post(
		targets.webhook,
		{
			embeds: [
				{
					title: alert.title.slice(0, 256),
					url: alert.url,
					description: `${alert.event} run by ${alert.actor || "unknown"}. Not dispatched: ${reason}`.slice(0, 1024),
					color: 0xd73a49,
				},
			],
			allowed_mentions: { parse: [] },
		},
		timeout,
	);
	if (status < 200 || status > 299) throw new Error(`Alert not sent: ${reason}, and Discord answered HTTP ${status}`);
	return reason;
}

if (import.meta.main) {
	const { RUN_ID = "", ALERT_URL = "", ALERT_TOKEN = "", DISCORD_WEBHOOK = "" } = process.env;
	const found = await describe(api, RUN_ID);
	if (found) {
		const alert = { ...found, body: await failedLog(RUN_ID) };
		const reason = await deliver(alert, { alertUrl: ALERT_URL, token: ALERT_TOKEN, webhook: DISCORD_WEBHOOK });
		console.log(
			reason
				? `::warning::Sent ${alert.key} to Discord: ${reason.replaceAll(/\s+/g, " ")}`
				: `Sent ${alert.key} to the receiver`,
		);
	} else console.log(`Run ${RUN_ID} is no longer failed; nothing to send`);
}
