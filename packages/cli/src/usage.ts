// `quest usage`: which harness, model, and effort worked on each PR, in which role and at what token cost, and how
// the work went by the PR's own record. token-max reads and prices the sessions, on this host and any SSH host
// named; quest ties each to a PR using token-max's export and where the session's host recorded it started.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
	addsPlans,
	breakageKey,
	type ChangedFile,
	changedPaths,
	type BreakageRecord,
	type DecisionRecord,
	handedBack,
	heldHigh,
	lowCovering,
	lowPaths,
	parseRiskFile,
	questBranch,
	type RecordedRisk,
	recordedRisk,
	type Repository,
	RISK_FILE,
	type RiskFile,
	type Role,
	ROLES,
	type Seat,
	type SeatRole,
	type Routing,
	type SessionRecord,
	type Severity,
	sessionTiming,
	type Size,
	SIZES,
	type Tier,
	riskier,
	TIERS,
	WAIT_KINDS,
	type WaitKind,
} from "@kixel-ai/quest-core/core";
import { keptSessions, savedAdvice, untrackedSession } from "./advise";
import { savedAgySessions } from "./agent";
import { type RemoteState, type Started, readRemoteState, readRouting, readSeat, readStarted } from "./routing";
import {
	type DecidingSession,
	type DecisionRow,
	type SurfacingRow,
	type UnclaimedEdit,
	bodyHistory,
	decisionRows,
	firstSent,
	readDecisions,
	sessionAnswers,
	surfacingRows,
} from "./decisions";
import type { Arm } from "./models";
import { type Implementer, canonicalModel, recorded } from "./models-record";
import { type ClaimDependencies, upstream } from "./claims";
import { repositoryPath } from "@kixel-ai/quest-core/github/client";
import { git } from "./git";
import { type Line, causeLines, culpritOf, culprits } from "./breakage";
import { fixes } from "./land-fixer";
import { ranModel } from "./land-fix";
import { githubRepository, requireRemote } from "./github";
import { type GitHub, type GitHubReader, type ObjectValue, link, object } from "@kixel-ai/quest-core/github/client";
import { type OnlineReview, readOnlineReviews } from "@kixel-ai/quest-core/github/online-review";
import { type Account, canPush } from "@kixel-ai/quest-core/github/signals";
import {
	type Counts,
	HARNESSES,
	type ReviewSummary,
	classifierSessions,
	findingsText,
	parseReview,
	reviewSessions,
	severityText,
} from "./review-record";
import { SEVERITIES, savedTiebreaks } from "./review";
import { stateDirectory } from "./send";
import { buildRecords, reachedBranches } from "./records";
import { type LoggedWait, readWaits } from "./waits";
import { type CallLine, readCalls } from "./calls";
import { type PostedReview, type PostedReviews, type ReviewCell, readPostedReviews } from "./posted-reviews";
import type { QueryDependencies } from "./query";

/** A session's tokens, and their cost at the model's API list price, which subscriptions do not bill. */
export interface Tokens {
	input: number;
	cacheWrite: number;
	cacheRead: number;
	output: number;
	cost: number;
	/** False when the cost is a lower bound: a request went unpriced or a transcript line was unreadable. */
	complete: boolean;
}

/** One model and effort's spend in a session; token-max names neither when the transcript does not. */
export type Spent = { model: string | null; effort: string | null } & Tokens;

/** One session as `token-max sessions` exports and prices it. */
export interface Session {
	/** The `--ssh` destination it was read on, or null for this host. */
	host: string | null;
	harness: string;
	/** The harness's own ID, as `quest review` records it; null when the transcript names none. */
	id: string | null;
	/** The ID of the session that spawned it, as a sub-agent's or a Codex review's parent; null for a top session. */
	parent: string | null;
	review: boolean;
	cwd: string | null;
	/** The GitHub repositories, as lowercase `owner/repo`, its host resolved for it; null when it could not. */
	repositories: string[] | null;
	/** Whether its transcript recorded `repositories`, as Codex does when a session starts, rather than its checkout now. */
	recorded?: boolean;
	/** Each branch it named, with the first and last time, in epoch milliseconds. */
	branches: { name: string; first: number; last: number }[];
	/** Epoch milliseconds of its first and last request in the window. */
	start: number;
	end: number;
	models: Spent[];
	cost: number;
	/** False when its cost is a lower bound: a request went unpriced, or a line was unreadable or unfinished. */
	complete: boolean;
	/** Transcript lines token-max could not read, which its cost leaves out. */
	skippedLines: number;
	/** Its transcript files, on its host. */
	files: string[];
}

/** One session's record, on a PR it worked on, and the host it was read on, or null for this one. */
type SessionRow = SessionRecord & { host: string | null };
/** One PR's record and the sessions that worked on it. */
interface PullRow {
	number: number;
	url: string;
	title: string;
	branch: string;
	/** The head repository, lowercased as `owner/repo`, or null once a fork's is deleted. */
	repository: string | null;
	/** When it opened, in epoch milliseconds. */
	created: number;
	state: "open" | "closed" | "merged";
	draft: boolean;
	/** Its body, as a draft now or any earlier version, had a `## Waiting` section, so it was handed back to the maintainer. */
	handedBack: boolean;
	size: Size | null;
	implementers: (Omit<Implementer, "size"> & { size: Size | null })[];
	/** The `Implementer:` items it cannot read, which count toward no implementer. */
	unread: string[];
	/** Each reviewer its posted runs, else its body's `## Review` record, name, with its latest round and its tally. */
	review: ReviewSummary[];
	/**
	 * Whether `review` and `risk` come from the runs `quest review` posted to Kixel Quest, which hold only this PR's
	 * rounds, rather than its body's record, whose tallies span every PR from its branch.
	 */
	posted: boolean;
	/** The risk tier the record names for its head, null when it names none. */
	risk: RecordedRisk | null;
	/** Why part of its `## Review` record could not be read: its reviewers, its tier, or both, which it then lacks. */
	unreadReview: string | null;
	/** Who made each mechanical fix the land fixer recorded, or `quest land watch` for a base merge it made alone. */
	landFixes: string[];
	/** Later PRs that list it under `## Caused by`. */
	fixedBy: number[];
	/**
	 * For each window, whether a merged or trusted open fix naming it under `## Caused by` opened within that many
	 * days of its merge; null until it has been merged that long, or while a fix whose merge-time attribution is
	 * unavailable may decide it.
	 */
	escaped: Record<EscapeWindow, boolean | null>;
	/** Each online reviewer's passes and findings, as GitHub shows them. */
	online: OnlineReview[];
	sessions: SessionRow[];
	benchmark: ReturnType<typeof benchmark> | null;
}

interface SpendRow extends Tokens {
	size: Size | null;
	role: Role;
	harness: string;
	model: string | null;
	effort: string | null;
	sessions: number;
}

/** Spend at list price over the PRs it was found on, which leave out PRs whose sessions no host reported. */
export type Spend = {
	pulls: number;
	/** The part of `cost` split evenly with other seats of its model and effort that nothing told apart. */
	split: number;
} & Tokens;

/** First rounds summed over the reviewed PRs whose every counted tally records one. */
export interface FirstRounds {
	pulls: number;
	findings: Counts["findings"];
}

interface AccuracyRow {
	/** The implementer's own size, as its line ends with it, else the PR's. */
	size: Size | null;
	harness: string;
	model: string;
	effort: string;
	/** The model its advisor tool consulted, so an advised writer never mixes with the same writer alone. */
	advisor: string | null;
	pulls: number;
	merged: number;
	handedBack: number;
	/** PRs whose record tallies their reviews; a record written before tallies counts for none of what follows. */
	reviewed: number;
	/** The reviewers' latest rounds on the reviewed PRs that have a score, and the scores' sum, leaving out the shadow's. */
	scored: number;
	score: number;
	/** Every reviewer's findings but the shadow's across every round on the reviewed PRs, and as `rounds`, each PR's most rounds. */
	tally: Omit<Counts, "first">;
	firstRounds: FirstRounds;
	/** Its writing sessions' spend on its merged PRs, so `spent.cost / spent.pulls` is its cost per merged PR. */
	spent: Spend;
	/** The land fixer's model-run fixes, leaving out the watcher's own base merges. */
	landFixes: number;
	/** Later PRs naming these PRs under `## Caused by`. */
	fixes: number;
}

/**
 * One local reviewer seat over the PRs reported, by the level it reviewed at and the model and effort that ran it,
 * whatever seated it: the ladder, a fallthrough, an override, or an older release.
 */
interface ReviewerRow {
	/** Null for rounds a run named no level for, as an older release's or a PR body's record. */
	level: Size | null;
	harness: string;
	model: string;
	effort: string;
	/** Its seat; a second or third reviewer's findings show what the extra review catches. */
	seat: SeatRole;
	/** PRs whose record tallies this reviewer, each branch counted once, and its findings across every round. */
	reviewed: number;
	tally: Omit<Counts, "first">;
	firstRounds: FirstRounds;
	/** PRs on which another seat reviewed one of its heads, and its fixed findings there that no other seat raised. */
	unique: { pulls: number; findings: number };
	/** Of its reviewed PRs, the merged ones old enough to judge their 7-day escape, and how many escaped. */
	judged: number;
	escaped: number;
	/** Its reviewing sessions' spend, so `spent.cost / spent.pulls` is its cost per PR reviewed. */
	spent: Spend;
}

/** One writer A/B arm at one size in one cohort, over the PRs whose first Implementer line names both. */
interface ArmRow extends Omit<AccuracyRow, "size" | "spent"> {
	/** The A/B the PRs were drawn in, null for lines written before cohorts were named, so no readout mixes two. */
	cohort: string | null;
	size: Size;
	arm: Arm;
	/** The sessions on its PRs in every role, and their spend. */
	sessions: number;
	spend: Tokens;
	/** Merged PRs old enough to judge their 7-day escape, and how many escaped. */
	judged: number;
	escaped: number;
	/** Its PRs a later writer continued off the arm, as when the arm's model hit its usage limit. */
	offArm: number;
	/**
	 * Spend in every role on the merged PRs with sessions, plus their share of each merged fix's spend; incomplete
	 * when a fix whose merge-time attribution is unavailable merged after one of them.
	 */
	mergedSpend: Pick<Spend, "pulls" | "cost" | "complete">;
}

/**
 * The PRs of one risk tier, or of none (`tier` null): how many merged, how many a reviewer raised, how many the
 * maintainer overrode, how many were later fixed, and how long they waited on a person.
 */
interface TierRow {
	tier: Tier | null;
	pulls: number;
	merged: number;
	/** PRs a reviewer judged riskier than the classifier did. */
	raised: number;
	/** PRs whose tier the maintainer overrode, a reading of how often the tier is wrong. */
	overridden: number;
	/**
	 * PRs whose posted runs name a tier other than the classifier's, which a reviewer or the maintainer set: a posted
	 * run names only the tier after any override, so neither `raised` nor `overridden` counts them.
	 */
	changed: number;
	/** PRs a later PR names under `## Caused by`. */
	culprits: number;
	/** Milliseconds their sessions waited on a person's answer, a shared session's in its share. */
	person: number;
}

/**
 * The merged PRs whose every changed path the base's low paths, built in or its risk file's `## Low` list, cover, by a
 * pattern naming one of their paths: how many merged, how many were low and so needed no pick, how many were later
 * fixed, and how long they waited on a person, the numbers that argue for or against listing the pattern.
 */
interface LowRow {
	pattern: string;
	merged: number;
	/** Those whose tier is low, so they landed without a pick. */
	low: number;
	culprits: number;
	person: number;
}

/** One online reviewer over the merged PRs reported. */
interface OnlineRow {
	reviewer: string;
	/** Merged PRs reported, whether or not it reviewed them. */
	merged: number;
	/** Those it reviewed, and those whose last head it reviewed. */
	reviewed: number;
	finalHead: number;
	findings: number;
	accepted: number;
	declined: number;
	unclassified: number;
	unanswered: number;
}

export interface Usage {
	repository: string;
	since: string;
	/** Whether token-max ran; without it, the report holds only the PRs' records. */
	priced: boolean;
	pulls: PullRow[];
	spend: SpendRow[];
	accuracy: AccuracyRow[];
	reviewers: ReviewerRow[];
	/** The writer A/B's arms, while it runs. */
	arms: ArmRow[];
	tiers: TierRow[];
	low: LowRow[];
	/** Merged PRs whose changed paths GitHub lists cut short, which count toward no low path. */
	unreadPaths: number[];
	online: OnlineRow[];
	/** The decisions this host's reported sessions made in the window, asked or unasked, and how they were answered. */
	decisions: DecisionRow[];
	/** The same decisions by seat across categories, with the share surfaced. */
	surfacing: SurfacingRow[];
	/** The sessions whose transcripts quest could not read for asked decisions, which `decisions` leaves out. */
	unreadDecisions: { harness: string; session: string | null; error: string }[];
	/** The edits in the window that introduced `Agent:` entries no session of this host could claim, and why. */
	unclaimedEntries: UnclaimedEdit[];
	/**
	 * What the merged PRs in the window name under `## Caused by`, with each culprit as its body records it, wherever
	 * it falls; narrowed, those whose culprit or fix is reported. Incidents reach only the store.
	 */
	breakages: Breakage[];
	/** Culprit PRs GitHub could not return for the report. */
	unreadCauses: number[];
	/** Merged PRs whose merge-time attribution is unavailable. Their claims are excluded from the report. */
	unreadFixes: number[];
	/** The sessions on no PR reported here, from every repository and agent token-max reads; null when narrowed. */
	unattributed: ({ sessions: number } & Tokens) | null;
	/** Copies of a session found on several hosts, left out for its costliest copy, and the hosts they came from. */
	folded: { copies: number; hosts: (string | null)[] };
	/** Each session reported whose cost is a lower bound, with the transcript lines token-max could not read. */
	incomplete: { host: string | null; harness: string; session: string | null; skippedLines: number }[];
}

export interface UsageOptions {
	/** `YYYY-MM-DD`, local time. */
	since: string;
	quest?: string;
	pr?: number;
	/** SSH destinations whose sessions are attributed too, beside this host's. */
	ssh?: string[];
}

