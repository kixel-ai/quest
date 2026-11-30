import { parse, type ReviewRecord, reviewSection, type Size } from "@kixel-ai/quest-core/core";
import { Access } from "./access";
import type { FollowUpAnswer } from "./decisions";
import * as fanout from "./fanout";
import { type Api, GitHubError, GitHubGraphQLError } from "./github";
import { type Answer, type Ask, describe, parseAnswer, unmention } from "./inbox";
import { type BranchRule, baseRules, GATE, requiredChecks, TOLD } from "./queue";
import { RELEASE } from "./release";
import { type LocalReview, section } from "./review";
import { type ShownRound, shownRounds } from "./rounds";
import { itemPath } from "./slugs";
import { type Db, people, standIn } from "./store";

/** How a follow-up's quest stands at the head against the base: added, edited, or as the base has it. */
export type Change = "new" | "edit" | "same";

/** A quest a pull request's `## Follow-ups` links in its own repository, as its head holds it. */
export interface FollowUp {
	path: string;
	title: string | null;
	change: Change;
	/** Its `## Goal`, cut short; null where it has none. */
	goal: string | null;
	/**
	 * The `Maintainer:` decisions and prose items the pull request added, which the pick round answers; an action is
	 * the maintainer's to take once it lands, so it is not asked here.
	 */
	decisions: Ask[];
}

/** What a pick round asks of a follow-up: each decision or prose item in `asks` that `old`, the base's, does not. */
export function pickAsks(asks: Ask[], old: Ask[]): Ask[] {
	const was = new Set(old.map((ask) => ask.message));
	return asks.filter((ask) => ask.kind !== "action" && !was.has(ask.message));
}

/** A pull request's follow-ups, and why they cannot be settled at a tap, when they cannot. */
export interface FollowUps {
	items: FollowUp[];
	error: string | null;
	/** The merge base they were read against, which a tap's answers are applied against too; null when unread. */
	mergeBase: string | null;
}

/** The longest summary or review section a card keeps, in characters. */
export const BRIEF_LIMIT = 2000;

/**
 * What a card shows of a body: its summary, the text before its first section or else its `## Summary` section, and
 * its `## Review` section, each trimmed and cut short; null where it has none.
 */
export function brief(body: string): { summary: string | null; review: string | null } {
	const lines = body.split(/\r?\n/);
	const headings = parse("pull.md", body).headings;
	const first = headings[0]?.line ?? lines.length + 1;
	let summary = lines
		.slice(0, first - 1)
		.join("\n")
		.trim();
	const named = headings.findIndex((h) => h.text === "Summary");
	if (summary === "" && named >= 0) {
		const from = headings[named]?.line ?? 0;
		const to = headings[named + 1]?.line ?? lines.length + 1;
		summary = lines
			.slice(from, to - 1)
			.join("\n")
			.trim();
	}
	const found = reviewSection(body);
	return { summary: cut(summary), review: cut(found === null ? "" : body.slice(found.start, found.end).trim()) };
}

/** A Markdown document's first `## <title>` section, trimmed and cut short as {@link brief} cuts; null without one. */
export function excerpt(text: string, title: string): string | null {
	const found = section(text, title);
	return found === null ? null : cut(text.slice(found.start, found.end).trim());
}

function cut(text: string): string | null {
	if (text === "") return null;
	const chars = [...text];
	return chars.length <= BRIEF_LIMIT ? text : `${chars.slice(0, BRIEF_LIMIT - 1).join("")}…`;
}

/**
 * Which open pull requests, as `u` in a query, could land at their head as a tap picks it: ready for review, not held
 * by a session, reviewed at the head (or carrying the review a tap's answers were pushed on) by a run a writer posted
 * (a row an earlier Worker wrote from a body's record is not one), no check failing on its head and none still pending
 * but the gate and, where a gated queue serves its base unrefused and so runs them on the candidate, required ones other
 * than the release check, which the queue reads on the head (pull requests run none, so a head may report no check at all), no signal holding the head, not one the control plane opened itself, not one that
 * merges on its own through a gated queue its rules let run, which alone lands such a pull request, or already has
 * auto-merge,
 * and not queued, or dropped at this head, unless the drop was for a review a writer's post took away, its pick is
 * disarmed, and the review that counts now is known to have come after. Whatever queue its base has, broken or none:
 * how a tap lands it is decided when it is tapped. The repository's object decides it all, over its index and queue.
 */
export const LANDABLE = `u.draft = 0 AND u.held = 0 AND u.auto_merge IS NULL AND u.merge_queue IS NULL AND u.signals = 0
	AND json_array_length(u.checks, '$.failing') = 0
	AND NOT EXISTS (SELECT 1 FROM json_each(u.checks, '$.pending') WHERE json_extract(value, '$.name') IS NOT '${GATE}'
		AND NOT (json_extract(value, '$.required') AND json_extract(value, '$.name') IS NOT '${RELEASE}' AND EXISTS (SELECT 1
			FROM queues g WHERE g.repository_id = u.repository_id AND g.base = u.base AND g.gated = 1 AND g.refusal IS NULL)))
	AND json_extract(u.review_record, '$.source') = 'post'
	AND json_extract(u.review_record, '$.pushVerified') = 1
	AND (json_extract(u.review_record, '$.state') IN ('current', 'diff-identical') OR EXISTS (SELECT 1 FROM card_answers a
		WHERE a.repository_id = u.repository_id AND a.number = u.number AND a.head = u.head_sha
		AND a.reviewed = json_extract(u.review_record, '$.head')))
	AND NOT EXISTS (SELECT 1 FROM own_pulls o WHERE o.repository_id = u.repository_id AND o.number = u.number
		AND o.kind <> 'investigation')
	AND (json_extract(u.merges, '$.class') IS NULL OR NOT EXISTS (SELECT 1 FROM queues c
		WHERE c.repository_id = u.repository_id AND c.base = u.base AND c.gated = 1 AND c.refusal IS NULL))
	AND NOT EXISTS (SELECT 1 FROM queues n WHERE n.repository_id = u.repository_id AND n.base = u.base AND n.native = 1)
	AND NOT EXISTS (SELECT 1 FROM queue_entries e WHERE e.repository_id = u.repository_id AND e.base = u.base
		AND e.number = u.number AND (e.state IN ('waiting', 'queued', 'testing') OR (e.state = 'dropped' AND e.head = u.head_sha
			AND NOT coalesce(e.reason = 'unreviewed' AND e.told = ${TOLD} AND json_extract(u.review_record, '$.at') > (SELECT
				max(d.at) FROM queue_drops d WHERE d.repository_id = e.repository_id AND d.number = e.number AND d.base = e.base
				AND d.head = e.head), 0))))`;

