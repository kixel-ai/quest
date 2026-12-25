import { type FindingOutcome, parseReviews, type WorkerReviewUpload } from "@kixel-ai/quest-core/reviews";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import type { Sender } from "../auth";
import type { Ingest } from "../endpoint";
import { type Rows, u16, u32, u64 } from "../rows";

export const { path } = INGEST.reviews;

export const parse = (body: unknown) => parseReviews(body);

export const ingest: Ingest = (body, { poster, now }) => {
	const upload = parse(body);
	const ids = Object.fromEntries(upload.runs.map((run) => [run.repository, upload.repositoryId]));
	return {
		rows: (writers) => reviews(upload, poster.sender, new Date(now).toISOString(), { repositories: ids, writers }),
		admit: upload,
	};
};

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
