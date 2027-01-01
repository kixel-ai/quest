// Forward one failed workflow run to an alert receiver, or to Discord when no receiver takes it. ci-alert.yml runs it.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { httpsOrigin } from "../packages/cli/src/sys/user-config";
import { redactTokens } from "../packages/land/src/land-checks";
import { type Api, api, HttpError, pages } from "./nightly/github";

const BRANCHES = ["main", "stable", "release"];
/** What only landed code or a writer triggers. An outsider's comment also runs on `main`, and its text can reach the log. */
const EVENTS = ["schedule", "push", "deployment", "workflow_dispatch", "workflow_run"];
const FAILURES = ["failure", "timed_out", "startup_failure"];
/** GitHub's annotation on a job past `timeout-minutes` or its own limit, which ends `cancelled` like any other stop. */
const TIME_LIMIT = "has exceeded the maximum execution time of ";
/** The receiver keeps this much of a body, and with control characters gone its JSON fits the receiver's 64 KiB. */
const MAX_LOG_BYTES = 16 * 1024;
/** How long each request to the receiver or Discord may take. */
const TIMEOUT_MS = 30_000;

interface Run {
	id: number;
	workflow_id: number;
	event: string;
	conclusion: string | null;
	head_branch: string | null;
	head_sha: string;
	html_url: string;
	repository: { full_name: string };
	head_repository: { full_name: string } | null;
	triggering_actor: { login: string } | null;
}

/** The `POST /alerts` contract. */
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

/** The object at `path`, or null when GitHub has none. */
async function find<T>(request: Api, path: string): Promise<T | null> {
	try {
		return (await request(path)) as T;
	} catch (error) {
		if (error instanceof HttpError && error.status === 404) return null;
		throw error;
	}
}

/**
 * Whether commit `sha` is on the landing branch `ref`. The branch counts only while protected, as anyone who can push
 * makes one. Its name alone proves nothing: a tag's run keeps the tag's name after the tag moves or goes.
 */
async function hasLanded(request: Api, ref: string, sha: string): Promise<boolean> {
	if (!BRANCHES.includes(ref)) return false;
	const branch = await find<{ protected: boolean; commit: { sha: string } }>(request, `branches/${ref}`);
	if (!branch?.protected) return false;
	// Only the first page lists files. GitHub answers 404 for unrelated histories.
	const path = `compare/${sha}...${branch.commit.sha}?per_page=1&page=2`;
	const compared = await find<{ status: string }>(request, path);
	return compared?.status === "ahead" || compared?.status === "identical";
}

/** Whether `ref` is a tag, lightweight or annotated, of commit `sha`. */
async function isTagOf(request: Api, ref: string, sha: string): Promise<boolean> {
	type Target = { object: { type: string; sha: string } };
	let target = await find<Target>(request, `git/ref/tags/${ref.split("/").map(encodeURIComponent).join("/")}`);
	// A tag object can name another tag.
	while (target?.object.type === "tag") target = await find<Target>(request, `git/tags/${target.object.sha}`);
	return target?.object.type === "commit" && target.object.sha === sha;
}

/** Whether a job of the cancelled run hit its time limit. A failed lookup counts, so that it never hides a hung run. */
async function hitTimeLimit(request: Api, id: string): Promise<boolean> {
	try {
		for await (const job of pages<{ id: number; conclusion: string | null }>(
			request,
			`actions/runs/${id}/jobs`,
			"jobs",
		)) {
			if (job.conclusion !== "cancelled") continue;
			for await (const { message } of pages<{ message: string | null }>(request, `check-runs/${job.id}/annotations`))
				if (message?.includes(TIME_LIMIT)) return true;
		}
		return false;
	} catch (error) {
		const reason = (error as Error).message.replaceAll(/\s+/g, " ");
		console.log(`::warning::Alerting without knowing whether run ${id} hit a time limit: ${reason}`);
		return true;
	}
}