export interface UsageDependencies extends ClaimDependencies {
	/** token-max's sessions since an instant on this host and each SSH destination, or null when it is not installed. */
	sessions(since: Date, ssh: string[]): Session[] | null;
	/** The waits logged on this host that ended since an instant, epoch ms. */
	waits(since: number): LoggedWait[];
	/** The shell calls sampled on this host around an instant, epoch ms (see `readCalls`). */
	calls(since: number): CallLine[];
	/**
	 * What `quest` routed a session for, as the host that ran it kept it (`host` null for this one), read once
	 * {@link started} has loaded the requested hosts; by default, none.
	 */
	routing?(harness: string, session: string, host?: string | null): Routing | null;
	/** Load the requested hosts' start and routing records for the exported sessions. */
	started?(sessions: Session[], ssh: string[]): StartedOf;
	/** Where Kixel Quest's posted reviews are read from, which every report needs. */
	query: QueryDependencies;
}

type SessionStart = Started & { copied?: true };

/** Where a session started, looked up for the given host, defaulting to this host. */
export type StartedOf = (harness: string, session: string, host?: string | null) => SessionStart | null;

/** Where `session` started, when one of its exporting hosts kept it. */
export const startOf = (session: Session, started: StartedOf | undefined): SessionStart | null =>
	session.id === null ? null : (started?.(session.harness, session.id, session.host) ?? null);

/**
 * Each session's start on its own host, or the start its copies agree on when that host kept none.
 * The starts are read once, with each repository named as {@link currentNames} names token-max's.
 */
export async function currentStarts(
	current: (name: string) => Promise<string>,
	sessions: Session[],
	read: StartedOf,
): Promise<StartedOf> {
	const id = (harness: string, session: string) => JSON.stringify([harness, session]);
	const starts = new Map<string, Map<string | null, Started | null>>();
	for (const session of sessions) {
		if (session.id === null) continue;
		const key = id(session.harness, session.id);
		const copies = starts.get(key) ?? new Map<string | null, Started | null>();
		if (copies.has(session.host)) continue;
		starts.set(key, copies);
		const start = read(session.harness, session.id, session.host);
		if (start === null) {
			copies.set(session.host, null);
			continue;
		}
		const repositories = [...new Set(await Promise.all(start.repositories.map(current)))];
		const origin = start.origin === null ? null : await current(start.origin);
		copies.set(session.host, { ...start, origin, repositories });
	}
	const where = ({ origin, repositories, branch, branches }: Started) =>
		JSON.stringify([origin, [...repositories].sort(), branch, branches ?? []]);
	return (harness, session, host = null) => {
		const copies = starts.get(id(harness, session));
		if (copies === undefined) return null;
		const own = copies.get(host);
		if (own !== null || copies.size === 1) return own ?? null;
		const [other, ...rest] = [...copies.values()].filter((start) => start !== null);
		if (other === undefined) return null;
		const recorded = where(other);
		return rest.every((start) => where(start) === recorded) ? { ...other, copied: true } : null;
	};
}

/**
 * The repositories a session's own start adds to those its transcript recorded: a Codex log records the repository
 * origin fetches from, so when that is the start's origin, the start's others are the forks origin pushes to.
 */
const pushedTo = (session: Session, start: Started | null): string[] => {
	const recorded = session.recorded ? (session.repositories ?? []) : [];
	return start?.origin != null && recorded.includes(start.origin)
		? start.repositories.filter((r) => !recorded.includes(r))
		: [];
};

/**
 * The repositories named for `session` itself, without another session's in its folder: those its transcript
 * recorded with any its start's origin pushed to, else its own start's, else those token-max resolved from its
 * checkout now.
 */
export const ownRepositories = (session: Session, started?: StartedOf): string[] | null => {
	const resolved = session.repositories?.length ? session.repositories : null;
	const start = startOf(session, started);
	return session.recorded && resolved
		? [...resolved, ...pushedTo(session, start)]
		: (start?.repositories ?? resolved);
};

/**
 * The repositories `session` fetched from, as another session in its folder may borrow them: those its transcript
 * recorded, else its own start's origin, else those token-max resolved from its checkout now. A fork origin pushes to
 * stays its own, since a borrower naming both the upstream and the fork would match and route as neither.
 */
const fetchedFrom = (session: Session, started?: StartedOf): string[] | null => {
	const resolved = session.repositories?.length ? session.repositories : null;
	if (session.recorded && resolved) return resolved;
	const start = startOf(session, started);
	// A copied transcript can name a folder on another host that has nothing to do with this one.
	if (start === null || start.copied) return resolved;
	return start.origin === null ? null : [start.origin];
};

/** The install hint printed when token-max is missing. */
export const TOKEN_MAX_MISSING =
	"token-max is not installed, so no session tokens or cost are reported; install it with `cargo install --locked token-max`";

/** The local date `days` before `now`, as `YYYY-MM-DD`. */
export function daysBefore(now: Date, days: number): string {
	const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
	return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}

/** Run `token-max sessions` from PATH, or return null when it is not installed. It always reads this host. */
export function runTokenMax(since: Date, ssh: string[]): Session[] | null {
	const hosts = ssh.flatMap((host) => ["--ssh", host]);
	const args = ["sessions", "--since", since.toISOString(), ...hosts];
	const result = spawnSync("token-max", args, { encoding: "utf8", maxBuffer: 1 << 30 });
	if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
		if (ssh.length) throw new Error("token-max is not installed, so --ssh cannot read other hosts' sessions");
		return null;
	}
	if (result.error) throw result.error;
	// token-max prints its error as one JSON object, naming the host that failed.
	if (result.status !== 0) throw new Error(`token-max sessions exited ${result.status}: ${result.stderr.trim()}`);
	return parseSessions(result.stdout);
}

/** The Claude Code and Codex sessions `token-max sessions` printed, one JSON object per line, failing on any field it lacks. */
export function parseSessions(text: string): Session[] {
	const fail = (what: string): never => {
		throw new Error(`token-max printed a session without ${what}`);
	};
	const count = (value: unknown, what: string): number =>
		typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fail(what);
	const word = (value: unknown, what: string): string =>
		typeof value === "string" && value !== "" ? value : fail(what);
	const optional = (value: unknown, what: string): string | null => (value === null ? null : word(value, what));
	const flag = (value: unknown, what: string): boolean => (typeof value === "boolean" ? value : fail(what));
	const time = (value: unknown, what: string): number => {
		const at = Date.parse(word(value, what));
		return Number.isNaN(at) ? fail(what) : at;
	};
	return text
		.split("\n")
		.filter((line) => line !== "")
		.flatMap((line) => {
			const row = JSON.parse(line) as Record<string, unknown> | null;
			if (row === null || typeof row !== "object") return fail("a JSON object");
			// Quest reads only Claude Code and Codex transcripts, and saved advice brings the agy sessions in itself.
			if (!["claude", "codex"].includes(word(row.harness, "a harness"))) return [];
			const repositories = row.repositories;
			if (repositories !== null && !Array.isArray(repositories)) fail("a repository list");
			const branches = Array.isArray(row.branches) ? row.branches : fail("a branch list");
			const models = Array.isArray(row.models) ? row.models : fail("a model list");
			// A session's unreadable or unfinished lines may hide any model's requests, so each model's cost is then
			// a lower bound too, though token-max marks only the session.
			const complete = flag(row.complete, "its completeness");
			return [
				{
					host: optional(row.host, "a host"),
					harness: word(row.harness, "a harness"),
					id: optional(row.session, "a session ID"),
					parent: optional(row.parent, "a parent"),
					review: flag(row.review, "a review mark"),
					cwd: optional(row.cwd, "a directory"),
					// A repository that is not on GitHub can head no PR here, so only GitHub's count.
					recorded:
						row.repositoriesSource === undefined ||
						row.repositoriesSource === null ||
						row.repositoriesSource === "checkout"
							? false
							: row.repositoriesSource === "recorded"
								? true
								: fail("a known repository source"),
					repositories:
						repositories === null
							? null
							: (repositories as unknown[]).flatMap((url) => {
									const named = githubRepository(word(url, "a repository URL"));
									return named ? [key(named)] : [];
								}),
					branches: branches.map((b: Record<string, unknown>) => ({
						name: word(b?.name, "a branch name"),
						first: time(b.first, "a branch's first time"),
						last: time(b.last, "a branch's last time"),
					})),
					start: time(row.start, "a start"),
					end: time(row.end, "an end"),
					models: models.map((m: Record<string, unknown>) => ({
						model: optional(m?.model, "a model"),
						effort: optional(m.effort, "an effort"),
						input: count(m.inputTokens, "an input token count"),
						cacheWrite: count(m.cacheWriteTokens, "a cache write token count"),
						cacheRead: count(m.cacheReadTokens, "a cache read token count"),
						output: count(m.outputTokens, "an output token count"),
						cost: count(m.costUsd, "a model's cost"),
						complete: flag(m.complete, "a model's completeness") && complete,
					})),
					cost: count(row.costUsd, "a cost"),
					complete,
					skippedLines: count(row.skippedLines, "a skipped line count"),
					files: (Array.isArray(row.files) ? row.files : fail("a file list")).map((f: unknown) =>
						word(f, "a file"),
					),
				},
			];
		});
}

/**
 * A lookup of the lowercase `owner/repo` that GitHub serves under `name` now, asking once per distinct name through
 * `client`, its failure too, so the lookup fails fast for every caller. A name GitHub no longer serves at all stays as recorded, since a deleted checkout's sessions have no other
 * repository to name.
 */
export function currentNamer(client: GitHubReader): (name: string) => Promise<string> {
	const asked = new Map<string, Promise<string>>();
	return (name) => {
		let now = asked.get(name);
		if (now === undefined) {
			const [owner, repo] = name.split("/") as [string, string];
			now = client.currentName({ owner, repo }).then((current) => current ?? name);
			asked.set(name, now);
		}
		return now;
	};
}

/**
 * `sessions` with each repository named as `current` says it is now, so a transfer or rename strips no PR of the
 * sessions that worked on it before.
 */
export async function currentNames(
	current: (name: string) => Promise<string>,
	sessions: Session[],
): Promise<Session[]> {
	const now = new Map<string, string>();
	for (const name of new Set(sessions.flatMap((session) => session.repositories ?? [])))
		now.set(name, await current(name));
	return sessions.map((session) =>
		session.repositories === null
			? session
			: { ...session, repositories: [...new Set(session.repositories.map((name) => now.get(name)!))] },
	);
}

/**
 * Each session once, keeping its costliest copy where several hosts hold it, as when history was copied between
 * them, since counting every copy would inflate the cost per PR. Returns the copies it left out too.
 */
export function fold(sessions: Session[]): { kept: Session[]; dropped: Session[] } {
	const best = new Map<string, Session>();
	const dropped: Session[] = [];
	const id = (session: Session) => JSON.stringify([session.harness, session.id]);
	for (const session of sessions) {
		if (session.id === null) continue;
		const other = best.get(id(session));
		if (other === undefined) best.set(id(session), session);
		else if (session.cost > other.cost) {
			dropped.push(other);
			best.set(id(session), session);
		} else dropped.push(session);
	}
	const kept = sessions.filter((session) => session.id === null || best.get(id(session)) === session);
	return { kept, dropped };
}

/** A PR as `quest usage` reads it from GitHub. */
export interface Pull {
	number: number;
	url: string;
	title: string;
	branch: string;
	/** The head repository, lowercased as `owner/repo`, or null once a fork's is deleted. */
	repository: string | null;
	state: PullRow["state"];
	draft: boolean;
	created: number;
	closed: number | null;
	updated?: number;
	body: string;
	author?: Account;
}

/** `repository` as lowercase `owner/repo`. */
export const key = (repository: Repository) => `${repository.owner}/${repository.repo}`.toLowerCase();

function pull(row: ObjectValue): Pull {
	const head = row.head as ObjectValue;
	// Only the head names the branch: a fork's PR may share a branch name with its base, as `main` often does.
	const name = (head?.repo as ObjectValue | null)?.full_name;
	const user = row.user as ObjectValue | null;
	return {
		number: Number(row.number),
		url: String(row.html_url),
		title: String(row.title),
		branch: String(head?.ref),
		repository: typeof name === "string" ? name.toLowerCase() : null,
		state: row.merged_at ? "merged" : row.state === "open" ? "open" : "closed",
		draft: row.draft === true,
		created: Date.parse(String(row.created_at)),
		closed: typeof row.closed_at === "string" ? Date.parse(row.closed_at) : null,
		updated: Date.parse(String(row.updated_at)),
		body: typeof row.body === "string" ? row.body : "",
		author:
			typeof user?.login === "string"
				? { login: user.login, bot: user.type === "Bot", association: row.author_association }
				: undefined,
	};
}

/** The PRs of `repository` updated since `since`, newest update first, read until the listing passes it. */
export async function updatedPulls(client: GitHub, repository: Repository, since: number): Promise<Pull[]> {
	const pulls: Pull[] = [];
	let next: string | undefined =
		`${repositoryPath(repository)}/pulls?state=all&sort=updated&direction=desc&per_page=100`;
	while (next) {
		const page = await client.list(next);
		for (const row of page.rows) {
			if (Date.parse(String(row.updated_at)) < since) return pulls;
			pulls.push(pull(row));
		}
		next = link(page.response, "next");
	}
	return pulls;
}

/** The PR numbers of `repository` that `body`'s `## Caused by` section names as culprits, as {@link culprits} reads them. */
export const causes = (body: string, repository: Repository): number[] => [
	...new Set(culprits(body, repository).map((cause) => cause.number)),
];

function pullResponse(client: GitHub, repository: Repository, number: number, allow: number[]): Promise<Response> {
	return client.request(`${repositoryPath(repository)}/pulls/${number}`, { allow });
}

/** PR `number` of `repository`, or null when GitHub returns 404. */
export async function readPull(client: GitHub, repository: Repository, number: number): Promise<Pull | null> {
	const response = await pullResponse(client, repository, number, [404]);
	return response.ok ? pull(object(await response.json())) : null;
}

