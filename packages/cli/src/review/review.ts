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
// seat reviews there on its own, and later rounds of an
// unguarded PR skip it until the change touches a new file.

import { dirname } from "node:path";
import { SIZES, type Size } from "@kixel-ai/quest-core/doc";
import { drawExperiment, EXCLUDED, REVIEW_OPUS_XHIGH } from "@kixel-ai/quest-core/experiments";
import { orchestratorDecisions } from "@kixel-ai/quest-core/manifest-decisions";
import { commitReader } from "@kixel-ai/quest-core/manifest-parse";
import { instructionReason } from "@kixel-ai/quest-core/paths";
import { questDropReason } from "@kixel-ai/quest-core/pr-policy";
import type { Routing } from "@kixel-ai/quest-core/record";
import { securityFinding, type WriterComment } from "@kixel-ai/quest-github/review-trust";
import type { PullProgress } from "@kixel-ai/quest-protocol/pr-state";
import { mergeConflicts } from "../pr/base-merge";
import { type GitContext, resolveGitContext } from "../pr/github";
import { REVIEW } from "../quest/context";
import { GitError, git } from "../sys/git";
import { envSessions } from "../sys/session";
import { canonicalModel, sameModel } from "../telemetry/models-record";
import { fetchBase, fetchPull, parseBase, sessionBranch, trackedBase } from "./base";
import { edges } from "./diagnostic";
import {
	ModelUnavailableError,
	passedReason,
	type ReviewerUnavailableError,
	ReviewInputError,
	ReviewOutageError,
	ReviewRefusal,
	type Skip,
	skipFor,
} from "./errors";
import type { ReviewHarness } from "./harness";
import { DIFF_FLAGS, emptyTree, present, rawDiff, requireAttrSource } from "./history";
import { merged, openHydrated, recordedTurns, recounted, requireAnswers } from "./hydrate";
import { baseRules, changedFiles, changedPaths, questOf } from "./instructions";
import { seating } from "./lineup";
import { fill, higher, ladders, type ReviewModel, reviewLadder } from "./models";
import { copyOf, findingRef, mergeOutcomes } from "./outcomes";
import { pinOf, prunePins } from "./pins";
import { BODY_LIMIT, contributorPrompt } from "./prompt";
import { localOpens, type ReducedState, type RoundRecord, reduceRounds, type Session } from "./reducer";
import { reapAbandoned } from "./scratch";
import {
	continues,
	matchesSeat,
	type Open,
	repeats,
	runSeats,
	type Seat,
	type Seated,
	SeatFailure,
	seatsFor,
	sessionIn,
	soleSettler,
	sparable,
} from "./seats";
import { floorPlanned, postedLevel, reviewSize, type Sized } from "./size";
import { extend, findingId, recordedAttempts, reviewed, type Streak, stalled, turnOf } from "./stall";
import { type Checkpoints, continued, holds, landedFor, openStore, type ReviewStore } from "./state";
import {
	type Change,
	EXTRA_SEATS,
	type IdentifiedPull,
	openCount,
	type PostedOn,
	type ReviewDependencies,
	type ReviewOptions,
	type ReviewResult,
	type Round,
	type Spent,
	type Unneeded,
	unread,
} from "./types";
import { digest } from "./values";
import { isolatedSnapshot, partialClone, reapRefs, type Snapshot } from "./worktree";

/** What a run reviews and where its state lives, resolved before its engine starts. */
export interface ReviewTarget extends Omit<Snapshot, "scratch"> {
	/** The run's private tree; absent for an acceptance, which runs no reviewer. */
	scratch?: string;
	/** The caller's repository, for forge lookups and session records. */
	context: GitContext;
	branch: string;
	base: { ref: string; sha: string };
	/** The open PR the run was asked to record on or name, or none. */
	pull?: IdentifiedPull;
	/** What the last finished run on the branch or PR left. */
	saved: ReducedState | undefined;
	/** Whether `--new` skipped a saved state file this quest cannot read. */
	unreadable: boolean;
	/** The prefix of the target's own scratch files, whose directory every review shares. */
	prefix: string;
}

