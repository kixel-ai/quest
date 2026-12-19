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
	runSeat?: "second" | "third";
	hardTurns?: string[];
	round: number;
	lockedTurns: string[];
	answered: string[];
	/** Which turns still witness a spent AFK restart, until a user's unlock covers them. */
	afkTurns: string[];
	unlockedUntilRound: number | null;
	scores: Partial<Record<Seat, number>>;
	seen: string[];
}

/** Keep answers across retries, excluding the turns an acceptance still has to attest. */
export function snapshot(gate: Checkpoint, pending: string[] = []): PostedCheckpoint {
	const answered = gate.answered.filter((id) => !pending.includes(id));
	return {
		round: gate.round,
		locked: gate.lockedTurns.length > 0,
		remaining:
			gate.lockedTurns.length > 0 || gate.unlockedUntilRound === null ? 0 : gate.unlockedUntilRound - gate.round,
		afkUnlocked: gate.afkTurns.length > 0,
		...(answered.length > 0 && { answered }),
		scores: gate.scores,
	};
}

/** Only a pick at a held checkpoint starts a new two-round window. */
export function unlock(gate: Checkpoint, afk: boolean): Checkpoint {
	return {
		...gate,
		answered: [...gate.answered, ...gate.lockedTurns].sort(),
		afkTurns: afk ? gate.lockedTurns : [],
		lockedTurns: [],
		unlockedUntilRound: gate.round + 2,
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
	let { round, unlockedUntilRound } = local;
	const locked = new Set(local.lockedTurns);
	const answered = new Set(local.answered);
	const afk = new Set(local.afkTurns);
	let floor: Size = SIZES[0];
	const latest = local.seen.at(-1);
	const overlap = posted.findIndex((run) => run.seats.some((s) => s.id === latest));
	for (const [index, run] of posted.entries()) {
		if (run.level) floor = higher(floor, run.level);
		if (run.snapshot) {
			const state = run.snapshot;
			const turns = run.seats.map((s) => s.id);
			const accepted = run.accepted === true && state.locked;
			// Locks and answers can arrive in either order. A user's answer covers prior AFK
			// use on that history, never a concurrent restart on an unrelated turn.
			const answers = accepted ? [...(state.answered ?? []), ...turns] : (state.answered ?? []);
			for (const id of answers) {
				locked.delete(id);
				if (accepted || !state.afkUnlocked) afk.delete(id);
				else if (!answered.has(id)) afk.add(id);
				answered.add(id);
			}
			for (const id of turns) {
				seen.add(id);
				if (state.locked && !answered.has(id)) {
					locked.add(id);
					if (state.afkUnlocked) afk.add(id);
				}
			}
			// A later arrival can fill in an approval, but cannot move its deadline.
			const remaining = accepted ? 2 : state.remaining;
			if (remaining) unlockedUntilRound = Math.max(unlockedUntilRound ?? 0, state.round + remaining);
			if (state.round > round) {
				round = state.round;
				scores = run.accepted ? {} : { ...state.scores };
			} else if (state.round === round && run.accepted) scores = {};
			continue;
		}
		// Older ordered runs carry scores but no evidence of authorization.
		if (index < overlap || (local.lockedTurns.length > 0 && overlap < 0)) continue;
		const seats = run.seats.filter((s) => !seen.has(s.id));
		if (!seats.length) continue;
		round++;
		const stalled = seats.some((s) => s.open && s.score !== null && s.score <= (scores[s.seat] ?? -1));
		if (run.handBack || (round >= (unlockedUntilRound ?? 0) && stalled))
			// A retry posts the whole panel, even when only its new seat advanced.
			for (const seat of run.seats) if (!answered.has(seat.id)) locked.add(seat.id);
		for (const seat of seats) {
			seen.add(seat.id);
			if (!seat.open) delete scores[seat.seat];
			else if (seat.score !== null) scores[seat.seat] = seat.score;
		}
	}
	return {
		gate: {
			...local,
			round,
			lockedTurns: [...locked].sort(),
			answered: [...answered].sort(),
			afkTurns: [...afk].sort(),
			unlockedUntilRound: unlockedUntilRound !== null && unlockedUntilRound > round ? unlockedUntilRound : null,
			scores,
			seen: [...seen],
		},
		floor,
	};
}

/** Only verified attempts supply gating facts. */
export function progressSql(pull: WrittenPull) {
	const reporting = repositoryFilter(pull);
	return `WITH verified AS (
 SELECT * FROM verified_review_runs FINAL
 WHERE repository_id = ${pull.repositoryId} AND number = ${pull.number}
), turns AS (
 SELECT *, arrayJoin(seats) AS s, concat(s.harness, ':', s.session, ':', toString(s.round)) AS turn
 FROM verified WHERE carried_from IS NULL AND run != ''
 AND if(checkpoint IS NULL, review_order > 0, review_status != '')
)
SELECT toJSONString((r.head, r.run, r.outcome, r.base_sha, ifNull(r.review_status, ''))) AS run, r.checkpoint AS checkpoint, r.level AS level, r.outcome AS outcome,
 r.turn AS turn, r.s.seat AS seat, r.s.score AS score,
 toUInt32(length(r.s.open_findings)) AS findings, r.s.open_high_findings AS high,
 arrayFilter(d -> JSONExtractString(d, 'roundId') = r.turn
  AND has(r.s.open_findings, JSONExtractUInt(d, 'finding'))
  AND JSONExtractRaw(d, 'ruling') NOT IN ('', 'null'), JSONExtractArrayRaw(r.disputes)) AS rulings
FROM turns r
ORDER BY r.review_order, r.ingested_at, run, seat
UNION ALL
SELECT 'skipped', NULL, '', '', '', '', NULL, 0, [], []
FROM v_review_runs WHERE ${reporting} AND number = ${pull.number} AND push_verified IS NULL LIMIT 1`;
}

/** Read the PR's posted progress when this host has warehouse access. */
export async function postedProgress(
	pull: WrittenPull,
	deps: QueryDependencies & { warn?: (line: string) => void },
): Promise<Attempt[]> {
	const rows = await reviewQuery(progressSql(pull), deps);
	const runs = new Map<string, Attempt>();
	const held = new Set<Attempt>();
	for (const line of rows.trim().split("\n")) {
		if (!line) continue;
		const row = JSON.parse(line);
		if (row.run === "skipped") {
			(deps.warn ?? console.warn)(
				"Skipped review history without verified push access. Older checkpoints may be missing.",
			);
			continue;
		}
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
			if (row.outcome === "findings accepted") run.accepted = true;
		}
		const closed = new Set<number>();
		for (const raw of row.rulings) {
			const { finding, ruling } = JSON.parse(raw);
			if (!Number.isInteger(finding) || finding < 1 || typeof ruling?.irreversible !== "boolean")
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