type ReadCulprit = (number: number) => Promise<Pull | "missing" | "inaccessible">;

/** Read a named culprit outside the report window once, including a missing PR. */
function culpritReader(client: GitHub, repository: Repository, pulls: Pull[]) {
	const known = new Map<number, ReturnType<ReadCulprit>>(pulls.map((pull) => [pull.number, Promise.resolve(pull)]));
	const unreadCauses = new Set<number>();
	const readCulprit: ReadCulprit = (number) => {
		let found = known.get(number);
		if (found === undefined) {
			found = pullResponse(client, repository, number, [403, 404, 451]).then(async (response) => {
				if (response.ok) return pull(object(await response.json()));
				unreadCauses.add(number);
				return response.status === 404 ? "missing" : "inaccessible";
			});
			known.set(number, found);
		}
		return found;
	};
	return { readCulprit, unreadCauses };
}

/**
 * Breakages named in merged fixes' merge-time descriptions, found when the fix opened. An incident several fixes
 * close keeps the fix updated last. Given `only`, keep the breakages whose fix or culprit it names.
 */
async function fixBreakages(
	attribution: Pull[],
	repository: Repository,
	readCulprit: ReadCulprit,
	only: ReadonlySet<number> | null,
	posted: PostedReviews,
): Promise<Breakage[]> {
	const breakages: Breakage[] = [];
	const seen = new Set<string>();
	// GitHub lists the newest update first.
	for (const fix of attribution.filter((each) => each.state === "merged"))
		for (const cause of culprits(fix.body, repository)) {
			if (cause.number === fix.number) continue;
			// A narrowed report reads no culprit of a breakage it leaves out.
			if (only && !only.has(fix.number) && !only.has(cause.number)) continue;
			const culprit = await readCulprit(cause.number);
			if (typeof culprit === "string") continue;
			const breakage: Breakage = {
				repository: key(repository),
				culprit: culpritOf(culprit, posted.get(culprit.number)),
				fix: fix.number,
				incident: cause.incident,
				found: cause.found,
				reviewer: cause.reviewer,
				severity: cause.severity,
				at: new Date(fix.created).toISOString(),
			};
			if (!seen.has(breakageKey(breakage))) breakages.push(breakage);
			seen.add(breakageKey(breakage));
		}
	return breakages;
}

const sized = (value: string | null | undefined): Size | null =>
	(SIZES as readonly string[]).includes(value ?? "") ? (value as Size) : null;

/**
 * A merged PR's reviews with its last round's open findings settled when all of them are low, since the review
 * rule once had those fixed or refuted before merge without another round; nothing records which, so they count as
 * settled. Since that rule's retirement, such a PR merges only after another round or the maintainer's acceptance.
 */
function settledOnMerge(reviews: ReviewSummary[], merged: boolean): ReviewSummary[] {
	const settles =
		merged &&
		reviews.every(
			({ tally, open }) => open.high === 0 && open.medium === 0 && (tally === null || tally.open === open.low),
		);
	if (!settles) return reviews;
	return reviews.map((review) =>
		review.tally === null
			? review
			: { ...review, tally: { ...review.tally, settled: review.tally.settled + review.tally.open, open: 0 } },
	);
}

/** The fixed windows, in days after a culprit's merge, within which a fix's opening counts as its escape. */
const ESCAPE_WINDOWS = [7, 28] as const;
export type EscapeWindow = (typeof ESCAPE_WINDOWS)[number];
const DAY = 86_400_000;

/** An escape in one mature window, including earlier openings taken over by a fix. */
async function hasEscape(
	fixes: { fix: Pull; line: Line }[],
	links: (fix: Pull, line: Line) => { prior: Pull; explicit: boolean; lines: Line[] }[],
	within: (at: number) => boolean,
	trusted: (pull: Pull) => Promise<boolean>,
): Promise<boolean> {
	// First follow the links by date alone. Only a path that can reach this window needs a permission read.
	const possible = (fix: Pull, line: Line, seen: Set<Line>): boolean => {
		if (seen.has(line)) return false;
		seen.add(line);
		return links(fix, line).some(
			({ prior, lines }) => within(prior.created) || lines.some((next) => possible(prior, next, seen)),
		);
	};
	const replaces = async (fix: Pull, line: Line, seen: Set<Line>): Promise<boolean> => {
		if (seen.has(line)) return false;
		seen.add(line);
		const linked = links(fix, line);
		// An explicit replacement adopts the opening without relying on anything in the closed PR's body.
		if (linked.some(({ prior, explicit }) => explicit && within(prior.created))) return true;
		for (const { prior, lines } of linked) {
			const direct = within(prior.created);
			const path = new Set(seen);
			if (!(direct || lines.some((next) => possible(prior, next, path)))) continue;
			if (!(await trusted(prior))) continue;
			if (direct) return true;
			for (const next of lines) if (await replaces(prior, next, seen)) return true;
		}
		return false;
	};
	for (const { fix, line } of fixes) {
		const direct = within(fix.created);
		if (!(direct || possible(fix, line, new Set()))) continue;
		if (fix.state === "open" && !(await trusted(fix))) continue;
		if (direct || (await replaces(fix, line, new Set()))) return true;
	}
	return false;
}

/** Check the write access of relevant unmerged fixes once per author. */
function trustedFixAuthors(client: GitHub, repository: Repository) {
	const writers = new Map<string, Promise<boolean>>();
	return async ({ author }: Pull): Promise<boolean> => {
		if (!author) return false;
		let writer = writers.get(author.login);
		if (writer === undefined) writers.set(author.login, (writer = canPush(client, repository, author)));
		return writer;
	};
}

/** Read the body that could have been trusted at merge, even if the author edited the PR since. */
async function fixBodies(client: GitHub, repository: Repository, pulls: Pull[]) {
	const bodies = new Map<number, string | null>();
	let pending = pulls.flatMap(({ number, state, closed, updated }) =>
		// Timestamps are whole seconds, so an update in the merge's second may still follow it.
		state === "merged" && closed !== null && (updated ?? closed) >= closed
			? [{ number, closed, after: null as string | null }]
			: [],
	);
	while (pending.length) {
		const next: typeof pending = [];
		for (let start = 0; start < pending.length; start += 20) {
			const batch = pending.slice(start, start + 20);
			const fields = batch.map(
				({ number, after }) =>
					`p${number}: pullRequest(number: ${number}) {
						body lastEditedAt
						userContentEdits(first: 100, after: ${JSON.stringify(after)}) {
							nodes { editedAt diff deletedAt }
							pageInfo { hasNextPage endCursor }
						}
					}`,
			);
			const data = await client.graphql(
				`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`,
				{ owner: repository.owner, name: repository.repo },
			);
			for (const item of batch) {
				const node = object(data.repository)[`p${item.number}`];
				if (node == null) {
					bodies.set(item.number, null);
					continue;
				}
				const read = object(node);
				const edits = object(read.userContentEdits);
				const nodes = (edits.nodes ?? []) as (ObjectValue | null)[];
				// Edits are newest first. A redacted revision still supersedes any older one.
				const merged = nodes.find((edit) => edit === null || Date.parse(String(edit.editedAt)) <= item.closed);
				if (merged !== undefined) {
					// An edit in the merge's own second cannot be ordered against it.
					bodies.set(
						item.number,
						merged &&
							!merged.deletedAt &&
							typeof merged.diff === "string" &&
							Date.parse(String(merged.editedAt)) < item.closed
							? merged.diff
							: null,
					);
					continue;
				}
				const page = object(edits.pageInfo);
				if (page.hasNextPage === true && typeof page.endCursor === "string" && page.endCursor !== item.after)
					next.push({ ...item, after: page.endCursor });
				else
					bodies.set(
						item.number,
						item.after === null &&
							!nodes.length &&
							read.lastEditedAt === null &&
							typeof read.body === "string"
							? read.body
							: null,
					);
			}
		}
		pending = next;
	}
	const unread: number[] = [];
	const attributed = pulls.map((pull) => {
		const body = bodies.get(pull.number);
		if (body === undefined) return pull;
		if (body === null) unread.push(pull.number);
		return { ...pull, body: body ?? "" };
	});
	return { attributed, unread };
}

/** Fixes and culprits linked by merged PRs' attribution. */
function mergedFixes(pulls: Pull[], repository: Repository) {
	const fixedBy = new Map<number, number[]>();
	const fixCauses = new Map<number, number[]>();
	// A fix counts once it lands: an open or abandoned one, such as a closed duplicate, fixed nothing.
	for (const each of pulls.filter((pull) => pull.state === "merged")) {
		const named = causes(each.body, repository).filter((cause) => cause !== each.number);
		if (named.length) fixCauses.set(each.number, named);
		for (const cause of named) fixedBy.set(cause, [...(fixedBy.get(cause) ?? []), each.number]);
	}
	return { fixedBy, fixCauses };
}

/**
 * Each PR's escapes among `pulls`, the PRs updated since `since`, judged at `now`, epoch ms: none until it has been
 * merged a window's length, and none for a PR merged before `since`, whose fixes may predate the listing. A window
 * no trusted fix settles stays unknown while a merged fix in `unread`, whose merge-time attribution is unavailable,
 * could have opened it, directly or by replacing a closed PR that existed when it merged.
 */
export async function escapes(
	pulls: Pull[],
	repository: Repository,
	since: number,
	now: number,
	trusted: (pull: Pull) => Promise<boolean>,
	only?: ReadonlySet<number>,
	unread: ReadonlySet<number> = new Set(),
): Promise<Map<number, PullRow["escaped"]>> {
	const closed: { prior: Pull; lines: Line[] }[] = [];
	const fixes = new Map<number, { fix: Pull; line: Line }[]>();
	// A merged fix can establish an escape without a permission read. Try those first.
	for (const fix of [
		...pulls.filter((each) => each.state === "merged"),
		...pulls.filter((each) => each.state !== "merged"),
	]) {
		const lines = causeLines(fix.body, repository);
		if (fix.state === "closed") closed.push({ prior: fix, lines });
		else
			for (const line of lines) {
				if (line.number === fix.number || (only && !only.has(line.number))) continue;
				let named = fixes.get(line.number);
				if (!named) fixes.set(line.number, (named = []));
				named.push({ fix, line });
			}
	}
	const links = (fix: Pull, line: Line) => {
		if (line.incident === null && line.replaces === null) return [];
		return closed.flatMap(({ prior, lines }) => {
			if (prior.number === fix.number) return [];
			const explicit = line.replaces === prior.number;
			const matches = lines.filter(
				(next) =>
					(explicit && next.number === line.number) ||
					(line.incident !== null && next.incident === line.incident && prior.created < fix.created),
			);
			return explicit || matches.length ? [{ prior, explicit, lines: matches }] : [];
		});
	};
	const unreadFixes = pulls.filter((each) => each.state === "merged" && unread.has(each.number));
	// Unread claims could adopt, through an explicit `replaces`, the opening of any closed PR that existed when the fix
	// merged, whatever it names.
	const unsettled = (culprit: number, within: (at: number) => boolean) =>
		unreadFixes.some(
			(fix) =>
				fix.number !== culprit &&
				(within(fix.created) ||
					closed.some(({ prior }) => prior.created < fix.closed! && within(prior.created))),
		);
	const result = new Map<number, PullRow["escaped"]>();
	for (const each of pulls) {
		const merged = each.closed;
		const windows: PullRow["escaped"] = { 7: null, 28: null };
		if (each.state === "merged" && merged !== null && merged >= since && (!only || only.has(each.number))) {
			for (const days of ESCAPE_WINDOWS) {
				const duration = days * DAY;
				const within = (at: number) => at >= merged && at - merged <= duration;
				if (now - merged < duration) continue;
				const found =
					windows[7] === true || (await hasEscape(fixes.get(each.number) ?? [], links, within, trusted));
				windows[days] = found || (unsettled(each.number, within) ? null : false);
			}
		}
		result.set(each.number, windows);
	}
	return result;
}

/**
 * Add each writing session to `row`'s implementers, oldest first, so a PR keeps its writer A/B arm and every writer
 * once its sessions stop writing `Implementer:` lines. Each names the model and effort the session spent most on, as
 * such a line did, with `unknown` for an effort it never recorded, and its routing's size, arm, and cohort. A session
 * an `Implementer:` line already names, as across the cutover, takes that line's place one for one, matched without
 * size, which a line tags only on an iterate. On a PR with no such line, a top session never routed, as one a
 * person ran a skill in directly, counts too, with the PR's size and no arm, so it continues off the arm; an unrouted
 * sub-agent is its parent's helper. A PR with lines named every writer in them, which no unrouted session's spend
 * matches reliably, so its unrouted sessions add none.
 */
function sessionWriters(row: PullRow): void {
	const id = (each: { harness: string; model: string; effort: string; arm: string | null; cohort: string | null }) =>
		JSON.stringify([each.harness, canonicalModel(each.model), each.effort, each.arm, each.cohort]);
	const lines = row.implementers.map(id);
	const unrouted = lines.length === 0;
	const writing = row.sessions
		.filter(
			(session) =>
				(session.role === "implementing" || session.role === "iterating") &&
				(session.routing || (unrouted && session.parent === null)),
		)
		.sort((a, b) => a.start.localeCompare(b.start));
	for (const { harness, routing, models } of writing) {
		const top = models.reduce<(typeof models)[number] | undefined>(
			(a, b) => (b.model !== null && (a === undefined || b.cost > a.cost) ? b : a),
			undefined,
		);
		const picked = top ? { model: top.model!, effort: top.effort ?? "unknown" } : routing?.picked;
		// An unrouted session that priced no model names no writer.
		if (picked === undefined) continue;
		const each = {
			harness: HARNESSES[harness as keyof typeof HARNESSES] ?? harness,
			model: canonicalModel(picked.model),
			effort: picked.effort,
			size: routing ? sized(routing.size) : null,
			arm: routing?.arm ?? null,
			cohort: routing?.cohort ?? null,
			advisor: null,
		};
		const line = lines.indexOf(id(each));
		if (line !== -1) {
			lines[line] = "";
			continue;
		}
		row.implementers.push(each);
	}
}

