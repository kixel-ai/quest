import type { Size } from "@kixel-ai/quest-core/doc";
import { ASK_FIRST_GATES } from "@kixel-ai/quest-core/reviews";
import { GitHubOutage, repositoryPath } from "@kixel-ai/quest-github/client";
import { readSnapshots } from "@kixel-ai/quest-github/hold";
import { REVIEW_CONTEXT, reviewStatuses, writerComments } from "@kixel-ai/quest-github/review-trust";
import { pullRequestStatuses } from "@kixel-ai/quest-github/status";
import { SIZES } from "@kixel-ai/quest-protocol/constants";
import { s } from "@kixel-ai/quest-protocol/schema";
import { OWN_REVIEW, runsFromCheckout, runsFromHead } from "../ci/own-build";
import { CredentialError, resolveGitContext } from "../pr/github";
import { covered } from "../review/covered";
import { skip } from "../review/errors";
import type { ReviewHarness } from "../review/harness";
import { queueReview } from "../review/queue";
import {
	closedPulls,
	commitReview,
	pullMerged,
	pullModels,
	pullOn,
	type Recorded,
	recordOutcome,
	requirePosting,
	reviewAuthor,
	selectPull,
} from "../review/record";
import { conclusion, disposition, roundLines } from "../review/report";
import { review } from "../review/review";
import { flagged, round, type Started, tally, unneeded } from "../review/types";
import { cancelled, interrupts, requested } from "../sys/interrupt";
import { reviewedPull } from "../telemetry/pr-state";
import { queue } from "../telemetry/queue";
import type { Cli } from "./cli";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What `--if-needed` prints when no round runs. */
const coveredOutput = s.object({
	covered: s.string(),
	disposition: s.literal("done"),
	recordError: s.literal(null),
	next: s.string(),
});

export const reviewOutput = s.union(
	s.object({
		/** `done` or `respond` once GitHub attests the round, else `unrecorded`. */
		disposition,
		/** One per reviewer. */
		rounds: s.array(round),
		/** Every reviewer's findings across the branch's rounds. */
		tallies: s.array(tally),
		level: s.enum(SIZES),
		skipped: s.array(skip),
		/** The second reviewer the round skipped. */
		unneeded: s.nullable(unneeded),
		/** The branch's flagged decisions. */
		decisions: s.array(flagged),
		/** The `Ask first` gates the branch trips; null when a reviewer judged none. */
		askFirst: s.nullable(s.array(s.enum(ASK_FIRST_GATES))),
		/** The acceptance reason under `quest review accept`. */
		accepted: s.nullable(s.string()),
		/** Whether the review stopped converging, so the maintainer picks what comes next. */
		stalled: s.boolean,
		stallReason: s.nullable(s.string()),
		/** Where the round was recorded, and any status GitHub lacks; null when `recordError` stopped it. */
		record: s.nullable(recordOutcome),
		/** Why recording failed, or null. */
		recordError: s.nullable(s.string()),
		next: s.string(),
	}),
	coveredOutput,
);

/** What `quest review` and `quest review accept` take of a run. */
export interface RunOptions {
	pr?: string;
	base?: string;
	branch?: string;
	harness?: ReviewHarness;
	model?: string;
	effort?: string;
	size?: Size;
	responses?: string;
	fresh?: boolean;
	accept?: string;
	acceptedBy?: "maintainer" | "orchestrator";
	json?: boolean;
	ifNeeded?: boolean;
}

/** Queues the sessions a review starts, for a records flush. */
export function sessionQueue({ flushRecords, warn }: Cli) {
	const started: Started[] = [];
	return {
		add: (session: Started) => void started.push(session),
		/**
		 * Queue them once the round's record names its PR, so a flush never reads one as ordinary work, nor credits a
		 * stranger fork's PR on the same branch name. `flush` asks for one even with none to queue.
		 */
		send(record: Recorded | undefined, flush = false): void {
			const recorded = record !== undefined && "url" in record ? record : undefined;
			let any = flush;
			for (const session of started.splice(0)) {
				// Only the dashboard loses a session that is not queued, so it never fails the round.
				try {
					const queued = queue(
						{ ...session, pull: recorded?.url ?? null, ...(recorded?.fork && { base: recorded.fork }) },
						process.env,
					);
					for (const notice of queued.notices) warn(notice.replace(/^quest: /, ""));
					any ||= queued.queued;
				} catch (error) {
					warn(`cannot queue this session's record: ${message(error)}`);
				}
			}
			if (any) flushRecords();
		},
	};
}

/** Run `work` until it settles or a signal stops it and what it started, and leave its exit code. */
export function interruptible(cli: Cli, work: (signal: AbortSignal) => Promise<number>): void {
	const cancel = interrupts();
	cli.outcome.pending = work(cancel.signal)
		.catch((error: unknown) => {
			if (!cancel.signal.aborted) return cli.fail(error);
			cli.warn(`review stopped by ${requested(cancel.signal)}`);
			return cancelled(cancel.signal);
		})
		.finally(cancel.close);
}

