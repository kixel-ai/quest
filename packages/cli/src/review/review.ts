// `quest review`: a model no weaker than the PR's writers reviews the committed branch, read-only,
// picked by the PR's size from the lists in `models.ts`, in its own session.
//
// The first round reviews the full range and reports findings in one turn,
// or Claude Code's /code-review followed by a report in that session.
// Later rounds start a fresh session with the new head, the rules, the open
// findings, and the author's responses, checking only
// what changed since the last round and those findings, so each round starts from
// a clean context instead of re-sending prior-round transcripts, and a finding
// the author refuted with evidence does not recur.
//
// The first seat settles every open finding. The second reviews, then judges the
// first's findings in the same session, and later rounds skip it once Codex
// leaves none open.

import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { CLAUDE_ASK, drawExperiment, type FindingOutcome, type Routing, SIZES, type Size } from "@kixel-ai/quest-core";
import { securityFinding } from "@kixel-ai/quest-github/review-trust";
import { REVIEW } from "../quest/context";
import { git } from "../sys/git";
import { canonicalModel, sameModel } from "../telemetry/models-record";
import { arbitrate, closeRuled } from "./arbitrate";
import { fetchBase, fetchPull, parseBase, sessionBranch, trackedBase, worktreeEnvironment } from "./base";
import {
	passedReason,
	ReviewDeclinedError,
	type ReviewerUnavailableError,
	ReviewInputError,
	ReviewLimitError,
	ReviewOutageError,
	type Skip,
	skipFor,
} from "./errors";
import { ESCAPES } from "./export";
import type { HarnessName } from "./harness";
import { DIFF_FLAGS, emptyTree, present, rawDiff, requireAttrSource } from "./history";
import { baseRules, questOf } from "./instructions";
import { authored, seating } from "./lineup";
import { fill, higher, type Model, outrankable, REVIEWS, type ReviewModel } from "./models";
import {
	answeredBy,
	type Copy,
	closedOutcomes,
	copyOf,
	disputedFinding,
	dropped,
	findingRef,
	mergeOutcomes,
	pastFindings,
	remembered,
	same,
	sameFinding,
	settledOutcomes,
	storedOn,
	tallied,
	turnOf,
} from "./outcomes";
import { workspace } from "./process";
import { type Attempt, advance, type Checkpoint, recover, settle, snapshot, thirdFailure, unlock } from "./progress";
import { BODY_LIMIT, contributorPrompt } from "./prompt";
import type { Opening } from "./round";
import {
	continues,
	matchesSeat,
	type Open,
	runSeats,
	type Seat,
	type Seated,
	SeatFailure,
	seatsFor,
	sessionIn,
} from "./seats";
import { floorPlanned, recordedSize, reviewSize, type Sized } from "./size";
import {
	CHECKPOINT,
	continued,
	holds,
	landedFor,
	reconcile,
	reviewState,
	type Session,
	type State,
	samePull,
	track,
} from "./state";
import { type AdviceTrigger, openIndexed, revises, type Tiebreak, type Unruled } from "./tiebreak";
import {
	type Change,
	EXTRA_SEATS,
	flat,
	type IdentifiedPull,
	openCount,
	openFindings,
	type Past,
	type PostedOn,
	type ReviewDependencies,
	type Reviewed,
	type ReviewOptions,
	type Round,
	type Spent,
	sameSeat,
	type Tally,
	type Unneeded,
	unread,
} from "./types";
import { digest } from "./values";
import { flaggedUnion } from "./verdict";

/** Populate only a detached, private checkout, without applying attributes from the reviewed tree. */
async function detachedReview(
	root: string,
	head: string,
	env: NodeJS.ProcessEnv,
	run: (dir: string, env: NodeJS.ProcessEnv) => Promise<Reviewed>,
) {
	const isolated = worktreeEnvironment(root, env);
	const local = (cwd: string, ...args: string[]) => git(cwd, args, undefined, isolated);
	const dir = workspace({}, env);
	try {
		local(root, "worktree", "add", "--detach", "--no-checkout", dir, head);
		local(dir, `--attr-source=${emptyTree(root)}`, "reset", "--hard", head);
		return await run(dir, isolated);
	} finally {
		try {
			local(root, "worktree", "remove", "--force", dir);
		} catch {
			rmSync(dir, { recursive: true, force: true });
			local(root, "worktree", "prune");
		}
	}
}

/**
 * Review the checkout's committed branch: a round of its level's first seat, then of the second unless Codex settled
 * every finding ({@link runSeats}), or only `--harness`'s, each resuming its session on the branch unless `fresh`. The
 * first failure stops the run, saving no round. An unavailable or declining reviewer gives way to the next eligible
 * model.
 *
 * The level is the head's size, and never lower than the branch's earlier runs reviewed at.
 */
export async function review(options: ReviewOptions, deps: ReviewDependencies): Promise<Reviewed> {
	const root = git(options.root, ["rev-parse", "--show-toplevel"]);
	// Explicit `--accept` is strictly maintainer-attested; advisor acceptance runs inside `quest review` directly.
	const afk = deps.env.QUEST_AFK_UNLOCK === "1";
	if (options.accept !== undefined && deps.env.QUEST_USER_ASKED !== "1")
		throw new ReviewInputError(
			`--accept needs the user's explicit pick to accept these findings; ${afk ? "QUEST_AFK_UNLOCK=1 never attests it, so leave it for the user" : "if they asked for it in their own words, prefix the command with QUEST_USER_ASKED=1"}`,
		);

	if (!options.selected && git(root, ["status", "--porcelain"]) !== "") {
		throw new ReviewInputError(
			"the checkout has uncommitted changes; commit them, since only the committed branch is reviewed",
		);
	}

	// A moved acceptance checks the Git version below, once the reviewed head is known.
	if (options.accept === undefined) requireAttrSource();

	// The reviewer's sandbox has no network, so the base is fetched first, and the size is read from it.
	// A fetched base's commit is the one the fetch returned; a caller's own fetch left only the tracking ref.
	const target = options.selected;
	const base = target
		? await fetchPull(root, target)
		: options.fetched
			? { ref: options.base, sha: trackedBase(root, options.base) }
			: await fetchBase(root, options.base);
	const run = (worktreeRoot: string, env = deps.env) => reviewHead(options, { ...deps, env }, root, worktreeRoot, base);
	return target && options.accept === undefined ? detachedReview(root, target.head, deps.env, run) : run(root);
}