/**
 * `each`'s record, given the merged PRs that name each culprit as `fixedBy`, its escapes, and its `posted` reviews,
 * which stand over its body's `## Review` record.
 */
function pullRow(
	each: Pull,
	fixedBy: Map<number, number[]>,
	escaped: PullRow["escaped"],
	posted: PostedReview | undefined,
): PullRow {
	const own = recorded(each.body);
	const { review, risk, unreadReview } = posted
		? { review: posted.review, risk: posted.risk, unreadReview: null }
		: bodyReview(each);
	return {
		number: each.number,
		url: each.url,
		title: each.title,
		branch: each.branch,
		repository: each.repository,
		created: each.created,
		state: each.state,
		draft: each.draft,
		handedBack: each.draft && handedBack(each.body),
		size: own.sizes.map(sized).find((s) => s !== null) ?? null,
		implementers: own.implementers.flatMap(({ fields }) =>
			fields ? [{ ...fields, size: sized(fields.size) }] : [],
		),
		unread: own.implementers.filter(({ fields }) => fields === null).map(({ item }) => item),
		review,
		posted: posted !== undefined,
		risk,
		unreadReview,
		landFixes: fixes(each.body),
		fixedBy: (fixedBy.get(each.number) ?? []).sort((a, b) => a - b),
		escaped,
		online: [],
		sessions: [],
		benchmark: null,
	};
}

/**
 * What `each`'s body's `## Review` record says. It is its writer's text, at times edited by hand, so one this version
 * cannot read is reported on its PR instead of stopping every other PR's. Its reviewers and its tier are read apart,
 * so a garbled line in one keeps the other.
 */
function bodyReview(each: Pull): Pick<PullRow, "review" | "risk" | "unreadReview"> {
	const unread: string[] = [];
	let review: PullRow["review"] = [];
	try {
		review = settledOnMerge(parseReview(each.body), each.state === "merged");
	} catch (error) {
		unread.push(error instanceof Error ? error.message : String(error));
	}
	const named = recordedRisk(each.body);
	if (named !== null && "malformed" in named) unread.push(named.malformed);
	const risk = named === null || "malformed" in named ? null : named;
	return { review, risk, unreadReview: unread.length ? unread.join("; ") : null };
}

const add = (to: Tokens, from: Tokens) => {
	to.input += from.input;
	to.cacheWrite += from.cacheWrite;
	to.cacheRead += from.cacheRead;
	to.output += from.output;
	to.cost += from.cost;
	to.complete &&= from.complete;
};
const zero = (): Tokens => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0, complete: true });

/**
 * Which repositories the directory `cwd` on `host` belongs to: the session's own ({@link ownRepositories}), else those
 * another session in that exact directory on the same host fetched from ({@link fetchedFrom}), as after the checkout
 * is deleted; null when nothing tells, since a branch name alone may be another repository's. A directory above it
 * never tells, since a nested clone may be another repository's.
 */
export function owners(sessions: Session[], started?: StartedOf): (session: Session) => string[] | null {
	const own = (session: Session) => ownRepositories(session, started);
	const where = (session: Session) => JSON.stringify([session.host, session.cwd]);
	const known = new Map<string, Set<string>>();
	for (const session of sessions) {
		const names = fetchedFrom(session, started);
		if (session.cwd !== null && names !== null) {
			const all = known.get(where(session)) ?? new Set();
			for (const name of names) all.add(name);
			known.set(where(session), all);
		}
	}
	return (session) => {
		const names = own(session) ?? (session.cwd === null ? undefined : known.get(where(session)));
		return names ? [...names] : null;
	};
}

/** `pulls` by head branch, oldest first, as {@link headed} takes them. */
function byBranch(pulls: Pull[]): Map<string, Pull[]> {
	const branches = new Map<string, Pull[]>();
	for (const each of [...pulls].sort((a, b) => a.created - b.created))
		branches.set(each.branch, [...(branches.get(each.branch) ?? []), each]);
	return branches;
}

/** A branch a session reached at `first`, epoch ms, in one of `repositories`, as matching it to a PR needs. */
export interface Reached {
	name: string;
	first: number;
	repositories: string[];
}

/**
 * The PR `reached` heads: the oldest still open when the session reached the branch and headed from one of its
 * repositories, or null when none is, or when such PRs come from several repositories, since a checkout with remotes
 * for both a fork and its upstream cannot tell which one's branch it was on.
 */
function headed(branches: Map<string, Pull[]>, reached: Reached): Pull | null {
	const open = (branches.get(reached.name) ?? []).filter(
		(each) =>
			(each.closed === null || each.closed >= reached.first) &&
			each.repository !== null &&
			reached.repositories.includes(each.repository),
	);
	if (new Set(open.map((each) => each.repository)).size > 1) return null;
	return open[0] ?? null;
}

/** Whether some PR among `pulls` heads a branch, by the rule that attributes a session's own PR. */
export function heading(pulls: Pull[]): (reached: Reached) => boolean {
	const branches = byBranch(pulls);
	return (reached) => headed(branches, reached) !== null;
}

/**
 * A fork as lowercase `owner/repo` and its GitHub ID, resolved when its PR was found, so its sessions stay its own if
 * another repository takes the name before they are sent.
 */
export interface Fork {
	repository: string;
	id: number;
}

/**
 * The PR `quest review`, `quest advise`, or `quest agent` recorded a session it started on, by URL so a same-numbered
 * PR in another repository never claims it, or null when it recorded on none; its branch; and, when fixed by the
 * command, its role.
 */
export interface Reviewed {
	pull: string | null;
	/** The fork when `pull` is its own PR, whose sessions are sent there rather than upstream. */
	base?: Fork;
	branch: string;
	role?: "classifying" | "reviewing" | "advising";
}

/** The sessions `quest review` and `quest advise` started, by `harness\0id`, with the repository of the checkout that queued each. */
export type Pins = Map<string, Reviewed & { origin: string }>;

const pinOf = (session: Session, pins: Pins | undefined) =>
	session.id === null ? undefined : pins?.get(`${session.harness}\0${session.id}`);

/**
 * Whether a session of this host filled a seat `quest review` or `quest advise` started, which only reads its PR: as
 * the seat kept when it was queued says, or a pin naming its role, as for one queued before seats were kept.
 */
export const seated = (session: Session, pins: Pins | undefined, env: NodeJS.ProcessEnv): boolean =>
	session.host === null &&
	session.id !== null &&
	(pinOf(session, pins)?.role !== undefined || readSeat(env, session.harness, session.id) !== null);

/**
 * Branch `name`, reached at `first`, epoch ms, in each of `known` to try in order: those the session fetched from, then
 * the fork origin it pushes to, which counts only where none headed from the repository a Codex log recorded does, as
 * a branch of the same name may be the upstream's.
 */
function inRepositories(
	session: Session,
	known: string[],
	start: Started | null,
	name: string,
	first: number,
): Reached[] {
	const pushed = pushedTo(session, start);
	const fetched = known.filter((r) => !pushed.includes(r));
	return [
		{ name, first, repositories: fetched },
		...(pushed.length > 0 ? [{ name, first, repositories: pushed }] : []),
	];
}

/**
 * The PR branch `name`, reached at `first`, headed for `session` at `at`, epoch ms, by the repositories and preference
 * {@link attribute} uses among the PRs opened by `at` and still open at `first`, so an answer after the PR merges
 * still names it; or null when none did or the session's repositories `known` are unknown, since a branch name alone
 * may be another fork's. A closed PR is skipped once another from its repository and branch opened after it closed
 * and by `at`, since a session reusing the branch for the rest of the work answers for the replacement.
 */
export function headedAt(
	pulls: Pull[],
	session: Session,
	known: string[] | null,
	start: Started | null,
	name: string,
	first: number,
	at: number,
): Pull | null {
	if (known === null) return null;
	const opened = pulls.filter((each) => each.created <= at);
	const replaced = (pull: Pull) =>
		pull.closed !== null &&
		opened.some(
			(each) =>
				each.branch === pull.branch &&
				each.repository !== null &&
				each.repository === pull.repository &&
				each.created > (pull.closed ?? 0),
		);
	const branches = byBranch(opened.filter((each) => !replaced(each)));
	for (const reached of inRepositories(session, known, start, name, first)) {
		const found = headed(branches, reached);
		if (found) return found;
	}
	return null;
}

/**
 * The branches a session reached, latest first, as matching it to a PR tries them, each as the repositories to try it
 * in, in order: for a review that recorded on no PR, its pinned branch in its checkout's repository, so a PR opening on
 * it later counts but a stranger fork's of the same name, which the review skipped, does not; then each its transcript
 * named, which count only where its repository is known, since another repository may use the same branch name; then
 * the one it started on, in the repositories its checkout had then.
 */
function reaches(session: Session, known: string[] | null, pins: Pins | undefined, start: Started | null): Reached[][] {
	const pin = pinOf(session, pins);
	const pinned: Reached[][] =
		pin && pin.pull === null ? [[{ name: pin.branch, first: session.start, repositories: [pin.origin] }]] : [];
	// A kept start names repositories, so `known` is null only for a session with none.
	if (known === null) return pinned;
	const at = (name: string, first: number) => inRepositories(session, known, start, name, first);
	const began = start?.branch == null ? [] : [at(start.branch, session.start)];
	const seen = reachedBranches(session, start);
	return [...pinned, ...seen.map((b) => at(b.name, b.first)), ...began];
}

/**
 * The PR each session's own branch heads: for a review, the PR it recorded on; else the one {@link headed} finds for
 * the first branch {@link reaches} gives that heads one. `evidence` holds every exported copy, folded ones included,
 * since a dropped copy may be the only one naming its directory's repository.
 */
function attribute(
	sessions: Session[],
	evidence: Session[],
	pulls: Pull[],
	pins?: Pins,
	started?: StartedOf,
): { own: Map<Session, Pull>; known: (session: Session) => string[] | null } {
	const branches = byBranch(pulls);
	const own = new Map<Session, Pull>();
	const owned = owners(evidence, started);
	for (const session of sessions) {
		const url = pinOf(session, pins)?.pull?.toLowerCase();
		const recorded = url === undefined ? undefined : pulls.find((each) => each.url.toLowerCase() === url);
		if (recorded) {
			own.set(session, recorded);
			continue;
		}
		for (const reached of reaches(session, owned(session), pins, startOf(session, started)).flat()) {
			const found = headed(branches, reached);
			if (found) {
				own.set(session, found);
				break;
			}
		}
	}
	return { own, known: owned };
}

/**
 * Each of `sessions` whose latest branch, its pinned one first, heads no PR among `pulls`, by the rule
 * {@link attribute} uses, with that branch and the one it started on when that heads none either, so a PR that opens
 * on either later can be noticed. One whose branch heads only a fork's PR still waits on the repositories its log
 * recorded, whose PR would win. A review that recorded on a PR, a session whose repository is unknown and that has
 * no pin, or one that named no branch has none to wait for.
 */
export function unheaded(
	sessions: Session[],
	evidence: Session[],
	pulls: Pull[],
	pins?: Pins,
	started?: StartedOf,
): Map<Session, Reached[]> {
	const branches = byBranch(pulls);
	const owned = owners(evidence, started);
	const waiting = new Map<Session, Reached[]>();
	for (const session of sessions) {
		if ((pinOf(session, pins)?.pull ?? null) !== null) continue;
		const start = startOf(session, started);
		const tried = reaches(session, owned(session), pins, start);
		// Those of a branch's repositories tried before the first heading a PR, as one opening there would win.
		const ahead = (each: Reached[]) => {
			const at = each.findIndex((reached) => headed(branches, reached) !== null);
			return at === -1 ? each : each.slice(0, at);
		};
		const latest = tried[0];
		if (latest === undefined) continue;
		const pending = ahead(latest);
		// The start's branch, tried last, when it is not the latest too and the latest heads none.
		const began =
			pending.length === latest.length && start?.branch != null && tried.length > 1 ? ahead(tried.at(-1)!) : [];
		if (pending.length + began.length > 0) waiting.set(session, [...pending, ...began]);
	}
	return waiting;
}

/** What `sessionRecords` builds from. */
export interface RecordSources {
	/** The base repository as lowercase `owner/repo`. */
	repository: string;
	/** The sessions to attribute, each once. */
	sessions: Session[];
	/** Every exported copy, folded ones included, for the repositories each directory belongs to. */
	evidence: Session[];
	/** The repository's PRs in the window. */
	pulls: Pull[];
	/** The waits logged on this host. */
	waits: LoggedWait[];
	/** The shell calls sampled on this host. */
	calls: CallLine[];
	/** The sessions to build records for; by default, those on a PR. */
	emit?: Set<Session>;
	/** The window's start, epoch ms. */
	since: number;
	/** The sessions `quest review` started, whose branch and role stand over what is inferred. */
	pins?: Pins;
	/** What `quest` routed a session for, as the host that ran it kept it, or null. */
	routing?: (session: Session) => Routing | null;
	/** The version of the `quest` whose rules a session ran under; by default, `unknown`. */
	rulesVersion?: (session: Session) => string;
	/** Where a session started on the host that exported it, or null. */
	started?: StartedOf;
	/** The PRs' posted reviews, whose sessions stand over those their bodies name; by default, none. */
	posted?: PostedReviews;
}

/**
 * Each session's record, attributed to the PRs in the window, whose posted reviews, else review records, name their
 * reviewers and classifier.
 */
export function sessionRecords(sources: RecordSources): Map<Session, SessionRecord> {
	const { repository, sessions, evidence, pulls, waits, calls, emit, since, pins, routing, rulesVersion, started } =
		sources;
	const posted = sources.posted ?? new Map<number, PostedReview>();
	// Only a body's reviewer sessions are read, so no PR author can stop every session's record with a body this
	// version cannot parse.
	const reviewers = new Set(
		pulls.flatMap(
			(pull) => posted.get(pull.number)?.reviewers.map((each) => each.session) ?? reviewSessions(pull.body),
		),
	);
	const classifiers = new Set(
		pulls.flatMap(
			(pull) => posted.get(pull.number)?.classifiers.map((each) => each.session) ?? classifierSessions(pull.body),
		),
	);
	return buildRecords({
		repository,
		sessions,
		...attribute(sessions, evidence, pulls, pins, started),
		pins,
		reviewers,
		classifiers,
		waits,
		calls,
		emit,
		since,
		routing,
		rulesVersion,
		started: (s) => startOf(s, started),
	});
}