/** Which pull requests, as `u`, get a card: those {@link LANDABLE} that no tap left waiting to merge at this head. */
export const READY = `${LANDABLE}
	AND NOT EXISTS (SELECT 1 FROM merge_intents i WHERE i.repository_id = u.repository_id AND i.number = u.number
		AND i.state = 'waiting' AND i.head = u.head_sha)`;

/** A merge card, as the inbox shows it. */
export interface Card {
	repositoryId: number;
	repository: string;
	number: number;
	title: string;
	url: string;
	shortUrl?: string;
	author: string | null;
	base: string;
	head: string;
	/** Its head branch. */
	branch: string;
	/** Its head branch is in another repository, so no answer can be pushed to it from here. */
	fork: boolean;
	/** The tier its posted review names, and whether that review stands for this head. */
	risk: { tier: string; reason: string; state: ReviewRecord["state"] } | null;
	/**
	 * The head its review names, whether that review carries to this head, and `carried` when it does only because
	 * this head merely merged the base cleanly since.
	 */
	reviewed: { state: string; head: string; carried?: true } | null;
	/** Each reviewer's latest review. */
	reviews: { reviewer: string; state: string }[];
	/** Each local reviewer its body's review record names, with what its rounds found and settled. */
	localReviews: LocalReview[];
	/** Each round a writer posted, in the order posted. */
	rounds: ShownRound[];
	/** Its quest's size, else the size its `## Models` section records. */
	size: Size | null;
	/** The quest its branch claims, as the default branch holds it; null for a branch that claims none indexed. */
	quest: { path: string; goal: string | null; plan: string | null } | null;
	/**
	 * How a tap would land it, as the index last read its base, which the tap reads again: pinned for the queue a
	 * `quest land` gate hands it to, with why Kixel Quest's queue cannot run when it cannot; merged directly; or not
	 * known, before a queue pass first reads the base.
	 */
	landing: { kind: "queue"; error: string | null } | { kind: "direct" } | { kind: "unread" };
	summary: string | null;
	review: string | null;
	/** Why it cannot merge on its own though it is low risk: its base's risk file lists its classes wrongly. */
	classError: string | null;
	followUps: FollowUps | null;
	/** A tap already pushed its follow-ups' answers as this head, so a tap now only picks it. */
	answered: boolean;
	/** Who skipped it and when, for a skipped card. */
	skipped: { by: string | null; at: number } | null;
}

/** A card's row as the index holds it. */
interface Row {
	repository_id: number;
	number: number;
	title: string;
	url: string;
	author: string | null;
	base: string;
	head_sha: string;
	head_ref: string;
	fork: number;
	risk: string | null;
	review_record: string | null;
	reviews: string;
	summary: string | null;
	review: string | null;
	merges: string | null;
	follow_ups: string | null;
	local_reviews: string;
	size: string | null;
	quest_path: string | null;
	quest_size: string | null;
	quest_goal: string | null;
	quest_plan: string | null;
	answered: number;
	skipped_at: number | null;
	skipped_by: number | null;
	rounds: string;
	/** Its base's queue, as its last pass read it; null before one did. */
	queue_gated: number | null;
	queue_error: string | null;
}

/** What D1 adds to a card's row: its repository and who skipped it. */
interface Posted {
	number: number;
	owner: string;
	name: string;
	slug: string | null;
	skipped_by: string | null;
}

/** The index's columns of a card's row that D1 reads the rest of it by. */
const HANDED = ["repository_id", "number", "skipped_by"] as const;

/**
 * The cards that belong to the person, by repository as pages list them, then pull request number: those waiting, or those
 * someone skipped, of each repository they maintain on GitHub, as its prompts are, or of repository `only` alone.
 */
export async function list(
	env: Env,
	person: number,
	which: Which = "waiting",
	{ only = null }: { only?: number | null } = {},
): Promise<Card[]> {
	const repos = await fanout.repositories(env, person, Access.maintain, only);
	return (await fanout.each(env, repos, (db, repo) => read(env, db, `${READY} AND ${SKIPPED[which]}`, repo.id))).flat();
}

/** Which cards: those waiting on a tap, those someone skipped, or both. */
export type Which = "waiting" | "skipped" | "any";

/** The pull request's card in repository `repositoryId`, whose index `db` is, when it has one of `which`. */
export async function find(env: Env, db: Db, repositoryId: number, number: number, which: Which): Promise<Card | null> {
	return (await read(env, db, `${READY} AND ${SKIPPED[which]}`, repositoryId, number))[0] ?? null;
}

/**
 * The pull request's card as it would stand were no tap waiting to merge it: what a merge intent checks before it
 * merges, so it lands only what a tap at that moment could; null when it is not {@link LANDABLE}.
 */
