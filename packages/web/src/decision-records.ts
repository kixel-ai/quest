import { type DecisionRecord, parseDecisions } from "@kixel-ai/quest-core/core";
import { Access } from "./access";
import { chunks } from "./chunks";
import * as raw from "./raw";
import { bearer, check, derived, POSTS, readable } from "./records";
import type { Query } from "./store";

// `POST /decisions`: what `quest` posts of each agent decision, how it was put to the maintainer, and how it landed,
// appended to the `posts` stream as sent, less what its sender may not post. A repository's object derives its rows from
// the entry alone: one per decision, and one per dispute it settled, so a resend under the same key replaces the decision
// and an agreement rate counts it once. It shares nothing with the inbox's decisions (src/decisions.ts), which are the
// prompts people answer here.

/** The kind of entry a decision post is in the `posts` stream. */
export const KIND = "decision-records";

/** What a decision post's entry keeps of what the Worker knew when it accepted it. */
export interface Context {
	sender: number;
	/** Each repository it names, as lowercase `owner/repo`, by id. */
	repositories: Record<string, number>;
}

/** What became of a decision post: how many it kept, and what it left out. */
export type Outcome =
	| { status: 200; decisions: number; refused: string[] }
	| { status: 400 | 401 | 404; error: string };

/** A decision's place in the table: its repository, its actor's harness, its session, and its index. */
const place = (id: number, d: DecisionRecord) => [id, d.actor.harness, d.session, d.index];

/** How a decision is named in `refused`, without its title, which only people who may post it should hold. */
const named = (d: DecisionRecord) => `${d.repository} ${d.actor.harness} ${d.session}#${d.index}`;

const v = (i: number) => `j.value ->> '$[${i}]'`;
const PLACE = [0, 1, 2, 3].map(v);

/**
 * The statements that write the decisions and disputes of post `entry` that name repository `repositoryId` into tables
 * named after `shadow`. A resend by the same sender replaces the decision and its disputes; one by another person changes
 * nothing.
 */
export function derive(env: Env, entry: raw.Entry, shadow: string, repositoryId: number): D1PreparedStatement[] {
	const { sender, repositories } = entry.context as Context;
	// Most repositories follow a post that names only others, so they skip parsing it.
	if (!Object.values(repositories).includes(repositoryId)) return [];
	const decisions = parseDecisions(JSON.parse(entry.body as string)).decisions.flatMap((d) => {
		const id = repositories[d.repository];
		if (id === undefined) throw new Error(`the decision post names ${d.repository}, which its entry never resolved`);
		return id === repositoryId ? [d] : [];
	});
	const rows = decisions.map((d) => [
		repositoryId,
		d.actor.harness,
		d.session,
		d.index,
		d.number,
		Date.parse(d.at),
		d.title,
		d.actor.role,
		d.actor.model,
		d.actor.effort,
		d.actor.arm,
		d.actor.cohort,
		d.category,
		d.surfaced ? 1 : 0,
		d.recommended,
		d.picked,
		d.answer,
		d.outcome,
		d.load.prompts,
		d.load.waiting,
		d.load.answerMs,
		d.rulesVersion,
	]);
	// Each decision's key once, then its disputes, which SQL expands: a dispute row names its decision by id, so a long
	// session name is stored and bound once however many disputes follow, and a post cannot grow past what it carries.
	const ruled = decisions
		.filter((d) => d.disputes.length > 0)
		.map((d) => [
			repositoryId,
			d.actor.harness,
			d.session,
			d.index,
			d.disputes.map((x) => [
				x.roundId,
				x.finding,
				x.reviewer.harness,
				x.reviewer.model,
				x.reviewer.effort,
				x.writer.harness,
				x.writer.model,
				x.writer.effort,
				x.ruledBy,
				x.sidedWith,
			]),
		]);
	const keyed = (alias: string) =>
		[0, 1, 2, 3]
			.map((i) => `d.${["repository_id", "harness", "session", "idx"][i]} = ${alias}.value ->> '$[${i}]'`)
			.join(" AND ");
	// Disputes first out and last in: a resend's replace the earlier set, and only for a decision that stays its sender's.
	const dropped = chunks(rows.map((r) => r.slice(0, 4))).map((part) =>
		env.DB.prepare(
			`DELETE FROM ${shadow}decision_record_disputes WHERE sender = ?2 AND decision IN
			(SELECT d.id FROM json_each(?1) j JOIN ${shadow}decision_records d ON ${keyed("j")})`,
		).bind(part, sender),
	);
	const written = chunks(rows).map((part) =>
		env.DB.prepare(
			`INSERT INTO ${shadow}decision_records AS d (repository_id, harness, session, idx, number, at, title, role, model,
				effort, arm, cohort, category, surfaced, recommended, picked, answer, outcome, prompts, waiting, answer_ms,
				rules_version, sender, received_at)
			SELECT ${Array.from({ length: 22 }, (_, i) => v(i)).join(", ")}, ?2, ?3 FROM json_each(?1) j WHERE true
			ON CONFLICT (repository_id, harness, session, idx) DO UPDATE SET number = excluded.number, at = excluded.at,
				title = excluded.title, role = excluded.role, model = excluded.model, effort = excluded.effort,
				arm = excluded.arm, cohort = excluded.cohort, category = excluded.category, surfaced = excluded.surfaced,
				recommended = excluded.recommended, picked = excluded.picked, answer = excluded.answer,
				outcome = excluded.outcome, prompts = excluded.prompts, waiting = excluded.waiting,
				answer_ms = excluded.answer_ms, rules_version = excluded.rules_version, received_at = excluded.received_at
			WHERE d.sender = excluded.sender`,
		).bind(part, sender, entry.at),
	);
	const x = (i: number) => `x.value ->> '$[${i}]'`;
	const settled = chunks(ruled).map((part) =>
		env.DB.prepare(
			`INSERT INTO ${shadow}decision_record_disputes (decision, position, round_id, finding, reviewer_harness,
				reviewer_model, reviewer_effort, writer_harness, writer_model, writer_effort, ruled_by, sided_with, sender)
			SELECT d.id, x.key + 1, ${Array.from({ length: 10 }, (_, i) => x(i)).join(", ")}, ?2
			FROM json_each(?1) j JOIN ${shadow}decision_records d ON ${keyed("j")} AND d.sender = ?2,
				json_each(j.value -> '$[4]') x`,
		).bind(part, sender),
	);
	return [...dropped, ...written, ...settled];
}