/**
 * Pins for the sessions the window's posted runs name as reviewing or classifying one PR, so a review run from a
 * detached checkout, whose branch token-max never saw, still counts on its PR. A session posted on several PRs, as
 * when one branch had several, stays to the branch it reached.
 */
function postedPins(pulls: Pull[], posted: PostedReviews, origin: string): Pins {
	const named = new Map<string, { pull: Pull; role: "reviewing" | "classifying" }[]>();
	for (const pull of pulls) {
		const review = posted.get(pull.number);
		if (review === undefined) continue;
		for (const [sessions, role] of [
			[review.reviewers, "reviewing"],
			[review.classifiers, "classifying"],
		] as const)
			for (const { harness, session } of sessions) {
				const id = `${harness}\0${session}`;
				named.set(id, [...(named.get(id) ?? []), { pull, role }]);
			}
	}
	const pins: Pins = new Map();
	for (const [id, on] of named)
		if (on.length === 1)
			pins.set(id, { pull: on[0]!.pull.url, branch: on[0]!.pull.branch, role: on[0]!.role, origin });
	return pins;
}

/** A row of a session with no ID, by its host and transcript files, which no two sessions share. */
const anonymous = new WeakMap<SessionRow, string>();

/** One session across the PR rows it appears on. */
const identity = (session: SessionRow) => JSON.stringify([session.harness, session.session ?? anonymous.get(session)]);

/** `rows`' entry under `id`, made by `make` on first use. */
function upsert<V>(rows: Map<string, V>, id: string, make: () => V): V {
	let row = rows.get(id);
	if (row === undefined) rows.set(id, (row = make()));
	return row;
}

function spendRows(pulls: PullRow[]): SpendRow[] {
	const rows = new Map<string, SpendRow & { seen: Set<string> }>();
	for (const each of pulls)
		for (const session of each.sessions)
			for (const spent of session.models) {
				const model = spent.model === null ? null : canonicalModel(spent.model);
				const id = JSON.stringify([each.size, session.role, session.harness, model, spent.effort]);
				const row = upsert(rows, id, () => ({
					size: each.size,
					role: session.role,
					harness: session.harness,
					model,
					effort: spent.effort,
					sessions: 0,
					...zero(),
					seen: new Set(),
				}));
				if (!row.seen.has(identity(session))) row.sessions++;
				row.seen.add(identity(session));
				add(row, portion(session, spent));
			}
	const roles: readonly Role[] = ROLES;
	return [...rows.values()]
		.map(({ seen: _, ...row }) => row)
		.sort((a, b) =>
			order(
				[a.size, roles.indexOf(a.role), a.harness, a.model, a.effort],
				[b.size, roles.indexOf(b.role), b.harness, b.model, b.effort],
			),
		);
}

const noCounts = (): Omit<Counts, "first"> => ({
	rounds: 0,
	findings: { high: 0, medium: 0, low: 0 },
	fixed: 0,
	refuted: 0,
	settled: 0,
	open: 0,
});
const noFirst = (): FirstRounds => ({ pulls: 0, findings: { high: 0, medium: 0, low: 0 } });
const noSpend = (): Spend => ({ pulls: 0, split: 0, ...zero() });

/** Add one PR's `tallies` of a cell to its counts, its rounds as their most, and to its first rounds when all have one. */
function count(to: { tally: Omit<Counts, "first">; firstRounds: FirstRounds }, tallies: Counts[]) {
	to.tally.rounds += Math.max(...tallies.map((tally) => tally.rounds));
	for (const tally of tallies) {
		for (const severity of SEVERITIES) to.tally.findings[severity] += tally.findings[severity];
		to.tally.fixed += tally.fixed;
		to.tally.refuted += tally.refuted;
		to.tally.settled += tally.settled;
		to.tally.open += tally.open;
	}
	if (tallies.every((tally) => tally.first !== null)) {
		to.firstRounds.pulls++;
		for (const tally of tallies)
			for (const severity of SEVERITIES) to.firstRounds.findings[severity] += tally.first![severity];
	}
}

/**
 * A PR's spend split among `seats`, as its record names them: spend whose `seat` is known, as a reviewer's session its
 * record names, to that seat; each model's other spend to the seats that run it or consult it as their advisor, whose
 * tokens bill under its own model, of its effort where both name one;
 * and spend of a model no seat names, as a sub-agent on a smaller model, to the seat that took the most, the PR's
 * main one. Spend that fits several seats goes to the first, the PR's writer, when an implementing session spent it,
 * and to the others when an iterating one did; what still fits several is split evenly among them and counted as
 * `split`, rather than given to one. Returns each seat's share, by index, and nothing without a seat.
 */
export function share(
	spent: (Spent & { role?: Role; seat?: number })[],
	seats: { model: string; effort: string; advisor?: string | null }[],
): Map<number, Tokens & { split: number }> {
	const shares = new Map<number, Tokens & { split: number }>();
	if (seats.length === 0) return shares;
	const into = (seat: number, from: Tokens, split = false) => {
		const to = shares.get(seat) ?? { split: 0, ...zero() };
		add(to, from);
		if (split) to.split += from.cost;
		shares.set(seat, to);
	};
	const rest: Spent[] = [];
	const canonical = (model: string | null) => (model === null ? null : canonicalModel(model));
	for (const each of spent) {
		if (each.seat !== undefined) {
			into(each.seat, each);
			continue;
		}
		const model = canonical(each.model);
		// token-max reports an advisor's spend at the effort of the request that consulted it, its seat's.
		const same = seats.flatMap((seat, i) =>
			model !== null && (canonical(seat.model) === model || canonical(seat.advisor ?? null) === model) ? [i] : [],
		);
		const effort = each.effort ?? "unknown";
		const exact = same.filter((i) => seats[i]!.effort === effort);
		const loose = same.filter((i) => seats[i]!.effort === "unknown" || effort === "unknown");
		let fits = exact.length > 0 ? exact : loose.length > 0 ? loose : same;
		if (fits.length > 1 && each.role === "implementing" && fits.includes(0)) fits = [0];
		else if (fits.length > 1 && each.role === "iterating" && fits.some((i) => i !== 0))
			fits = fits.filter((i) => i !== 0);
		if (fits.length === 0) rest.push(each);
		else for (const seat of fits) into(seat, part(each, fits.length), fits.length > 1);
	}
	if (rest.length > 0) {
		const main = [...shares].reduce<[number, Tokens] | undefined>(
			(best, entry) => (best === undefined || entry[1].cost > best[1].cost ? entry : best),
			undefined,
		);
		for (const each of rest) into(main?.[0] ?? 0, each);
	}
	return shares;
}

/** A session's spend on one PR: on several, as a coordinator is, it counts toward each in equal shares. */
const portion = (session: SessionRow, spent: Spent): Spent =>
	session.pulls.length > 1 ? { ...spent, ...part(spent, session.pulls.length) } : spent;
const shareOf = (session: SessionRow): Spent[] => session.models.map((spent) => portion(session, spent));

/** One `n`th of `tokens`. */
function part(tokens: Tokens, n: number): Tokens {
	return {
		input: tokens.input / n,
		cacheWrite: tokens.cacheWrite / n,
		cacheRead: tokens.cacheRead / n,
		output: tokens.output / n,
		cost: tokens.cost / n,
		complete: tokens.complete,
	};
}

const noOutcomes = (): Omit<AccuracyRow, "size" | "harness" | "model" | "effort" | "advisor" | "spent"> => ({
	pulls: 0,
	merged: 0,
	handedBack: 0,
	reviewed: 0,
	scored: 0,
	score: 0,
	tally: noCounts(),
	firstRounds: noFirst(),
	landFixes: 0,
	fixes: 0,
});

/** Add a PR's outcomes to a writer's or arm's row, counting its tallies only when it is its branch's `latest`. */
function outcome(row: ReturnType<typeof noOutcomes>, each: PullRow, latest: Set<PullRow>) {
	row.pulls++;
	if (each.state === "merged") row.merged++;
	if (each.handedBack) row.handedBack++;
	row.fixes += each.fixedBy.length;
	row.landFixes += each.landFixes.filter(ranModel).length;
	// The shadow's findings measure an effort step, not the writer, so they stay out of the writer's row.
	const counted = latest.has(each)
		? each.review.filter((review) => review.tally !== null && review.seat !== "shadow")
		: [];
	if (counted.length === 0) return;
	row.reviewed++;
	for (const { score } of counted)
		if (score !== null) {
			row.scored++;
			row.score += score;
		}
	count(
		row,
		counted.map((review) => review.tally!),
	);
}

/**
 * A branch's saved tallies span every PR from it, so only one of its PRs that `counts` counts them: the one whose
 * record holds the latest tally, as the most rounds show, since each round rewrites only its own PR's record; the
 * newest breaks a tie. A deleted fork has no repository, so its PR stands alone, as does a PR whose reviews were
 * posted, which hold only its own rounds.
 */
function tallied(pulls: PullRow[], counts: (pull: PullRow) => boolean): Set<PullRow> {
	const branch = (each: PullRow) => JSON.stringify([each.repository ?? each.number, each.branch]);
	const rounds = (each: PullRow) =>
		each.review.reduce((sum, review) => sum + (review.seat === "shadow" ? 0 : (review.tally?.rounds ?? 0)), 0);
	const latest = new Map<string, PullRow>();
	for (const each of pulls) {
		if (!counts(each) || each.review.every((review) => review.tally === null)) continue;
		if (each.posted) {
			latest.set(JSON.stringify(["posted", each.number]), each);
			continue;
		}
		const other = latest.get(branch(each));
		if (
			other === undefined ||
			rounds(each) > rounds(other) ||
			(rounds(each) === rounds(other) && each.number > other.number)
		)
			latest.set(branch(each), each);
	}
	return new Set(latest.values());
}

function accuracyRows(pulls: PullRow[]): AccuracyRow[] {
	const rows = new Map<string, AccuracyRow>();
	const latest = tallied(pulls, (each) => each.implementers.length > 0);
	for (const each of pulls) {
		// A session that pushed twice is one implementer of the PR, whether or not each line names its size.
		const distinct = [
			...new Map(
				each.implementers.map(({ harness, model, effort, advisor, size }) => {
					const at = { harness, model, effort, advisor, size: size ?? each.size };
					return [JSON.stringify(at), at];
				}),
			).values(),
		];
		const writing = each.sessions
			.filter((session) => session.role === "implementing" || session.role === "iterating")
			.flatMap((session) => shareOf(session).map((spent) => ({ ...spent, role: session.role })));
		const shares =
			each.state === "merged" ? share(writing, distinct) : new Map<number, Tokens & { split: number }>();
		for (const [i, implementer] of distinct.entries()) {
			const size = implementer.size;
			const { model, advisor } = implementer;
			const id = JSON.stringify([size, implementer.harness, model, implementer.effort, advisor]);
			const row = upsert(rows, id, () => ({
				size,
				harness: implementer.harness,
				model,
				effort: implementer.effort,
				advisor,
				...noOutcomes(),
				spent: noSpend(),
			}));
			outcome(row, each, latest);
			const spent = shares.get(i);
			if (spent) {
				row.spent.pulls++;
				row.spent.split += spent.split;
				add(row.spent, spent);
			}
		}
	}
	return [...rows.values()].sort((a, b) =>
		order([a.size, a.harness, a.model, a.effort, a.advisor], [b.size, b.harness, b.model, b.effort, b.advisor]),
	);
}

/** Each PR's posted cells, else its body record's seats at no level, with no unique count. */
const cellsOf = (each: PullRow, posted: PostedReviews): ReviewCell[] =>
	posted.get(each.number)?.cells ??
	each.review.map(({ harness, model, effort, seat, sessions, tally }) => ({
		level: null,
		harness,
		model,
		effort,
		seat,
		sessions,
		tally,
		unique: null,
	}));

function reviewerRows(pulls: PullRow[], posted: PostedReviews): ReviewerRow[] {
	const rows = new Map<string, ReviewerRow>();
	const latest = tallied(pulls, () => true);
	const row = (cell: ReviewCell) => {
		const model = canonicalModel(cell.model);
		const id = JSON.stringify([cell.level, cell.harness, model, cell.effort, cell.seat]);
		return upsert(rows, id, () => ({
			level: cell.level,
			harness: cell.harness,
			model,
			effort: cell.effort,
			seat: cell.seat,
			reviewed: 0,
			tally: noCounts(),
			firstRounds: noFirst(),
			unique: { pulls: 0, findings: 0 },
			judged: 0,
			escaped: 0,
			spent: noSpend(),
		}));
	};
	for (const each of pulls) {
		const cells = cellsOf(each, posted);
		// A session its record names, or that one's sub-agent, is that cell's, so two seats of one model and effort,
		// or one seat's rounds at two levels, are told apart.
		const named = (session: SessionRow) => {
			const at = cells.findIndex(
				(cell) =>
					(session.session !== null && cell.sessions.includes(session.session)) ||
					(session.parent !== null && cell.sessions.includes(session.parent)),
			);
			return at < 0 ? undefined : at;
		};
		const reviewing = each.sessions
			.filter((session) => session.role === "reviewing")
			.flatMap((session) => shareOf(session).map((spent) => ({ ...spent, seat: named(session) })));
		for (const [i, spent] of share(reviewing, cells)) {
			const to = row(cells[i]!).spent;
			to.pulls++;
			to.split += spent.split;
			add(to, spent);
		}
		if (!latest.has(each)) continue;
		for (const cell of cells.filter((cell) => cell.tally !== null)) {
			const to = row(cell);
			to.reviewed++;
			count(to, [cell.tally!]);
			if (cell.unique !== null) {
				to.unique.pulls++;
				to.unique.findings += cell.unique;
			}
			const escaped = each.escaped[7];
			if (escaped !== null) to.judged++;
			if (escaped) to.escaped++;
		}
	}
	return [...rows.values()].sort((a, b) =>
		order([a.level, a.harness, a.model, a.effort, a.seat], [b.level, b.harness, b.model, b.effort, b.seat]),
	);
}