/** What the engine reads of the world, none of which it changes. */
export type EngineDependencies = Omit<ReviewDependencies, "posting" | "identify" | "warn"> & {
	checkpoints?: Checkpoints;
};

/** What to do with a finished run while its target is still locked, once its rounds are saved. */
type Commit<T> = (result: ReviewResult, store: ReviewStore) => T | Promise<T>;

/** A partial clone may be missing blobs the offline merge needs. Don't fetch or treat an unknown merge as clean. */
function localConflicts(checkout: string, head: string, base: string) {
	try {
		return mergeConflicts(checkout, head, base);
	} catch (error) {
		if (!(error instanceof GitError) || !partialClone(checkout)) throw error;
		throw new ReviewRefusal(
			`cannot check for conflicts offline in this partial clone. Fetch the missing objects or review from a full clone.\n${error.message}`,
		);
	}
}

/**
 * Review the checkout's committed branch, or the selected PR, holding its saved state from the read its rounds resume to
 * whatever `commit` does with the result, so a concurrent review of the same target waits rather than overwriting it.
 */
export async function review(options: ReviewOptions, deps: ReviewDependencies): Promise<ReviewResult>;
export async function review<T>(options: ReviewOptions, deps: ReviewDependencies, commit: Commit<T>): Promise<T>;
export async function review(
	options: ReviewOptions,
	deps: ReviewDependencies,
	commit: Commit<unknown> = (result) => result,
): Promise<unknown> {
	const { selected, signal, accept } = options;
	const context = typeof options.root === "string" ? resolveGitContext(options.root) : options.root;
	const checkout = context.root;
	const requireCommitted = () => {
		if (!selected && git(checkout, ["status", "--porcelain"]) !== "")
			throw new ReviewRefusal(
				"the checkout has uncommitted changes; commit them, since only the committed branch is reviewed",
			);
	};
	requireCommitted();

	// A moved acceptance checks the Git version below, once the reviewed head is known.
	if (accept === undefined) requireAttrSource();
	reapAbandoned(deps.env, deps.warn);
	reapRefs(checkout);

	const common = git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	// Only a named PR pins its head. Cleaning up after others never costs this one its review.
	if (selected && deps.closed && accept === undefined)
		await prunePins(checkout, common, deps.closed).catch((error: Error) => {
			if (signal?.aborted) throw error;
			deps.warn?.(`kept the heads of closed PRs: ${error.message}`);
		});

	// The reviewer's sandbox has no network, so the base is fetched first, and the size is read from it.
	// A fetched base's commit is the one the fetch returned; a caller's own fetch left only the tracking ref.
	const base = selected
		? await fetchPull(context, selected, signal)
		: options.fetched
			? { ref: options.base, sha: trackedBase(context, options.base) }
			: await fetchBase(context, options.base, signal);
	const { branch: baseBranch } = parseBase(context, base.ref);
	const branch = selected?.branch ?? sessionBranch(checkout, options.branch, baseBranch);
	const pull = (await (deps.posting ?? deps.identify)?.(context, base.ref, branch, base.sha)) ?? undefined;
	const checkoutHead = selected ? undefined : git(checkout, ["rev-parse", "HEAD"]);
	if (checkoutHead !== undefined && accept === undefined) {
		const conflicts = localConflicts(checkout, checkoutHead, base.sha);
		// The engine still needs a common ancestor for the diff and handles unrelated histories below.
		if (conflicts === null && git(checkout, ["rev-parse", "--is-shallow-repository"]) === "true")
			deps.warn?.(`skipping the conflict check because this shallow clone lacks a common ancestor with ${base.ref}`);
		if (conflicts?.length) {
			const paths = edges(conflicts.map((path) => JSON.stringify(path)).join("\n"));
			throw new ReviewRefusal(
				`HEAD conflicts with ${base.ref}. To review this branch, merge ${base.ref} first and resolve these paths\n${paths}`,
			);
		}
	}
	const store = await openStore(common, branch, pull && { repository: pull.repository, number: pull.number }, {
		own: options.own,
		fresh: options.fresh,
		isolated: selected !== undefined || branch === baseBranch,
		signal,
		warn: deps.warn,
	});
	try {
		// The target may have changed while another review held it, which no reviewer should be paid to learn.
		requireCommitted();
		if (checkoutHead !== undefined && git(checkout, ["rev-parse", "HEAD"]) !== checkoutHead)
			throw new ReviewRefusal(
				"the checkout HEAD changed while waiting for its review lock; rerun from the intended branch",
			);
		if (accept === undefined) await selected?.verify?.(undefined);
		const { saved, prefix, checkpoints } = store;
		const run = (snapshot: Omit<Snapshot, "scratch"> & Partial<Snapshot>, env = deps.env) =>
			runReviewEngine(
				{
					...options,
					target: {
						...snapshot,
						context,
						branch,
						base,
						...(pull && { pull }),
						saved,
						unreadable: store.unreadable,
						prefix,
					},
				},
				{ ...deps, env, checkpoints },
			);
		const result =
			accept === undefined
				? await isolatedSnapshot(checkout, selected?.head ?? checkoutHead!, base.sha, deps.env, run, {
						signal,
						warn: deps.warn,
					})
				: await run({ root: checkout, parent: [checkout, common] });
		store.savePending(result);
		// The PR may have closed meanwhile, and another review dropped the pin before any saved one named it.
		if (selected && accept === undefined)
			git(checkout, ["update-ref", pinOf(selected, selected.head), selected.head], { hooks: false });
		return await commit(result, store);
	} finally {
		store.release();
	}
}