/** Review or accept as `options` say, record it, and print the report. */
export async function runReview(cli: Cli, options: RunOptions, signal: AbortSignal): Promise<number> {
	const { out, postingDeps, print, printJson, root, warn } = cli;
	const { claimDependencies, readDeps } = await cli.forge();
	const deps = claimDependencies(signal);
	const selected = options.pr === undefined ? undefined : await selectPull(root(), options.pr, options.base, deps);
	const context = selected?.context ?? resolveGitContext(root());
	const github = { ...deps, selected };
	if (options.ifNeeded) {
		const named = ({ repository, number }: { repository: string; number: number }) => {
			const [owner, repo] = repository.split("/") as [string, string];
			return { owner, repo, number };
		};
		const why = await covered(
			context,
			options,
			github,
			async (pull) =>
				(await pullRequestStatuses([named(pull)], await readDeps(named(pull), undefined, signal), "review"))[0]!,
			async (pull) => (await readSnapshots(await deps.reader(named(pull)), [named(pull)]))[0]!.body,
			signal,
		);
		if (why !== null) {
			const next = `next done: no round ran, since ${why}`;
			if (options.json) printJson(coveredOutput, { covered: why, disposition: "done", recordError: null, next });
			else print(next);
			return 0;
		}
	}

	// Decided once, before the round: a PR's own build never records its own review, whatever it finds.
	const own =
		runsFromCheckout(context, out.entry) || (selected !== undefined && runsFromHead(selected.head, out.entry));
	const sessions = sessionQueue(cli);
	let queuedReview = false;
	let record: Recorded | undefined;
	try {
		return await review(
			{ ...options, selected, root: context, own, signal },
			{
				env: process.env,
				transport: out.transport,
				warn,
				models: async (context, base, branch) => {
					try {
						return await pullModels(context, base, branch, github);
					} catch (error) {
						// A checkout's own local run can work offline and cannot attest a status.
						if (
							own &&
							!selected &&
							(error instanceof CredentialError || (options.size !== undefined && error instanceof GitHubOutage))
						)
							return null;
						throw error;
					}
				},
				progress: (pull) => reviewedPull(pull, { env: process.env, fetch, warn }),
				stallSince: async ({ repository, number }) => {
					const [owner, repo] = repository.split("/") as [string, string];
					const pr = { owner, repo, number };
					const reader = await github.reader(pr);
					const [comments, reviews] = await Promise.all([writerComments(reader, pr), reviewStatuses(reader, pr)]);
					const told = comments.at(-1) === undefined ? -Infinity : Date.parse(comments.at(-1)!.at);
					const lists = await Promise.all(
						reviews
							.filter(({ status }) => Date.parse(String(status.createdAt)) > told)
							.map(({ oid }) => reader.all(`${repositoryPath(pr)}/commits/${oid}/statuses?per_page=100`)),
					);
					const statuses = lists
						.flat()
						.filter(({ context }) => context === REVIEW_CONTEXT)
						.map(({ state, created_at }) => ({ state, at: Date.parse(String(created_at)) }));
					const answeredAt = Math.max(told, ...statuses.filter(({ state }) => state === "success").map(({ at }) => at));
					return statuses.filter(({ state, at }) => state === "failure" && at > answeredAt).length;
				},
				// Check where the review can be recorded before a reviewer spends a round.
				posting: own
					? undefined
					: (context, base, branch, baseSha) => requirePosting(context, base, branch, baseSha, github),
				// Keep checkout-only runs possible without a forge login.
				merged: own ? undefined : (pull) => pullMerged(pull, github),
				closed: (pulls) => closedPulls(pulls, github),
				// Only a named PR requires a forge lookup for a checkout's own build.
				author: own && !selected ? undefined : (context, base, branch) => reviewAuthor(context, base, branch, github),
				identify: own ? (context, base, branch) => pullOn(context, base, branch, github).catch(() => null) : undefined,
				queue: sessions.add,
			},
			async (reviewed, store) => {
				// The rounds are saved either way, so their report prints before a failed record.
				let recordError: string | null = null;
				let recordCause: unknown;
				try {
					record = own
						? { skipped: OWN_REVIEW }
						: await commitReview(context, reviewed, store, {
								...github,
								...postingDeps,
								enqueue: (upload, hold) =>
									queueReview(upload, hold, {
										...postingDeps,
										warn,
										queued: () => {
											queuedReview = true;
										},
									}),
							});
				} catch (error) {
					recordCause = error;
					recordError = message(error);
				}
				const { disposition, next } = conclusion(reviewed, record, recordError);
				if (options.json)
					printJson(reviewOutput, {
						disposition,
						rounds: reviewed.rounds,
						tallies: reviewed.tallies,
						level: reviewed.level,
						skipped: reviewed.skipped,
						unneeded: reviewed.unneeded ?? null,
						decisions: reviewed.decisions ?? [],
						askFirst: reviewed.askFirst ?? null,
						accepted: reviewed.accepted ?? null,
						stalled: reviewed.stallReason !== undefined,
						stallReason: reviewed.stallReason ?? null,
						record: record ?? null,
						recordError,
						next,
					});
				else {
					for (const line of roundLines(reviewed)) print(line);
					if (record !== undefined) print(recordLine(record));
					print(next);
				}
				if (recordError !== null) {
					const code = await cli.fail(
						new Error(`the round finished, but recording it failed: ${recordError}`, { cause: recordCause }),
						"stdout has the finished round, which is saved but not recorded on the PR",
					);
					return signal.aborted ? cancelled(signal) : code;
				}
				if (disposition !== "unrecorded") return 0;
				return signal.aborted ? cancelled(signal) : 1;
			},
		);
	} finally {
		sessions.send(record, queuedReview);
	}
}

/** Where a round went, on one line. */
function recordLine(record: Recorded): string {
	if (!("url" in record)) return `record skipped: ${record.skipped}`;
	const { url, status, post } = record;
	const unset =
		status === undefined
			? ""
			: "skipped" in status
				? `; status skipped: ${status.skipped}`
				: `; status refused: ${status.refused}`;
	return `record ${url}${unset}${post === undefined ? "" : `; post skipped: ${post.skipped}`}`;
}