/** The query reading the places the post names that another person's decision holds. */
function claimed(decisions: DecisionRecord[], ids: Map<string, number>, sender: number): Query {
	return {
		sql: `SELECT repository_id, harness, session, idx FROM decision_records
			WHERE sender <> ?2 AND (repository_id, harness, session, idx) IN (SELECT ${PLACE.join(", ")} FROM json_each(?1) j)`,
		params: [JSON.stringify(decisions.map((d) => place(ids.get(d.repository) as number, d))), sender],
	};
}

/**
 * Stores a decision post sent with `authorization`: a malformed decision, a repository the sender cannot read here, or a
 * decision sent twice refuses all of it, and while what the sender may do is unknown, it is asked again later. These
 * records weigh on relaxing merge gates, so a decision in a repository the sender cannot push to, public or not, or under
 * a key another person sent, is left out and named in `refused`, never appended. What is left is appended as sent, less
 * what was left out, and answered only once it is durable there; a post with nothing left appends nothing.
 */
export async function store(env: Env, authorization: string | undefined, body: string, now: number): Promise<Outcome> {
	const held = await bearer(env, authorization, now);
	if (held === null) return { status: 401, error: "This token was never issued here, or it was revoked." };
	const sender = held.githubId;
	let decisions: DecisionRecord[];
	try {
		decisions = parseDecisions(JSON.parse(body)).decisions;
	} catch (err) {
		return { status: 400, error: err instanceof Error ? err.message : String(err) };
	}
	if (decisions.length === 0) return { status: 200, decisions: 0, refused: [] };
	const names = [...new Set(decisions.map((d) => d.repository))];
	const found = await readable(env, sender, names);
	const ids = new Map(found.map((row) => [row.name, row.id]));
	const unread = names.filter((name) => !ids.has(name));
	if (unread.length > 0)
		return { status: 404, error: `Not indexed here, or not readable by its sender: ${unread.join(", ")}.` };
	const writers = new Set(found.filter((row) => row.level >= Access.write).map((row) => row.id));
	let kept = decisions.map((d) => writers.has(ids.get(d.repository) as number));
	/** The entry holding the decisions `keep` marks, as sent. */
	const entry = (keep: boolean[]): raw.Entry => {
		const sent = JSON.parse(body) as { decisions: unknown[] };
		// Only the repositories of decisions it holds, since the sweep's index and a rebuild take the rest as named by it.
		const named = new Set(decisions.filter((_, i) => keep[i]).map((d) => d.repository));
		const context: Context = { sender, repositories: Object.fromEntries([...ids].filter(([name]) => named.has(name))) };
		return {
			kind: KIND,
			at: now,
			context,
			body: keep.includes(false) ? JSON.stringify({ decisions: sent.decisions.filter((_, i) => keep[i]) }) : body,
		};
	};
	const pushed = kept;
	// Whose each decision is, is judged in each repository's object against views that hold every post before this one,
	// and the append lands only if none came between, so the log never holds a post that replaces another person's.
	const touched = [...new Set([...ids.values()].filter((id) => writers.has(id)))];
	const asked = [
		claimed(
			decisions.filter((_, i) => pushed[i]),
			ids,
			sender,
		),
	];
	for (let appended: string | null = null; appended === null && kept.includes(true); ) {
		const checked = await check(env, entry(pushed), touched, asked);
		if (checked === null) continue;
		if (checked.refusal !== null)
			return { status: 400, error: `The database would refuse its rows: ${checked.refusal}` };
		const theirs = new Set(
			(checked.results[0] as unknown as { repository_id: number; harness: string; session: string; idx: number }[]).map(
				(row) => JSON.stringify([row.repository_id, row.harness, row.session, row.idx]),
			),
		);
		kept = decisions.map(
			(d, i) => pushed[i] === true && !theirs.has(JSON.stringify(place(ids.get(d.repository) as number, d))),
		);
		if (!kept.includes(true)) break;
		appended = await raw.append(env, POSTS, entry(kept), checked.key);
		if (appended !== null) await derived(env, touched);
	}
	const refused = decisions.flatMap((d, i) =>
		kept[i]
			? []
			: [
					pushed[i]
						? `decision ${named(d)}: another person sent it, so only they replace it`
						: `decision ${named(d)}: only people who can push to ${d.repository} post its decisions`,
				],
	);
	return { status: 200, decisions: kept.filter(Boolean).length, refused };
}
