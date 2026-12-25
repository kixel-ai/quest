// Each parsed post as the rows it writes, by table, following the column comments in migrations/. The core parsers
// check a post's shape; these also check what ClickHouse's column types hold that the parsers allow (a whole token
// count, a PR number that fits UInt32, an instant DateTime64 can store), so a post ClickHouse would refuse is the
// sender's 400 rather than a 502 its retries repeat forever.

import type {
	AlertUpload,
	BreakageRecord,
	CiUpload,
	DecisionUpload,
	FindingOutcome,
	Heartbeat,
	HoldUpload,
	QueueUpload,
	QuotaUpload,
	RecordUpload,
	SessionRecord,
	SubscriptionQuotaUpload,
	WorkerReviewUpload,
} from "@kixel-ai/quest-core";
import { sessionTiming } from "@kixel-ai/quest-core";

import type { Sender } from "./auth";

/** Rows to insert, by table. */
export type Rows = Record<string, Record<string, unknown>[]>;

/** A post the core parser took but a column cannot hold. */
export class Unfit extends Error {}

const whole =
	(max: number) =>
	(value: number, field: string): number => {
		if (!Number.isSafeInteger(value) || value < 0 || value > max)
			throw new Unfit(`${field} is not a whole number to ${max}`);
		return value;
	};
const u16 = whole(0xffff);
const u32 = whole(0xffffffff);
const u64 = whole(Number.MAX_SAFE_INTEGER);

// DateTime64's range, and DateTime's, which the epoch-second columns use.
const DATETIME64 = [Date.parse("1900-01-01T00:00:00Z"), Date.parse("2299-12-31T23:59:59.999Z")] as const;
const DATETIME = [0, 0xffffffff * 1000] as const;

function instant(iso: string, field: string, [min, max]: readonly [number, number] = DATETIME64): string {
	const at = Date.parse(iso);
	if (!(at >= min && at <= max)) throw new Unfit(`${field} is out of range`);
	return iso;
}

/** Epoch seconds as an ISO 8601 instant a DateTime column holds. */
const seconds = (epoch: number, field: string): string =>
	instant(new Date(epoch * 1000).toISOString(), field, DATETIME);

const seat = ({ harness, model, effort }: { harness: string; model: string; effort: string }) => ({
	harness,
	model,
	effort,
});

/**
 * A session's row, its repository named by the ID its sender resolved, else 0 to resolve the name as of `namedAt`, when
 * the sender read it.
 */
export function session(
	r: SessionRecord,
	host: string,
	repositoryId: number,
	namedAt: string,
): Record<string, unknown> {
	const timing = sessionTiming(r);
	const total = (pick: (m: SessionRecord["models"][number]) => number, field: string) =>
		u64(
			r.models.reduce((sum, m) => sum + u64(pick(m), field), 0),
			field,
		);
	return {
		harness: r.harness,
		session: r.session,
		parent: r.parent,
		repository: r.repository,
		repository_id: u64(repositoryId, "the repository ID"),
		named_at: namedAt,
		branch: r.branch,
		quest: r.quest,
		pulls: r.pulls.map((n) => u32(n, "a PR number")),
		role: r.role,
		size: r.routing?.size ?? null,
		model: r.routing?.picked.model ?? null,
		effort: r.routing?.picked.effort ?? null,
		arm: r.routing?.arm ?? null,
		cohort: r.routing?.cohort ?? null,
		experiments: {
			...(r.routing?.cohort && r.routing.arm ? { [r.routing.cohort]: r.routing.arm } : {}),
			...r.routing?.experiments,
		},
		rules_version: r.rulesVersion,
		breaker_verdict: r.breakerVerdict ?? null,
		models: r.models.map((m) => ({
			model: m.model,
			effort: m.effort,
			input: m.input,
			cache_write: m.cacheWrite,
			cache_read: m.cacheRead,
			output: m.output,
			cost: m.cost,
			complete: m.complete,
		})),
		input_tokens: total((m) => m.input, "input tokens"),
		cache_write_tokens: total((m) => m.cacheWrite, "cache write tokens"),
		cache_read_tokens: total((m) => m.cacheRead, "cache read tokens"),
		output_tokens: total((m) => m.output, "output tokens"),
		empty_poll_turns: r.emptyPolls?.turns ?? null,
		empty_poll_tokens: r.emptyPolls?.tokens ?? null,
		cost: r.cost,
		complete: r.complete,
		unpriced_codes: [...new Set(r.models.flatMap((m) => m.unpricedCodes ?? []))],
		catalog_revision: r.catalogRevision ?? null,
		start: instant(r.start, "a session's start"),
		end: instant(r.end, "a session's end"),
		waits: (r.waits ?? []).map((w) => ({
			kind: w.kind,
			start: instant(w.start, "a wait's start"),
			end: instant(w.end, "a wait's end"),
			until: w.until,
		})),
		idle_ms: timing.idle,
		timing: {
			active_ms: timing.active,
			wait_ms: timing.waiting,
			unknown_ms: timing.unknown,
			cpu_ms: timing.cpu,
			waits_by_kind_ms: timing.byKind,
		},
		shell_groups: (r.shell ?? []).map((group) => ({
			group_id: group.groupId ?? null,
			cpu_ms: group.cpu,
			shared: group.shared,
			calls: group.calls.map((call) => ({
				command: call.command,
				start: instant(call.start, "a shell call's start"),
				end: instant(call.end, "a shell call's end"),
				exit: call.exit ?? null,
			})),
		})),
		host,
		raw: JSON.stringify(r),
	};
}