export async function landable(env: Env, db: Db, repositoryId: number, number: number): Promise<Card | null> {
	return (await read(env, db, LANDABLE, repositoryId, number))[0] ?? null;
}

/**
 * How many cards wait in each of `repos`, by repository id, as {@link list} would show them, reading only what decides
 * whether each shows, since every page's header counts them.
 */
export async function counts(env: Env, repos: fanout.Repository[]): Promise<Map<number, number>> {
	const counted = await fanout.each(env, repos, async (db, repo) => {
		const n = await db
			.prepare(
				`SELECT COUNT(*) AS n FROM pulls u
				LEFT JOIN card_skips s ON s.repository_id = u.repository_id AND s.number = u.number
				WHERE ${READY} AND ${SKIPPED.waiting} AND u.repository_id = ?`,
			)
			.bind(repo.id)
			.first<number>("n");
		return n ?? 0;
	});
	return new Map(repos.map((repo, i) => [repo.id, counted[i] ?? 0]));
}

const SKIPPED: Record<Which, string> = { waiting: "s.number IS NULL", skipped: "s.number IS NOT NULL", any: "1" };

/**
 * The cards of repository `repositoryId`, whose database `db` is, that meet `where` there, `number`'s alone when given,
 * by number.
 */
async function read(env: Env, db: Db, where: string, repositoryId: number, number?: number): Promise<Card[]> {
	const { results: rows } = await db
		.prepare(
			`SELECT u.repository_id, u.number, u.title, u.url, u.author, u.base, u.head_sha, u.head_ref, u.fork, u.risk,
				u.review_record, u.reviews, u.summary, u.review, u.merges, u.follow_ups, u.local_reviews, u.size,
				q.path AS quest_path, q.size AS quest_size, q.goal AS quest_goal, q.plan AS quest_plan,
				s.skipped_at, s.skipped_by, g.gated AS queue_gated, g.error AS queue_error, ${shownRounds("u")} AS rounds,
				EXISTS (SELECT 1 FROM card_answers a WHERE a.repository_id = u.repository_id AND a.number = u.number
					AND a.head = u.head_sha) AS answered
			FROM pulls u
			LEFT JOIN quests q ON q.repository_id = u.repository_id AND q.path = u.quest
			LEFT JOIN card_skips s ON s.repository_id = u.repository_id AND s.number = u.number
			LEFT JOIN queues g ON g.repository_id = u.repository_id AND g.base = u.base
			WHERE ${where} AND u.repository_id = ?1 AND (?2 IS NULL OR u.number = ?2)
			ORDER BY u.number`,
		)
		.bind(repositoryId, number ?? null)
		.all<Row>();
	if (rows.length === 0) return [];
	// The repository and who skipped it are in D1, which is handed the rows that show.
	const { results: posted } = await env.DB.prepare(
		`WITH ${standIn("pulls", HANDED, 1)}
		SELECT u.number, r.owner, r.name, r.slug, k.login AS skipped_by
		FROM pulls u
		JOIN repositories r ON r.id = u.repository_id
		LEFT JOIN people k ON k.github_id = u.skipped_by`,
	)
		.bind(JSON.stringify(rows.map((row) => Object.fromEntries(HANDED.map((column) => [column, row[column]])))))
		.all<Posted>();
	const by = new Map(posted.map((row) => [row.number, row]));
	return rows.flatMap((row) => {
		const more = by.get(row.number);
		if (!more) return [];
		const reviewed =
			row.review_record === null
				? null
				: (JSON.parse(row.review_record) as NonNullable<Card["reviewed"]> & { source?: string });
		const reviews = (JSON.parse(row.reviews) as { reviewer: string; state: string }[]).map(({ reviewer, state }) => ({
			reviewer,
			state,
		}));
		return [
			{
				repositoryId: row.repository_id,
				repository: `${more.owner}/${more.name}`,
				number: row.number,
				title: row.title,
				url: row.url,
				...(more.slug && { shortUrl: itemPath(more.slug, row.number) }),
				author: row.author,
				base: row.base,
				head: row.head_sha,
				branch: row.head_ref,
				fork: row.fork !== 0,
				risk: row.risk === null ? null : JSON.parse(row.risk),
				// `carried` only where set, so what a tap saw of any other card's review reads as it did.
				reviewed: reviewed && {
					state: reviewed.state,
					head: reviewed.head,
					...(reviewed.carried === true && { carried: true as const }),
				},
				reviews,
				localReviews: JSON.parse(row.local_reviews),
				rounds: JSON.parse(row.rounds),
				// Both are written only from Quest's sizes.
				size: (row.quest_size ?? row.size) as Size | null,
				quest: row.quest_path === null ? null : { path: row.quest_path, goal: row.quest_goal, plan: row.quest_plan },
				landing:
					row.queue_gated === null
						? { kind: "unread" }
						: row.queue_gated
							? { kind: "queue", error: row.queue_error }
							: { kind: "direct" },
				summary: row.summary,
				review: row.review,
				classError: row.merges === null ? null : ((JSON.parse(row.merges) as Merges).error ?? null),
				followUps: row.follow_ups === null ? null : readFollowUps(row.follow_ups),
				answered: row.answered !== 0,
				skipped: row.skipped_at === null ? null : { by: more.skipped_by, at: row.skipped_at },
			} satisfies Card,
		];
	});
}

/**
 * A row's follow-ups. A row written before decisions kept their kind and choices holds each as its message alone, which
 * takes no answer until the index reads it again, so no tap settles a decision without its choices or answers an action.
 */