async function reviewHead(
	options: ReviewOptions,
	deps: ReviewDependencies,
	checkoutRoot: string,
	root: string,
	{ ref: baseRef, sha: baseSha }: { ref: string; sha: string },
): Promise<Reviewed> {
	const asked = deps.env.QUEST_USER_ASKED === "1";
	const afk = deps.env.QUEST_AFK_UNLOCK === "1";
	const { branch: baseBranch } = parseBase(root, baseRef);
	const branch = options.selected?.branch ?? sessionBranch(root, options.branch, baseBranch);
	const checked: IdentifiedPull | undefined =
		(await (deps.posting ?? deps.identify)?.(root, baseRef, branch, baseSha)) ?? undefined;
	const pull: PostedOn | undefined =
		checked === undefined ? undefined : { repository: checked.repository, number: checked.number };
	// Read once, before any reviewer spends a round.
	const author = await deps.author?.(root, baseRef, branch);
	const writerPR = pull !== undefined && author?.writer === true;
	const contributor = author && !author.writer ? { login: author.login, body: author.body } : null;
	// A body no reviewer could read whole would fail every security pass, so it is refused before any round is spent,
	// and before an acceptance, whose rounds read an earlier body, could publish a status for it.
	if (contributor !== null && contributor.body.length > BODY_LIMIT)
		throw new ReviewInputError(
			`${contributor.login}'s PR body is ${contributor.body.length} characters, over the security pass's limit of ${BODY_LIMIT}, so no reviewer ran; shorten it to at most ${BODY_LIMIT} (the author, or a maintainer taking the PR over) and review again`,
		);
	// The PR's own record names its size, so the author passes no flag for it.
	const record = options.size === undefined ? await deps.models?.(root, baseRef, branch) : undefined;
	const resolved = reviewSize(root, baseSha, branch, options.size, recordedSize(record, options.size));
	// --exclude-model replaces the writers, and an acceptance seats no reviewer, so they are read only without either.
	// Writers only avoid a model that some writer outranks, so a run whose candidates (the size's lists and a named
	// --model) hold none skips the transcript and Kixel Quest reads.
	const candidates = [...Object.values(REVIEWS).flatMap((ladder) => ladder.models.map((e) => e.model)), options.model];
	const writers =
		(options.exclude ?? []).length > 0 ||
		options.accept !== undefined ||
		!candidates.some((model) => model !== undefined && outrankable(canonicalModel(model)))
			? []
			: ((await deps.writers?.(checked)) ?? []);
	const avoided = authored(options, writers);
	// A named reviewer runs alone, as for a repository whose instructions name its own.
	const auto = options.harness === undefined;
	// Drawn from the PR, so every host reviews it the same way; a branch with no PR yet draws none.
	const drawKey = pull && `${pull.repository}#${pull.number}`;

	const common = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	const {
		path: statePath,
		saved,
		store: saveState,
	} = reviewState(common, branch, pull, {
		own: options.own,
		fresh: options.fresh,
		isolated: options.selected !== undefined || branch === baseBranch,
	});
	const dir = dirname(statePath);
	mkdirSync(dir, { recursive: true });
	const head = options.selected?.head ?? git(root, ["rev-parse", "HEAD"]);
	// The saved state this run continues: the branch's until a run names its PR, then that PR's, or a PR's that replaced
	// it, whose head descends from the last one reviewed while the base does not yet hold that, as it does once the PR
	// landed. A later PR that reuses the branch's name starts over, keeping only the outcomes left to post, and so does
	// any PR after one that merged, whose squashed commits the base never holds.
	const earned = saved?.floor;
	const follows = earned !== undefined && continued(root, earned, head, baseSha);
	const landed = await landedFor(earned, pull, follows, deps.merged);
	// The branch's state from before its PR opened, which this PR's head does not continue, as after a rebase or for
	// unrelated work under a reused name: only the author can say which, with --responses or --new.
	const unclaimed = earned !== undefined && earned.pull === undefined && pull !== undefined && !follows;
	const prior =
		earned !== undefined &&
		(holds(root, earned, head, baseSha, pull, landed) ||
			(earned.pull === undefined && pull !== undefined && options.responses !== undefined))
			? saved
			: undefined;
	// A locked checkpoint holds every run on the branch, `--new` included, until the user's pick (`QUEST_USER_ASKED=1`)
	// or, once for a non-`drop` lock, an AFK unlock answers it. A PR's own build judges itself unattended and records
	// nothing, so no checkpoint holds it.
	// A branch rebased before its PR opened continues no saved review, yet its lock still holds.
	const gated = prior ?? (unclaimed ? saved : undefined);
	const posted = checked && !options.own ? await deps.progress?.(checked) : undefined;
	const { gate: earlier, floor: remoteFloor } = recover(gated?.checkpoint ?? CHECKPOINT, posted ?? []);
	const held = options.own || !earlier.lockedTurns.length ? null : earlier.round;
	const afkSpent = earlier.afkTurns.length > 0;
	const lockedDrop = earlier.lockedTurns.some((id) => earlier.hardTurns?.includes(id));
	if (held !== null && !asked && (!afk || afkSpent || lockedDrop))
		throw new ReviewInputError(
			lockedDrop
				? `the branch is locked at its Round ${held} design checkpoint (advisor recommended drop or disputed a Security pass finding), so no reviewer ran; only the user's pick unlocks it with QUEST_USER_ASKED=1`
				: `the branch is locked at its Round ${held} design checkpoint (next decide), so no reviewer ran; ask the user to pick fixing the findings as recommended, accepting them, dropping the PR, or /quest-advice, then prefix the command with QUEST_USER_ASKED=1 if they picked another round, --new, or --accept${afkSpent ? "; QUEST_AFK_UNLOCK=1 already unlocked it once, so only the user's pick unlocks it now" : "; an unattended /quest-afk session may instead prefix another round or --new with QUEST_AFK_UNLOCK=1, once until the user's next unlock"}`,
		);
	// Only once the lock is answered, so a locked branch's first refusal names the user's pick.
	if (unclaimed && options.responses === undefined && !options.fresh)
		throw new ReviewInputError(
			"the branch's review from before its PR opened is not one this head continues; pass --responses to continue it, or --new to start over",
		);
	// Unlocking grants two more rounds; an attestation on an unlocked branch moves nothing, so leaving it set never
	// slides the next checkpoint.
	const checkpoint = earlier.lockedTurns.length > 0 ? unlock(earlier, !asked && !options.own) : earlier;
	const floor = higher(prior?.floor.level ?? SIZES[0], remoteFloor);
	const floorPull = pull ?? prior?.floor.pull;
	const sessions = options.fresh || prior === undefined ? [] : prior.sessions;
	// The last run numbered each session's findings after those of the sessions before it.
	const opens: Open[] = sessions
		.flatMap((session) => session.rounds.at(-1)!.findings.map((finding, index) => ({ finding, session, index })))
		.map((each, i) => ({ ...each, number: i + 1 }));
	// A login or a missing CLI rules out its harness's every model; a usage limit only the model that hit it.
	const down = new Map<HarnessName, ReviewerUnavailableError>();
	// Models passed over this run, which no later seat falls to.
	// Keyed by canonical ID, so a saved session's other spelling of a model is the same model.
	const passedOver = new Map<string, ReviewerUnavailableError>();
	const plan = (seated: ReviewModel[]) => seatsFor({ seated, auto, sessions, opens, responses: options.responses });
	// A PR's level never lowers, whatever a later head's size.
	const levelAt = (size: Size) => higher(size, floor);

	let mergeBase: string;
	try {
		mergeBase = git(root, ["merge-base", baseSha, head]);
	} catch {
		throw new ReviewInputError(`HEAD shares no history with ${baseRef}`);
	}
	const change: Change = { base: baseRef, mergeBase, head, empty: emptyTree(root) };
	// An exact repeat already holds the planned floor. A moved head must meet today's full sizing rules.
	// Keep the actual reviewed head even after posting, so retrying a failed attestation checks the same rounds.
	const reviewedHead = options.accept === undefined ? head : (prior?.floor.head ?? head);
	const moved = reviewedHead !== head;
	const resize = options.accept === undefined || moved;
	if (moved) requireAttrSource();
	const sized = resize ? floorPlanned(root, resolved, change) : resolved;

	// Accepting runs no reviewer, so it picks none. Otherwise the flags, avoided models, and missing `--responses`
	// are checked before any reviewer starts.
	if (options.accept === undefined)
		plan(fill(seating(levelAt(sized.size), options, avoided).ladder, (entry) => !avoided(entry)));

	const { files, rules, protectedPaths } = baseRules(root, baseSha, mergeBase, head);
	// Digests of content only, so a base that moved without changing them restates nothing.
	const given = {
		instructions: digest(JSON.stringify(files)),
		body: contributor === null ? null : digest(contributor.body),
		// With the diffs' form, so a session that read the change some other way, which config or attributes could
		// shape, reviews it whole again instead of resuming.
		rules: digest(
			JSON.stringify([
				REVIEW,
				rules?.text ?? null,
				DIFF_FLAGS,
				ESCAPES,
				// The body is shown afresh each round, so editing it restarts no session.
				contributor === null ? null : contributorPrompt({ login: contributor.login, body: "" }),
			]),
		),
	};
	const queued = (session: Spent) => deps.queue({ ...session, branch, cwd: checkoutRoot });

	// The branch's judgments and rulings, which `--new` keeps too, as it does what the branch settled.
	const tiebreaks = prior?.tiebreaks ?? [];
	// Every decision the branch flagged, which `--new` keeps too, since only the maintainer's pick settles one.
	let flagged = prior?.decisions ?? [];
	const decisionStatuses = prior?.decisionStatuses ?? [];
	// Another review of the same diff does not settle a hand-back or a writer PR's revising verdict by itself.
	// On contributor PRs (`each.body !== undefined`), `revise` stays advisory since the writer cannot push there.
	const holdsDiff = (each: Tiebreak, at = head, from = mergeBase) =>
		(each.decide || (revises(each.verdict) && each.body === undefined)) &&
		each.head === at &&
		each.mergeBase === from &&
		each.accepted === undefined &&
		!each.retired;
	const shared = {
		root,
		branch,
		alone: !auto,
		base: { ref: baseRef, sha: baseSha },
		sized,
		change,
		files,
		rules,
		given,
		past: prior?.history ?? [],
		decided: prior?.decisions ?? [],
		quest: questOf(root, baseSha, branch),
		split: tiebreaks.filter((each) => each.verdict === "split" && !each.decide).at(-1),
		// Read once, outside every reviewer's sandbox.
		writers: author?.comments ?? [],
		contributor,
		// An author nobody could look up, as with no PR, is not taken for one who can push.
		trusted: author?.writer === true,
		dir,
		diffs: statePath.replace(/\.json$/, ""),
		env: deps.env,
		queued,
	};
	const base = { ref: baseRef, sha: baseSha };
	// Sessions `--new` drops take their open findings out of the tallies, since none can settle them.
	const reset = options.fresh ? dropped(prior) : undefined;
	const tallies = reset?.tallies ?? prior?.tallies ?? [];
	// `--new` drops the sessions, never what the branch already settled.
	const past = prior?.history ?? [];
	// What a failed post left, which `--new` keeps too.
	const carried = saved?.pending ?? [];
	// Capture the predecessor before this round updates its tallies and tiebreaks in place.
	const continuedFrom =
		prior?.floor.pull && pull && !samePull(prior.floor.pull, pull)
			? digest(JSON.stringify(prior))
			: prior?.continuedFrom;
	let replay: Reviewed["moved"];
	const state = (
		kept: Session[],
		tallies: Tally[],
		history: Past[],
		pending: FindingOutcome[] = [],
		gate: Checkpoint = checkpoint,
	): State => ({
		branch,
		continuedFrom,
		checkpoint: gate,
		sessions: kept,
		tallies,
		history,
		...(pending.length > 0 && { pending }),
		...(tiebreaks.length > 0 && { tiebreaks }),
		...(flagged.length > 0 && { decisions: flagged }),
		decisionStatuses,
		floor: {
			level: levelAt(sized.size),
			head: replay?.head ?? reviewedHead,
			...(floorPull !== undefined && { pull: floorPull }),
		},
	});
	const level = levelAt(sized.size);
	// Accepting runs no reviewer: it repeats each reviewer's last round of this diff, whose open findings it accepts.
	if (options.accept !== undefined) {
		// Only the last reviewed head can supply a moved acceptance. Never mix seats from different diffs, nor bring back
		// the seat that head passed without.
		const read = sessions.filter((session) => session.last.head === reviewedHead && session.last.base.ref === baseRef);
		const unneeded = read.find((session) => session.unneeded)?.unneeded;
		const accepting = read.filter((session) => session.seat === undefined || session.seat !== unneeded?.seat);
		const from = accepting[0]?.rounds.at(-1)?.mergeBase;
		if (
			from === undefined ||
			accepting.some((session) => session.rounds.at(-1)!.mergeBase !== from) ||
			(!moved && from !== mergeBase)
		)
			throw new ReviewInputError(
				`no round reviewed ${head} against ${baseRef} from ${mergeBase}; review it before accepting its findings`,
			);
		if (accepting.some((session) => session.given.body !== given.body))
			throw new ReviewInputError(
				`the PR body changed since ${reviewedHead} was last reviewed; review it again before accepting its findings`,
			);
		const retry =
			"review the same target again only if the user picks another round. Keep QUEST_USER_ASKED=1 only for that pick and " +
			(opens.length > 0
				? "replace --accept <reason> with --responses <file> answering each open finding"
				: "omit --accept <reason>");
		let original: Reviewed["moved"];
		if (moved) {
			if (!author) throw new ReviewInputError(`cannot verify writer access for the PR author; ${retry}`);
			if (!author.writer) throw new ReviewInputError(`a contributor's new head needs its own security pass; ${retry}`);
			if (accepting.some(({ given: old }) => old.instructions !== given.instructions || old.rules !== given.rules))
				throw new ReviewInputError(`the review rules, diff settings, base instructions or REVIEW.md changed; ${retry}`);
			if (
				!present(root, reviewedHead) ||
				!present(root, from) ||
				rawDiff(root, from, reviewedHead) !== rawDiff(root, mergeBase, head)
			)
				throw new ReviewInputError(`the change differs from the last reviewed head; ${retry}`);
			original = { head: reviewedHead, mergeBase: from };
		}
		const last = accepting.map((session) => session.last);
		const pending = last.map((r) => `${r.reviewer}:${r.session}:${r.round}`);
		if (earlier.lockedTurns.some((id) => !pending.includes(id)))
			throw new ReviewInputError(`the checkpoint holds different reviewer turns from the local rounds; ${retry}`);
		if (last.some(unread)) throw new ReviewInputError("an unread round cannot be accepted; review the head again");
		// Use the largest size among the current sizing and the rounds being accepted, so a `--size L` run cannot be
		// accepted with a smaller default size that skips a seat it requires.
		// Reported too, since the rounds were reviewed at it, as at a planned size this run does not read.
		const acceptSized = last.reduce<Sized>(
			(max, round) =>
				SIZES.indexOf(round.size) > SIZES.indexOf(max.size) ? { size: round.size, from: round.sizeFrom } : max,
			sized,
		);
		const needed = levelAt(acceptSized.size);
		// Every level seats two, so only the level each round ran at shows a higher rung, as after a resize or a lone
		// run that raised the floor, never reviewed the head with that seat.
		const below = accepting
			.map((session) => session.rounds.at(-1)!)
			.find((round) => round.alone !== true && SIZES.indexOf(round.level) < SIZES.indexOf(needed));
		if (below !== undefined)
			throw new ReviewInputError(`a head at level ${needed} was last reviewed at level ${below.level}; ${retry}`);
		const missing = EXTRA_SEATS.slice(0, REVIEWS[needed].seats - 1).find(
			(seat) => seat !== unneeded?.seat && !last.some((round) => round.seat === seat),
		);
		if (missing !== undefined)
			throw new ReviewInputError(
				`a head at level ${needed} needs its ${missing} reviewer's round before its findings are accepted; ${retry}`,
			);
		if (
			REVIEWS[needed].seats > 1 &&
			!accepting.some((session) => session.seat === undefined && !session.rounds.at(-1)!.alone)
		)
			throw new ReviewInputError(
				"the level's first reviewer must review this head without --harness before acceptance",
			);
		// The report replays all seats, but only the response list still needs a maintainer's decision.
		const outstanding = accepting.flatMap((session) => {
			const round = session.last;
			const open = openIndexed(round);
			return session.rounds.at(-1)!.findings.map((finding, i) => ({
				finding,
				round,
				index: open[i]!.index,
				copy: copyOf(session, i),
			}));
		});
		const handBacks = tiebreaks.filter((each) => holdsDiff(each, reviewedHead, from));
		if (outstanding.length === 0 && handBacks.length === 0 && !options.releaseMissingUpload?.length)
			throw new ReviewInputError(`no finding is open on ${head}, so there is nothing to accept`);
		// An accepted security failure stays out of the history later reviewers are told to skip, so a new review of
		// the same head reports it again rather than attesting a clear pass.
		const accepted = outstanding
			.filter(({ finding }) => !securityFinding(finding.title))
			.map(({ finding }) => ({
				...finding,
				disposition: "accepted" as const,
				by: "maintainer" as const,
				reason: options.accept!,
			}));
		// An acceptance GitHub does not attest has not happened, so the caller saves it only once it is.
		const once = accepted.filter((each, i) => accepted.findIndex(same(each)) === i);
		const kept = [...past, ...once.filter((each) => !past.some(same(each)))];
		// Kixel Quest stores no outcome of an accepted finding, so it keeps one left to later work: on the PR this run
		// posts the rounds to, which holds them even when an earlier post failed, and on a since-replaced PR that
		// holds them too.
		const deferral = (copy: Copy): FindingOutcome => ({ ...copy, outcome: "deferred", reason: options.accept! });
		const outcomes = (at: PostedOn) => {
			const deferred = outstanding.flatMap(({ round, copy, index }) => {
				const carriedTo = findingRef(round, index + 1);
				const own = { ...at, ...carriedTo };
				if (copy === null || sameFinding(copy, own)) return [deferral(own)];
				// The same round posted on a replaced PR is deferred there too; a carried predecessor is replaced by the
				// round this acceptance stores.
				return copy.session === own.session && copy.round === own.round
					? [deferral(own), deferral(copy)]
					: [
							deferral(own),
							{
								...copy,
								outcome: "superseded" as const,
								carriedTo,
								reason: "The accepted round carries it.",
							},
						];
			});
			// A deferral an earlier unposted acceptance left goes once, as this one's.
			// The tiebreaker's refutations go too, for rounds no earlier post stored.
			return mergeOutcomes(carried, [...deferred, ...closedOutcomes(last, at)]);
		};
		const unsent = () =>
			mergeOutcomes(
				carried,
				outstanding.flatMap(({ copy }) => (copy === null ? [] : [deferral(copy)])),
			);
		return {
			rounds: last.map((round) => ({ ...round, usage: [], unchanged: true })),
			...(unneeded && { unneeded }),
			disputes: accepting[0]!.disputes ?? [],
			tallies,
			level,
			skipped: [],
			branch,
			head,
			base,
			sized: acceptSized,
			...(pull && { pull }),
			accepted: options.accept,
			acceptedBy: "maintainer",
			...(flagged.length > 0 && { decisions: flagged }),
			decisionStatuses,
			...(options.releaseMissingUpload && { releaseMissingUpload: options.releaseMissingUpload }),
			...(original && { moved: original }),
			postedCheckpoint: snapshot(earlier, pending),
			checkpoint: false,
			runSeat: earlier.runSeat,
			...(contributor && { body: contributor.body }),
			outcomes,
			recorded: (at, reviewed) => {
				flagged = reviewed.decisions ?? [];
				const stored =
					at === null ? sessions : sessions.map((each) => (last.includes(each.last) ? storedOn(each, at) : each));
				// The hand-back keeps the maintainer's reason, which settles it, so no later run accepts it again.
				for (const each of handBacks) each.accepted = options.accept!;
				saveState(
					state(
						stored,
						tallies,
						kept,
						at === null ? unsent() : [],
						options.accept !== undefined ? { ...checkpoint, scores: {} } : checkpoint,
					),
				);
			},
		};
	}

	const lineup = seating(level, options, avoided);
	const skipped: Skip[] = [];
	const messages: string[] = [];
	const failed = (entry: Model) => down.get(entry.harness) ?? passedOver.get(canonicalModel(entry.model));
	const order = lineup.ladder.models.filter((entry) => !avoided(entry));
	// The ladder's models that can run fill its seats; each that cannot is named once in the report, in the ladder's
	// order whichever failed first, wherever it ranks, since a CLI that cannot run rules out its models ranked after the
	// last seated too, and too few left is an outage.
	const seat = (): ReviewModel[] => {
		const seated = fill(lineup.ladder, (entry) => !avoided(entry) && failed(entry) === undefined);
		const passed = order.flatMap((each) => {
			const why = failed(each);
			return why === undefined ? [] : [{ skip: skipFor(each, why), message: why.message }];
		});
		skipped.splice(0, skipped.length, ...passed.map((each) => each.skip));
		messages.splice(0, messages.length, ...passed.map((each) => each.message));
		// A run that names its reviewer never measures another in its place.
		if (lineup.named !== undefined && seated[0] !== lineup.named) {
			const error = failed(lineup.named)!;
			if (error instanceof ReviewDeclinedError) throw new Error(error.message);
			throw error;
		}
		if (seated.length < lineup.ladder.seats) throw new ReviewOutageError(level, skipped, messages);
		return seated;
	};
	// A seat's routing names the level whose ladder seated it, and passes over each model ranked above it that could not
	// run for a reason a record names.
	const routing = (entry: ReviewModel, opening: Opening): Routing => ({
		size: level,
		picked: { harness: entry.harness, model: entry.model, effort: entry.effort },
		arm: null,
		cohort: null,
		...(drawKey &&
			entry.harness === "claude" &&
			"full" in opening && { experiments: { [CLAUDE_ASK.id]: drawExperiment(CLAUDE_ASK, drawKey) } }),
		passed: order.slice(0, Math.max(0, order.indexOf(entry))).flatMap((each) => {
			const reason = passedReason(failed(each));
			return reason === null ? [] : [{ harness: each.harness, model: each.model, effort: each.effort, reason }];
		}),
	});
	const both = contributor !== null || protectedPaths;
	const planned = plan(seat());
	const { seats } = planned;
	const [pick, second] = seats as [Seat, Seat?];
	/**
	 * The second seat a round of `pick` that leaves no finding open passes the head without, held by whoever last filled
	 * it, a backup included: only Codex's round does, after one both reviewed, with neither starting a new session.
	 */
	const sparable =
		second !== undefined &&
		auto &&
		!both &&
		pick.reviewer.harness === "codex" &&
		continues(shared, pick) &&
		pick.session!.rounds.some((each) => !each.alone)
			? order
					.map((reviewer): Seat => ({ ...second, reviewer, session: sessionIn(sessions, reviewer, second.seat) }))
					.find((each) => continues(shared, each))
			: undefined;
	let done: Seated[];
	// A replay has one source diff, which every seat read but one its head passed without.
	const source = pick.session?.rounds.at(-1);
	const replayed = [pick, sparable ?? second].filter((each) => each !== undefined);
	const replayable = (each: Seat) => {
		const previous = each.session?.rounds.at(-1);
		return (
			previous?.head === source!.head &&
			previous.mergeBase === source!.mergeBase &&
			previous.findings.length === 0 &&
			previous.accepted === undefined &&
			each.session!.given.body === given.body &&
			openFindings(each.session!.last).length === 0 &&
			matchesSeat(shared, each)
		);
	};
	if (
		source &&
		source.head !== head &&
		seats.length === REVIEWS[level].seats &&
		(pull === undefined || writerPR) &&
		tallies.every((tally) => openCount(tally) === 0) &&
		!tiebreaks.some((each) => holdsDiff(each, source.head, source.mergeBase) || holdsDiff(each)) &&
		replayable(pick) &&
		replayed.every((each) => replayable(each) || (!source.alone && each === sparable)) &&
		present(root, source.mergeBase) &&
		rawDiff(root, source.mergeBase, source.head) === rawDiff(root, mergeBase, head)
	) {
		replay = { head: source.head, mergeBase: source.mergeBase };
		done = replayed.filter(replayable).map(({ session }) => ({
			session: session!,
			round: { ...session!.last, size: sized.size, sizeFrom: sized.from, usage: [], unchanged: true },
		}));
	} else {
		try {
			done = await runSeats(
				{ ...shared, level, routing },
				seats,
				options.responses,
				options.signal,
				(failedSeat, error) => {
					if (!(error instanceof ReviewLimitError || error instanceof ReviewDeclinedError))
						down.set(error.harness, error);
					passedOver.set(canonicalModel(failedSeat.reviewer.model), error);
					const reviewer = seat().find(
						(each) => !seats.some((current) => current !== failedSeat && sameModel(current.reviewer.model, each.model)),
					);
					if (reviewer === undefined) throw new ReviewOutageError(level, skipped, messages);
					const session = sessionIn(sessions, reviewer, failedSeat.seat);
					const replacement: Seat = {
						reviewer,
						...(failedSeat.seat && { seat: failedSeat.seat }),
						...(session && { session }),
						settles: failedSeat.settles,
					};
					seats[seats.indexOf(failedSeat)] = replacement;
					return replacement;
				},
				sparable,
			);
		} catch (error) {
			if (error instanceof SeatFailure) {
				// A seat failing once others were passed over leaves too few reviewers, so the run is an outage naming
				// every model that could not run, not this last failure alone, by its shareable summary.
				if (skipped.length === 0) throw error.failure;
				const { harness, model, effort } = error.seat.reviewer;
				throw new ReviewOutageError(
					level,
					[...skipped, { harness, model, effort, reason: "failed" }],
					[...messages, error.summary],
				);
			}
			throw error;
		}
	}
	// Codex settled what the seat the run did without left open, so its session keeps none.
	const spared = done.length < seats.length ? sparable : undefined;
	const unneeded: Unneeded | undefined = spared && { ...spared.reviewer, seat: spared.seat! };
	const kept = spared
		? [
				{
					...spared.session!,
					rounds: [...spared.session!.rounds.slice(0, -1), { ...spared.session!.rounds.at(-1)!, findings: [] }],
				},
			]
		: planned.kept;
	const { unneeded: _, ...first } = done[0]!.session;
	done[0] = { ...done[0]!, session: { ...first, ...(unneeded && { unneeded }) } };
	const ran = done.map((each) => each.round);
	const firstRun = ran.find((each) => !each.unchanged);
	const reviewed = firstRun !== undefined;
	const round = checkpoint.round + (reviewed ? 1 : 0);
	const manualBranch = branch.startsWith("quest-plan/") || branch.startsWith("quest-import/");
	const paired = auto && done.length === 2 && reviewed;
	const answered: Checkpoint = {
		...checkpoint,
		runs: settle(
			checkpoint.runs,
			done.flatMap(({ round }) => answeredBy(opens, round)),
		),
	};
	const attempt = (rounds: Round[]): Omit<Attempt, "handBack"> => ({
		level,
		seats: rounds.map((r) => ({
			id: turnOf(r),
			seat: r.seat ?? "pick",
			score: r.score,
			open: openFindings(r).length > 0,
			findings: pastFindings(r),
		})),
	});
	// A stall takes precedence, whether the advisor answers it or it locks the branch. Only a stall can authorize deferral
	// or unlock more rounds.
	let trigger: AdviceTrigger | null = null;
	const freshOpen = ran.filter((r) => !r.unchanged && openFindings(r).length > 0);
	if (paired && !options.own && !manualBranch && writerPR && freshOpen.length > 0) {
		const stalled = freshOpen.some((r) => r.score <= (checkpoint.scores[r.seat ?? "pick"] ?? -1));
		if (stalled && round >= (checkpoint.unlockedUntilRound ?? 0)) {
			if (round < 5 && checkpoint.unlockedUntilRound === null) trigger = "stall";
		} else if (thirdFailure(advance(answered, { ...attempt(ran), handBack: false }).runs)) {
			// An acceptance reaches the posted outcomes, which this host may not read, but always its own history.
			const accepted = past.filter((each) => each.disposition === "accepted");
			trigger = {
				earlier: answered.runs.map((run) => ({
					...run,
					findings: run.findings.map((finding) => {
						const by = finding.outcome === null ? accepted.find(same(finding)) : undefined;
						return by ? { ...finding, outcome: "deferred", reason: by.reason } : finding;
					}),
				})),
			};
		}
	}
	const tiebreak = paired
		? await arbitrate(
				{
					...shared,
					level,
					manual: manualBranch,
					trigger,
					signal: options.signal,
				},
				ran,
				done[1]!.judgments,
				options.responses,
			)
		: undefined;
	const disputes = done[0]!.session.disputes ?? [];
	for (const seat of done) if (seat.writer) disputes.push(...seat.writer);
	// Bind rulings to this run's judgments, not a prior hand-back still locking the branch.
	if (tiebreak) {
		const dispute = ({ round: at, finding, refutation }: Unruled) => {
			// The other seat refuted it.
			const { reviewer: harness, model, effort, session } = done[1 - at]!.round;
			return {
				...disputedFinding(done[at]!.round, finding),
				writer: null,
				peer: { harness, model, effort, session, refutation },
			};
		};
		for (const ruling of tiebreak.rulings) {
			const { verdict, irreversible, closed, reason } = ruling;
			disputes.push({ ...dispute(ruling), ruling: { ...tiebreak.advisor!, verdict, irreversible, closed, reason } });
		}
		for (const each of tiebreak.unruled ?? []) disputes.push({ ...dispute(each), ruling: null });
		done = done.map((each, r) => closeRuled(each, tiebreak, r));
	}
	if (disputes.length) done[0]!.session.disputes = disputes;
	const rounds = done.map((each) => each.round);
	if (reviewed) {
		for (const prior of tiebreaks) {
			if (!prior.outstanding) continue;
			if (!paired || options.fresh || !holdsDiff(prior)) delete prior.outstanding;
			else reconcile(prior, given.body, rounds);
		}
	}
	if (tiebreak !== undefined) tiebreaks.push(track(tiebreak, rounds));
	// A later revise cannot supersede a hand-back that still needs the maintainer's decision.
	const unresolved = tiebreaks.filter((each) => holdsDiff(each));
	const handBack = unresolved.filter((each) => each.decide).at(-1);
	const heldBack = handBack ?? unresolved.at(-1);
	const after = tallied(tallies, rounds);
	const closures = (tiebreak?.rulings ?? []).filter((each) => each.closed);
	// Replays still report the original findings, but only fresh rounds add findings to settle.
	const fresh = rounds.filter((round) => !round.unchanged);
	const history = remembered(
		past,
		fresh.flatMap((round) => round.earlier?.findings ?? []),
	);
	for (const closure of closures) {
		const raised = done[closure.round]!.round;
		const { carries: _, ...finding } = raised.findings[closure.finding - 1]!;
		if (!history.some(same(finding)))
			history.push({
				...finding,
				disposition: "refuted",
				reason: `The tiebreaker dismissed it: ${closure.reason}`,
			});
	}
	// When the advisor returns `accept` on an implementation writer PR with no open `Security pass:`
	// finding and no existing hand-back lock on the same diff, defer remaining open findings — committing acceptance
	// to local history, sessions, and tallies ONLY once GitHub attests the status, matching `--accept`'s ordering.
	// An unchanged same-head rerun replays the already-attested advisor acceptance so it never turns into a clean pass.
	const hasSecurityOpen = rounds.some((r) => openFindings(r).some((finding) => securityFinding(finding.title)));
	const hasOpen = rounds.some((r) => openFindings(r).length > 0);
	const advisorAccepted =
		trigger === "stall" &&
		tiebreak?.verdict === "accept" &&
		!tiebreak.decide &&
		handBack === undefined &&
		!hasSecurityOpen &&
		hasOpen
			? `Advisor (${tiebreak.recommendation}): ${flat(tiebreak.rationale!)}`
			: undefined;
	// A resize can replay one seat while another earns a different acceptance on the same head.
	const reasonFor = ({ round, session }: Seated) =>
		round.unchanged ? session.rounds.at(-1)!.accepted : advisorAccepted;
	const reasons = new Set(done.map(reasonFor).filter((reason) => reason !== undefined));
	const canReplay =
		writerPR &&
		heldBack === undefined &&
		reasons.size > 0 &&
		done.every((seat) => openFindings(seat.round).length === 0 || reasonFor(seat) !== undefined);
	const accepted = advisorAccepted ?? (canReplay ? [...reasons].join(" / ") : undefined);
	// An earlier same-diff `revise` stays held unless this run's advisor explicitly accepted it; a `decide` hand-back
	// always wins over a same-diff run.
	let holding = tiebreak;
	if (heldBack && accepted === undefined) {
		const { outstanding: _, ...ruling } = heldBack;
		holding = ruling;
	}
	const settled = done.map((each) => settledOutcomes(opens, each.round));
	const outcomes = mergeOutcomes(carried, reset?.outcomes ?? settled.flatMap((each) => each.settled));
	// A carried finding's posted copy is superseded only by the post that stores its replacement, so a run that posts
	// nothing keeps it, held, for the round that settles it.
	const posting = mergeOutcomes(
		outcomes,
		settled.flatMap((each) => each.superseded),
	);
	const deferredByAdvisor = (at: PostedOn): FindingOutcome[] => {
		if (accepted === undefined) return [];
		return done.flatMap((seat) => {
			const reason = reasonFor(seat);
			if (reason === undefined) return [];
			const r = seat.round;
			return openIndexed(r).map(({ index }) => ({
				...at,
				harness: r.reviewer,
				session: r.session,
				round: r.round,
				finding: index + 1,
				outcome: "deferred" as const,
				reason,
			}));
		});
	};
	// An unchanged replay spends no round. Repeating the same hand-back answers none of its turns.
	const advanced = {
		...(!reviewed
			? holding?.decide
				? { ...earlier, afkTurns: checkpoint.afkTurns }
				: checkpoint
			: advance(answered, { ...attempt(rounds), handBack: holding?.decide === true })),
		// A pass clears every seat's stall baseline, the one it did without included.
		...(unneeded && { scores: {} }),
	};
	const runSeat = reviewed ? firstRun.seat : checkpoint.runSeat;
	const gateFor = (committed?: string): Checkpoint => {
		const gate = { ...advanced, runSeat };
		if (holding?.decide)
			return {
				...gate,
				afkTurns: [...new Set([...gate.afkTurns, ...gate.lockedTurns])],
				hardTurns: gate.lockedTurns,
			};
		if (committed !== undefined) return { ...(gate.lockedTurns.length > 0 ? unlock(gate, false) : gate), scores: {} };
		if (trigger === "stall" && (tiebreak?.verdict === "keep" || tiebreak?.verdict === "revise"))
			return { ...gate, lockedTurns: [], unlockedUntilRound: round + 2 };
		return gate;
	};
	flagged = flaggedUnion(flagged, rounds);
	// Until a post carries them, the branch keeps the outcomes, for the next run to post.
	// An advisor acceptance is committed to history, sessions, and tallies only once GitHub attests the status.
	let committedAccept: string | undefined;
	const store = (at: PostedOn | null, order?: number) => {
		if (accepted !== undefined && order !== undefined) done[0]!.session.advisorOrder = order;
		if (advisorAccepted !== undefined && order !== undefined && committedAccept === undefined) {
			committedAccept = advisorAccepted;
			if (tiebreak?.verdict === "accept") tiebreak.accepted = advisorAccepted;
			for (const each of unresolved) each.accepted = advisorAccepted;
			for (const round of fresh)
				for (const finding of openFindings(round)) {
					const tally = after.find((each) => sameSeat(each, finding.raised ?? round))!;
					tally.accepted = (tally.accepted ?? 0) + 1;
				}
		}
		// The initial save must hold the checkpoint even if posting the status fails entirely.
		const gate = gateFor(committedAccept);
		const reason = committedAccept;
		const savedHistory =
			reason !== undefined
				? [
						...history,
						...fresh
							.flatMap((r) => openFindings(r))
							.map((f) => ({
								...f,
								disposition: "accepted" as const,
								by: "advisor" as const,
								reason,
							}))
							.filter((f, i, all) => all.findIndex(same(f)) === i && !history.some(same(f))),
					]
				: history;
		// Clear only the outstanding response list (`rounds.at(-1).findings`) and stamp `accepted` so follow-up commits
		// need no `--responses` while keeping `last` intact for accurate same-head replays.
		const savedSessions = done.map(({ session, round }) => {
			const updated =
				committedAccept !== undefined && !round.unchanged
					? {
							...session,
							rounds: [
								...session.rounds.slice(0, -1),
								{ ...session.rounds.at(-1)!, findings: [], accepted: committedAccept },
							],
						}
					: session;
			return at === null ? updated : storedOn(updated, at);
		});
		saveState(state([...savedSessions, ...kept], after, savedHistory, at === null ? outcomes : [], gate));
	};
	store(null);
	const initialGate = gateFor();
	return {
		rounds,
		disputes,
		...(unneeded ? { unneeded } : rounds.length < REVIEWS[level].seats && { partial: true }),
		tallies: after,
		level,
		skipped,
		branch,
		head,
		base,
		sized,
		postedCheckpoint: snapshot(
			initialGate,
			accepted !== undefined ? rounds.map((r) => `${r.reviewer}:${r.session}:${r.round}`) : [],
		),
		checkpoint: initialGate.lockedTurns.length > 0,
		runSeat,
		...(replay && { moved: replay }),
		...(accepted !== undefined && { accepted, acceptedBy: "advisor" as const }),
		...(!reviewed && canReplay && { replayOrder: done[0]!.session.advisorOrder }),
		...(flagged.length > 0 && { decisions: flagged }),
		decisionStatuses,
		...(holding && { tiebreak: holding }),
		...(pull && { pull }),
		...(contributor && { body: contributor.body }),
		// Each finding the tiebreaker closed is refuted in the same post as its round, and advisor-accepted findings are
		// deferred when attested on GitHub.
		outcomes: (at, attested = true) =>
			mergeOutcomes(posting, [...(attested ? deferredByAdvisor(at) : []), ...closedOutcomes(rounds, at)]),
		recorded: (at, updated, order) => {
			flagged = updated.decisions ?? [];
			store(at, order);
		},
	};
}