/**
 * A breakage as one sender's report: a host's GitHub user ID, or 0 for a merged fix's own `## Caused by` line. The
 * repository ID, when the sender's evidence carried it, covers its fix and replaced fix too, which are in the same
 * repository; 0 leaves v_breakage_references to resolve the name as of `namedAt`, by default when it was observed.
 */
export function breakage(
	b: BreakageRecord,
	sender: number,
	{ repositoryId = 0, namedAt }: { repositoryId?: number; namedAt?: string } = {},
): Record<string, unknown> {
	const merged = b.culprit?.merged ?? null;
	return {
		repository: b.repository,
		repository_id: repositoryId,
		sender: u64(sender, "the sender"),
		culprit: b.culprit === null ? 0 : u32(b.culprit.number, "the culprit"),
		culprit_merged: merged === null ? null : instant(merged, "the culprit's merge"),
		culprit_tier: b.culprit?.tier ?? null,
		culprit_size: b.culprit?.size ?? null,
		culprit_writers: (b.culprit?.writers ?? []).map(seat),
		culprit_reviewers: (b.culprit?.reviewers ?? []).map(seat),
		// A posted breakage's fix is in its culprit's repository; only a merged fix's `## Caused by` names another.
		fix_repository: b.fix === null ? "" : b.repository,
		fix_repository_id: b.fix === null ? 0 : repositoryId,
		fix: b.fix === null ? 0 : u32(b.fix, "the fix"),
		incident: b.incident ?? "",
		found: b.found,
		reviewer: b.reviewer ?? null,
		severity: b.severity ?? null,
		replaces_repository: b.replaces == null ? null : b.repository,
		replaces_repository_id: b.replaces == null ? 0 : repositoryId,
		replaces: b.replaces == null ? null : u32(b.replaces, "the fix it replaces"),
		at: instant(b.at, "a breakage's time"),
		...(namedAt !== undefined && { named_at: namedAt }),
	};
}

/** A record upload's sessions and breakage reports, in the repository its ID names, received at `now`. */
export function records(upload: RecordUpload, sender: Sender, now: number): Rows {
	const namedAt = new Date(now).toISOString();
	const repositoryId = u64(upload.repositoryId, "the repository ID");
	const reports = upload.breakages.map((b) => {
		// Sender 0 is a merged fix's own `## Caused by` line, which no post may stand in for.
		if (!sender.githubId) throw new Error("a posted breakage report needs its sender's GitHub user ID");
		// Only a signed merge attributes a fix, so a post may report an incident and its culprit but not what fixed it.
		if (b.fix !== null || b.replaces != null)
			throw new Error("a posted breakage report cannot name a fix; the merged fix's own ## Caused by line does");
		return breakage(b, sender.githubId, { repositoryId, namedAt });
	});
	return {
		sessions: upload.records.map((r) => session(r, sender.host, repositoryId, namedAt)),
		breakage_reports: reports,
	};
}