function readFollowUps(json: string): FollowUps {
	const read = JSON.parse(json) as { items: { decisions: (Ask | string)[] }[] } & FollowUps;
	if (read.items.some((item) => item.decisions.some((d) => typeof d === "string")))
		return {
			items: [],
			error: "they were read before decisions kept their choices; the index reads them again soon",
			mergeBase: null,
		};
	return read;
}

/** A Merge tap waiting for GitHub to allow its merge, or one that stopped waiting unmerged, as the inbox lists it. */
export interface Merging {
	/** The merge intent's own id, so a Cancel ends only the one its page showed. */
	id: number;
	repositoryId: number;
	repository: string;
	number: number;
	title: string;
	url: string;
	head: string;
	/** Who tapped it, as GitHub names them. */
	by: string;
	at: number;
	/** Why it waits, or why it stopped. */
	reason: string;
	/** It stopped waiting without merging, so its card is back if the pull request still qualifies. */
	gone: boolean;
}

/** How long a merge intent that stopped unmerged stays listed, so whoever tapped it sees why. */
export const STOPPED_FOR = 24 * 60 * 60 * 1000;

/**
 * The open pull requests' taps waiting to merge, and those that stopped unmerged within {@link STOPPED_FOR}, oldest
 * first, in each repository person `person` maintains, or in repository `only` alone, where they may cancel any
 * waiting one.
 */
export async function merging(
	env: Env,
	person: number,
	{ now, only = null }: { now: number; only?: number | null },
): Promise<Merging[]> {
	const repos = await fanout.repositories(env, person, Access.maintain, only);
	const parts = await fanout.each(env, repos, async (db, repo) => {
		const { results } = await db
			.prepare(
				`SELECT i.id, i.repository_id, i.number, u.title, u.url, i.head, i.github_id, i.created_at, i.state, i.reason
				FROM merge_intents i
				JOIN pulls u ON u.repository_id = i.repository_id AND u.number = i.number
				WHERE i.repository_id = ?1 AND (i.state = 'waiting' OR (i.state = 'gone' AND i.ended_at > ?2
					AND i.reason IS NOT 'cancelled' AND NOT EXISTS (SELECT 1 FROM merge_intents j
						WHERE j.repository_id = i.repository_id AND j.number = i.number AND j.id > i.id)))`,
			)
			.bind(repo.id, now - STOPPED_FOR)
			.all<{
				id: number;
				repository_id: number;
				number: number;
				title: string;
				url: string;
				head: string;
				github_id: number;
				created_at: number;
				state: string;
				reason: string | null;
			}>();
		return results.map((row) => ({ ...row, repository: `${repo.owner}/${repo.name}` }));
	});
	const rows = parts.flat();
	const tappers = await people(
		env,
		rows.map((row) => row.github_id),
	);
	// Oldest first across repositories; one whose tapper left kixel.quest went with them.
	return rows
		.sort((a, b) => a.created_at - b.created_at || a.id - b.id)
		.flatMap((row) => {
			const tapper = tappers.get(row.github_id);
			if (!tapper) return [];
			return [
				{
					id: row.id,
					repositoryId: row.repository_id,
					repository: row.repository,
					number: row.number,
					title: row.title,
					url: row.url,
					head: row.head,
					by: tapper.login,
					at: row.created_at,
					reason: row.reason ?? "",
					gone: row.state === "gone",
				},
			];
		});
}

/**
 * Why a tap no longer matches `card`: it shows another review, tier, or follow-up than `shown` says the tap saw, or the
 * answers given do not fit its follow-ups; null when it still matches.
 */
export function changed(card: Card, seen: string, answered: Answered[]): string | null {
	const asking = asked(card);
	if (
		seen !== shown(card) ||
		asking.length !== answered.length ||
		asking.some((f, i) => {
			const answer = answered[i];
			return (
				answer === undefined || f.path !== answer.path || (answer.keep && answer.answers.length !== f.decisions.length)
			);
		})
	)
		return "the card changed since it was shown; look again";
	return null;
}

/** Whether person `person` maintains repository `id`, which makes its cards theirs to skip and lift. */
async function maintains(env: Env, id: number, person: number): Promise<boolean> {
	return (await fanout.repositories(env, person, Access.maintain, id)).length > 0;
}

/**
 * Hides a card shown at `head` until someone lifts the skip; false when the pull request has no card to skip at that
 * head, so a tap on a page a push has since outdated hides nothing its tapper has not seen, or the person no longer
 * maintains its repository.
 */
export async function skip(
	env: Env,
	db: Db,
	repositoryId: number,
	tap: { number: number; person: number; head: string; now: number },
): Promise<boolean> {
	const card = await find(env, db, repositoryId, tap.number, "waiting");
	if (card?.head !== tap.head) return false;
	if (!(await maintains(env, repositoryId, tap.person))) return false;
	// A skip already standing counts as a change, so only a person who no longer maintains it sees false.
	const skipped = await db
		.prepare(
			`INSERT INTO card_skips (repository_id, number, skipped_by, skipped_at) VALUES (?, ?, ?, ?)
			ON CONFLICT (repository_id, number) DO UPDATE SET skipped_at = skipped_at`,
		)
		.bind(repositoryId, tap.number, tap.person, tap.now)
		.run();
	return skipped.meta.changes > 0;
}

/** Shows a skipped card again, as `person`; false when it was not skipped or they no longer maintain its repository. */
export async function lift(env: Env, db: Db, repositoryId: number, number: number, person: number): Promise<boolean> {
	if (!(await maintains(env, repositoryId, person))) return false;
	const gone = await db
		.prepare("DELETE FROM card_skips WHERE repository_id = ? AND number = ?")
		.bind(repositoryId, number)
		.run();
	return gone.meta.changes > 0;
}