/**
 * The writer A/B's rollup: each sized PR whose first Implementer line names an arm counts in it, under the cohort,
 * size, arm, writer, effort, and advisor that line names, with every session's spend on it, the advisor's included.
 * Iterates hand an armed PR to the next writer at the arm's usage limit, so a later line off the arm (another arm,
 * cohort, writer, advisor, or known effort) keeps the PR in its arm, lest the arm that hits more limits lose its
 * harder PRs, and counts it in `offArm`.
 */
async function armRows(
	pulls: PullRow[],
	all: Map<number, PullRow>,
	fixCauses: Map<number, number[]>,
	readCulprit: ReadCulprit,
	mergedAt: Map<number, number>,
	unreadFixes: number[],
): Promise<ArmRow[]> {
	const rows = new Map<string, ArmRow>();
	const seen = new Map<ArmRow, Set<string>>();
	const fixShares = new Map<number, number | null>();
	const latest = tallied(pulls, (each) => each.implementers.length > 0);
	for (const each of pulls) {
		const first = each.implementers[0];
		if (!first?.arm || each.size === null || each.unread.length > 0) continue;
		const { harness, model, advisor, arm, cohort, effort } = first;
		const offArm = each.implementers.some(
			(other) =>
				other.arm !== arm ||
				other.cohort !== cohort ||
				other.harness !== harness ||
				other.model !== model ||
				other.advisor !== advisor ||
				(other.effort !== "unknown" && effort !== "unknown" && other.effort !== effort),
		);
		const id = JSON.stringify([cohort, each.size, arm, harness, model, effort, advisor]);
		const row = upsert(rows, id, () => ({
			cohort,
			size: each.size,
			arm,
			harness,
			model,
			effort,
			advisor,
			...noOutcomes(),
			sessions: 0,
			spend: zero(),
			judged: 0,
			escaped: 0,
			offArm: 0,
			mergedSpend: { pulls: 0, cost: 0, complete: true },
		}));
		if (offArm) row.offArm++;
		outcome(row, each, latest);
		sessionsOn(row, seen, each);
		const escaped = each.escaped[7];
		if (escaped !== null) row.judged++;
		if (escaped) row.escaped++;
		if (each.state === "merged" && each.sessions.length) {
			row.mergedSpend.pulls++;
			addPullCost(row.mergedSpend, each, 1);
			// An unread fix merged since could name it, so its share may be missing.
			if (unreadFixes.some((fix) => fix !== each.number && mergedAt.get(fix)! >= mergedAt.get(each.number)!))
				row.mergedSpend.complete = false;
			for (const fix of each.fixedBy) {
				let shares = fixShares.get(fix);
				if (shares === undefined) {
					shares = 0;
					for (const cause of fixCauses.get(fix)!) {
						const culprit = await readCulprit(cause);
						if (culprit === "inaccessible") shares = null;
						else if (shares !== null && culprit !== "missing") shares++;
					}
					fixShares.set(fix, shares);
				}
				if (shares === null) row.mergedSpend.complete = false;
				else addPullCost(row.mergedSpend, all.get(fix)!, shares);
			}
		}
	}
	return [...rows.values()].sort((a, b) =>
		order(
			[a.size, a.cohort, a.arm, a.harness, a.model, a.effort, a.advisor],
			[b.size, b.cohort, b.arm, b.harness, b.model, b.effort, b.advisor],
		),
	);
}

const HARNESS_BY_NAME = new Map<string, string>(
	Object.entries(HARNESSES).flatMap(([id, name]) => [
		[id, id],
		[name.toLowerCase(), id],
	]),
);

/** Add a PR's cost, divided among the culprits when it is a shared fix. Missing sessions leave a lower bound. */
function addPullCost(to: ArmRow["mergedSpend"], pull: PullRow, shares: number) {
	const writing = new Set(
		pull.sessions
			.filter((session) => session.role === "implementing" || session.role === "iterating")
			.map((session) => session.harness),
	);
	const covered = pull.implementers.every((impl) => {
		const harness = HARNESS_BY_NAME.get(impl.harness.toLowerCase());
		return harness === undefined || writing.has(harness);
	});
	to.complete &&= pull.sessions.length > 0 && covered && pull.sessions.every((session) => session.complete);
	for (const session of pull.sessions) for (const spent of shareOf(session)) to.cost += spent.cost / shares;
}

/** Add `each`'s sessions and their spend to an arm's `row`, each session once over the arm's PRs. */
function sessionsOn<Row extends { sessions: number; spend: Tokens }>(
	row: Row,
	seen: Map<Row, Set<string>>,
	each: PullRow,
) {
	const counted = seen.get(row) ?? new Set<string>();
	seen.set(row, counted);
	for (const session of each.sessions) {
		// A session on several PRs of the arm, as a coordinator is, counts once, its shares adding up to its cost.
		if (!counted.has(identity(session))) row.sessions++;
		counted.add(identity(session));
		for (const spent of shareOf(session)) add(row.spend, spent);
	}
}

/** One row per risk tier among `pulls`, lowest first, and PRs with none last. */
function tierRows(pulls: PullRow[]): TierRow[] {
	return [...TIERS, null].flatMap((tier) => {
		const rows = pulls.filter((each) => (each.risk?.tier ?? null) === tier);
		if (rows.length === 0) return [];
		return [
			{
				tier,
				pulls: rows.length,
				merged: rows.filter((each) => each.state === "merged").length,
				raised: rows.filter(
					(each) =>
						!each.posted &&
						each.risk !== null &&
						riskier(each.risk.overridden ?? each.risk.tier, each.risk.classified),
				).length,
				overridden: rows.filter((each) => each.risk?.overridden != null).length,
				changed: rows.filter(
					(each) => each.posted && each.risk !== null && each.risk.tier !== each.risk.classified,
				).length,
				culprits: rows.filter((each) => each.fixedBy.length > 0).length,
				person: rows.reduce((sum, each) => sum + personWait(each.sessions), 0),
			},
		];
	});
}

/** How many changed files GitHub lists for a PR at most, so a list that long may be cut short. */
const PULL_FILES = 3000;

/** The risk file on `repository`'s default branch, or null where it has none; one that cannot be read fails. */
async function defaultRisk(client: GitHub, repository: Repository): Promise<RiskFile | null> {
	const response = await client.request(`${repositoryPath(repository)}/contents/${RISK_FILE}`, { allow: [404] });
	if (response.status === 404) return null;
	const content = object(await response.json()).content;
	if (typeof content !== "string") throw new Error(`the default branch's ${RISK_FILE} is not a file`);
	const file = parseRiskFile(Buffer.from(content, "base64").toString("utf8"));
	if (file.problems.length > 0)
		throw new Error(`the default branch's ${RISK_FILE} cannot be read: ${file.problems.join("; ")}`);
	return file;
}

/** Each of PRs `numbers`' changed files, or null where GitHub may have cut the list short. */
async function changedFiles(
	client: GitHub,
	repository: Repository,
	numbers: number[],
): Promise<Map<number, ChangedFile[] | null>> {
	const read = new Map<number, ChangedFile[] | null>();
	for (let start = 0; start < numbers.length; start += 8)
		await Promise.all(
			numbers.slice(start, start + 8).map(async (number) => {
				const files: ChangedFile[] = [];
				let next: string | undefined = `${repositoryPath(repository)}/pulls/${number}/files?per_page=100`;
				while (next) {
					const page = await client.list(next);
					for (const row of page.rows)
						files.push({
							filename: String(row.filename),
							...(typeof row.previous_filename === "string"
								? { previous_filename: row.previous_filename }
								: {}),
							status: String(row.status),
							additions: Number(row.additions),
							deletions: Number(row.deletions),
						});
					next = link(page.response, "next");
				}
				read.set(number, files.length >= PULL_FILES ? null : files);
			}),
		);
	return read;
}

/**
 * One row per low path of `file`, built in first, over the merged PRs among `pulls` adding nothing to plans whose every
 * path in `files` the low paths cover, as the land gate judges it, and that the row's pattern names one path of.
 */
export function lowRows(pulls: PullRow[], file: RiskFile | null, files: Map<number, ChangedFile[] | null>): LowRow[] {
	const low = lowPaths(file);
	const covered = pulls.flatMap((pull) => {
		const changed = pull.state === "merged" ? files.get(pull.number) : null;
		// One adding to plans never lands on its tier alone, as the land gate judges it.
		const by = changed && !addsPlans(changed) ? lowCovering(low, heldHigh(file), changedPaths(changed)) : null;
		return by === null ? [] : [{ pull, patterns: by.map((each) => each.pattern) }];
	});
	return [...new Set(low.map((each) => each.pattern))].map((pattern) => {
		const rows = covered.filter((each) => each.patterns.includes(pattern)).map((each) => each.pull);
		return {
			pattern,
			merged: rows.length,
			low: rows.filter((each) => each.risk?.tier === "low").length,
			culprits: rows.filter((each) => each.fixedBy.length > 0).length,
			person: rows.reduce((sum, each) => sum + personWait(each.sessions), 0),
		};
	});
}

/**
 * How a record's tier came to differ from its classifier's: a reviewer's raise, the maintainer's override, or both; or,
 * from `posted` runs, which name only the tier after any override, a change by either.
 */
function riskNote(risk: RecordedRisk, posted: boolean): string {
	if (posted)
		return risk.tier === risk.classified ? "" : `; changed from ${risk.classified} by a reviewer or the maintainer`;
	const reviewed = risk.overridden ?? risk.tier;
	return [
		...(reviewed === risk.classified ? [] : [`raised from ${risk.classified} by a reviewer`]),
		...(risk.overridden === null ? [] : [`overridden from ${risk.overridden} by the maintainer`]),
	]
		.map((note) => `; ${note}`)
		.join("");
}

/** How long `sessions` waited on a person's answer, in milliseconds, a shared session's in its share. */
function personWait(sessions: SessionRow[]): number {
	return sessions.reduce((sum, s) => sum + (sessionTiming(s).byKind.person ?? 0) / s.pulls.length, 0);
}

/** Measured per-PR totals, dividing shared sessions over their PRs as ClickHouse does. */
function benchmark(sessions: SessionRow[]) {
	const spend = zero();
	const byKind: Partial<Record<WaitKind, number>> = {};
	let active: number | null = null;
	let wait: number | null = null;
	let cpu: number | null = null;
	let unknown = 0;
	let sessionsWithoutTurns = 0;
	let sessionsWithoutWaits = 0;
	for (const s of sessions) {
		const share = s.pulls.length;
		for (const m of s.models) add(spend, portion(s, m));
		const timing = sessionTiming(s);
		if (timing.active === null) sessionsWithoutTurns++;
		else active = (active ?? 0) + timing.active / share;
		if (timing.waiting === null) sessionsWithoutWaits++;
		else wait = (wait ?? 0) + timing.waiting / share;
		if (timing.cpu !== null) cpu = (cpu ?? 0) + timing.cpu / share;
		unknown += timing.unknown / share;
		for (const kind of WAIT_KINDS) {
			const ms = timing.byKind[kind];
			if (ms !== undefined) byKind[kind] = (byKind[kind] ?? 0) + ms / share;
		}
	}
	// Session pricing can include requests that the model breakdown cannot identify.
	spend.cost = sessions.reduce((sum, s) => sum + s.cost / s.pulls.length, 0);
	spend.complete &&= sessions.every((s) => s.complete);
	return { ...spend, active, wait, unknown, cpu, byKind, sessionsWithoutTurns, sessionsWithoutWaits };
}

function onlineRows(pulls: PullRow[]): OnlineRow[] {
	const merged = pulls.filter((each) => each.state === "merged");
	const rows = new Map<string, OnlineRow>();
	for (const each of merged)
		for (const review of each.online) {
			const row = upsert(rows, review.reviewer, () => ({
				reviewer: review.reviewer,
				merged: merged.length,
				reviewed: 0,
				finalHead: 0,
				findings: 0,
				accepted: 0,
				declined: 0,
				unclassified: 0,
				unanswered: 0,
			}));
			row.reviewed++;
			if (review.finalHead) row.finalHead++;
			row.findings += review.findings;
			row.accepted += review.accepted;
			row.declined += review.declined;
			row.unclassified += review.unclassified;
			row.unanswered += review.unanswered;
		}
	return [...rows.values()].sort((a, b) => a.reviewer.localeCompare(b.reviewer));
}

/** Rollup rows by size, smallest first and unsized last, then by each further field. */
function order(
	[size, ...a]: [Size | null, ...(string | number | null)[]],
	[other, ...b]: [Size | null, ...(string | number | null)[]],
): number {
	const rank = (s: Size | null) => (s === null ? SIZES.length : SIZES.indexOf(s));
	if (rank(size) !== rank(other)) return rank(size) - rank(other);
	for (const [i, x] of a.entries()) {
		const y = b[i] ?? "";
		if (String(x ?? "") !== String(y))
			return typeof x === "number" && typeof y === "number" ? x - y : String(x ?? "").localeCompare(String(y));
	}
	return 0;
}

/** What `reportedDecisions` reads. */
interface DecisionReport {
	client: GitHub;
	repository: Repository;
	pulls: Pull[];
	since: number;
	records: Map<Session, SessionRecord>;
	/** The PRs a narrowed report keeps decisions on, or null for every decision. */
	only: Set<number> | null;
	/** Where the sessions whose decisions cannot be read are listed. */
	unread: Usage["unreadDecisions"];
	/** Where the edits whose entries no session claims are listed. */
	unclaimed: Usage["unclaimedEntries"];
	/** This host's other sessions, which make an edit they were on ambiguous. */
	bystanders: Session[];
	/** Whether a session filled a seat `quest review` or `quest advise` started. */
	seated: (session: Session) => boolean;
	/** Where each session started. */
	started?: StartedOf;
	/** The repositories each session's checkout belongs to, as {@link owners} gives them. */
	known: (session: Session) => string[] | null;
}