/**
 * A review post's runs, rounds, findings, and outcomes, each run's repository by its ID in `ids` when the post carried
 * one, else resolved by name as of `namedAt`, when the post read it.
 */
export function reviews(
	upload: WorkerReviewUpload,
	sender: Sender,
	namedAt: string,
	{
		repositories: ids,
		writers,
	}: {
		repositories: Readonly<Record<string, number>>;
		/** Absent for legacy posts, empty for verified non-writers. */
		writers?: ReadonlySet<number>;
	},
): Rows {
	const rows: Rows = {
		review_runs: [],
		review_rounds: [],
		review_findings: [],
		review_round_orders: [],
		finding_outcomes: [],
		finding_supersessions: [],
	};
	// A moved acceptance puts the status on the carry. Only pair it with the unique reviewed
	// run in that two-run upload. A sibling reviewed run never lends its status.
	const carry =
		upload.runs.length === 2
			? upload.runs.find((r) => "carried" in r && r.outcome === "findings accepted" && r.status)
			: undefined;
	const accepted = new Map<string, { findings: number; by: "maintainer" | "advisor" }>();
	const roundKey = ({
		repository,
		number,
		harness,
		session,
		round,
	}: Pick<FindingOutcome, "repository" | "number" | "harness" | "session" | "round">) =>
		JSON.stringify([repository, number, harness, session, round]);
	const refuted = new Set(
		upload.outcomes.filter((o) => o.outcome === "refuted").map((o) => `${roundKey(o)}:${o.finding}`),
	);
	for (const r of upload.runs) {
		const number = u32(r.number, "a run's number");
		const first = r.rounds[0];
		const run = first === undefined ? "" : `${first.harness}:${first.session}:${first.round}`;
		const classifier = r.risk?.classifier ?? null;
		const named = { repository_id: u64(ids[r.repository] ?? 0, "the repository ID"), named_at: namedAt };
		const [reviewed, carried] = "carried" in r ? [null, r.carried] : [r, null];
		const verified =
			named.repository_id > 0 &&
			sender.githubId !== null &&
			Number.isSafeInteger(sender.githubId) &&
			sender.githubId > 0
				? (writers?.has(named.repository_id) ?? null)
				: null;
		const attempt = {
			repository: r.repository,
			...named,
			number,
			head: r.head,
			run,
			base_ref: r.base.ref,
			base_sha: r.base.sha,
			level: reviewed?.level ?? null,
			outcome: r.outcome,
			rules_version: r.rulesVersion ?? null,
			disputes: JSON.stringify(reviewed?.disputes ?? []),
			decisions: JSON.stringify(r.decisions ?? []),
			author_access: r.authorAccess ?? null,
			changed_codeowners: r.changedCodeowners ?? null,
			changed_github: r.changedGithub ?? null,
			changed_rules: r.changedRules ?? null,
			checkpoint: reviewed?.checkpoint ? JSON.stringify(reviewed.checkpoint) : null,
			review_status: r.status ?? null,
			carried_from: carried?.from ?? null,
		};
		// Older senders omit `acceptedBy`; until they drain, advisor acceptances are the ones with a review order, even on replay.
		// Explicit --accept sends no order, regardless of the maintainer's reason.
		const runAcceptedBy = r.acceptedBy ?? (r.status !== undefined && r.order !== undefined ? "advisor" : "maintainer");
		rows.review_runs!.push({
			...attempt,
			accepted_by: r.outcome === "findings accepted" ? runAcceptedBy : null,
			push_verified: verified,
			// A run with no tier leaves these empty, which the views read as null.
			tier: r.risk?.tier ?? "",
			classified: r.risk?.classified ?? "",
			risk_reason: r.risk?.reason ?? "",
			risk_file: r.risk?.riskFile ?? null,
			classifier_harness: classifier?.harness ?? null,
			classifier_model: classifier?.model ?? null,
			classifier_effort: classifier?.effort ?? null,
			classifier_session: classifier?.session ?? null,
			carry_reason: carried?.reason ?? null,
			unneeded: reviewed?.unneeded ? JSON.stringify(reviewed.unneeded) : null,
			host: sender.host,
		});
		// A later upload may replace any telemetry row, including a seat, finding or order.
		// Capture the gating facts together while they still belong to this verified attempt.
		const ordered = r.outcome !== "findings accepted" || runAcceptedBy === "advisor";
		if (verified) {
			const seats = r.rounds
				.filter((round) => round.seat !== "shadow")
				.map(({ seat, harness, session, round, score, findings }) => {
					const turn = roundKey({ repository: r.repository, number, harness, session, round });
					const open = findings.flatMap((f, i) =>
						f.severity === "low" || refuted.has(`${turn}:${i + 1}`) ? [] : [i + 1],
					);
					return {
						seat,
						harness,
						session,
						round,
						score,
						open_findings: open,
						open_high_findings: open.filter((n) => findings[n - 1]!.severity === "high"),
					};
				});
			rows.verified_review_runs ??= [];
			rows.verified_review_runs.push({
				...attempt,
				propagated: r.decisions?.length === 0,
				covered_statuses: r.coveredStatuses ?? [],
				// `ask_first` cannot tell unjudged gates from none tripped, so a run that judged none is stored as unreplayable.
				diff_digest: (reviewed?.askFirst && reviewed.diffDigest) ?? null,
				rules_digest: (reviewed?.askFirst && reviewed.rulesDigest) ?? null,
				ask_first: reviewed?.askFirst ?? [],
				sender: sender.githubId,
				seats,
				review_order: ordered ? (r.order ?? null) : null,
			});
		}
		for (const round of r.rounds) {
			const key = {
				repository: r.repository,
				number,
				harness: round.harness,
				session: round.session,
				round: u16(round.round, "a round's number"),
			};
			const notes = round.notes ?? [];
			if (
				r.outcome === "findings accepted" &&
				(r.status ||
					(carry &&
						"carried" in carry &&
						carry.repository === r.repository &&
						carry.number === number &&
						carry.carried.from === r.head))
			)
				accepted.set(roundKey(key), { findings: round.findings.length, by: runAcceptedBy });
			rows.review_rounds!.push({
				...key,
				...named,
				head: r.head,
				run,
				model: round.model,
				effort: round.effort,
				seat: round.seat,
				score: round.score,
				rationale: round.rationale,
				findings: u16(round.findings.length, "a round's findings"),
				notes: u16(notes.length, "a round's notes"),
			});
			// Only an advisor acceptance preserves the original review's order.
			// Keyed by GitHub user ID, as the Worker's posts name their sender, so one round never has two owners.
			if (r.order !== undefined && ordered && sender.githubId !== null)
				rows.review_round_orders!.push({
					...key,
					seat: round.seat,
					github_id: sender.githubId,
					review_order: r.order,
				});
			for (const [note, list] of [
				[false, round.findings],
				[true, notes],
			] as const)
				list.forEach((f, i) => {
					rows.review_findings!.push({
						...key,
						note,
						finding: i + 1,
						path: f.path,
						line_start: f.start === null ? null : u32(f.start, "a finding's start"),
						line_end: f.end === null ? null : u32(f.end, "a finding's end"),
						severity: f.severity,
						title: f.title,
						body: f.body ?? null,
					});
				});
		}
	}
	for (const o of upload.outcomes) {
		const key = {
			repository: o.repository,
			number: u32(o.number, "an outcome's number"),
			harness: o.harness,
			session: o.session,
			round: u16(o.round, "an outcome's round"),
			finding: u16(o.finding, "an outcome's finding"),
		};
		const acceptance = accepted.get(roundKey(key));
		if (o.outcome === "deferred" && acceptance !== undefined && o.finding <= acceptance.findings) {
			rows.finding_acceptances ??= [];
			rows.finding_acceptances.push({
				...key,
				repository_id: u64(ids[o.repository] ?? 0, "the repository ID"),
				accepted_by: acceptance.by,
				named_at: namedAt,
			});
		}
		// A supersession keys apart, so it never replaces a verdict however the rows merge.
		if (o.outcome === "superseded") {
			const to = o.carriedTo;
			rows.finding_supersessions!.push({
				...key,
				reason: o.reason,
				// Named as a dispute's `roundId` names its round, which v_dispute_rulings follows it by.
				carried_round: to ? `${to.harness}:${to.session}:${u16(to.round, "a carrier's round")}` : null,
				carried_finding: to ? u16(to.finding, "a carrier's finding") : null,
			});
		} else
			rows.finding_outcomes!.push({
				...key,
				repository_id: u64(ids[o.repository] ?? 0, "the repository ID"),
				named_at: namedAt,
				outcome: o.outcome,
				reason: o.reason,
			});
	}
	return rows;
}