/** The follow-ups a tap must answer: none once a tap pushed their answers, since the head then records them. */
export function asked(card: Card): FollowUp[] {
	return card.answered ? [] : (card.followUps?.items ?? []);
}

/**
 * Why Merge is refused, or null when a tap may merge it: a tap cannot settle its follow-ups (at a head that records
 * their answers, only a link added since), or it is a fork's with a decision to answer.
 */
export function blocked(card: Card): string | null {
	if (card.followUps?.error) return `a tap cannot record its follow-ups' answers: ${card.followUps.error}`;
	// A fork's branch takes no push from here, so a decision's answer has nowhere to be recorded.
	if (card.fork && asked(card).some((f) => f.decisions.length > 0))
		return "it is from a fork, whose branch kixel.quest cannot push its follow-ups' answers to; record them on the pull request and tap again";
	return null;
}

/**
 * Whether a pull request merges on its own, as its row's `merges` records it: the `## Automatic` class its review
 * record names, which its base lists and whose scope covers its diff, the risk file blob that class was read from, and when it first qualified at this head; or why its base's risk
 * file could not be read for classes.
 */
export type Merges = { class: string; risk: string; at: string; error?: undefined } | { error: string };

/**
 * What the card's form says it showed, so a tap is refused when its reviewed head, risk tier or reason, review record,
 * posted rounds, or follow-ups changed since, even by a read that refreshed the row between the card's render and the
 * tap.
 */
export function shown(card: Card): string {
	return JSON.stringify({
		// Whether its review was carried across merges of the base only words the card, and a read that failed could
		// change it between the render and the tap.
		reviewed: card.reviewed && { state: card.reviewed.state, head: card.reviewed.head },
		tier: card.risk?.tier ?? null,
		reason: card.risk?.reason ?? null,
		review: card.review,
		followUps: asked(card).map((f) => [f.path, f.change, f.decisions]),
		...posted(card),
	});
}

/**
 * The card's posted rounds as a tap saw them: each round's seat, head, and score, and each finding and how it settled.
 * None at all for a card without, so a consent recorded before rounds were posted still matches.
 */
function posted(card: Card): { rounds?: unknown[] } {
	if (card.rounds.length === 0) return {};
	return {
		rounds: card.rounds.map((r) => [
			r.harness,
			r.model,
			r.effort,
			r.seat,
			r.session,
			r.round,
			r.head,
			r.score,
			r.findings.map((f) => [f.path, f.start, f.severity, f.title, f.outcome]),
		]),
	};
}

/**
 * A tap's answers on `asked`, its card's follow-ups, as `decisions.settle` records them, each decision in `login`'s
 * name on `today`, and the message of the commit recording them on pull request `number`.
 */
export function followUpAnswers(
	number: number,
	asked: FollowUp[],
	answered: Answered[],
	by: { login: string; today: string },
): { answers: FollowUpAnswer[]; message: string } {
	const answers: FollowUpAnswer[] = [];
	const lines: string[] = [];
	for (const [i, followUp] of asked.entries()) {
		const answer = answered[i] as Answered;
		if (!answer.keep) lines.push(`- \`${followUp.path}\`: dropped`);
		const decided = answer.keep
			? followUp.decisions.map(({ message, options }, j) => ({
					message,
					options,
					answer: answer.answers[j] as Answer,
					by: by.login,
					day: by.today,
				}))
			: [];
		for (const decision of decided)
			lines.push(`- \`${followUp.path}\`: ${unmention(decision.message)}: ${describe(decision.answer)}`);
		answers.push({ path: followUp.path, keep: answer.keep, decisions: decided });
	}
	const message = `quest: record ${by.login}'s answers on #${number}'s follow-ups\n\n${lines.join("\n")}\n`;
	return { answers, message };
}

/**
 * What a merge intent holds each later read of its card to: what its tap showed but the review record's state, which
 * a push of the tap's own answers moves as the record carries to their commit, and with no follow-ups once `answered`,
 * as that commit's card asks none.
 */
export function consent(card: Card, answered: boolean): string {
	return JSON.stringify({
		reviewed: card.reviewed?.head ?? null,
		tier: card.risk?.tier ?? null,
		reason: card.risk?.reason ?? null,
		review: card.review,
		followUps: answered ? [] : asked(card).map((f) => [f.path, f.change, f.decisions]),
		...posted(card),
	});
}

/** A tap's answer on one follow-up: whether to keep it, and its decisions' answers in order. */
export interface Answered {
	path: string;
	keep: boolean;
	answers: Answer[];
}

/**
 * The answers a Merge form gives the card's follow-ups, or why it gives none. A follow-up is kept unless dropped,
 * which only one the pull request added or edited can be; each decision takes one of its own choices, with the
 * person's words beside it when they wrote any, and each prose item takes their words.
 */
export function parseMerge(card: Card, form: FormData): Answered[] | string {
	if (form.get("shown") !== shown(card)) return "The card changed since it was shown; look again.";
	const out: Answered[] = [];
	for (const [i, followUp] of asked(card).entries()) {
		const keep = form.get(`keep.${i}`) ?? "keep";
		if (keep !== "keep" && keep !== "drop") return "Not an answer.";
		if (keep === "drop" && followUp.change === "same")
			return `${followUp.path} is not the pull request's to drop: it has no change there.`;
		const answers: Answer[] = [];
		if (keep === "keep") {
			for (const [j, ask] of followUp.decisions.entries()) {
				const choice = form.get(`choice.${i}.${j}`);
				// A decision is settled by one of its choices; prose has none, so only words answer it.
				if (ask.kind === "decision" && choice === null) return `${followUp.path}: choose an answer to each decision.`;
				const text = form.get(`text.${i}.${j}`);
				if (ask.kind === "prose" && (typeof text !== "string" || text.trim() === ""))
					return `${followUp.path}: write an answer to each question.`;
				const given = parseAnswer(ask.options, choice, text);
				if (typeof given === "string") return `${followUp.path}: ${given}`;
				answers.push(given);
			}
		}
		out.push({ path: followUp.path, keep: keep === "keep", answers });
	}
	return out;
}