/**
 * Judge a target's head: a round of each of its level's seats ({@link runSeats}), less a second one its earlier round
 * spares ({@link sparable}), or only `--harness`'s, each resuming its session on the branch unless `fresh`. The first
 * failure stops the run. An unavailable or declining reviewer gives way to the next eligible model. The caller saves and
 * records what it returns.
 *
 * The level is the head's size, and never lower than the branch's earlier runs reviewed at.
 */
export async function runReviewEngine(
	options: ReviewOptions & { target: ReviewTarget },
	deps: EngineDependencies,
): Promise<ReviewResult> {
	const {
		root,
		parent,
		context,
		branch,
		base,
		pull: checked,
		saved,
		unreadable: savedUnreadable,
		prefix,
	} = options.target;
	const checkout = context.root;
	const { ref: baseRef, sha: baseSha } = base;
	const pull: PostedOn | undefined =
		checked === undefined ? undefined : { repository: checked.repository, number: checked.number };
	// Read once, before any reviewer spends a round.
	const author = await deps.author?.(context, baseRef, branch);
	const writerPR = pull !== undefined && author?.writer === true;
	const { reviews, draws } = ladders(deps.env);
	const contributor = author && !author.writer ? { login: author.login, body: author.body } : null;
	// A body no reviewer could read whole would fail every security pass, so it is refused before any round is spent,
	// and before an acceptance, whose rounds read an earlier body, could publish a status for it.
	if (contributor !== null && contributor.body.length > BODY_LIMIT)
		throw new ReviewRefusal(
			`${contributor.login}'s PR body is ${contributor.body.length} characters, over the security pass's limit of ${BODY_LIMIT}, so no reviewer ran; shorten it to at most ${BODY_LIMIT} (the author, or a maintainer taking the PR over) and review again`,
		);
	// The PR's own record names its size, so the author passes no flag for it.
	const record = await deps.models?.(context, baseRef, branch);
	const resolved = reviewSize(root, baseSha, branch, record);
	// A named reviewer runs alone, as for a repository whose instructions name its own.
	const auto = options.harness === undefined;
	// Drawn from the PR, so every host reviews it the same way; a branch with no PR yet draws none.
	const drawKey = pull && `${pull.repository}#${pull.number}`;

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
	const floor = higher(prior?.floor.level ?? SIZES[0], postedLevel(progress) ?? SIZES[0]);
	const sessions = options.fresh ? [] : (prior?.sessions ?? []);
	const own = localOpens(prior?.sessions ?? []);
	const turns = prior?.turns ?? new Set<string>();
	const elsewhere =
		pull === undefined || options.fresh || options.accept !== undefined
			? { opens: options.fresh ? [] : own, settled: [], added: [] }
			: merged(progress, pull, own, turns, contributor !== null);
	const { opens } = elsewhere;
	if (opens.length > 0 && (elsewhere.settled.length > 0 || elsewhere.added.length > 0))
		requireAnswers(opens, options.responses, `${prefix}.shown`);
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
		throw new ReviewRefusal(`HEAD shares no history with ${baseRef}`);
	}
	const change: Change = { base: baseRef, mergeBase, head, empty: emptyTree(root) };
	// An exact repeat already holds the planned floor. A moved head must meet today's full sizing rules.
	// Keep the actual reviewed head even after posting, so retrying a failed attestation checks the same rounds.
	const reviewedHead = options.accept === undefined ? head : (prior?.floor.head ?? head);
	const moved = reviewedHead !== head;
	const resize = options.accept === undefined || moved;
	if (moved) requireAttrSource();
	const sized = resize ? floorPlanned(root, resolved, change, options.size, floor) : resolved;

	const { files, rules, guarded, docsOnly } = baseRules(root, baseSha, mergeBase, head);
	const orchestrator = orchestratorDecisions(commitReader((args) => git(root, args), baseSha));
	// Two reviewers read untrusted code and a guarded change at every size, and no later round skips one.
	const both = contributor !== null || guarded !== null;

	let level = levelAt(sized.size);
	// Keep a PR whose saved Claude session already reviewed below xhigh (pre-pilot, pre-PR, or replaced PR) out of both
	// arms; genuine Arm A later rounds still stay in A via the earliest-real-draw rule in `reviews.sql`.
	const alreadyReviewed = sessions.some((session) => session.reviewer === "claude" && session.last.effort !== "xhigh");
	// Only identified PRs at a pilot level record a draw or a deliberate exclusion, as on a host that draws none.
	const drawn = (at: Size) => {
		if (drawKey === undefined || !REVIEW_OPUS_XHIGH.sizes.includes(at)) return null;
		const enrolled =
			writerPR &&
			!both &&
			!docsOnly &&
			!alreadyReviewed &&
			auto &&
			options.model === undefined &&
			options.effort === undefined &&
			draws.reviewer;
		return enrolled ? drawExperiment(REVIEW_OPUS_XHIGH, drawKey) : EXCLUDED;
	};
	const arm = drawn(level);
	const opusXhigh = arm === "B";
	if (options.fresh) {
		// Only the unrelated pre-PR state can be discarded freely. Foreign turns belong to this PR.
		const local = unclaimed ? [] : own;
		const { opens: discarding, unreadable: hydratedUnreadable } =
			pull === undefined
				? { opens: local, unreadable: undefined }
				: openHydrated(progress, pull, local, turns, contributor !== null);
		const unreadable = savedUnreadable || hydratedUnreadable !== undefined;
		if (savedUnreadable && envSessions(deps.env).length && deps.env.QUEST_USER_ASKED !== "1")
			throw new ReviewRefusal(
				"--new would discard an unreadable saved review whose findings and decisions cannot be recovered. Prefix QUEST_USER_ASKED=1 only if the user explicitly asked to discard or recover it.",
			);
		// Foreign rounds have no head. Check the whole host ladder, even for --harness.
		// An unreadable finding blocks --responses, leaving an authorized reset as the only recovery.
		if (contributor && !hydratedUnreadable) {
			const { models } = reviewLadder(reviews, level, both, docsOnly, opusXhigh);
			for (const open of discarding) {
				if (open.head !== undefined && open.head !== head) continue;
				const reviewer = soleSettler(open);
				if (reviewer && models.some(({ harness }) => harness === reviewer))
					throw new ReviewRefusal(
						`--new cannot discard a contributor's Security pass: finding while ${reviewer} is listed on this host at level ${level}. Fix it on a new commit or respond with --responses.`,
					);
			}
		}
		if ((discarding.length || unreadable) && envSessions(deps.env).length && deps.env.QUEST_USER_ASKED !== "1")
			throw new ReviewRefusal(
				"--new would discard open findings. Fix or refute them with --responses, or prefix QUEST_USER_ASKED=1 only if the user explicitly asked to discard them or recover an unseated reviewer.",
			);
	}

	// The reviewers holding a contributor's security findings, which no other settles.
	const owed = new Set(contributor === null ? [] : opens.flatMap((open) => soleSettler(open) ?? []));

	// Accepting runs no reviewer, so it picks none. Otherwise the flags and missing `--responses` are
	// checked before any reviewer starts.
	if (options.accept === undefined)
		plan(fill(seating(reviews, level, options, both, docsOnly, owed, opusXhigh).ladder, () => true));

	// Digests of content only, so a base that moved without changing them restates nothing.
	const given = {
		instructions: digest(JSON.stringify(files)),
		body: contributor === null ? null : digest(contributor.body),
		// With the diffs' form, so a session that read the change some other way, which config or attributes could
		// shape, reviews it whole again instead of resuming.
		rules: digest(
			JSON.stringify([
				REVIEW,
				rules,
				DIFF_FLAGS,
				// The body is shown afresh each round, so editing it restarts no session.
				contributor === null ? null : contributorPrompt({ login: contributor.login, body: "" }),
			]),
		),
	};
	const queued = (session: Spent) => deps.queue({ ...session, branch, cwd: checkout });

	// Every decision the branch flagged, which `--new` keeps too, since only the maintainer's pick settles one.
	const decided = prior?.decisions ?? [];
	/** The gates the head trips, when each of `rounds` judged them. */
	const attestedGates = (rounds: readonly Round[], state: ReducedState) =>
		rounds.length > 0 && rounds.every((round) => round.askFirst !== undefined) ? { askFirst: state.askFirst } : {};
	const shared = {
		root,
		parent,
		branch,
		alone: !auto,
		base,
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
		requireAttestation: options.ifNeeded === true && writerPR,
		dir: dirname(prefix),
		env: deps.env,
		transport: deps.transport,
		queued,
		fresh: options.fresh === true,
		...(deps.checkpoints && { checkpoints: deps.checkpoints }),
	};
	let replay: ReviewResult["moved"];
	// Accepting runs no reviewer: it repeats each reviewer's last round of this diff, whose open findings it accepts.
	if (options.accept !== undefined) {
		const acceptedBy = options.acceptedBy ?? "maintainer";
		if (acceptedBy === "orchestrator") {
			if (!orchestrator)
				throw new ReviewRefusal(
					`--orchestrator acceptance requires [repo] decisions = "orchestrator" in ${baseRef}'s quest.toml`,
				);
			if (!author?.writer)
				throw new ReviewRefusal("--orchestrator cannot accept findings without verified writer access");
			if (guarded !== null)
				throw new ReviewRefusal(`--orchestrator cannot accept findings on this PR, since ${guarded}`);
			const changed = changedPaths(root, mergeBase, head);
			const blocked =
				(changed.some((path) => /(?:^|\/)quest\.toml$/.test(path)) ? "quest.toml" : null) ??
				(instructionReason(changed) !== null ? "agent rules, skills, or context" : null) ??
				((prior?.askFirst ?? []).includes("trust_boundary") ? "trust boundaries" : null) ??
				((prior?.askFirst ?? []).includes("irreversible") ? "irreversible operations" : null);
			if (blocked !== null)
				throw new ReviewRefusal(`--orchestrator cannot accept findings on a PR that changes ${blocked}`);
			const drops = questDropReason(changedFiles(root, mergeBase, head), branch);
			if (drops !== null) throw new ReviewRefusal(`--orchestrator cannot accept findings on this PR, since ${drops}`);
		}
		// Only the last reviewed head can supply a moved acceptance. Never mix seats from different diffs, nor bring back
		// the seat that head passed without.
		// Two remotes may fetch from one repository, so the base is matched by its branch, not by this clone's name for it.
		const baseBranch = parseBase(context, baseRef).branch;
		const read = sessions.filter(
			({ last }) => last.head === reviewedHead && parseBase(context, last.base.ref).branch === baseBranch,
		);
		const unneeded = read.find((session) => session.unneeded)?.unneeded;
		const accepting = read.filter((session) => session.seat === undefined || session.seat !== unneeded?.seat);
		const from = accepting[0]?.mergeBase;
		if (from === undefined || accepting.some((session) => session.mergeBase !== from) || (!moved && from !== mergeBase))
			throw new ReviewRefusal(
				`no round reviewed ${head} against ${baseRef} from ${mergeBase}; review it before accepting its findings, or name the PR if it merges into another branch`,
			);
		if (accepting.some((session) => session.given.body !== given.body))
			throw new ReviewRefusal(
				`the PR body changed since ${reviewedHead} was last reviewed; review it again before accepting its findings`,
			);
		const retry =
			"review the same target again only if the user picks another round" +
			(opens.length > 0 ? ", with --responses <file> answering each open finding" : "");
		let original: ReviewResult["moved"];
		if (moved) {
			if (!author) throw new ReviewRefusal(`cannot verify writer access for the PR author; ${retry}`);
			if (!author.writer) throw new ReviewRefusal(`a contributor's new head needs its own security pass; ${retry}`);
			if (accepting.some(({ given: old }) => old.instructions !== given.instructions || old.rules !== given.rules))
				throw new ReviewRefusal(`the review rules, diff settings, base instructions or REVIEW.md changed; ${retry}`);
			if (
				!present(root, reviewedHead) ||
				!present(root, from) ||
				rawDiff(root, from, reviewedHead) !== rawDiff(root, mergeBase, head)
			)
				throw new ReviewRefusal(`the change differs from the last reviewed head; ${retry}`);
			original = { head: reviewedHead, mergeBase: from };
		}
		const last = accepting.map((session) => session.last);
		if (last.some(unread)) throw new ReviewRefusal("an unread round cannot be accepted; review the head again");
		// Use the largest size among the current sizing and the rounds being accepted, so a `--size L` run cannot be
		// accepted with a smaller default size that skips a seat it requires. Rounds that all ran at `--size` keep it, as
		// it overrides the current sizing and an acceptance takes no flag to repeat it.
		// Reported too, since the rounds were reviewed at it, as at a planned size this run does not read.
		const reviewedAt = last.map<Sized>((round) => ({ size: round.size, from: round.sizeFrom }));
		const acceptSized = [...(reviewedAt.every(({ from }) => from === "--size") ? [] : [sized]), ...reviewedAt].reduce(
			(max, each) => (SIZES.indexOf(each.size) > SIZES.indexOf(max.size) ? each : max),
		);
		level = levelAt(acceptSized.size);
		const required = reviewLadder(reviews, level, both, docsOnly).seats;
		requireAcceptanceSeats(accepting, level, required, unneeded, retry);
		const outstanding = accepting.flatMap((session) =>
			session.last.findings.map((finding, index) => ({
				finding,
				round: session.last,
				index,
				copy: copyOf(session, index),
			})),
		);
		if (outstanding.length === 0)
			throw new ReviewRefusal(`no finding is open on ${head}, so there is nothing to accept`);
		if (acceptedBy === "orchestrator" && outstanding.some(({ finding }) => securityFinding(finding.title)))
			throw new ReviewRefusal("--orchestrator cannot accept open Security pass findings");
		const state = reduceRounds([
			...(prior?.records ?? []),
			{
				kind: "accept",
				at: Date.now(),
				head,
				mergeBase,
				level,
				pull,
				reason: options.accept,
				acceptedBy,
				moved: original,
				seats: accepting.map(({ reviewer, seat }) => ({ reviewer, seat })),
			},
		]);
		return {
			rounds: last.map((round) => ({ ...round, usage: [], unchanged: true })),
			...(unneeded && { unneeded }),
			tallies: state.tallies,
			level,
			skipped: [],
			branch,
			head,
			base,
			sized: acceptSized,
			...(pull && { pull }),
			accepted: options.accept,
			acceptedBy,
			...(orchestrator && { orchestratorDecisions: true }),
			...(decided.length > 0 && { decisions: decided }),
			...attestedGates(last, state),
			...(original && { moved: original }),
			...(prior?.runSeat && { runSeat: prior.runSeat }),
			...(contributor && { body: contributor.body }),
			outcomes: prior?.pending ?? [],
			deferred: outstanding.map(({ round, index, copy }) => ({ finding: findingRef(round, index + 1), copy })),
			state,
		};
	}

	const lineup = seating(reviews, level, options, both, docsOnly, owed, opusXhigh);
	const required = reviewLadder(reviews, level, both, docsOnly, opusXhigh).seats;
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
		if (lineup.named !== undefined && seated[0] !== lineup.named) throw failed(lineup.named)!;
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
		...(arm !== null && { experiments: { [REVIEW_OPUS_XHIGH.id]: arm } }),
		passed: order.slice(0, Math.max(0, order.indexOf(entry))).flatMap((each) => {
			const reason = passedReason(failed(each));
			return reason === null ? [] : [{ harness: each.harness, model: each.model, effort: each.effort, reason }];
		}),
	});
	const seats = plan(seat());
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
	// Keep a continuing Seat-2 backup when the preferred reviewer has recovered. A fresh reviewer must not displace
	// the reviewer that already owns the incremental Seat-2 session.
	if (
		spare === undefined &&
		second !== undefined &&
		auto &&
		(second.session === undefined || !continues(shared, second)) &&
		!owed.has(second.reviewer.harness) &&
		second.settles.length === 0
	) {
		const sticky = order
			.filter(
				(reviewer) => reviewer.harness !== pick.reviewer.harness && !sameModel(reviewer.model, pick.reviewer.model),
			)
			.filter((reviewer) => failed(reviewer) === undefined)
			.map((reviewer): Seat => ({ ...second, reviewer, session: sessionIn(sessions, reviewer, second.seat) }))
			.find((candidate) => candidate.session !== undefined && continues(shared, candidate));
		if (sticky !== undefined) seats[1] = sticky;
	}
	// A round of this very change repeats for free, so it counts as run.
	const running = spare && !repeats(shared, spare) ? [pick] : seats;
	let done: Seated[];
	// A replay has one source diff, which every seat read but one spared.
	const source = pick.session;
	const replayable = (each: Seat) => {
		const previous = each.session;
		return (
			previous?.last.head === source!.last.head &&
			previous.mergeBase === source!.mergeBase &&
			previous.given.body === given.body &&
			previous.last.findings.length === 0 &&
			matchesSeat(shared, each)
		);
	};
	if (
		source &&
		source.last.head !== head &&
		seats.length === required &&
		opens.length === 0 &&
		(pull === undefined || writerPR) &&
		recounted(prior?.tallies ?? [], elsewhere).every((tally) => openCount(tally) === 0) &&
		replayable(pick) &&
		seats.every((each) => replayable(each) || each === spare) &&
		present(root, source.mergeBase) &&
		rawDiff(root, source.mergeBase, source.last.head) === rawDiff(root, mergeBase, head)
	) {
		replay = { head: source.last.head, mergeBase: source.mergeBase };
		done = seats.filter(replayable).map(({ session }) => ({
			at: session!.at,
			started: session!.at,
			round: { ...session!.last, size: sized.size, sizeFrom: sized.from, usage: [], unchanged: true },
		}));
	} else {
		try {
			done = await runSeats(
				{ ...shared, scratch: options.target.scratch!, level, routing },
				running,
				options.responses,
				options.signal,
				(failedSeat, error) => {
					if (!(error instanceof ModelUnavailableError)) down.set(error.harness, error);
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
	// Append only after every required seat finished. All seats share the same pre-run finding numbers.
	const records: RoundRecord[] = [...(prior?.records ?? [])];
	const at = Date.now();
	const inherited = !prior && saved?.pending.length ? saved.pending : undefined;
	if (options.fresh || inherited)
		records.push({ kind: "reset", at, droppedTurns: options.fresh ? recordedTurns(progress) : [], inherited });
	if (elsewhere.settled.length || elsewhere.added.length)
		records.push({
			kind: "externalSettled",
			at,
			settled: elsewhere.settled.map(({ number }) => number),
			added: elsewhere.added.map(({ holder, finding, copy }) => ({ holder, finding, copy: copy! })),
		});
	for (const { round, started, at: finished } of done) {
		const seat = { level, pull, alone: !auto, ...(!round.seat && unneeded && { unneeded }) };
		if (round.unchanged) {
			const { reviewer, seat: role, head, base, size, sizeFrom } = round;
			records.push({
				kind: "stamp",
				...seat,
				at,
				replay: replay !== undefined,
				round: { reviewer, seat: role, head, base, size, sizeFrom },
			});
		} else records.push({ kind: "round", ...seat, at: finished, started, round, given, mergeBase });
	}
	const state = reduceRounds(records);
	const { tallies, decisions, runSeat } = state;
	const rounds = done.map(({ round }) => round);
	const stallReason = rounds.some(({ findings }) => findings.length > 0)
		? await stallOf(state, { rounds, opens, progress, writers: shared.writers, pull: checked }, deps)
		: null;
	return {
		rounds,
		...(unneeded ? { unneeded } : rounds.length < required && { partial: true }),
		tallies,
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
		...attestedGates(rounds, state),
		...(pull && { pull }),
		...(orchestrator && { orchestratorDecisions: true }),
		...(guarded !== null && { guarded: true }),
		...(contributor && { body: contributor.body }),
		outcomes: mergeOutcomes(state.pending, state.superseded),
		state,
	};
}

/**
 * Why the review stalled with this run's `rounds`, which left findings open, or null. The attempts on the forge are the
 * cross-host source of truth; the clone's own log stands in where none can be read.
 */
async function stallOf(
	state: ReducedState,
	run: {
		rounds: readonly Round[];
		opens: readonly Open[];
		progress: PullProgress | null;
		writers: readonly WriterComment[];
		pull: IdentifiedPull | undefined;
	},
	deps: EngineDependencies,
): Promise<string | null> {
	const told = Math.max(...run.writers.map(({ at }) => Date.parse(at)), -Infinity);
	const local = (since: number) => state.streak.filter(({ at }) => at! > since).length;
	if (run.progress === null || run.progress.attempts.length === 0) return stalled(state.streak, local(told));
	const known = new Set(recordedTurns(run.progress));
	// The forge holds no copy of a round this clone never posted, so a carry names the posted copy it stands for.
	const posted = ({ copy }: Open) => (copy === null ? undefined : findingId(copy));
	const streak = [
		...recordedAttempts(run.progress.attempts),
		...(run.rounds.every((round) => known.has(turnOf({ harness: round.reviewer, ...round })))
			? []
			: [reviewed(run.rounds, run.opens, posted)]),
	].reduce(extend, [] as Streak);
	if (run.pull !== undefined && deps.stallSince !== undefined && stalled(streak) !== null) {
		// GitHub refusing its statuses leaves this clone's own count.
		const failures = await deps.stallSince(run.pull).catch(() => null);
		if (failures !== null) return stalled(streak, failures + 1);
	}
	const answered = Math.max(state.acceptedAt ?? -Infinity, told);
	return stalled(streak, answered === -Infinity ? undefined : Math.max(1, local(answered)));
}

/** A resized or lone review cannot supply an absent seat, even if another track still holds its old round. */
export function requireAcceptanceSeats(
	accepting: readonly Session[],
	level: Size,
	required: number,
	unneeded: Unneeded | undefined,
	retry: string,
): void {
	// Two levels may seat the same number of reviewers. Check their actual levels before counting seats.
	const below = accepting.find((session) => !session.alone && SIZES.indexOf(session.level) < SIZES.indexOf(level));
	if (below !== undefined)
		throw new ReviewRefusal(`a head at level ${level} was last reviewed at level ${below.level}; ${retry}`);
	const missing = EXTRA_SEATS.slice(0, required - 1).find(
		(seat) => seat !== unneeded?.seat && !accepting.some((round) => round.seat === seat),
	);
	if (missing !== undefined)
		throw new ReviewRefusal(
			`a head at level ${level} needs its ${missing} reviewer's round before its findings are accepted; ${retry}`,
		);
	if (required > 1 && !accepting.some((session) => session.seat === undefined && !session.alone))
		throw new ReviewRefusal("the level's first reviewer must review this head without --harness before acceptance");
}