/**
 * The decisions this host's sessions of `records` made since the window opened, asked and unasked, each as the sender
 * first sent it where it has, else with its PR's body at the decision and an `unknown` rules version, since the quest
 * a past session ran is not known here.
 */
async function reportedDecisions(report: DecisionReport): Promise<DecisionRecord[]> {
	const { client, repository, pulls, since, records, only, unread, unclaimed, bystanders, started, known } = report;
	const deciding: DecidingSession[] = [];
	for (const [session, record] of records) {
		if (session.host !== null) continue;
		const each = { session, record, start: startOf(session, started), known: known(session) };
		if (session.skippedLines > 0 && session.id !== null) {
			unread.push({
				harness: session.harness,
				session: session.id,
				error: `token-max could not read ${session.skippedLines} of its lines`,
			});
			deciding.push({ ...each, answers: [] });
			continue;
		}
		try {
			deciding.push({ ...each, answers: sessionAnswers(session, key(repository)) ?? [] });
		} catch (error) {
			unread.push({
				harness: session.harness,
				session: session.id,
				error: error instanceof Error ? error.message : String(error),
			});
			deciding.push({ ...each, answers: [] });
		}
	}
	const built = await readDecisions({
		repository: key(repository),
		sessions: deciding,
		bystanders: bystanders
			.filter((s) => s.host === null && !records.has(s))
			.map((session) => ({ session, start: startOf(session, started), known: known(session) })),
		pulls,
		history: (numbers) => bodyHistory(client, repository, numbers),
		seated: report.seated,
	});
	const kept = join(stateDirectory(process.env), "decisions");
	const reported = (number: number | null, at: string) =>
		Date.parse(at) >= since && (only === null || (number !== null && only.has(number)));
	unclaimed.push(...built.unclaimed.filter((edit) => reported(edit.number, edit.at)));
	return built.decisions.flatMap((list) => firstSent(list, kept, false)).filter((d) => reported(d.number, d.at));
}

/** The usage report for the GitHub repository of the checkout at `root`'s `origin`. */
export async function usage(root: string, options: UsageOptions, deps: UsageDependencies): Promise<Usage> {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const up = await upstream(top, requireRemote(top, "origin"), deps);
	if (up.github === null) throw new Error("origin is not on GitHub");
	const { client, repository } = up.github;
	const since = new Date(`${options.since}T00:00:00`).getTime();
	const branch = options.quest === undefined ? undefined : questBranch(options.quest);
	// Caused-by links come from every PR in the window, even when the report narrows to one.
	const all = await updatedPulls(client, repository, since);
	const narrowed = options.pr !== undefined || branch !== undefined;
	const selected = all.filter(
		(each) =>
			(options.pr === undefined || each.number === options.pr) &&
			(branch === undefined || each.branch === branch),
	);
	const only = narrowed ? new Set(selected.map((pull) => pull.number)) : null;
	const { attributed: attribution, unread: unreadFixes } = await fixBodies(client, repository, all);
	const { fixedBy, fixCauses } = mergedFixes(attribution, repository);
	const escaped = await escapes(
		attribution,
		repository,
		since,
		deps.github().now(),
		trustedFixAuthors(client, repository),
		only ?? undefined,
		new Set(unreadFixes),
	);
	// The window's PRs and the culprits its merged fixes name, which the breakage report reads beyond it.
	const posted = await readPostedReviews(
		{ ...repository, id: up.github.repositoryId },
		[
			...all.map((pull) => pull.number),
			...attribution.filter((fix) => fix.state === "merged").flatMap((fix) => causes(fix.body, repository)),
		],
		deps.query,
	);
	const allRows = all.map((pull) => pullRow(pull, fixedBy, escaped.get(pull.number)!, posted.get(pull.number)));
	const rows = only === null ? allRows : allRows.filter((row) => only.has(row.number));
	const byNumber = new Map(allRows.map((row) => [row.number, row]));
	const { readCulprit, unreadCauses } = culpritReader(client, repository, all);
	const ssh = options.ssh ?? [];
	const read = deps.sessions(new Date(since), ssh);
	const current = currentNamer(client);
	const exported = read === null ? null : await currentNames(current, read);
	const { kept, dropped } = fold(exported ?? []);
	let unattributed: Usage["unattributed"] = null;
	let incomplete: Session[] = [];
	let folded: Session[] = dropped;
	let decisions: DecisionRow[] = [];
	let surfacing: SurfacingRow[] = [];
	const unreadDecisions: Usage["unreadDecisions"] = [];
	const unclaimedEntries: Usage["unclaimedEntries"] = [];
	if (exported !== null) {
		const readStart = deps.started?.(exported, ssh);
		const started = readStart ? await currentStarts(current, exported, readStart) : undefined;
		// This clone's advise calls and review cross-checks and tiebreakers pin their sessions' role, and agy agent runs
		// pin their branch, and each brings the untracked sessions token-max cannot read.
		const origin = key(up.github.head);
		const common = git(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
		const advised = keptSessions(top, origin, since, [...savedAdvice(common), ...savedTiebreaks(common)]);
		const agentAgy = savedAgySessions(top, since);
		const pins: Pins = new Map([...postedPins(all, posted, origin), ...advised.pins]);
		const agyAgentSessions: Session[] = [];
		for (const each of agentAgy) {
			if (each.branch !== null) pins.set(`agy\0${each.session}`, { pull: null, branch: each.branch, origin });
			agyAgentSessions.push(
				untrackedSession({
					harness: "agy",
					session: each.session,
					cwd: each.cwd,
					start: each.start,
					untracked: each.untracked,
				}),
			);
		}
		const sessions = [...kept, ...advised.sessions, ...agyAgentSessions];
		// Every PR in the window competes for a session, so narrowing never hands one PR another's sessions.
		const records = sessionRecords({
			repository: key(repository),
			sessions,
			pins,
			evidence: exported,
			pulls: all,
			waits: deps.waits(since),
			calls: deps.calls(since),
			since,
			posted,
			routing: (s) => (s.id === null ? null : (deps.routing?.(s.harness, s.id, s.host) ?? null)),
			started,
		});
		const attributed: Session[] = [];
		const left: Session[] = [];
		for (const session of sessions) {
			const record = records.get(session);
			const on = record?.pulls.flatMap((number) => byNumber.get(number) ?? []) ?? [];
			for (const row of on) {
				const each = { ...record!, host: session.host };
				if (each.session === null) anonymous.set(each, JSON.stringify([session.host, session.files]));
				row.sessions.push(each);
			}
			if (on.some((row) => only === null || only.has(row.number))) attributed.push(session);
			else if (!record?.pulls.length) left.push(session);
		}
		for (const row of allRows) sessionWriters(row);
		const reported = narrowed ? attributed : [...attributed, ...left];
		// A session on no PR yet, such as planning before its PR opens, still asked its decisions in this repository,
		// as the sender sends them.
		const known = owners(exported, started);
		const planned = narrowed
			? []
			: left.filter((session) => session.host === null && (known(session) ?? []).includes(key(repository)));
		const unplaced =
			planned.length === 0
				? new Map<Session, SessionRecord>()
				: sessionRecords({
						repository: key(repository),
						sessions,
						pins,
						evidence: exported,
						pulls: all,
						waits: [],
						calls: [],
						emit: new Set(planned),
						since,
						started,
						posted,
					});
		const made = await reportedDecisions({
			client,
			repository,
			pulls: all,
			since,
			// A session's earlier decisions may concern a PR it no longer works on, so a narrowed report reads every
			// session on a PR, keeping only the decisions on the PRs it reports.
			records: new Map([...records, ...unplaced]),
			only,
			unread: unreadDecisions,
			unclaimed: unclaimedEntries,
			bystanders: sessions,
			seated: (s) => seated(s, pins, process.env),
			started,
			known,
		});
		decisions = decisionRows(
			made,
			new Map(
				all.flatMap((each) =>
					each.state === "merged" && each.closed !== null
						? [[each.number, { merged: each.closed, escaped: escaped.get(each.number)![7] }]]
						: [],
				),
			),
		);
		surfacing = surfacingRows(made);
		if (!narrowed) {
			unattributed = { sessions: left.length, ...zero() };
			for (const session of left) for (const spent of session.models) add(unattributed, spent);
		}
		incomplete = reported.filter((session) => !session.complete);
		// A narrowed report counts only the folded copies of the sessions it reports.
		const ids = new Set(reported.map((session) => `${session.harness}\0${session.id}`));
		folded = dropped.filter((session) => ids.has(`${session.harness}\0${session.id}`));
	}
	const online = await readOnlineReviews(
		client,
		repository,
		rows.map((row) => row.number),
	);
	for (const row of rows) {
		const read = online.get(row.number);
		row.online = read?.online ?? [];
		if (row.sessions.length) row.benchmark = benchmark(row.sessions);
		// `quest ready` and hand edits drop the section before merge, so an earlier body counts too.
		if (read?.bodies.some(handedBack)) row.handedBack = true;
	}
	const risk = await defaultRisk(client, repository);
	const files = await changedFiles(
		client,
		repository,
		rows.filter((row) => row.state === "merged").map((row) => row.number),
	);
	const breakages = await fixBreakages(attribution, repository, readCulprit, only, posted);
	return {
		repository: key(repository),
		since: options.since,
		priced: exported !== null,
		pulls: rows,
		spend: spendRows(rows),
		accuracy: accuracyRows(rows),
		reviewers: reviewerRows(rows, posted),
		arms: await armRows(
			rows,
			byNumber,
			fixCauses,
			readCulprit,
			new Map(
				all.flatMap((each) =>
					each.state === "merged" && each.closed !== null ? [[each.number, each.closed]] : [],
				),
			),
			unreadFixes,
		),
		tiers: tierRows(rows),
		low: lowRows(rows, risk, files),
		unreadPaths: rows.flatMap((row) => (files.get(row.number) === null ? [row.number] : [])),
		online: onlineRows(rows),
		decisions,
		surfacing,
		unreadDecisions,
		unclaimedEntries,
		breakages,
		unreadCauses: [...unreadCauses],
		unreadFixes,
		unattributed,
		folded: { copies: folded.length, hosts: [...new Set(folded.map((session) => session.host))] },
		incomplete: incomplete.map((session) => ({
			host: session.host,
			harness: session.harness,
			session: session.id,
			skippedLines: session.skippedLines,
		})),
	};
}

const compact = (n: number) =>
	n >= 1e9
		? `${(n / 1e9).toFixed(1)}B`
		: n >= 1e6
			? `${(n / 1e6).toFixed(1)}M`
			: n >= 1e3
				? `${(n / 1e3).toFixed(1)}k`
				: String(n);
const tokens = (t: Tokens) =>
	`in ${compact(t.input)}, cache ${compact(t.cacheWrite)} written ${compact(t.cacheRead)} read, out ${compact(t.output)}, ~$${t.cost.toFixed(2)}${t.complete ? "" : " or more"}`;
const mean = (sum: number, count: number) => (count ? (sum / count).toFixed(1) : "-");
const firsts = (f: FirstRounds) => `first rounds ${f.pulls}: ${severityText(f.findings)}`;
const per = (s: Spend, what: string) =>
	s.pulls
		? `~$${(s.cost / s.pulls).toFixed(2)}${s.complete ? "" : " or more"} per ${what} over ${s.pulls}${s.split ? `, ~$${s.split.toFixed(2)} of it split with other seats` : ""}`
		: `no ${what} priced`;
const percent = (part: number, whole: number) => (whole ? `${Math.round((100 * part) / whole)}%` : "-");
const armCost = ({ merged, mergedSpend: { pulls, cost, complete } }: ArmRow) =>
	pulls
		? `~$${(cost / pulls).toFixed(2)}${complete ? "" : " or more"} per merged PR incl. fixes over ${pulls}/${merged} with spend`
		: "no merged PR spend";
const answers = (r: Omit<OnlineReview, "reviewer" | "finalHead">) =>
	`${r.findings} finding${r.findings === 1 ? "" : "s"}: ${r.accepted} accepted, ${r.declined} declined, ${r.unclassified} unclassified, ${r.unanswered} unanswered`;

const seat = ({ model, effort }: Seat) => `${model} ${effort}`;
/** A reviewer's seat as its line names it, the pick unnamed. */
const seatText = (role: SeatRole) => (role === "pick" ? "" : `, ${role}`);

/** A breakage as `quest usage` reports it, with the named reviewer and severity or null. */
export type Breakage = BreakageRecord & { reviewer: string | null; severity: Severity | null };

function breakageText(b: Breakage): string {
	const c = b.culprit!;
	// The severity sits beside the tier, so a reader compares the blast radius predicted at review with the one that resulted.
	const made = [
		`tier ${c.tier ?? "unrecorded"}`,
		`severity ${b.severity ?? "unrecorded"}`,
		c.size ?? "unsized",
		c.writers.length ? `written by ${c.writers.map(seat).join(", ")}` : "no writer recorded",
		c.reviewers.length ? `reviewed by ${c.reviewers.map(seat).join(", ")}` : "no local review",
	].join(", ");
	const ms = c.merged === null ? null : Date.parse(b.at) - Date.parse(c.merged);
	const after =
		ms === null
			? "never merged"
			: ms < 0
				? "opened before it merged"
				: `${ms >= 172_800_000 ? `${(ms / 86_400_000).toFixed(1)}d` : duration(ms)} after merge`;
	return `${made}; fixed by #${b.fix}${b.incident ? `, closing incident ${b.incident}` : ""}, ${b.found ? `found by ${b.found}${b.reviewer ? ` ${b.reviewer}` : ""}` : "finder unrecorded"}, ${after}`;
}

/** Seconds under a minute, hours past two, else minutes. */
const duration = (ms: number) =>
	ms < 60_000
		? `${Math.round(ms / 1000)}s`
		: ms >= 7_200_000
			? `${(ms / 3_600_000).toFixed(1)}h`
			: `${Math.round(ms / 60_000)}m`;

/** Rows of cells, each column padded to its widest cell. */
function table(rows: string[][]): string[] {
	const widths = rows.reduce<number[]>((w, row) => row.map((cell, i) => Math.max(w[i] ?? 0, cell.length)), []);
	return rows.map((row) =>
		row
			.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!)))
			.join("  ")
			.trimEnd(),
	);
}

