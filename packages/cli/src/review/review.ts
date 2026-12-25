// `quest review`: models picked by the PR's size from the lists in `models.ts` review the committed branch, read-only,
// each in its own session.
//
// The first round reviews the full range and reports findings in one turn,
// or Claude Code's /code-review followed by a report in that session.
// Later rounds start a fresh session with the new head, the rules, the open
// findings, and the author's responses, checking only
// what changed since the last round and those findings, so each round starts from
// a clean context instead of re-sending prior-round transcripts, and a finding
// the author refuted with evidence does not recur.
//
// The first seat settles every open finding, but a contributor's security
// findings, which the reviewer that raised each settles. A level with a second
// seat reviews there on its own, and later rounds of a writer's
// unguarded PR skip it until the change touches a new file.

import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { SIZES, type Size } from "@kixel-ai/quest-core/doc";
import { drawExperiment, REVIEW_M_SINGLE_OPUS } from "@kixel-ai/quest-core/experiments";
import type { Routing } from "@kixel-ai/quest-core/record";
import type { FindingOutcome } from "@kixel-ai/quest-core/reviews";
import { securityFinding } from "@kixel-ai/quest-github/review-trust";
import { REVIEW } from "../quest/context";
import { git } from "../sys/git";
import { canonicalModel, sameModel } from "../telemetry/models-record";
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
import type { ReviewHarness } from "./harness";
import { DIFF_FLAGS, emptyTree, present, rawDiff, requireAttrSource } from "./history";
import { merged, recordedTurns, recounted, requireAnswers, turnOf } from "./hydrate";
import { baseRules, questOf } from "./instructions";
import { seating } from "./lineup";
import { fill, higher, type ReviewModel, reviewLadder } from "./models";
import {
	type Copy,
	copyOf,
	dropped,
	findingRef,
	mergeOutcomes,
	remembered,
	same,
	sameFinding,
	settledOutcomes,
	storedOn,
	tallied,
} from "./outcomes";
import { workspace } from "./process";
import { BODY_LIMIT, contributorPrompt } from "./prompt";
import {
	matchesSeat,
	type Open,
	relieved,
	repeats,
	runSeats,
	type Seat,
	type Seated,
	SeatFailure,
	seatsFor,
	sessionIn,
	sparable,
} from "./seats";
import { floorPlanned, postedFloor, recordedSize, reviewSize, type Sized } from "./size";
import { sessionStall } from "./stall";
import { continued, holds, landedFor, reviewState, type Session, type State, samePull } from "./state";
import {
	type Change,
	EXTRA_SEATS,
	type IdentifiedPull,
	openCount,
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
import { flaggedUnion, trippedGates } from "./verdict";

/** Populate only a detached, private checkout, without applying attributes from the reviewed tree. */
async function detachedReview(
	root: string,
	head: string,
	env: NodeJS.ProcessEnv,
	run: (dir: string, env: NodeJS.ProcessEnv) => Promise<Reviewed>,
) {
	const isolated = worktreeEnvironment(root, env);
	const local = (cwd: string, ...args: string[]) => git(cwd, args, { base: isolated });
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
 * Review the checkout's committed branch: a round of each of its level's seats ({@link runSeats}), less a second one
 * its earlier round spares ({@link sparable}), or only `--harness`'s, each resuming its session on the branch unless
 * `fresh`. The first failure stops the run, saving no round. An unavailable or declining reviewer gives way to the next
 * eligible model.
 *
 * The level is the head's size, and never lower than the branch's earlier runs reviewed at.
 */
export async function review(options: ReviewOptions, deps: ReviewDependencies): Promise<Reviewed> {
	const root = git(options.root, ["rev-parse", "--show-toplevel"]);
	if (options.accept !== undefined && deps.env.QUEST_USER_ASKED !== "1")
		throw new ReviewInputError(
			"--accept needs the user's explicit pick to accept these findings; if they asked for it in their own words, prefix the command with QUEST_USER_ASKED=1",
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
	if (unclaimed && options.responses === undefined && !options.fresh)
		throw new ReviewInputError(
			"the branch's review from before its PR opened is not one this head continues; pass --responses to continue it, or --new to start over",
		);
	// A PR's own build judges itself and records nothing, so no other host's level holds it.
	const progress = checked && !options.own ? ((await deps.progress?.(checked)) ?? null) : null;
	const posted = postedFloor(progress);
	const floor = higher(prior?.floor.level ?? SIZES[0], posted.level ?? SIZES[0]);
	const floorPull = pull ?? prior?.floor.pull;
	const saves = options.fresh || prior === undefined ? [] : prior.sessions;
	// The last run numbered each session's findings after those of the sessions before it.
	const own = saves
		.flatMap((session): Omit<Open, "number">[] => {
			const { findings, head, at } = session.rounds.at(-1)!;
			const holder = { reviewer: session.reviewer, ...(session.seat && { seat: session.seat }) };
			return findings.map((finding, index) => ({ finding, holder, copy: copyOf(session, index), head, at }));
		})
		.map((each, i): Open => ({ ...each, number: i + 1 }));
	// The turns this clone ran or settled, which no later run takes findings from again. `--new` drops every recorded one.
	const turns = new Set([
		...(prior?.turns ?? []),
		...(prior?.sessions ?? []).map(({ last }) => turnOf({ ...last, harness: last.reviewer })),
		...(options.fresh ? recordedTurns(progress) : []),
	]);
	const elsewhere =
		pull === undefined || options.fresh || options.accept !== undefined
			? { opens: own, settled: [], added: [] }
			: merged(progress, pull, own, turns, contributor !== null);
	const { opens } = elsewhere;
	if (opens.length > 0 && (elsewhere.settled.length > 0 || elsewhere.added.length > 0))
		requireAnswers(opens, options.responses, `${statePath}.shown`);
	for (const { copy } of elsewhere.added) turns.add(turnOf(copy!));
	// A session whose every finding another host settled leaves none for its seat.
	const sessions = saves.map((session) => {
		const { reviewer, seat } = session;
		const gone = elsewhere.settled.filter(({ holder }) => sameSeat(holder, { reviewer, seat })).length;
		return gone > 0 && gone === session.rounds.at(-1)!.findings.length ? relieved(session) : session;
	});
	// A login or a missing CLI rules out its harness's every model; a usage limit only the model that hit it.
	const down = new Map<ReviewHarness, ReviewerUnavailableError>();
	// Models passed over this run, which no later seat falls to.
	// Keyed by canonical ID, so a saved session's other spelling of a model is the same model.
	const passedOver = new Map<string, ReviewerUnavailableError>();
	const plan = (seated: ReviewModel[]) =>
		seatsFor({ seated, auto, contributor: contributor !== null, sessions, opens, responses: options.responses });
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

	const { files, rules, guarded, docsOnly } = baseRules(root, baseSha, mergeBase, head);
	const both = contributor !== null || guarded;
	/** The PR's arm of the single-seat pilot at level `at`, or null when it is not enrolled. */
	const drawn = (at: Size) =>
		drawKey !== undefined && writerPR && !both && !docsOnly && REVIEW_M_SINGLE_OPUS.sizes.some((size) => size === at)
			? drawExperiment(REVIEW_M_SINGLE_OPUS, drawKey)
			: null;
	// A PR two seats already reviewed, as before the pilot or while guarded, keeps both whatever its arm.
	const twoSeats = posted.twoSeats || (prior?.sessions.some(({ seat }) => seat !== undefined) ?? false);
	const single = (at: Size) => docsOnly || (!twoSeats && drawn(at) === "B");

	const level = levelAt(sized.size);
	const arm = drawn(level);

	// Accepting runs no reviewer, so it picks none. Otherwise the flags and missing `--responses` are
	// checked before any reviewer starts.
	if (options.accept === undefined) plan(fill(seating(level, options, both, single(level)).ladder, () => true));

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
				// The body is shown afresh each round, so editing it restarts no session.
				contributor === null ? null : contributorPrompt({ login: contributor.login, body: "" }),
			]),
		),
	};
	const queued = (session: Spent) => deps.queue({ ...session, branch, cwd: checkoutRoot });

	// Every decision the branch flagged, which `--new` keeps too, since only the maintainer's pick settles one.
	const decided = prior?.decisions ?? [];
	const tripped = prior?.askFirst ?? [];
	/** The gates the head trips, when each of `rounds` judged them. */
	const attestedGates = (rounds: readonly Round[]) =>
		rounds.length > 0 && rounds.every((round) => round.askFirst !== undefined)
			? { askFirst: trippedGates(tripped, rounds) }
			: {};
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
		decided,
		quest: questOf(root, baseSha, branch),
		// Read once, outside every reviewer's sandbox.
		writers: author?.comments ?? [],
		contributor,
		// An author nobody could look up, as with no PR, is not taken for one who can push.
		trusted: author?.writer === true,
		dir,
		diffs: statePath.replace(/\.json$/, ""),
		env: deps.env,
		transport: deps.transport,
		queued,
	};
	const base = { ref: baseRef, sha: baseSha };
	// Sessions `--new` drops take their open findings out of the tallies, since none can settle them.
	const reset = options.fresh ? dropped(prior) : undefined;
	const tallies = recounted(reset?.tallies ?? prior?.tallies ?? [], elsewhere);
	// `--new` drops the sessions, never what the branch already settled.
	const past = prior?.history ?? [];
	// What a failed post left, which `--new` keeps too.
	const carried = saved?.pending ?? [];
	// Capture the predecessor before this round updates its tallies in place.
	const continuedFrom =
		prior?.floor.pull && pull && !samePull(prior.floor.pull, pull)
			? digest(JSON.stringify(prior))
			: prior?.continuedFrom;
	let replay: Reviewed["moved"];
	const state = (
		kept: Session[],
		tallies: Tally[],
		history: Past[],
		pending: FindingOutcome[],
		acceptedAt = prior?.acceptedAt,
		{ decisions, askFirst, runSeat }: Pick<State, "decisions" | "askFirst" | "runSeat"> = {
			decisions: decided,
			askFirst: tripped,
			runSeat: prior?.runSeat,
		},
	): State => ({
		branch,
		continuedFrom,
		sessions: kept,
		tallies,
		history,
		...(turns.size > 0 && { turns: [...turns] }),
		...(pending.length > 0 && { pending }),
		...(decisions?.length && { decisions }),
		...(askFirst?.length && { askFirst }),
		...(runSeat && { runSeat }),
		...(acceptedAt !== undefined && { acceptedAt }),
		floor: {
			level: levelAt(sized.size),
			head: replay?.head ?? reviewedHead,
			...(floorPull !== undefined && { pull: floorPull }),
		},
	});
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
		const required = reviewLadder(needed, both, single(needed)).seats;
		// Levels can seat as many, so only the level each round ran at shows a higher rung, as after a resize or a lone
		// run that raised the floor, never reviewed the head with that seat.
		const below = accepting
			.map((session) => session.rounds.at(-1)!)
			.find((round) => round.alone !== true && SIZES.indexOf(round.level) < SIZES.indexOf(needed));
		if (below !== undefined)
			throw new ReviewInputError(`a head at level ${needed} was last reviewed at level ${below.level}; ${retry}`);
		const missing = EXTRA_SEATS.slice(0, required - 1).find(
			(seat) => seat !== unneeded?.seat && !last.some((round) => round.seat === seat),
		);
		if (missing !== undefined)
			throw new ReviewInputError(
				`a head at level ${needed} needs its ${missing} reviewer's round before its findings are accepted; ${retry}`,
			);
		if (required > 1 && !accepting.some((session) => session.seat === undefined && !session.rounds.at(-1)!.alone))
			throw new ReviewInputError(
				"the level's first reviewer must review this head without --harness before acceptance",
			);
		const outstanding = accepting.flatMap((session) =>
			session.last.findings.map((finding, index) => ({
				finding,
				round: session.last,
				index,
				copy: copyOf(session, index),
			})),
		);
		if (outstanding.length === 0)
			throw new ReviewInputError(`no finding is open on ${head}, so there is nothing to accept`);
		// An accepted security failure stays out of the history later reviewers are told to skip, so a new review of
		// the same head reports it again rather than attesting a clear pass.
		const accepted = outstanding
			.filter(({ finding }) => !securityFinding(finding.title))
			.map(({ finding }) => ({
				...finding,
				disposition: "accepted" as const,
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
			return mergeOutcomes(carried, deferred);
		};
		const unsent = () =>
			mergeOutcomes(
				carried,
				outstanding.flatMap(({ copy }) => (copy === null ? [] : [deferral(copy)])),
			);
		return {
			rounds: last.map((round) => ({ ...round, usage: [], unchanged: true })),
			...(unneeded && { unneeded }),
			tallies,
			level,
			skipped: [],
			branch,
			head,
			base,
			sized: acceptSized,
			...(pull && { pull }),
			accepted: options.accept,
			...(decided.length > 0 && { decisions: decided }),
			...attestedGates(last),
			...(original && { moved: original }),
			...(prior?.runSeat && { runSeat: prior.runSeat }),
			...(contributor && { body: contributor.body }),
			outcomes,
			recorded: (at) => {
				const stored =
					at === null ? sessions : sessions.map((each) => (last.includes(each.last) ? storedOn(each, at) : each));
				saveState(state(stored, tallies, kept, at === null ? unsent() : [], Date.now()));
			},
		};
	}

	const lineup = seating(level, options, both, single(level));
	const required = reviewLadder(level, both, single(level)).seats;
	const skipped: Skip[] = [];
	const messages: string[] = [];
	const failed = (entry: ReviewModel) => down.get(entry.harness) ?? passedOver.get(canonicalModel(entry.model));
	const order = lineup.ladder.models;
	// The ladder's models that can run fill its seats; each that cannot is named once in the report, in the ladder's
	// order whichever failed first, wherever it ranks, since a CLI that cannot run rules out its models ranked after the
	// last seated too, and too few left is an outage.
	const seat = (): ReviewModel[] => {
		const seated = fill(lineup.ladder, (entry) => failed(entry) === undefined);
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
	const routing = (entry: ReviewModel): Routing => ({
		size: level,
		picked: { harness: entry.harness, model: entry.model, effort: entry.effort },
		arm: null,
		cohort: null,
		...(arm !== null && { experiments: { [REVIEW_M_SINGLE_OPUS.id]: arm } }),
		passed: order.slice(0, Math.max(0, order.indexOf(entry))).flatMap((each) => {
			const reason = passedReason(failed(each));
			return reason === null ? [] : [{ harness: each.harness, model: each.model, effort: each.effort, reason }];
		}),
	});
	const planned = plan(seat());
	const { seats } = planned;
	const [pick, second] = seats as [Seat, Seat?];
	// The second seat this run can do without, held by whoever last filled it, a backup included.
	const spare =
		second !== undefined && auto && !both
			? order
					.filter((reviewer) => reviewer.harness !== pick.reviewer.harness)
					.map((reviewer): Seat => ({ ...second, reviewer, session: sessionIn(sessions, reviewer, second.seat) }))
					.find((each) => sparable(shared, each))
			: undefined;
	// It stays seated, so no backup for the pick doubles its model.
	if (spare) seats[1] = spare;
	// A round of this very change repeats for free, so it counts as run.
	const running = spare && !repeats(shared, spare) ? [pick] : seats;
	let done: Seated[];
	// A replay has one source diff, which every seat read but one spared.
	const source = pick.session?.rounds.at(-1);
	const replayable = (each: Seat) => {
		const previous = each.session?.rounds.at(-1);
		return (
			previous?.head === source!.head &&
			previous.mergeBase === source!.mergeBase &&
			previous.findings.length === 0 &&
			each.session!.given.body === given.body &&
			each.session!.last.findings.length === 0 &&
			matchesSeat(shared, each)
		);
	};
	if (
		source &&
		source.head !== head &&
		seats.length === required &&
		opens.length === 0 &&
		(pull === undefined || writerPR) &&
		tallies.every((tally) => openCount(tally) === 0) &&
		replayable(pick) &&
		seats.every((each) => replayable(each) || each === spare) &&
		present(root, source.mergeBase) &&
		rawDiff(root, source.mergeBase, source.head) === rawDiff(root, mergeBase, head)
	) {
		replay = { head: source.head, mergeBase: source.mergeBase };
		done = seats.filter(replayable).map(({ session }) => ({
			session: session!,
			round: { ...session!.last, size: sized.size, sizeFrom: sized.from, usage: [], unchanged: true },
		}));
	} else {
		try {
			done = await runSeats(
				{ ...shared, level, routing },
				running,
				options.responses,
				options.signal,
				(failedSeat, error) => {
					if (!(error instanceof ReviewLimitError || error instanceof ReviewDeclinedError))
						down.set(error.harness, error);
					passedOver.set(canonicalModel(failedSeat.reviewer.model), error);
					const reviewer = seat().find(
						(each) => !seats.some((current) => current !== failedSeat && sameModel(current.reviewer.model, each.model)),
					);
					// No backup settles a contributor's security finding another reviewer raised.
					const guarded =
						contributor !== null &&
						reviewer?.harness !== failedSeat.reviewer.harness &&
						failedSeat.settles.some(({ finding }) => securityFinding(finding.title));
					if (reviewer === undefined || guarded) throw new ReviewOutageError(level, skipped, messages);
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
	const spared = done.length < seats.length ? spare : undefined;
	const unneeded: Unneeded | undefined = spared && { ...spared.reviewer, seat: spared.seat! };
	const kept = spared ? [relieved(spared.session!)] : planned.kept;
	const { unneeded: _, ...first } = done[0]!.session;
	done[0] = { ...done[0]!, session: { ...first, ...(unneeded && { unneeded }) } };
	const rounds = done.map((each) => each.round);
	const after = tallied(tallies, rounds);
	// Replays still report the original findings, but only fresh rounds add findings to settle.
	const fresh = rounds.filter((round) => !round.unchanged);
	const history = remembered(
		past,
		fresh.flatMap((round) => round.earlier?.findings ?? []),
	);
	const settled = done.map((each) => settledOutcomes(opens, each.round));
	const outcomes = mergeOutcomes(carried, reset?.outcomes ?? settled.flatMap((each) => each.settled));
	// A carried finding's posted copy is superseded only by the post that stores its replacement, so a run that posts
	// nothing keeps it, held, for the round that settles it.
	const posting = mergeOutcomes(
		outcomes,
		settled.flatMap((each) => each.superseded),
	);
	const decisions = flaggedUnion(decided, rounds);
	const askFirst = trippedGates(tripped, rounds);
	const answered = Math.max(prior?.acceptedAt ?? -Infinity, ...shared.writers.map(({ at }) => Date.parse(at)));
	const stallReason = sessionStall(done, opens, answered);
	const runSeat = fresh.length > 0 ? fresh[0]!.seat : prior?.runSeat;
	// Until a post carries them, the branch keeps the outcomes, for the next run to post.
	const store = (at: PostedOn | null) => {
		const stored = done.map(({ session }) => (at === null ? session : storedOn(session, at)));
		saveState(
			state([...stored, ...kept], after, history, at === null ? outcomes : [], prior?.acceptedAt, {
				decisions,
				askFirst,
				runSeat,
			}),
		);
	};
	store(null);
	return {
		rounds,
		...(unneeded ? { unneeded } : rounds.length < required && { partial: true }),
		tallies: after,
		level,
		skipped,
		branch,
		head,
		base,
		sized,
		...(runSeat && { runSeat }),
		...(replay && { moved: replay }),
		...(stallReason !== null && { stallReason }),
		...(decisions.length > 0 && { decisions }),
		...attestedGates(rounds),
		...(pull && { pull }),
		...(contributor && { body: contributor.body }),
		outcomes: () => posting,
		recorded: store,
	};
}