/** A decision post's decisions. */
export function decisions(upload: DecisionUpload): Rows {
	return {
		decisions: upload.decisions.map((d) => ({
			repository: d.repository,
			number: d.number === null ? null : u32(d.number, "a decision's number"),
			harness: d.actor.harness,
			session: d.session,
			surfaced: d.surfaced,
			ordinal: u16(d.index, "a decision's index"),
			at: instant(d.at, "a decision's time"),
			title: d.title,
			role: d.actor.role,
			model: d.actor.model,
			effort: d.actor.effort,
			arm: d.actor.arm,
			cohort: d.actor.cohort,
			category: d.category,
			recommended: d.recommended,
			picked: d.picked,
			answer: d.answer,
			prompts: u32(d.load.prompts, "the load's prompts"),
			waiting: u32(d.load.waiting, "the load's waiting items"),
			answer_ms: d.load.answerMs === null ? null : u64(d.load.answerMs, "the load's answer time"),
			dialog_id: d.dialogId ?? null,
			rules_version: d.rulesVersion,
		})),
	};
}

const HOUR = 60 * 60;

/** A subscription quota post's samples, each under the sampling host, which never names the seat. */
export function subscriptionQuota({ samples }: SubscriptionQuotaUpload, { person, host }: Sender): Rows {
	return {
		subscription_quota_samples: samples.map((s) => ({
			person,
			host,
			provider: s.provider,
			pool: s.pool,
			account: s.account,
			window: s.window,
			at: s.at,
			used_percent: s.used_percent,
			resets_at: s.resets_at === null ? null : instant(s.resets_at, "a sample's resets_at"),
			monthly_usd: s.monthly_usd,
			share_of_weekly: s.share_of_weekly,
			grant: s.grant_claim?.grant ?? null,
			grant_result: s.grant_claim?.result ?? null,
			grant_at: s.grant_claim === null ? null : instant(s.grant_claim.at, "a grant claim's at"),
		})),
	};
}