/** The comment a Delete posts, in the person's name, before it closes the pull request. */
export function closing(login: string): string {
	return `Closed by ${login} from the kixel.quest inbox, which offered it as ready to merge.\n`;
}

/** The comment that reopens a pull request a push reached while a Delete closed it. */
export function reopening(login: string, head: string): string {
	return `Reopened: ${head} was pushed while ${login}'s Delete closed this, so that head was never shown to them.\n`;
}

/** What GitHub says of a pull request and its repository before a pick. */
interface Picking {
	repository: {
		autoMergeAllowed: boolean;
		squashMergeAllowed: boolean;
		mergeCommitAllowed: boolean;
		rebaseMergeAllowed: boolean;
		pullRequest: {
			id: string;
			state: string;
			baseRefName: string;
			headRefOid: string;
			mergeStateStatus: string;
			reviewDecision: string | null;
			isMergeQueueEnabled: boolean;
			autoMergeRequest: { commitBody: string | null } | null;
		} | null;
	} | null;
}

const PICKING = `query CardPick($owner: String!, $name: String!, $number: Int!) {
	repository(owner: $owner, name: $name) {
		autoMergeAllowed squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
		pullRequest(number: $number) {
			id state baseRefName headRefOid mergeStateStatus reviewDecision isMergeQueueEnabled autoMergeRequest { commitBody }
		}
	}
}`;

/** The pull request a tap lands: where it is, and the head and base its card showed. */
export interface Target {
	owner: string;
	name: string;
	number: number;
	head: string;
	base: string;
}

/** The merge methods, in the order a pick prefers them. */
const METHODS = ["SQUASH", "MERGE", "REBASE"] as const;

/** The pull request as a pick just read it, with the merge methods its repository allows, preferred first. */
type Read = NonNullable<NonNullable<Picking["repository"]>["pullRequest"]> & {
	methods: string[];
	autoMergeAllowed: boolean;
};

/** The pull request as a pick needs it, refused once it left the head or base its card showed. */
async function readPick(api: Api, target: Target): Promise<Read> {
	const { owner, name, number, head, base } = target;
	const { repository } = await api.graphql<Picking>(PICKING, { owner, name, number });
	const pull = repository?.pullRequest;
	if (!repository || !pull) throw new Refused(`cannot read ${owner}/${name}#${number}`);
	if (pull.state !== "OPEN") throw new Refused(`it is ${pull.state.toLowerCase()}`);
	if (pull.headRefOid !== head) throw new Refused(`its head moved to ${pull.headRefOid}`);
	if (pull.baseRefName !== base) throw new Refused(`its base moved to ${pull.baseRefName}`);
	const allowed = {
		SQUASH: repository.squashMergeAllowed,
		MERGE: repository.mergeCommitAllowed,
		REBASE: repository.rebaseMergeAllowed,
	};
	const methods = METHODS.filter((method) => allowed[method]);
	if (methods.length === 0) throw new Refused(`${owner}/${name} allows no merge method`);
	return { ...pull, methods, autoMergeAllowed: repository.autoMergeAllowed };
}

/**
 * Refuses a pull request GitHub's own merge queue holds, by GitHub's live flag, which classic protection can set where
 * no ruleset says so; also refuses one whose head or base moved.
 */
export async function unqueued(api: Api, target: Target): Promise<void> {
	if ((await readPick(api, target)).isMergeQueueEnabled) throw new Refused(native(target.base));
}

/**
 * How a tap's pick stands: auto-merge pinned for the queue, with when GitHub says it was made (null when someone
 * else's pick already pinned the head, or GitHub names no time); merged at once; or waiting until GitHub allows it, and
 * why, `soon` when GitHub is only still working out whether it can.
 */
export type Landing =
	| { kind: "pinned"; at: string | null }
	| { kind: "merged" }
	| { kind: "waiting"; why: string; soon: boolean };

/**
 * What a base's rules decide of a pick, read now, as the queue reads them: whether it requires the `quest land` gate,
 * by classic protection or a ruleset; whether it uses GitHub's own merge queue; and the merge methods its rulesets
 * allow, null where none limits them.
 */
export interface Rules {
	/**
	 * Only then may a pick use GitHub's auto-merge, since the queue the gate hands it to lands only the head its
	 * `Quest-Land-Head` names; elsewhere auto-merge lands whatever head it finds once checks pass.
	 */
	gated: boolean;
	/** A tap leaves such a base to GitHub's queue, which a second queue would only race. */
	native: boolean;
	methods: string[] | null;
}

/**
 * The base's {@link Rules}, read with the installation's token. Classic protection's linear history is read too, which
 * only its full record holds.
 */
export async function rules(client: Api, owner: string, name: string, base: string): Promise<Rules> {
	const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
	const read = await baseRules(client, path, base);
	let methods: string[] | null = null;
	const linear =
		read.classic.enabled &&
		(
			await client.get<{ required_linear_history?: { enabled?: boolean } }>(
				`${path}/branches/${encodeURIComponent(base)}/protection`,
			)
		).required_linear_history?.enabled === true;
	const limits: Pick<BranchRule, "type" | "parameters">[] = [
		...read.rules,
		...(linear ? [{ type: "required_linear_history" }] : []),
	];
	for (const rule of limits) {
		// A linear history takes no merge commit.
		const allowed =
			rule.type === "required_linear_history"
				? ["squash", "rebase"]
				: rule.type === "pull_request"
					? rule.parameters?.allowed_merge_methods
					: undefined;
		if (!Array.isArray(allowed)) continue;
		const upper = allowed.map((method) => String(method).toUpperCase());
		methods = (methods ?? upper).filter((method) => upper.includes(method));
	}
	return {
		gated: requiredChecks(read).some((check) => check.name === GATE),
		native: read.rules.some((rule) => rule.type === "merge_queue"),
		methods,
	};
}