/**
 * The run's alert without its log, and whether its code had `landed`, or null when it did not fail or a rerun has
 * replaced the failure. Everything comes from GitHub's record of the run, never the caller. Throws unless the code had
 * landed or the run is a tag's. A receiver acts on logs as landed code's output, so a tag's run must not reach it.
 */
export async function describe(
	request: Api,
	id: string,
): Promise<{ alert: Omit<Alert, "body">; landed: boolean } | null> {
	if (!/^\d+$/.test(id)) throw new Error(`Invalid run id ${JSON.stringify(id)}`);
	const run = (await request(`actions/runs/${id}`)) as Run;
	const repo = run.repository.full_name;
	const ref = run.head_branch;
	if (!EVENTS.includes(run.event)) throw new Error(`Refusing run ${id}: its event is ${run.event}`);
	if (run.head_repository?.full_name !== repo)
		throw new Error(`Refusing run ${id}: its head repository is ${run.head_repository?.full_name ?? "gone"}`);
	// A tag's run has the tag as its `head_branch`, so a tag named like a branch must not pass for it.
	const tagged = ref !== null && (await isTagOf(request, ref, run.head_sha));
	const landed = ref !== null && !tagged && (await hasLanded(request, ref, run.head_sha));
	if (!ref || !(tagged || landed))
		throw new Error(
			`Refusing run ${id}: ${ref} is not a protected main, stable, or release branch holding its commit, or a tag of it`,
		);
	const timedOut = run.conclusion === "cancelled" && (await hitTimeLimit(request, id));
	const conclusion = timedOut ? "timed_out" : run.conclusion;
	if (!conclusion || !FAILURES.includes(conclusion)) return null;
	// The run's own `name` is its expanded `run-name`, which would give every run its own key.
	const { name } = (await request(`actions/workflows/${run.workflow_id}`)) as { name: string };
	const alert = {
		source: "ci" as const,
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
	return { alert, landed };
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

/** Announce the alert, without its log, saying why no receiver has it. */
async function announce(alert: Omit<Alert, "body">, webhook: string, reason: string, timeout: number) {
	if (!webhook) throw new Error(`Alert not sent: ${reason}, and DISCORD_WEBHOOK is not set`);
	const { status } = await post(
		webhook,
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
}

/** Deliver to the receiver, else to Discord, returning why the receiver did not take it. Throws when neither did. */
export async function deliver(
	alert: Alert,
	targets: Targets,
	{ receiverTimeout = TIMEOUT_MS, fallbackTimeout = TIMEOUT_MS } = {},
): Promise<string | undefined> {
	const reason = await refusal(alert, targets.alertUrl, targets.token, receiverTimeout);
	if (reason) await announce(alert, targets.webhook, reason, fallbackTimeout);
	return reason;
}

/** Alert on a run, reading its log only when the receiver may have it, and return what happened. */
export async function forward(request: Api, id: string, targets: Targets, readLog = failedLog): Promise<string> {
	const found = await describe(request, id);
	if (!found) return `Run ${id} did not fail or is being rerun; nothing to send`;
	const { alert, landed } = found;
	if (!landed) {
		await announce(alert, targets.webhook, "tag runs only go to Discord", TIMEOUT_MS);
		return `Sent ${alert.key} to Discord, as a tag's run`;
	}
	const reason = await deliver({ ...alert, body: await readLog(id) }, targets);
	return reason
		? `::warning::Sent ${alert.key} to Discord: ${reason.replaceAll(/\s+/g, " ")}`
		: `Sent ${alert.key} to the receiver`;
}

if (import.meta.main) {
	const { RUN_ID = "", ALERT_URL = "", ALERT_TOKEN = "", DISCORD_WEBHOOK = "" } = process.env;
	console.log(await forward(api, RUN_ID, { alertUrl: ALERT_URL, token: ALERT_TOKEN, webhook: DISCORD_WEBHOOK }));
}