/** An alert post's events. The sending host is their `reporter`, while `host` is the one an alert is about. */
export function alerts({ events }: AlertUpload, { host: reporter }: Sender): Rows {
	return {
		alerts: events.map(({ at, threadId, durationMs, ...event }) => ({
			...event,
			at: instant(at, "an event's at"),
			thread_id: threadId ?? null,
			duration_ms: durationMs ?? null,
			reporter,
		})),
	};
}

/** A quota post's samples, and its request count for the clock hour before its `at`. */
export function quota(upload: QuotaUpload, sender: Sender): Rows {
	const { person, host } = sender;
	return {
		quota_samples: upload.samples.map((s) => ({
			person,
			host,
			resource: s.resource,
			at: seconds(upload.at, "the sample time"),
			limit: u32(s.limit, "a sample's limit"),
			used: u32(s.used, "a sample's use"),
			reset: seconds(s.reset, "a sample's reset"),
		})),
		quota_requests:
			upload.requests === undefined
				? []
				: [
						{
							person,
							host,
							hour: seconds((Math.floor(upload.at / HOUR) - 1) * HOUR, "the request hour"),
							requests: u32(upload.requests, "the request count"),
							partial: upload.partial === true,
						},
					],
	};
}

/** A heartbeat, as received at `now` (epoch ms). */
export function heartbeat(beat: Heartbeat, sender: Sender, now: number): Rows {
	return {
		heartbeats: [
			{
				host: sender.host,
				at: new Date(now).toISOString(),
				ended: beat.ended,
			},
		],
	};
}