/** Why a tap leaves `base` to GitHub's own merge queue. */
export function native(base: string): string {
	return `${base} uses GitHub's own merge queue, which a tap does not drive; queue it on GitHub`;
}

/** The auto-merge commit body trailer that pins the head a pick names, as Quest's `pin` writes it. */
export function pin(head: string): string {
	return `Quest-Land-Head: ${head}`;
}

/** Why a tap cannot act, which a retry would meet again. */
export class Refused extends Error {}

/**
 * Points the pull request's branch at `after` only while it still points at `before`, the head the card showed, with
 * the person's token: GraphQL's `updateRefs`, since REST's ref update checks only that the move is a fast-forward and
 * would take a branch reset to an ancestor since. With `force`, the move need not be a fast-forward, but still holds
 * only while the branch is at `before`. An answer lost after the move took counts as moved.
 */
export async function move(
	api: Api,
	repository: { owner: string; name: string },
	branch: string,
	before: string,
	after: string,
	force = false,
): Promise<void> {
	const found = await api.graphql<{ repository: { id: string } | null }>(
		"query CardRepository($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }",
		repository,
	);
	if (!found.repository) throw new Refused(`cannot read ${repository.owner}/${repository.name}`);
	try {
		await api.graphql(
			`mutation CardMove($repositoryId: ID!, $updates: [RefUpdate!]!) {
				updateRefs(input: { repositoryId: $repositoryId, refUpdates: $updates }) { clientMutationId }
			}`,
			{
				repositoryId: found.repository.id,
				updates: [{ name: `refs/heads/${branch}`, beforeOid: before, afterOid: after, force }],
			},
		);
	} catch (err) {
		const ref = `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
		const now = (await api.get<{ object: { sha: string } }>(ref)).object.sha;
		if (now === after) return;
		if (now !== before) throw new Refused(`its branch ${branch} moved to ${now} since the card was shown`);
		throw err;
	}
}

/**
 * Picks a pull request at the head its card showed, with the person's own token so the pick is theirs. Into a base the
 * `quest land` gate holds, it pins auto-merge to that head as `quest merge` does, disabling any older request first,
 * since GitHub keeps an existing request's commit body, by a method both the repository and the base's rules allow,
 * which GitHub checks when it is enabled. Into any other base it never arms auto-merge, which there would land a commit
 * pushed after the tap: it says why GitHub will not merge the head yet, or hands back the merge ({@link land}).
 */
export async function pick(api: Api, target: Target, base: Rules): Promise<Landing | Ready> {
	const pull = await readPick(api, target);
	// GitHub's own flag, which classic protection can set where no ruleset says so.
	if (pull.isMergeQueueEnabled) throw new Refused(native(target.base));
	if (!base.gated) return land(api, target, base, pull);
	const { owner, name, head } = target;
	if (!pull.autoMergeAllowed) throw new Refused(`${owner}/${name} has auto-merge disabled, which a pick needs`);
	// Chosen first, so a pick no method serves leaves an older request in place.
	const method = landBy(pull, target, base);
	if (pull.autoMergeRequest) {
		// Someone's pick already pins the head: it stands, but it is not this tap's.
		if (pull.autoMergeRequest.commitBody?.split("\n").includes(pin(head))) return { kind: "pinned", at: null };
		await api.graphql(
			"mutation CardUnpick($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
			{ id: pull.id },
		);
	}
	const { enablePullRequestAutoMerge: enabled } = await api.graphql<{
		enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: string } | null } | null } | null;
	}>(
		`mutation CardPin($id: ID!, $sha: GitObjectID!, $method: PullRequestMergeMethod!, $body: String!) {
			enablePullRequestAutoMerge(input: { pullRequestId: $id, expectedHeadOid: $sha, mergeMethod: $method, commitBody: $body }) { pullRequest { autoMergeRequest { enabledAt } } }
		}`,
		{ id: pull.id, sha: head, method, body: pin(head) },
	);
	// The pick stands either way; one GitHub names no time for is counted as a tap that landed nothing.
	return { kind: "pinned", at: enabled?.pullRequest?.autoMergeRequest?.enabledAt ?? null };
}

/** How a merge without a queue stands: merged, or waiting until GitHub allows it. */
export type Direct = Exclude<Landing, { kind: "pinned" }>;

/**
 * A pull request GitHub would merge now, as {@link land} read it, whose `merge` lands it, so its caller can check what
 * GitHub does not enforce, such as a hold, as late as it can before.
 */
export interface Ready {
	kind: "ready";
	merge(): Promise<Direct>;
}

/**
 * The method a merge of `read` uses: the first its repository allows that `base`'s rules allow too, or refused when
 * none is.
 */
function landBy(read: Read, target: Target, base: Rules): string {
	const method = read.methods.find((m) => base.methods === null || base.methods.includes(m));
	if (method === undefined)
		throw new Refused(`${target.base}'s rules allow no merge method ${target.owner}/${target.name} allows`);
	return method;
}

/**
 * Why GitHub will not merge the pull request now, by its merge state and review decision, as Quest's `immediateMerge`
 * and `lacksApproval` read them; null when it will. It refuses a state only a push mends. A lacking approval waits even where GitHub would merge, since a
 * token that may bypass the base's rules, as an admin's may, would merge past it.
 */
function unmergeable(pull: Read): { why: string; soon: boolean } | null {
	if (pull.reviewDecision === "CHANGES_REQUESTED") return { why: "a reviewer requested changes", soon: false };
	if (pull.reviewDecision === "REVIEW_REQUIRED") return { why: "it lacks an approval its base requires", soon: false };
	switch (pull.mergeStateStatus) {
		case "CLEAN":
		case "HAS_HOOKS":
		case "UNSTABLE":
			return null;
		// Only a push mends these, which ends any intent, so a tap is refused rather than left waiting.
		case "DIRTY":
			throw new Refused(
				`it conflicts with ${pull.baseRefName}; merge ${pull.baseRefName} into its branch, then tap again`,
			);
		case "BEHIND":
			throw new Refused(behind(pull.baseRefName));
		case "UNKNOWN":
			return { why: "GitHub is still working out whether it can merge", soon: true };
		default:
			return { why: "GitHub is waiting on a check or rule its base requires", soon: false };
	}
}

/** Why a tap cannot land a head lacking its base's tip, which nothing built merged with it. */
function behind(base: string): string {
	return `${base} moved past its head, so its checks never built the two merged; merge ${base} into its branch, then tap again`;
}

/** Whether the pull request merged at `target.head` by the person whose token `api` holds. */
async function mergedBy(api: Api, target: Target): Promise<boolean> {
	const { owner, name, number } = target;
	const read = await api.graphql<{
		viewer: { login: string };
		repository: {
			pullRequest: { state: string; headRefOid: string; mergedBy: { login: string } | null } | null;
		} | null;
	}>(
		`query CardMerged($owner: String!, $name: String!, $number: Int!) {
			viewer { login }
			repository(owner: $owner, name: $name) { pullRequest(number: $number) { state headRefOid mergedBy { login } } }
		}`,
		{ owner, name, number },
	);
	const pull = read.repository?.pullRequest;
	return pull?.state === "MERGED" && pull.headRefOid === target.head && pull.mergedBy?.login === read.viewer.login;
}

/**
 * Readies the pull request at `target.head` to land as the person whose token `api` holds, when GitHub would merge it
 * now, with `mergePullRequest` and an `expectedHeadOid` that refuses any other head, by a method both the repository
 * and `base`'s rules allow. Else it says why not, for a merge intent to wait on. A refusal of the mutation itself waits
 * too, unless the head or base moved, which no wait mends. A base in GitHub's own merge queue is refused: that queue
 * is the factory's other queue, which a tap does not drive. `pull` is the pull request as the caller just read it; it
 * is read now without one. The base is checked only at that read: `mergePullRequest` takes no expected base, so a
 * retarget between the read and the mutation lands in the new base, which only someone who may write here can make.
 */
export async function land(
	api: Api,
	target: Target,
	base: Rules,
	pull?: Read,
): Promise<Extract<Direct, { kind: "waiting" }> | Ready> {
	const read = pull ?? (await readPick(api, target));
	if (read.isMergeQueueEnabled) throw new Refused(native(target.base));
	const method = landBy(read, target, base);
	const blocked = unmergeable(read);
	if (blocked !== null) return { kind: "waiting", ...blocked };
	// GitHub calls a head merely behind its base mergeable unless the base requires it be up to date, so nothing would
	// have built what lands; as `quest merge` does, only a head holding the base's tip lands directly. The tip is the one
	// read now: `mergePullRequest` binds no base commit, so a base that moves in the round trip before the merge is
	// merged into, as any merge into a base not requiring up-to-date heads would be.
	const { owner, name } = target;
	const compare = await api.get<{ status: string }>(
		`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/compare/${encodeURIComponent(target.base)}...${target.head}?per_page=1`,
	);
	if (!["ahead", "identical"].includes(compare.status)) throw new Refused(behind(target.base));
	return {
		kind: "ready",
		merge: async () => {
			let merged: { mergePullRequest: { clientMutationId: string | null } | null };
			try {
				merged = await api.graphql(
					`mutation CardMerge($id: ID!, $sha: GitObjectID!, $method: PullRequestMergeMethod!) {
						mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha, mergeMethod: $method }) { clientMutationId }
					}`,
					{ id: read.id, sha: target.head, method },
				);
			} catch (err) {
				if (err instanceof GitHubError && err.status === 401) throw err;
				if (!(err instanceof GitHubGraphQLError))
					return unconfirmed(
						api,
						target,
						`lost its answer to the merge: ${err instanceof Error ? err.message : String(err)}`,
					);
				if (err.errors.length === 0) return unconfirmed(api, target, "answered the merge with nothing");
				// GitHub words a moved head several ways; reading it again says, refusing then.
				await readPick(api, target);
				const why = err.errors.map((e) => e.message).join("; ");
				// A token that may not merge here meets the same refusal on every retry.
				if (err.errors.some((e) => e.type === "FORBIDDEN")) throw new Refused(`GitHub refused the merge: ${why}`);
				return { kind: "waiting", why: `GitHub refused the merge: ${why}`, soon: false };
			}
			return merged?.mergePullRequest
				? { kind: "merged" }
				: unconfirmed(api, target, "answered the merge with nothing");
		},
	};
}

/** GitHub may have taken a merge it did not confirm: asked now, it says whether this token merged this head. */
async function unconfirmed(api: Api, target: Target, what: string): Promise<Direct> {
	if (await mergedBy(api, target)) return { kind: "merged" };
	await readPick(api, target);
	return { kind: "waiting", why: `GitHub ${what}, and it has not merged`, soon: false };
}
