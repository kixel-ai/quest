import { GitHub, link, repositoryPath, type ObjectValue } from "@kixel-ai/quest-core/github/client";
import { REVIEW_CONTEXT, reviewTarget, unrecordedOutcome } from "@kixel-ai/quest-core/github/review-trust";
import type { ClaimDependencies } from "./claims";
import {
	type PostedCheckpoint,
	parseCheckpoint,
	RUN_OUTCOMES,
	SIZES,
	type Size,
	storedSize,
} from "@kixel-ai/quest-core/core";
import { higher } from "./models";
import { type QueryDependencies, reviewQuery } from "./query";
import { repositoryFilter, type WrittenPull } from "./writers";

type Seat = "pick" | "second" | "third";

/** The gating seats that actually ran, after binding dismissals. */
export interface Attempt {
	level: Size | null;
	seats: { id: string; seat: Seat; score: number | null; open: boolean }[];
	handBack: boolean;
	snapshot?: PostedCheckpoint;
	accepted?: true;
}

/** PR-wide progress survives changes of model, session, base and head. */
export interface Checkpoint {
	round: number;
	lockedTurns: string[];
	unlockedUntilRound: number | null;
	afkUnlocked?: true;
	scores: Partial<Record<Seat, number>>;
	seen: string[];
}

/** A bounded snapshot, independent of the checkout's deduplication history. */
export function snapshot(gate: Checkpoint): PostedCheckpoint {
	return {
		round: gate.round,
		locked: gate.lockedTurns.length > 0,
		remaining:
			gate.lockedTurns.length > 0 || gate.unlockedUntilRound === null ? 0 : gate.unlockedUntilRound - gate.round,
		afkUnlocked: gate.afkUnlocked === true,
		scores: gate.scores,
	};
}

/** Apply each reviewer turn once, even when a retry repeats one of the seats. */
export function advance(before: Checkpoint, attempt: Attempt): Checkpoint {
	return recover(before, [attempt]).gate;
}

/** Recover remote turns absent from the checkout, including turns posted by another host. */
export function recover(local: Checkpoint, posted: Attempt[]) {
	const seen = new Set(local.seen);
	let scores = { ...local.scores };
	let afk = local.afkUnlocked;
	let { round, unlockedUntilRound } = local;
	const locked = new Set(local.lockedTurns);
	let floor: Size = SIZES[0];
	// A delayed post from before the last local turn cannot grant an unlock.
	const latest = local.seen.at(-1);
	const overlap = posted.findIndex((run) => run.seats.some((s) => s.id === latest));
	for (const [index, run] of posted.entries()) {
		if (run.level) floor = higher(floor, run.level);
		if (run.snapshot) {
			const state = run.snapshot;
			const turns = run.seats.map((s) => s.id);
			const fresh = turns.filter((id) => !seen.has(id));
			for (const id of turns) seen.add(id);
			const answered = run.accepted && state.locked;
			const locking = state.locked && !answered;
			const matches = turns.some((id) => locked.has(id));
			// A lock can arrive after a concurrent host has already advanced. An
			// acceptance or unchanged retry only answers the turns it reposts.
			if (answered || state.remaining === 2) {
				for (const id of turns) locked.delete(id);
			}
			if (state.round <= round) {
				if (state.afkUnlocked && !answered && (matches || fresh.length)) afk = true;
				if (locking) {
					for (const id of fresh) locked.add(id);
					if (!fresh.length) continue;
					unlockedUntilRound = null;
				} else if (!(answered || state.remaining === 2) || !matches || locked.size) continue;
				if (state.round < round) continue;
			} else {
				// The first authorized round has one attempt left or immediately
				// hands back. Ordinary improvement cannot answer a concurrent lock.
				if (state.remaining === 1 || locking) locked.clear();
				if (!locked.size) afk = undefined;
				if (locking) for (const id of turns) locked.add(id);
			}
			round = state.round;
			const remaining = answered ? 2 : state.remaining;
			unlockedUntilRound = !locked.size && remaining ? round + remaining : null;
			afk = (locked.size && afk) || (!answered && state.afkUnlocked) || undefined;
			scores = { ...state.scores };
			continue;
		}
		if (index < overlap || (local.lockedTurns.length > 0 && overlap < 0)) continue;
		const seats = run.seats.filter((s) => !seen.has(s.id));
		if (!seats.length) continue;
		// A subsequent recorded review has already passed the prior checkpoint.
		if (locked.size) unlockedUntilRound = round + 2;
		locked.clear();
		round++;
		if (unlockedUntilRound !== null && round >= unlockedUntilRound) unlockedUntilRound = null;
		const stalled = seats.some((s) => s.open && s.score !== null && s.score <= (scores[s.seat] ?? -1));
		if (run.handBack || (unlockedUntilRound === null && stalled)) for (const seat of seats) locked.add(seat.id);
		for (const seat of seats) {
			seen.add(seat.id);
			if (!seat.open) delete scores[seat.seat];
			else if (seat.score !== null) scores[seat.seat] = seat.score;
		}
	}
	return {
		gate: {
			...(afk && { afkUnlocked: afk }),
			round,
			lockedTurns: [...locked],
			unlockedUntilRound,
			scores,
			seen: [...seen],
		},
		floor,
	};
}

