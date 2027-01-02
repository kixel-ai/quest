import { existsSync } from "node:fs";
import { join } from "node:path";
import { unreachable } from "@kixel-ai/quest-cli/sys/git";
import { patchPrBody } from "@kixel-ai/quest-core/pr-body";
import {
	array,
	type GitHub,
	GitHubOutage,
	link,
	type ObjectValue,
	object,
	string,
} from "@kixel-ai/quest-github/client";
import type { Reason } from "@kixel-ai/quest-github/land";
import type { Carried } from "@kixel-ai/quest-github/signals";
import { type Entry, type Plan, SETTLE_RETRIES } from "./land";
import { redactTokens } from "./land-checks";
import { IDLE_DELAY, readJson, save } from "./land-daemon";
import type { PushToken } from "./land-git";
import { push } from "./land-head";
import { type RecoveryProgress, transitionRecovery, unexpectedEffect } from "./land-queue-kernel";
export class Handback extends Error {}

export const COLLECTION_ATTEMPTS = 3;
const carryPath = (state: string, number: number, head: string) => join(state, `carry-${number}-${head}.json`);
/**
 * What the watcher's `head` of PR `number` carries from the pick it replaces: the heads its rounds replaced, with the
 * pins the gate's base merges stood on, and when the pick was made. Its own record, written once when a round puts the
 * head back, outlives handbacks, holds, and removals, since the person who picks the head again has answered nothing;
 * a head no round put back, such as a writer's push, carries nothing.
 */
export function carriedBy(state: string, number: number, head: string): Carried | undefined {
	return readJson<Carried>(carryPath(state, number, head));
}
/** Record what the head `round` put back carries, unless a record already holds it: a carry is never rewritten. */
export function saveCarry(state: string, number: number, pick: string, round: { before: string; after: string }): void {
	const after = round.after;
	if (round.before === after || !Number.isFinite(Date.parse(pick))) return;
	const path = carryPath(state, number, after);
	if (existsSync(path)) return;
	const earlier = carriedBy(state, number, round.before);
	const heads = [...(earlier?.heads ?? []), round.before];
	const picked = earlier && Date.parse(earlier.picked) < Date.parse(pick) ? earlier.picked : pick;
	save(path, { heads, picked } satisfies Carried);
}
/** What each of `pulls`' heads carries from a pick the watcher replaced, by number. */
export function carriedOf(state: string, pulls: ObjectValue[]): Map<number, Carried> {
	return new Map(
		pulls.flatMap((pull) => {
			const carried = carriedBy(state, Number(pull.number), string(pull.headRefOid));
			return carried ? [[Number(pull.number), carried] as const] : [];
		}),
	);
}

/**
 * The failing jobs' blocks that fit in `room`, in order, so a PR whose workflow names many jobs, or
 * long ones, cannot make the comment too long to post and stall the watcher on it.
 */
export function jobsSection(blocks: string[], room: number): string {
	const NOTE = 120;
	let text = "";
	for (const [index, block] of blocks.entries()) {
		if (text.length + block.length > room - NOTE) {
			return `${text}\n\n${blocks.length - index} more failing jobs do not fit in this comment.`;
		}
		text += block;
	}
	return text;
}

/** Every page of a paginated GitHub REST listing whose items live under `field`. */
export async function listed(github: GitHub, path: string, field: string): Promise<ObjectValue[]> {
	const rows: ObjectValue[] = [];
	for (let next: string | undefined = path; next; ) {
		const response = await github.request(next);
		rows.push(...array(object(await response.json())[field]));
		next = link(response, "next");
	}
	return rows;
}

/** The authenticated GitHub App/viewer login as GraphQL reports it. */
export async function viewerLogin(github: GitHub): Promise<string> {
	return string(object((await github.graphql("query { viewer { login } }", {})).viewer).login);
}

/** Turn off auto-merge on pull request `id`. */
export async function disableAutoMerge(github: GitHub, id: string): Promise<void> {
	await github.graphql(
		"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
		{ id },
	);
}

/** Whether a pull request's head repository object matches `name`. */
export function sameRepo(repo: unknown, name: string, field: "full_name" | "nameWithOwner" = "full_name"): boolean {
	return repo != null && string(object(repo)[field]).toLowerCase() === name.toLowerCase();
}

/** When auto-merge was enabled on `pull`, or null when auto-merge is not armed. */
export const armedAt = (pull: ObjectValue): string | null =>
	pull.autoMergeRequest == null ? null : string(object(pull.autoMergeRequest).enabledAt);

/** Poll `check` with exponential backoff up to `retries` times until it returns `true` or `"stop"`. */
export async function pollUntil(
	github: GitHub,
	check: () => Promise<boolean | "stop">,
	retries = SETTLE_RETRIES,
): Promise<boolean> {
	for (let attempt = 0; ; attempt++) {
		const outcome = await check();
		if (outcome === true) return true;
		if (outcome === "stop" || attempt >= retries) return false;
		await github.pause(500 * 2 ** attempt);
	}
}

/** Whether a bounded retry is still inside its `IDLE_DELAY` cooldown. */
export const retryWaiting = (progress: RecoveryProgress | undefined, now: number): boolean =>
	transitionRecovery(progress, { type: "wait", now, cooldown: IDLE_DELAY }).effect?.type === "wait";