/** A writer's effort, and the model advising it, if any. */
const advised = (row: { effort: string; advisor: string | null }) =>
	row.advisor === null ? row.effort : `${row.effort}, advisor ${row.advisor}`;

/** Why an edit's `Agent:` entries went unclaimed, as the report says it. */
const UNCLAIMED: Record<UnclaimedEdit["reason"], string> = {
	sessions: "several sessions here were on its branch",
	reworded: "it removed an entry as it added one, so may reword it",
	truncated: "its PR has more edits than are read and the entry predates them",
};

/** The report as plain lines: each PR, then the rollups. */
export function usageLines(report: Usage): string[] {
	const lines = [
		`${report.repository}, PRs updated and sessions active since ${report.since}; costs (~$) estimate API list prices`,
	];
	/** A titled section after a blank line, left out when `body` is empty. */
	const section = (title: string, body: string[], after: string[] = []) => {
		if (body.length) lines.push("", title, ...body, ...after);
	};
	for (const row of report.pulls) {
		const state = `${row.state}${row.draft ? (row.handedBack ? " draft, handed back" : " draft") : ""}`;
		lines.push(
			"",
			`#${row.number} ${row.size ?? "-"} ${row.risk?.tier ?? "-"} ${state}: ${row.title} (${row.branch})`,
		);
		if (row.risk) lines.push(`  risk: ${row.risk.tier}, ${row.risk.reason}${riskNote(row.risk, row.posted)}`);
		for (const i of row.implementers) {
			const notes = [
				i.size,
				i.arm && `arm ${i.arm}`,
				i.cohort && `cohort ${i.cohort}`,
				i.advisor && `advisor ${i.advisor}`,
			]
				.filter(Boolean)
				.join(", ");
			lines.push(`  implementer: ${i.harness}, ${i.model}, ${i.effort} effort${notes ? ` (${notes})` : ""}`);
		}
		for (const item of row.unread) lines.push(`  unread: ${item}`);
		if (row.unreadReview) lines.push(`  unread review: ${row.unreadReview}`);
		for (const r of row.review)
			lines.push(
				`  review: ${r.harness}, ${r.model}, ${r.effort} effort${seatText(r.seat)}; ${r.round === null ? "not in the latest run" : `round ${r.round}, score ${r.score ?? "-"}/10`}; ${r.tally === null ? "no tally" : `rounds ${r.tally.rounds}, ${findingsText(r.tally)}`}`,
			);
		for (const o of row.online)
			lines.push(`  online review: ${o.reviewer}, ${o.finalHead ? "" : "not "}at the final head; ${answers(o)}`);
		if (row.landFixes.length) lines.push(`  land fixes: ${row.landFixes.join("; ")}`);
		if (row.fixedBy.length) lines.push(`  fixed later by: ${row.fixedBy.map((n) => `#${n}`).join(", ")}`);
		const judged = ESCAPE_WINDOWS.filter((days) => row.escaped[days] !== null);
		if (judged.length)
			lines.push(
				`  escaped: ${judged.map((days) => `${row.escaped[days] ? "yes" : "no"} within ${days} days`).join(", ")}`,
			);
		const sessions = row.sessions.flatMap((s) =>
			s.models.map((m) => [
				"   ",
				s.role,
				s.host ?? "local",
				s.harness,
				m.model ?? "-",
				m.effort ?? "-",
				`${tokens(m)}${s.pulls.length > 1 ? `, 1/${s.pulls.length} here` : ""}`,
			]),
		);
		if (sessions.length) lines.push("  sessions:", ...table(sessions));
		if (row.benchmark) {
			const b = row.benchmark;
			const measured = (ms: number | null) => (ms === null ? "unknown" : duration(ms));
			lines.push(
				`  total: ${tokens(b)}, observed CPU ${measured(b.cpu)}`,
				`  time: active ${measured(b.active)}, timed waits ${measured(b.wait)}, unknown remainder ${duration(b.unknown)}`,
			);
			if (b.sessionsWithoutTurns || b.sessionsWithoutWaits)
				lines.push(
					`  timing coverage: ${b.sessionsWithoutTurns} sessions without measured turns, ${b.sessionsWithoutWaits} without wait data`,
				);
			const kinds = WAIT_KINDS.flatMap((kind) =>
				b.byKind[kind] === undefined ? [] : [`${kind} ${duration(b.byKind[kind]!)}`],
			);
			if (kinds.length) lines.push(`  waits by kind (may overlap): ${kinds.join(", ")}`);
		}
	}
	section(
		"Spend by size, role, and model:",
		table(
			report.spend.map((s) => [
				" ",
				s.size ?? "-",
				s.role,
				s.harness,
				s.model ?? "-",
				s.effort ?? "-",
				`${s.sessions}x`,
				tokens(s),
			]),
		),
	);
	section(
		"Accuracy by size and implementer:",
		table(
			report.accuracy.map((a) => [
				" ",
				a.size ?? "-",
				a.harness,
				a.model,
				advised(a),
				`${a.pulls} PRs, ${a.merged} merged, ${a.handedBack} handed back, ${a.reviewed} reviewed: score ${mean(a.score, a.scored)}, rounds ${mean(a.tally.rounds, a.reviewed)}, ${findingsText({ ...a.tally, first: null })}, ${firsts(a.firstRounds)}; ${a.landFixes} land fixes, ${a.fixes} later fixes; ${per(a.spent, "merged PR")}`,
			]),
		),
	);
	section(
		"Local reviewers by review level, model, and effort:",
		table(
			report.reviewers.map((r) => [
				" ",
				r.level ?? "-",
				r.harness,
				r.model,
				`${r.effort}${seatText(r.seat)}`,
				`${r.reviewed} reviewed: rounds ${mean(r.tally.rounds, r.reviewed)}, ${findingsText({ ...r.tally, first: null })}, ${firsts(r.firstRounds)}; fixed ${mean(r.tally.fixed, r.reviewed)} per PR; ${r.unique.pulls ? `unique ${r.unique.findings} over ${r.unique.pulls} shared PRs; ` : ""}${per(r.spent, "PR reviewed")}`,
			]),
		).flatMap((line, index) => {
			const r = report.reviewers[index]!;
			return [line, `     7-day escapes ${r.escaped}/${r.judged} (${percent(r.escaped, r.judged)})`];
		}),
	);
	section(
		"Writer A/B by size, cohort, and arm:",
		table(
			report.arms.map((a) => [
				" ",
				a.size,
				a.cohort ?? "-",
				a.arm,
				a.harness,
				a.model,
				advised(a),
				`${a.pulls} PRs, ${a.merged} merged, ${a.handedBack} handed back, ${a.reviewed} reviewed: rounds ${mean(a.tally.rounds, a.reviewed)}, ${findingsText({ ...a.tally, first: null })}, ${firsts(a.firstRounds)}; ${a.fixes} later fixes; ${a.sessions} sessions, ${tokens(a.spend)}`,
			]),
		).flatMap((line, index) => {
			const a = report.arms[index]!;
			return [
				line,
				`     7-day escapes ${a.escaped}/${a.judged} (${percent(a.escaped, a.judged)}), ${armCost(a)}; ${a.offArm} continued off the arm`,
			];
		}),
	);
	section(
		"By risk tier:",
		table(
			report.tiers.map((t) => [
				" ",
				t.tier ?? "-",
				`${t.pulls} PRs, ${t.merged} merged, ${t.raised} raised by a reviewer, ${t.overridden} overridden, ${t.changed ? `${t.changed} changed by a reviewer or the maintainer, ` : ""}${t.culprits} later fixed; waited on a person ${duration(t.person)}`,
			]),
		),
	);
	section(
		"By low path, over merged PRs it covers:",
		table(
			report.low.map((l) => [
				" ",
				l.pattern,
				`${l.merged} merged, ${l.low} low, ${l.culprits} later fixed; waited on a person ${duration(l.person)}`,
			]),
		),
		report.unreadPaths.length
			? [`  paths cut short, counted under none: ${report.unreadPaths.map((n) => `#${n}`).join(", ")}`]
			: [],
	);
	section(
		"Online reviewers over merged PRs:",
		table(
			report.online.map((o) => [
				" ",
				o.reviewer,
				`reviewed ${o.reviewed}/${o.merged} (${percent(o.reviewed, o.merged)}), final head ${o.finalHead} (${percent(o.finalHead, o.merged)}), ${mean(o.findings, o.reviewed)} findings per PR reviewed, ${percent(o.accepted, o.findings)} accepted; ${answers(o)}`,
			]),
		),
	);
	section(
		"Decisions, by rules, category, and asker, asked or made unasked as an Agent: entry under ## Decisions; agreement is the 95% Wilson interval of picks matching the recommendation, and escaped the share of the PRs they concern by a merge a week or more ago with a known result that a fix opened within 7 days names under ## Caused by:",
		table(
			report.decisions.map((d) => [
				" ",
				d.rulesVersion,
				d.category,
				d.role,
				d.harness,
				d.model,
				d.effort,
				d.arm === null ? "-" : `arm ${d.arm}${d.cohort === null ? "" : ` ${d.cohort}`}`,
				`${d.asked} asked, ${d.unasked} unasked on ${d.pulls} PRs; agreed ${d.agreed}/${d.answered}${
					d.agreement === null
						? ""
						: ` (${Math.round(100 * d.agreement.low)}-${Math.round(100 * d.agreement.high)}%)`
				}, ${d.otherOption} other option, ${d.override} overridden; median answer ${
					d.medianAnswerMs === null ? "-" : duration(d.medianAnswerMs)
				}; escaped ${d.escaped}/${d.judged}${
					d.escape === null ? "" : ` (${Math.round(100 * d.escape.low)}-${Math.round(100 * d.escape.high)}%)`
				}`,
			]),
		),
	);
	section(
		"Decisions surfaced, by rules and asker across categories; surfaced is the 95% Wilson interval of the share asked rather than made unasked:",
		table(
			report.surfacing.map((d) => [
				" ",
				d.rulesVersion,
				d.role,
				d.harness,
				d.model,
				d.effort,
				d.arm === null ? "-" : `arm ${d.arm}${d.cohort === null ? "" : ` ${d.cohort}`}`,
				`surfaced ${d.asked}/${d.asked + d.unasked} (${Math.round(100 * d.surfaced.low)}-${Math.round(100 * d.surfaced.high)}%)`,
			]),
		),
	);
	section(
		`Decisions unread: ${report.unreadDecisions.length} sessions' transcripts quest cannot read for asked decisions, which are left out above:`,
		report.unreadDecisions.map((u) => `  ${u.harness} ${u.session ?? "-"}: ${u.error}`),
	);
	section(
		`Decisions unclaimed: ${report.unclaimedEntries.length} PR body edits added Agent: entries no session here could claim, left out above:`,
		report.unclaimedEntries.map((u) => `  #${u.number} ${u.at}: ${u.entries} entries, ${UNCLAIMED[u.reason]}`),
	);
	section(
		"Breakages, by the merged fix naming its culprit under ## Caused by:",
		table(report.breakages.map((b) => [" ", `#${b.culprit!.number}`, breakageText(b)])),
	);
	if (report.unreadCauses.length)
		lines.push("", `Culprit PRs unread: ${report.unreadCauses.map((n) => `#${n}`).join(", ")}.`);
	if (report.unreadFixes.length)
		lines.push(
			"",
			`Merge-time attribution unavailable for ${report.unreadFixes.map((n) => `#${n}`).join(", ")}. Their claims are omitted above, escapes they could decide are unknown, and arm costs incl. fixes merged before them are lower bounds.`,
		);
	const u = report.unattributed;
	if (u) lines.push("", `Unattributed: ${u.sessions} sessions on no PR here, any repository or agent: ${tokens(u)}`);
	const host = (name: string | null) => name ?? "local";
	const { folded, incomplete } = report;
	if (folded.copies)
		lines.push(
			"",
			`Folded ${folded.copies} ${folded.copies === 1 ? "copy" : "copies"} of sessions found on several hosts, keeping each one's costliest; left out from ${folded.hosts.map(host).join(", ")}`,
		);
	section(
		"Lower bounds: these sessions had a request token-max could not price, or a line it could not read or that was unfinished:",
		table(
			incomplete.map((s) => [
				" ",
				host(s.host),
				s.harness,
				s.session ?? "-",
				`${s.skippedLines} unreadable lines`,
			]),
		),
	);
	return lines;
}

/** The dependencies `quest usage` runs with. */
export function usageDependencies(github: ClaimDependencies): UsageDependencies {
	// Each requested host's starts and routing, read in one SSH call when the report loads its starts.
	let remote = new Map<string, RemoteState>();
	return {
		...github,
		query: { env: process.env, fetch },
		sessions: runTokenMax,
		waits: (since) => readWaits(since),
		calls: (since) => readCalls(since),
		routing: (harness, session, host = null) =>
			host === null
				? readRouting(process.env, harness, session)
				: (remote.get(host)?.routing(harness, session) ?? null),
		started: (sessions, ssh) => {
			remote = remoteStates(sessions, ssh);
			return (harness, session, host = null) =>
				host === null
					? readStarted(process.env, harness, session)
					: (remote.get(host)?.started(harness, session) ?? null);
		},
	};
}

function remoteStates(sessions: Session[], ssh: string[]): Map<string, RemoteState> {
	const requested = new Set(ssh);
	const byHost = new Map<string, { harness: string; id: string }[]>();
	for (const { host, harness, id } of sessions) {
		if (host === null) continue;
		if (!requested.has(host)) throw new Error(`token-max returned an unrequested SSH host ${JSON.stringify(host)}`);
		if (id === null) continue;
		const group = byHost.get(host);
		if (group === undefined) byHost.set(host, [{ harness, id }]);
		else group.push({ harness, id });
	}
	return new Map([...byHost].map(([host, group]) => [host, readRemoteState(host, group)]));
}