/** One row per gating seat, ordered by run, with cumulative disputes scoped to their raising round. */
export function progressSql(pull: WrittenPull) {
	// When only the second seat runs again, the first seat still keys both posts. The first GitHub
	// status on each turn separates those attempts and keeps retries from moving them.
	// A read-only CLI posts telemetry without a status. Older posts only stored its numeric order.
	// Order snapshots by their newest seat's first appearance so a reused pick cannot move a retry back.
	const where = repositoryFilter(pull);
	return `WITH runs AS (
 SELECT id, unresolved, number, head, run, level, rules_version, outcome, disputes, ingested_at, checkpoint, review_status, base_sha, repository
 FROM v_review_runs WHERE ${where} AND number = ${pull.number} AND run != ''
), carries AS (
 SELECT id, unresolved, repository, number, carried_from, review_status, groupArray(2)([head, base_sha]) AS targets
 FROM v_review_runs WHERE ${where} AND number = ${pull.number} AND carried_from IS NOT NULL
  AND review_status IS NOT NULL AND outcome = 'findings accepted'
 GROUP BY id, unresolved, repository, number, carried_from, review_status
), seats AS (
 SELECT id, unresolved, repository, number, head, run, seat, score, findings,
  concat(harness, ':', session, ':', toString(round)) AS turn
 FROM v_review_rounds WHERE ${where} AND number = ${pull.number} AND seat != 'shadow'
), highs AS (
 SELECT id, unresolved, number, concat(harness, ':', session, ':', toString(round)) AS turn,
  groupArray(finding) AS high
 FROM v_finding_outcomes WHERE ${where} AND number = ${pull.number} AND severity = 'high'
 GROUP BY id, unresolved, number, turn
), orders AS (
 SELECT repository, number, concat(harness, ':', session, ':', toString(round)) AS turn,
  min(review_order) AS first_order
 FROM review_round_orders FINAL WHERE number = ${pull.number}
 GROUP BY repository, number, turn
)
SELECT if(r.checkpoint IS NULL, toString(o.first_order), concat('snapshot:',r.head,':',r.run)) AS run,
 c.targets AS carries, r.checkpoint AS checkpoint, r.review_status AS status, r.head AS head, r.base_sha AS base, r.repository AS repository, r.level AS level,
 r.rules_version AS rulesVersion, r.outcome AS outcome, s.turn AS turn, s.seat AS seat,
 s.score AS score, s.findings AS findings, h.high AS high,
 arrayFilter(d -> JSONExtractString(d, 'roundId') = s.turn AND JSONHas(d, 'ruling')
  AND JSONExtractRaw(d, 'ruling') != 'null', JSONExtractArrayRaw(r.disputes)) AS rulings
FROM runs r INNER JOIN seats s USING (id, unresolved, number, head, run)
LEFT JOIN carries c ON (c.id, c.unresolved, c.repository, c.number, c.carried_from, c.review_status)
 = (r.id, r.unresolved, r.repository, r.number, r.head, r.review_status)
LEFT JOIN highs h ON (h.id, h.unresolved, h.number, h.turn) = (s.id, s.unresolved, s.number, s.turn)
LEFT JOIN orders o ON (o.repository, o.number, o.turn) = (s.repository, s.number, s.turn)
WHERE if(r.checkpoint IS NULL, o.first_order > 0, r.review_status IS NOT NULL)
ORDER BY if(r.checkpoint IS NULL, o.first_order,
 max(o.first_order) OVER (PARTITION BY r.head, r.run)), r.ingested_at, r.run, s.seat`;
}