/** A queue post's events and, for a land daemon, landing evidence and the latest poll. */
export function queue(upload: QueueUpload, sender: Sender, trusted: boolean): Rows {
	const repositoryId = u64(upload.repositoryId, "the repository ID");
	const events = upload.events.map((e) => ({
		repository: e.repository,
		repository_id: repositoryId,
		base: e.base,
		number: u32(e.number, "an event's number"),
		candidate: e.candidate,
		state: e.state,
		at: instant(e.at, "an event's time"),
		duration_ms: e.durationMs === null ? null : u64(e.durationMs, "an event's duration"),
		reason: e.reason,
		failures: e.failures ?? [],
		host: sender.host,
	}));
	const rows: Rows = { queue_events: events };
	if (!trusted) return rows;
	rows.queue_landings = events.flatMap((e, i) =>
		e.state === "landed"
			? [
					{
						repository: e.repository,
						repository_id: e.repository_id,
						base: e.base,
						number: e.number,
						candidate: e.candidate,
						commit: upload.events[i]!.commit ?? null,
						at: e.at,
					},
				]
			: [],
	);
	const { snapshot } = upload;
	if (snapshot)
		rows.queue_snapshots = [
			{
				repository_id: repositoryId,
				repository: snapshot.repository,
				base: snapshot.base,
				at: instant(snapshot.at, "the snapshot's time"),
				entries: snapshot.entries.map((entry) => ({
					number: u32(entry.number, "a queue entry's number"),
					enqueued_at: instant(entry.enqueuedAt, "a queue entry's enqueue time"),
					testing_since: entry.state === "testing" ? instant(entry.testingSince, "a queue entry's test start") : null,
				})),
			},
		];
	return rows;
}

/** A CI post's job, stages, and benchmark points, posted from `host`. */
export function ci(upload: CiUpload, host: string): Rows {
	const { run } = upload;
	const key = {
		repository: run.repository,
		run_id: u64(run.runId, "the run's ID"),
		attempt: u16(run.attempt, "the run's attempt"),
		job: run.job,
	};
	const startedAt = instant(run.startedAt, "the run's start");
	const result: Rows = {
		ci_runs: [
			{
				...key,
				workflow: run.workflow,
				event: run.event,
				branch: run.branch,
				commit: run.commit,
				number: run.number === null ? null : u32(run.number, "the run's PR"),
				status: run.status,
				started_at: startedAt,
				ended_at: instant(run.endedAt, "the run's end"),
				cpu_ms: run.cpuMs ?? null,
				peak_memory_bytes: run.peakMemoryBytes ?? null,
				io_read_bytes: run.ioReadBytes ?? null,
				io_write_bytes: run.ioWriteBytes ?? null,
				psi_cpu_ms: run.psiCpuMs ?? null,
				psi_memory_ms: run.psiMemoryMs ?? null,
				psi_io_ms: run.psiIoMs ?? null,
				nix_built_paths: run.nixBuiltPaths ?? null,
				nix_substituted_paths: run.nixSubstitutedPaths ?? null,
				nix_downloaded_bytes: run.nixDownloadedBytes ?? null,
				host,
			},
		],
		benchmarks: upload.benchmarks.map((b) => ({
			...key,
			branch: run.branch,
			commit: run.commit,
			at: startedAt,
			benchmark: b.benchmark,
			measure: b.measure,
			unit: b.unit,
			value: b.value,
			lower: b.lower,
			upper: b.upper,
		})),
	};
	if (upload.stages)
		result.ci_stages = upload.stages.map((s) => ({
			...key,
			workflow: run.workflow,
			started_at: startedAt,
			stage: s.name,
			status: s.status,
			wall_ms: s.wallMs,
			cpu_ms: s.cpuMs ?? null,
			peak_memory_bytes: s.peakMemoryBytes ?? null,
			nix_built_paths: s.nixBuiltPaths ?? null,
		}));
	return result;
}

/** A hold post's owners, on the sender's own host. */
export function holds(upload: HoldUpload, { person, host }: Sender): Rows {
	return {
		holds: upload.holds.map(({ at, goneAt, ...hold }) => ({
			...hold,
			repository_id: upload.repositoryId,
			person,
			host,
			at: instant(at, "a hold's time"),
			gone_at: goneAt === null ? null : instant(goneAt, "a hold's gone time"),
		})),
	};
}