/** Advance a bounded retry via `transitionRecovery`, returning the updated progress and whether attempts ran out. */
export function retryFailure(
	progress: RecoveryProgress | undefined,
	outage: boolean,
	now: number,
	maxAttempts = COLLECTION_ATTEMPTS,
): { state: RecoveryProgress | undefined; exhausted: boolean } {
	const { state, effect } = transitionRecovery(progress, { type: "failure", outage, now, maxAttempts });
	if (!effect) return { state, exhausted: false };
	switch (effect.type) {
		case "handback":
			return { state, exhausted: true };
		case "retry":
		case "wait":
			return { state, exhausted: false };
		default:
			unexpectedEffect(effect);
	}
}

/** Delete entries whose ISO timestamp is older than `cutoff`, returning whether any were removed. */
export function pruneOlder(entries: Record<string, string>, cutoff: string): boolean {
	let removed = false;
	for (const [key, at] of Object.entries(entries)) {
		if (at < cutoff) {
			delete entries[key];
			removed = true;
		}
	}
	return removed;
}

const COMMENT_LIMIT = 65_536;

/** Post `content` once per pick and kind: a retry finds the bot's own marker and posts nothing. */
export async function post(
	github: GitHub,
	plan: Pick<Plan, "repository">,
	entry: Pick<Entry, "number" | "enabledAt">,
	content: string,
	suffix: string,
	attribution: string,
	reason?: Reason,
	section?: (room: number) => string,
): Promise<void> {
	const path = `/repos/${plan.repository}/issues/${entry.number}/comments`;
	const marker = `<!-- quest-land: ${entry.enabledAt} ${suffix} -->`;
	const login = await viewerLogin(github);
	if (
		(await github.all(`${path}?per_page=100`)).some(
			(item) => item.user != null && object(item.user).login === login && string(item.body).includes(marker),
		)
	)
		return;
	const tail = `\n\n${marker}${reason ? `\n<!-- quest land: ${reason} -->` : ""}\n\n(written by ${attribution})`;
	const extra = section?.(COMMENT_LIMIT - content.length - tail.length) ?? "";
	await github.request(path, { body: { body: `${content}${extra}${tail}` } });
}

/** How many one-second pauses to wait for GitHub to show a pushed head. */
const SYNC_PAUSES = 60;
/** Contributor prose, cut at `max` characters, is quoted data, never GitHub markup, mentions, or issue-closing instructions. */
export function quoted(text: string, max = 500): string {
	const value = redactTokens(text)
		.replaceAll("<!--", "")
		.slice(0, max)
		.replaceAll("@", "[at]")
		.replace(/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b/gi, (word) => `${word.slice(0, 2)}·${word.slice(2)}`)
		.replaceAll("<", "&lt;")
		.replaceAll("#", "&#35;")
		.replaceAll("`", "&#96;")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: matches control characters to refuse or strip them
		.replace(/[\r\n\u0000-\u001f\u007f]/g, " ");
	return `\`${value}\``;
}
/** The PR body with the fix recorded in its `## Review` section; the line names the operation, and the author's text stays as written. */
function review(body: string, head: string, reason: string, attribution: string): string {
	const line = `mechanical fix by ${attribution}: ${quoted(reason)} (head ${head})`;
	if (body.includes(line)) return body;
	return patchPrBody(body, [{ op: "prepend", section: "Review", text: line }]);
}
export async function publishHead(
	github: GitHub,
	root: string,
	plan: Pick<Plan, "repository" | "base">,
	entry: Pick<Entry, "number" | "head" | "branch"> & { repository: string },
	current: string,
	head: string,
	token: PushToken,
	record: { reason: string; attribution: string },
): Promise<void> {
	const pullPath = `/repos/${plan.repository}/pulls/${entry.number}`;
	if (current !== head) {
		const pushed = await push(github, root, {
			remote: `https://github.com/${entry.repository}.git`,
			from: entry.head,
			to: head,
			ref: `refs/heads/${entry.branch}`,
			lease: entry.head,
			token,
		});
		if (unreachable(pushed) && pushed.status !== 0)
			throw new GitHubOutage(`pushing ${entry.branch} failed: ${pushed.stderr.trim()}`);
		if (pushed.status !== 0) {
			// GitHub refuses an App's push of a workflow change it lacks the permission for, and a fork's
			// branch rules may refuse any. The maintainer's own push may still pass.
			throw new Handback(`queue push refused: ${pushed.stderr.trim()}`);
		}
	}
	// GitHub shows a push a moment later. Wait for our own head; only a third head is a real move.
	let latest = object(await (await github.request(pullPath)).json());
	for (let wait = 0; object(latest.head).sha === entry.head && wait < SYNC_PAUSES; wait++) {
		await github.pause(1000);
		latest = object(await (await github.request(pullPath)).json());
	}
	if (object(latest.head).sha !== head) throw new Handback("head moved before Review update");
	await github.request(pullPath, {
		method: "PATCH",
		body: {
			body: review(typeof latest.body === "string" ? latest.body : "", head, record.reason, record.attribution),
		},
	});
}