// An acceptance reposts the original turns before GitHub attests it. Only the very next
// review status after that exact interim failure can establish that this acceptance landed.
async function attested(
	pull: WrittenPull,
	row: { head: string; base: string; repository: string; status: string; carries: [string, string][] },
	deps: Pick<ClaimDependencies, "github">,
) {
	// Without a carry, only the original commit can attest this attempt.
	if (!row.status || row.carries.length > 1) return false;
	const [head, base] = row.carries[0] ?? [row.head, row.base];
	if (!/^[0-9a-f]{40}$/.test(head) || !/^[0-9a-f]{40}$/.test(base)) return false;
	const [owner, repo] = pull.repository.split("/") as [string, string];
	const [originalOwner, originalRepo] = row.repository.split("/") as [string, string];
	const target = reviewTarget({ owner: originalOwner, repo: originalRepo }, base, head);
	const client = new GitHub(deps.github());
	let newer: ObjectValue | undefined;
	for (
		let next: string | undefined = `${repositoryPath({ owner, repo })}/commits/${head}/statuses?per_page=100`;
		next;
	) {
		const { rows, response } = await client.list(next);
		for (const status of rows) {
			if (status.context !== REVIEW_CONTEXT) continue;
			if (status.node_id === row.status) {
				return (
					status.state === "failure" &&
					status.target_url === target &&
					unrecordedOutcome(status.description) === "findings accepted" &&
					newer?.state === "success" &&
					newer.target_url === target &&
					status.description === newer.description + ", unrecorded"
				);
			}
			newer = status;
		}
		next = link(response, "next");
	}
	return false;
}

/** Read the PR's posted progress when this host has warehouse access. */
export async function postedProgress(
	pull: WrittenPull,
	deps: QueryDependencies & Pick<ClaimDependencies, "github"> & { warn?: (line: string) => void },
): Promise<Attempt[]> {
	const rows = await reviewQuery(progressSql(pull), deps);
	const runs = new Map<string, Attempt>();
	const held = new Set<Attempt>();
	for (const line of rows.trim().split("\n")) {
		if (!line) continue;
		const row = JSON.parse(line);
		const level = storedSize(row.level ?? null);
		if (
			!RUN_OUTCOMES.includes(row.outcome) ||
			!Array.isArray(row.high) ||
			typeof row.run !== "string" ||
			typeof row.turn !== "string" ||
			!["pick", "second", "third"].includes(row.seat) ||
			(level !== null && !SIZES.includes(level as Size)) ||
			(row.score !== null && (!Number.isInteger(row.score) || row.score < 0 || row.score > 10)) ||
			!Number.isInteger(row.findings) ||
			row.findings < 0 ||
			!Array.isArray(row.rulings)
		)
			throw new Error("invalid posted review progress");
		const run: Attempt = runs.get(row.run) ?? {
			level: level as Size | null,
			seats: [],
			handBack: false,
		};
		if (row.checkpoint != null && !run.snapshot) {
			run.snapshot = parseCheckpoint(JSON.parse(row.checkpoint));
			if (row.outcome === "findings accepted" && run.snapshot.locked && (await attested(pull, row, deps)))
				run.accepted = true;
		}
		const closed = new Set<number>();
		for (const raw of row.rulings) {
			const { finding, ruling } = JSON.parse(raw);
			if (
				!Number.isInteger(finding) ||
				finding < 1 ||
				finding > row.findings ||
				typeof ruling?.irreversible !== "boolean"
			)
				throw new Error("invalid posted review ruling");
			if (ruling.closed === true) closed.add(finding);
			else if (row.outcome === "findings open") {
				if (ruling.irreversible || row.high.includes(finding)) run.handBack = true;
			}
		}
		run.seats.push({
			id: row.turn,
			seat: row.seat,
			score: row.score,
			open: row.outcome === "findings open" && row.findings > closed.size,
		});
		if (row.outcome === "findings open") held.add(run);
		runs.set(row.run, run);
	}
	// A redesign can hold the run even after every finding was dismissed.
	for (const run of held) if (!run.seats.some((seat) => seat.open)) run.handBack = true;
	return [...runs.values()];
}
