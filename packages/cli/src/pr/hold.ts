// `quest pr hold`, `ready`, `land`, and `release`: one session works on a PR at
// a time. It holds the `quest:active` label, and the ID of the timeline event
// that added the label is its hold token, since sessions often share an account.
// GitHub records no event for adding a label already there, so two sessions adding
// it at once see one token; the earliest claim comment naming that token owns it.
// `quest pr land` takes no label: the pinned auto-merge or merge-queue entry it creates is the queue signal.

import { randomUUID } from "node:crypto";
import { refused as causedByRefused } from "@kixel-ai/quest-core/caused";
import {
	type Hold,
	type LandingReceipt,
	type Method,
	type PullRequest,
	Refusal,
	type Repository,
} from "@kixel-ai/quest-core/forge";
import {
	ACTIVE_LABEL,
	AWAITING_PICK_LABEL,
	type EndedHold,
	type HoldEnds,
	heldToken,
	holdClaim,
	holdClaimNonce,
	latestHold,
} from "@kixel-ai/quest-core/hold";
import { issueReferences } from "@kixel-ai/quest-core/issues";
import { landPickComment } from "@kixel-ai/quest-core/land-pick";
import {
	afkUnsure,
	handedBack,
	hasActionWait,
	openMaintainerWaits,
	reviewRefused,
	unreadable,
	withoutHandBack,
} from "@kixel-ai/quest-core/pr-body";
import {
	evaluatePr,
	type LandFacts,
	orchestratorSettlesReview,
	type PrBlocker,
	pickNeeded,
	QUEUE_CHECK,
	REVIEW_CONTEXT,
	titlePolicy,
	titleRefused,
	UNATTESTED,
} from "@kixel-ai/quest-core/pr-policy";
import { formatFinding } from "@kixel-ai/quest-core/rules";
import { commitCheckContexts, currentChecks } from "@kixel-ai/quest-github/checks";
import {
	ALLOWS,
	GitHub,
	type GitHubDependencies,
	GitHubGraphQLError,
	type GitHubReader,
	METHOD_NAMES,
	type ObjectValue,
	object,
	repositoryPath,
	requirements,
	string,
} from "@kixel-ai/quest-github/client";
import { headFiles } from "@kixel-ai/quest-github/files";
import {
	ago,
	type LabelEvent,
	type LabelIds,
	readSnapshot,
	type Snapshot,
	starterHeld,
} from "@kixel-ai/quest-github/hold";
import { cleanAutoMergeRefusal, immediateMerge, queueHead } from "@kixel-ai/quest-github/merge";
import { contributorClearance, pathProtected, unreviewedProtected } from "@kixel-ai/quest-github/review-trust";
import { describe, landPicked, landUnreviewed, readSignals } from "@kixel-ai/quest-github/signals";
import { classifyCheck } from "@kixel-ai/quest-github/status";
import { patchBody } from "./body";
import { gitHubWriteToken } from "./github";
import { enqueue } from "./land";
import type { LandingCheck, LandingHead } from "./landed";
import { baseDecisions, baseTitles, needsFilePick, readGates, readLandingFacts } from "./landing-gates";
import { retire } from "./retire";
import type { SessionHold, SessionRecord } from "./session-holds";

export type RepositoryReader = (repository: Repository) => Promise<GitHubReader>;

/** A bot head is otherwise blocked only because GitHub has not indexed its push activity yet. */
export class ActivityUnlistedRefusal extends Refusal {}

/** How {@link take} takes a PR it holds no token for. */
export interface TakeOptions {
	/** Take a draft its starter still holds. */
	takeover?: boolean;
	/** Take only a hold whose session these prove ended. */
	ended?: HoldEnds;
	/** Take a PR its merge queue is testing, though working on it cancels that build. */
	interruptQueue?: boolean;
	/** The calling session's record of its hold on the PR, whose hold it keeps, or finishes taking after a crash. */
	record?: SessionRecord | null;
	/** Called with the PR's URL, repository ID, and head branch once this session may work on it. */
	taken?(pull: { url: string; repositoryId: number; branch: string }): void;
}

/** Take `pr`, keep the hold `token` names, or skip the label for a fork author who cannot set it. */
export async function take(
	pr: PullRequest,
	token: string | null,
	deps: GitHubDependencies,
	options: TakeOptions = {},
	reader?: RepositoryReader,
): Promise<Hold | null> {
	const { record = null, taken } = options;
	const labels = new Labels(pr, deps, true, reader === undefined ? undefined : await reader(pr), reader);
	const snapshot = await labels.read();
	open(snapshot);
	let kept = record?.read() ?? null;
	if (kept?.voided && heldToken(snapshot, ACTIVE_LABEL) !== kept.voided.id)
		await labels.retract(snapshot.url, kept.voided);
	if (kept !== null && kept.token !== null && heldToken(snapshot, ACTIVE_LABEL) !== kept.token) {
		// Released by another command, or taken over since.
		record?.drop();
		kept = null;
	}
	const mine = token ?? (kept?.handedOff ? null : (kept?.token ?? null));
	if (mine !== null) {
		const hold = keep(snapshot, mine, deps.now());
		if (!options.interruptQueue) await untested(labels.reader, pr, snapshot, token === null ? "" : " --token <token>");
		await disarm(labels.github, snapshot, deps.warn);
		// A session and its sub-agents share this record, so a hold given to one stays only its token's.
		const handedOff = kept?.handedOff ?? false;
		record?.save({ token: mine, nonce: null, after: null, handedOff });
		if (handedOff)
			deps.warn(`this session handed off its hold on ${snapshot.url}, so pass --token to each command that acts on it`);
		else if (token === null)
			deps.warn(
				`kept the hold on ${snapshot.url} that this session or one of its sub-agents took; if another agent of it is at work there, stop`,
			);
		taken?.(snapshot);
		return hold;
	}
	try {
		return await claim(labels, snapshot, kept?.token === null ? kept : null, options, deps);
	} catch (error) {
		// Any other failure may have added the label, so its record stays for a retry to finish the take.
		if (error instanceof Refusal && !record?.read()?.token) {
			// An interrupted takeover left its claim, and without this record nobody could tell that it was abandoned.
			const voided = kept?.nonce ? snapshot.events.find(({ id }) => id === kept.after) : undefined;
			if (voided) await labels.withdraw(`${takeoverOf(voided.id)}.${kept!.nonce}`, voided.time);
			record?.drop();
		}
		if (!(error instanceof Refusal))
			throw new Error(
				`${error instanceof Error ? error.message : String(error)}; ${ACTIVE_LABEL} may already be on ${snapshot.url}, so rerun quest pr hold in this session or read its token with quest pr status`,
				{ cause: error },
			);
		throw error;
	}
}

/** Take the PR `snapshot` shows for a session without a hold on it, finishing the take `pending` recorded, if any. */
async function claim(
	labels: Labels,
	snapshot: Awaited<ReturnType<typeof readSnapshot>>,
	pending: SessionHold | null,
	{ takeover, ended, interruptQueue, record, taken }: TakeOptions,
	deps: GitHubDependencies,
): Promise<Hold | null> {
	const nonce = pending?.nonce ?? randomUUID();
	/** Record the take before it changes GitHub, including the event an earlier hold's label came from. */
	const intend = (read: Snapshot, voided?: LabelEvent) => {
		const after = latestHold(read.events, ACTIVE_LABEL)?.id ?? null;
		record?.save({ token: null, nonce, after, handedOff: false, voided });
	};
	const lost = () =>
		new Refusal(`${snapshot.url} changed hands just now, so another session may hold it; stop and report it`);

	// An earlier try may have added this label. Its claim, not the label, settles whose it is.
	// A pending removal reuses its takeover nonce, but it has not yet tried to add a replacement label.
	let ours =
		pending && !pending.voided && snapshot.labels.length > 0 ? latestHold(snapshot.events, ACTIVE_LABEL) : undefined;
	if (ours?.id === pending?.after) ours = undefined;
	if (ours === undefined) {
		if (!interruptQueue) await untested(labels.reader, labels.pr, snapshot);
		if (ended) {
			const previous = await endedHold(snapshot, ended);
			// Reread, since the lookup took time in which another session may have taken it.
			const key = snapshot.held?.key;
			snapshot = await labels.read();
			open(snapshot);
			if (snapshot.held?.key !== key) throw lost();
			if (snapshot.labels.length > 0) {
				const voided = latestHold(snapshot.events, ACTIVE_LABEL)!;
				intend(snapshot, voided);
				// GitHub cannot remove a label only while a given event's, so whoever claims this takeover first may.
				const subject = takeoverOf(voided.id);
				if (!(await labels.contest(subject, nonce, voided.time))) throw lost();
				snapshot = await labels.read();
				if (heldToken(snapshot, ACTIVE_LABEL) !== voided.id) {
					await labels.withdraw(`${subject}.${nonce}`, voided.time);
					throw lost();
				}
				await letGo(labels, snapshot, voided.id);
				snapshot = await labels.read();
			}
			deps.warn(
				`took ${snapshot.url} over from ${previous.harness} session ${previous.session} on host ${previous.host}, found gone at ${previous.at}; ` +
					"its checkout there may hold unpushed work, so report it and leave it untouched",
			);
		}
		unheld(snapshot, undefined, deps.now(), takeover || ended !== undefined);
		if (snapshot.forkAuthorWithoutLabels) {
			deps.warn(`${snapshot.url}: you cannot label your fork PR upstream, so you are continuing without a hold`);
			taken?.(snapshot);
			return null;
		}
		await disarm(labels.github, snapshot, deps.warn);
		// An event read before labeling belongs to an earlier hold, so it never names this one.
		intend(snapshot);
		const before = new Set(snapshot.events.map(({ id }) => id));
		const newestBefore = Math.max(...snapshot.events.map(({ time }) => time), -Infinity);
		const added = (events: LabelEvent[]) => {
			// GitHub timestamps timeline events to whole seconds. When a new label shares that
			// second with the last event we saw, the timeline's order and event IDs distinguish it.
			let lastBefore = -1;
			for (const [index, event] of events.entries()) if (before.has(event.id)) lastBefore = index;
			return latestHold(
				events.filter(
					(event, index) =>
						!before.has(event.id) && (event.time > newestBefore || (event.time === newestBefore && index > lastBefore)),
				),
				ACTIVE_LABEL,
			);
		};
		ours = added(await labels.add(snapshot, ACTIVE_LABEL));
		if (!ours) {
			const reread = await labels.read().catch((error: unknown) => {
				throw new Error(
					`${error instanceof Error ? error.message : String(error)}; ${ACTIVE_LABEL} may already be on ${snapshot.url} from this attempt, but its hold token could not be read, so stop and report it`,
					{ cause: error },
				);
			});
			ours = added(reread.events);
		}
		if (!ours) throw new Error(`added ${ACTIVE_LABEL} to ${snapshot.url}, but its timeline does not show it`);
	}
	const { id: token, time } = ours;
	const won = await labels.contest(token, nonce, time);
	// Read after the claims: a hold released before they were read has already taken its label off.
	const current = await labels.read();
	if (!won) throw new Refusal(holder(current, ACTIVE_LABEL, deps.now()));
	if (heldToken(current, ACTIVE_LABEL) !== token) {
		await labels.withdraw(`${token}.${nonce}`, time);
		throw lost();
	}
	record?.save({ token, nonce: null, after: null, handedOff: false });
	if (pending) {
		if (!interruptQueue) await untested(labels.reader, labels.pr, current);
		await disarm(labels.github, current, deps.warn);
	}
	taken?.(current);
	return { label: ACTIVE_LABEL, token };
}

/** What a session claims to take over the ended hold `token` names. */
const takeoverOf = (token: string) => `${token}.takeover`;

/** Merge queue entry states in which GitHub is building or merging the PR, which removing it would throw away. */
const TESTING = ["AWAITING_CHECKS", "MERGEABLE", "LOCKED"];

/**
 * Refuse a PR its queue is testing, whether the base's merge queue or `quest land`'s, since the push or disabled
 * auto-merge that follows a hold cancels the build. One whose head already failed a check needs the fix instead.
 */
export async function untested(github: GitHubReader, pr: PullRequest, snapshot: Snapshot, token = ""): Promise<void> {
	const { url, head, queueState, autoMerge } = snapshot;
	const native = queueState !== null && TESTING.includes(queueState);
	if (!native && !autoMerge) return;
	const { checks } = await currentChecks(github, pr, head, await commitCheckContexts(github, pr, head));
	const own = (check: ObjectValue) => check.name === QUEUE_CHECK;
	// `quest land` shows a pick it is building as this check in progress on the picked head.
	if (!native && !checks.some((check) => own(check) && check.status === "IN_PROGRESS")) return;
	if (checks.some((check) => !own(check) && classifyCheck(check).outcome === "failing")) return;
	throw new Refusal(
		`${url} head ${head} is testing in ${native ? `the merge queue (${queueState})` : "quest land's queue"}, and working on it now would cancel that build; ` +
			`leave auto-merge on, push nothing, and run quest wait land ${url}, then quest pr hold ${url} if the queue drops it. ` +
			`Only when the user explicitly asks to cancel the build, run QUEST_USER_ASKED=1 quest pr hold ${url}${token} --interrupt-queue`,
	);
}

/** Turn auto-merge off, so a push made while working on the PR never lands before its review. */
export async function disarm(github: GitHub, snapshot: Snapshot, warn: (message: string) => void): Promise<void> {
	if (!snapshot.autoMerge) return;
	await github.graphql(
		"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
		{ id: snapshot.id },
	);
	warn(`${snapshot.url}: turned auto-merge off, so nothing lands while you work on it`);
}

/** The ended session behind the hold on `snapshot`, or a refusal saying why it cannot be proven ended. */
async function endedHold(snapshot: Snapshot, ends: HoldEnds): Promise<EndedHold> {
	const refuse = (why: string) =>
		new Refusal(
			`${snapshot.url} was not taken over: ${why}, so taking over its hold is the user's choice. Once they approve, run ${snapshot.labels.length > 0 ? `quest pr release ${snapshot.url} --token <token>, with the token quest pr status shows, then quest pr hold ${snapshot.url}` : `quest pr hold ${snapshot.url} --takeover=starter`}`,
		);
	if (snapshot.held === null) throw refuse("no hold whose taking GitHub still lists is on it");
	const [end] = await ends([snapshot.held]);
	if (!("ended" in end!)) throw refuse(end!.unknown);
	return end.ended;
}

function landingHead(pr: PullRequest, snapshot: Snapshot, token: string): LandingHead {
	const repository = `${pr.owner}/${pr.repo}`;
	return {
		remote: `https://github.com/${repository}.git`,
		base: snapshot.base,
		branch: snapshot.branch,
		sha: snapshot.head,
		token,
		repository,
		closing: issueReferences(snapshot.body, repository, true),
	};
}

function changedClosures(head: LandingHead, fresh: Snapshot): boolean {
	const closing = issueReferences(fresh.body, head.repository, true);
	return closing.size !== head.closing.size || [...closing].some((issue) => !head.closing.has(issue));
}

/**
 * Check the pushed head before marking a draft ready and dropping a settled Waiting section; `cleared` is whether
 * there was one to drop.
 */
export async function finish(
	pr: PullRequest,
	token: string | null,
	deps: GitHubDependencies,
	check: LandingCheck,
	reader?: RepositoryReader,
): Promise<{ hold: Hold | null; cleared: boolean }> {
	const labels = new Labels(pr, deps, true, reader === undefined ? undefined : await reader(pr), reader);
	const ownership = (pull: Snapshot) => {
		open(pull);
		if (token !== null) return keep(pull, token, deps.now());
		// The starter can ready its own draft without taking a label.
		const label = pull.labels[0];
		if (label !== undefined) throw new Refusal(holder(pull, label, deps.now()));
		return null;
	};
	const settled = (body: string) => {
		const complex = unreadable(body);
		if (complex !== null) throw new Refusal(`${snapshot.url}: ${complex}, then run quest pr ready again`);
		const review = reviewRefused(body);
		if (review) throw new Refusal(`${snapshot.url}: ${review}`);
		const waits = openMaintainerWaits(body);
		if (waits.length > 0)
			throw new Refusal(
				`${snapshot.url} still waits on the maintainer in ## Waiting:\n${waits.map((wait) => `- ${wait}`).join("\n")}\ncheck off each one that is settled as "- [x]", keeping the section, then run quest pr ready again`,
			);
	};
	const snapshot = await labels.read();
	const hold = ownership(snapshot);
	let cleared = false;
	const ready = async () => {
		validCausedBy(snapshot);
		await validTitle(labels.reader, pr, snapshot);
		settled(snapshot.body);
		const head = landingHead(pr, snapshot, await gitHubWriteToken(deps));
		const findings = await check(head);
		if (findings.length)
			throw new Refusal(
				`${snapshot.url} head ${head.sha} fails quest check against ${head.base}:\n${findings.map(formatFinding).join("\n")}\nfix the PR, then run quest pr ready again`,
			);
		const fresh = await labels.read();
		ownership(fresh);
		validCausedBy(fresh);
		await validTitle(labels.reader, pr, fresh);
		settled(fresh.body);
		if (
			fresh.head !== head.sha ||
			fresh.branch !== head.branch ||
			fresh.base !== head.base ||
			fresh.baseSha !== snapshot.baseSha ||
			changedClosures(head, fresh)
		)
			throw new Refusal(
				`${snapshot.url} head, base, or issue closing keywords changed during quest check. Refresh the PR and run quest pr ready again`,
			);
		// Each step leaves ## Waiting or the label on a ready PR, so a retry after a failure never lands it unpicked.
		if (fresh.draft)
			await labels.github.graphql(
				`mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }`,
				{ id: fresh.id },
			);
		if (!handedBack(fresh.body)) return;
		const delegate = !hasActionWait(fresh.body) && (await baseDecisions(labels.reader, pr, fresh.base)).orchestrator;
		// A fork author who cannot label cannot land it either.
		if (!delegate && !fresh.awaitingPick && !fresh.forkAuthorWithoutLabels)
			await labels.add(fresh, AWAITING_PICK_LABEL);
		await patchBody(
			labels.github,
			pr,
			(body) => {
				settled(body);
				return withoutHandBack(body);
			},
			labels.reader,
		);
		cleared = !delegate;
	};
	if (hold) await holding(hold, ready);
	else await ready();
	return { hold, cleared };
}

/**
 * The method an ungated landing uses: the one `named`, which the repository must allow, else the
 * only one it allows, else a merge commit. Settings hidden from the token leave GitHub to refuse.
 * An `unattended` landing never falls back to a merge commit: it refuses a choice left open.
 */
function mergeMethod(repository: ObjectValue, named: Method | undefined, url: string, unattended: boolean): Method {
	const methods = Object.keys(ALLOWS) as Method[];
	const open = (why: string) =>
		new Refusal(
			`${url} repository ${why}; land it with quest pr land and the method its CONTRIBUTING.md or AGENTS.md names`,
		);
	if (methods.some((method) => typeof repository[ALLOWS[method]] !== "boolean")) {
		if (named === undefined && unattended) throw open("hides its merge methods from this token");
		return named ?? "merge";
	}
	const allowed = methods.filter((method) => repository[ALLOWS[method]] === true);
	if (named !== undefined) {
		if (allowed.includes(named)) return named;
		throw new Refusal(
			`${url} repository does not allow ${METHOD_NAMES[named]}; it allows ${allowed.map((method) => METHOD_NAMES[method]).join(", ") || "none"}`,
		);
	}
	if (allowed.length === 1) return allowed[0];
	if (unattended && allowed.length > 1)
		throw open(`allows ${allowed.map((method) => METHOD_NAMES[method]).join(", ")}`);
	if (allowed.includes("merge")) return "merge";
	if (allowed.length === 0) throw new Refusal(`${url} repository allows no merge method`);
	throw new Refusal(
		`${url} repository does not allow merge commits; pass --${allowed.join(" or --")}, as its landing instructions in CONTRIBUTING.md or AGENTS.md name`,
	);
}

/**
 * The method of the auto-merge that queues a PR for `quest land`, which only signals the queue: the
 * one `named`, else squash, else any method both the repository and the base's rulesets allow.
 * Settings hidden from the token count as allowed, leaving GitHub to refuse.
 */
function signalMethod(
	repository: ObjectValue,
	allowedMergeMethods: readonly Method[],
	named: Method | undefined,
	url: string,
	base: string,
): Method {
	const allows = (method: Method) => repository[ALLOWS[method]] !== false && allowedMergeMethods.includes(method);
	if (named !== undefined) {
		if (allows(named)) return named;
		throw new Refusal(
			`${url} cannot land with ${METHOD_NAMES[named]} on ${base}, by its repository settings or rulesets`,
		);
	}
	const method = (["squash", "merge", "rebase"] as const).find(allows);
	if (method === undefined)
		throw new Refusal(`${url} has no merge method its repository and ${base}'s rulesets both allow`);
	return method;
}

/** What `quest pr land` lands, and how. */
export interface LandRequest {
	/** The full head SHA to land, which must still be the PR's head. */
	sha: string;
	/** Base branch judged by the caller, when it must remain unchanged. */
	base?: string;
	/** The method the caller asked for; otherwise {@link mergeMethod} picks one on an ungated base. */
	method?: Method;
	/** No one chose a method, so refuse when the repository leaves one open instead of using a merge commit. */
	unattended?: boolean;
	/** Merge at once on an ungated base with auto-merge disabled. */
	direct?: boolean;
	/**
	 * No person picked it, so refuse a PR that carries {@link AWAITING_PICK_LABEL}, which a person's pick removes, or
	 * one only a person may land: its review flagged decisions the maintainer has not settled, tripped an `Ask first`
	 * gate, or attests none, or its title marks a breaking change. A person's pick records itself on the PR instead.
	 * Defaults to `true`. Set `false` for a maintainer's explicit pick.
	 */
	auto?: boolean;
	/** A maintainer-approved emergency landing of an unprotected head without review coverage. */
	allowUnreviewed?: boolean;
	/** The folder the quest tree sits in, such as `app/`, by which `auto` tells a parked quest; the top level by default. */
	prefix?: string;
	check: LandingCheck;
	/** The hold the calling session has, which landing gives up once nothing else refuses. */
	token?: string | null;
	/** Called once that hold is given up. */
	released?(): void;
	/** Called immediately before the first landing mutation. */
	requesting?(): Promise<void>;
	/** Retry mutations when the caller permits it. */
	retryMutations?: boolean;
	picked?(repositoryId: number, repository: string, head: string): void;
}

/**
 * Land `sha`, which must still be the head of `pr`, while no other session holds it:
 * enable auto-merge bound to it, or merge at once when GitHub would refuse auto-merge because
 * nothing is left to wait for. A base with a merge queue gets {@link pick} instead.
 * A base that requires the `quest land` check queues it for `quest land` instead:
 * auto-merge whose commit body pins `sha`, with a method {@link signalMethod} picks.
 * That request only signals the queue: `quest land` lands with its own method. It takes no label.
 * It first refuses a head whose quest check finds anything, so the refusal comes before a queue
 * build is spent, even on a base whose gate checks it again, and a high head no `quest review` status covers.
 * A quest branch's PR into another base first opens its quest's retirement PR, and a retirement PR waits for that
 * PR to merge ({@link retire}).
 */
export async function land(
	pr: PullRequest,
	request: LandRequest,
	deps: GitHubDependencies,
	reader?: RepositoryReader,
	repositoryReader: RepositoryReader | undefined = reader,
): Promise<LandingReceipt> {
	const { sha, method: named, unattended = false, direct = false, auto = true, prefix = "", token = null } = request;
	if (auto && request.allowUnreviewed)
		throw new Refusal("--allow-unreviewed cannot land automatically; only a person's emergency landing may use it");
	const labels = new Labels(
		pr,
		deps,
		request.retryMutations !== false,
		reader === undefined ? undefined : await reader(pr),
		repositoryReader,
	);
	const holds = (snapshot: Snapshot) => token !== null && heldToken(snapshot, ACTIVE_LABEL) === token;
	let facts: Partial<LandFacts> = { picked: sha };
	/** Refuse what the policy blocks on `snapshot`, given every fact read so far and `read` now. */
	const permit = (snapshot: Snapshot, read: Partial<LandFacts> = {}) => {
		if (request.base !== undefined && snapshot.base !== request.base)
			throw new Refusal(`${snapshot.url} was judged for ${request.base}, but is now on ${snapshot.base}`);
		facts = { ...facts, ...read };
		const mine = holds(snapshot);
		const seen = { ...landFacts(snapshot, mine), ...facts };
		const [blocker] = evaluatePr(seen, auto ? "auto_land" : "manual_land").blockers;
		if (blocker !== undefined) throw refusal(snapshot, seen, blocker, mine, deps.now());
	};
	const unsignaled = async (snapshot: Snapshot) => {
		const read = (await readSignals(labels.reader, pr, [pr.number])).get(pr.number)!;
		permit({ ...snapshot, head: read.head }, { signals: read.signals });
	};
	const snapshot = await labels.read();
	permit(snapshot);
	permit(snapshot, { titlePolicy: await titlesOf(labels.reader, pr, snapshot) });
	const head = { ...landingHead(pr, snapshot, await gitHubWriteToken(deps)), sha };
	const sameClosingInput = (fresh: Snapshot) => {
		if (changedClosures(head, fresh) || (head.closing.size > 0 && fresh.baseSha !== snapshot.baseSha)) {
			throw new Refusal(
				`${snapshot.url} changed the issue closing keywords or moved the base during quest check. Land it again`,
			);
		}
	};
	// Set once a contributor's head is cleared: the body its security pass read, which no edit may change before landing.
	let cleared: string | undefined;
	// The policy below is decided for the base read above; reread before landing, since a retarget decides nothing.
	const unchanged = async () => {
		const fresh = await labels.read();
		permit(fresh);
		if (fresh.base !== snapshot.base) {
			throw new Refusal(`${snapshot.url} was retargeted from ${snapshot.base} to ${fresh.base}; land it again`);
		}
		if (fresh.queue !== snapshot.queue) {
			throw new Refusal(`${snapshot.url} merge queue settings changed on ${fresh.base}; land it again`);
		}
		// The base may have started to require conventional titles while the checks ran.
		permit(fresh, { titlePolicy: await titlesOf(labels.reader, pr, fresh) });
		sameClosingInput(fresh);
		if (cleared !== undefined && fresh.body !== cleared)
			throw new Refusal(
				`${snapshot.url}'s PR body changed since its security pass was checked; run quest review on it, then land it again`,
			);
		return fresh;
	};
	permit(snapshot, { checks: { failing: await failedChecks(labels.reader, pr, sha), pending: [] } });
	await unsignaled(snapshot);
	const target = { ...pr, base: snapshot.base, baseSha: snapshot.baseSha };
	const compared = await headFiles(labels.reader, pr, snapshot.base, sha);
	const policy =
		auto || snapshot.queue
			? await readLandingFacts(
					labels.reader,
					pr,
					{ base: snapshot.base, baseSha: snapshot.baseSha, sha, branch: snapshot.branch },
					{ files: compared },
				)
			: undefined;
	const gates = await readGates(labels.reader, target, {
		destructiveMigration: policy?.destructiveMigration,
		strictRetirement: auto && policy?.questDrop != null,
		sha,
		at: snapshot.base,
		baseSha: snapshot.baseSha,
		files: compared,
		prefix,
		// A person may pick what nobody can tell the review of; nothing else may.
		closed: !auto,
	});
	if (request.allowUnreviewed) {
		const protectedBy = await pathProtected(labels.reader, target, sha);
		if (protectedBy !== null)
			throw new Refusal(
				`${snapshot.url} head ${sha} cannot use --allow-unreviewed because ${protectedBy}. Run quest review and land without the flag`,
			);
	} else {
		const unreviewed = await unreviewedProtected(labels.reader, target, sha, undefined, gates.exempt);
		if (gates.exemption === "unlisted" && unreviewed !== null)
			throw new ActivityUnlistedRefusal(
				`${snapshot.url} head ${sha} is blocked because GitHub has not listed its bot push in branch activity yet; retry after GitHub indexes it, or run quest review on it`,
			);
		permit(snapshot, { unreviewed });
	}
	const recordOverride = request.allowUnreviewed && !(await landUnreviewed(labels.reader, pr, sha));
	// A contributor's head lands only once a security pass read it and the PR body as GitHub holds it now.
	const clearance = await contributorClearance(labels.reader, target, sha);
	permit(snapshot, { trusted: clearance.trusted, uncleared: clearance.trusted ? null : clearance.uncleared });
	if (!clearance.trusted) {
		cleared = clearance.body;
		if (snapshot.body !== cleared)
			throw new Refusal(
				`${snapshot.url}'s PR body changed while landing was checked; run quest review on it, then land it again`,
			);
	}
	/** What of the PR as `fresh` shows it only a person's recorded pick of the head may land. */
	const needed = (fresh: Snapshot) => pickNeeded({ ...facts, ...gates, title: fresh.title, body: fresh.body });
	if (auto && policy) {
		const { agentRules, protectedPath, questDrop, repoDecisions } = policy;
		const picked = needed(snapshot).length > 0 && (await landPicked(labels.reader, pr, pr.number, [sha]));
		try {
			permit(snapshot, { ...gates, agentRules, protectedPath, questDrop, repoDecisions, landPick: picked });
		} catch (error) {
			const [blocker] = evaluatePr({ ...landFacts(snapshot, holds(snapshot)), ...facts }, "auto_land").blockers;
			const activityGate =
				blocker?.code === "quest_drop" || (blocker?.code === "ask_first" && blocker.detail === UNATTESTED);
			if (gates.exemption === "unlisted" && !request.allowUnreviewed && activityGate && error instanceof Refusal)
				throw new ActivityUnlistedRefusal(
					`${snapshot.url} head ${sha} is blocked because GitHub has not listed its bot push in branch activity yet; retry after GitHub indexes it, or run quest review on it`,
				);
			throw error;
		}
	}
	/** Record a person's pick of what only they may land, so every later gate, such as the queue's, honors it. */
	const recordPick = async (fresh: Snapshot) => {
		const asks = auto ? [] : needed(fresh);
		const files = !auto && fresh.queue && !gated && policy && needsFilePick(policy, gates.exempt);
		const comment = asks.length > 0 && !(await landPicked(labels.reader, pr, pr.number, [sha]));
		if (!files && !comment) return;
		// Only a person picks a head, so a bot's comment would arm what the queue then ejects.
		if ((await labels.commenter()).endsWith("[bot]"))
			throw new Refusal(
				`${fresh.url} needs a person's pick, and this token is a bot's; run QUEST_USER_ASKED=1 quest pr land --pick with a person's token`,
			);
		// A native enqueue picks the files directly. Never broaden a landing comment to cover them.
		if (!comment) return;
		// Never repost quoted PR body text as the picker's comment.
		const reasons = asks.map(({ code, detail }) =>
			code === "decisions_pending" ? "its review flagged decisions nobody settled" : detail,
		);
		const why = reasons.join("; ");
		await labels.comment(landPickComment(sha, `Picked with \`quest pr land --pick\`, although ${why}.`));
	};
	const findings = await request.check(head);
	if (findings.length > 0)
		throw new Refusal(
			`${snapshot.url} head ${sha} fails quest check against ${snapshot.base}:\n${findings.map(formatFinding).join("\n")}\nfix the PR, then land it again`,
		);
	const repository = object(await (await labels.github.request(repositoryPath(pr))).json());
	const trunk = string(repository.default_branch);
	const picked = async (receipt: LandingReceipt) => {
		if (typeof repository.id === "number" && typeof repository.full_name === "string")
			request.picked?.(repository.id, repository.full_name.toLowerCase(), receipt.head);
		if (snapshot.awaitingPick)
			await labels.remove(snapshot, AWAITING_PICK_LABEL).catch((error: unknown) => {
				const why = error instanceof Error ? error.message : String(error);
				deps.warn(`${snapshot.url} was picked, but ${AWAITING_PICK_LABEL} is still on it: ${why}`);
			});
		return receipt;
	};
	const needs = await requirements(labels.reader, pr, snapshot.base);
	const gated = needs.landApps.length > 0;
	const readyToLand = async () => {
		const fresh = await unchanged();
		await unsignaled(fresh);
		if (!gated && !fresh.queue && fresh.unapproved && repository.allow_auto_merge !== true)
			throw new Refusal(
				`${snapshot.url} lacks the approval its base requires, which a merge now would bypass; land it once it is approved`,
			);
		return fresh;
	};
	const prepare = async () => {
		const fresh = await readyToLand();
		// Opening the retirement PR writes to GitHub. Finish preflight first and recheck after the round trips.
		const kind = await retire(
			labels.github,
			pr,
			fresh,
			sha,
			trunk,
			async (branch, tip, path) => {
				const problems = await request.check({
					...head,
					branch,
					base: trunk,
					sha: tip,
					closing: new Set(),
					retire: path,
				});
				if (problems.length)
					throw new Refusal(
						`Deleting ${path} would break quest check on ${trunk}. Fix these on ${trunk} before landing:\n${problems.map(formatFinding).join("\n")}`,
					);
			},
			labels.reader,
		);
		const last = kind === "none" ? fresh : await readyToLand();
		await request.requesting?.();
		await recordPick(last);
		if (recordOverride) {
			if ((await labels.commenter()).endsWith("[bot]"))
				throw new Refusal("--allow-unreviewed needs a person's token to record its maintainer decision");
			await labels.comment(`Maintainer decision: land unreviewed ${sha}`);
			if (!(await landUnreviewed(labels.reader, pr, sha, [], true)))
				throw new Refusal(`${snapshot.url} did not record the emergency landing decision for ${sha}`);
		}
		if (holds(last)) {
			await letGo(labels, last, token!);
			deps.warn(`released this session's hold on ${snapshot.url} to land it`);
			request.released?.();
			return readyToLand();
		}
		return last;
	};
	if (gated) {
		if (named !== undefined) deps.warn(`${snapshot.url} lands through quest land, which applies its own merge method`);
		const method = signalMethod(repository, needs.allowedMergeMethods, named, snapshot.url, snapshot.base);
		await prepare();
		return picked(
			await enqueue(labels.github, snapshot.id, snapshot.head, method, labels.reader, !auto, labels.repositoryReader),
		);
	}
	// A merge queue is the repository's own gate: it applies its own method and needs no auto-merge setting.
	if (snapshot.queue) {
		if (named !== undefined && named !== "merge")
			deps.warn(`${snapshot.url} lands through a merge queue, which applies its own merge method`);
		const fresh = await prepare();
		return picked(await pick(labels, fresh, named ?? "merge"));
	}
	const method = mergeMethod(repository, named, snapshot.url, unattended);
	if (!direct) {
		// Otherwise auto-merge must be on.
		// GitHub shows the merge settings only to writers; fail closed, with a next step.
		if (typeof repository.allow_auto_merge !== "boolean")
			throw new Refusal(
				`${snapshot.url} repository's auto-merge setting is not visible to this token, so a direct merge cannot be ruled out; follow its landing instructions in CONTRIBUTING.md or AGENTS.md`,
			);
		if (!repository.allow_auto_merge)
			throw new Refusal(
				`${snapshot.url} repository has auto-merge disabled; follow its landing instructions in CONTRIBUTING.md or AGENTS.md (for example, its label queue). Only use --direct if the user explicitly asks`,
			);
	}
	// A merge queue tests the current base itself. Here nothing does, so the head must contain it.
	const comparison = object(
		await (
			await labels.reader.request(
				`${repositoryPath(pr)}/compare/${encodeURIComponent(snapshot.base)}...${snapshot.head}?per_page=1`,
			)
		).json(),
	);
	if (comparison.status !== "ahead" && comparison.status !== "identical") {
		const base = string(object(comparison.base_commit).sha);
		throw new Refusal(
			`${snapshot.url} head ${snapshot.head} does not contain ${snapshot.base} at ${base}; merge the base and rerun the repository's checks before landing`,
		);
	}
	const fresh = await prepare();
	const submit = (action: "merge" | "arm") =>
		labels.github.land({ action, id: fresh.id, head: fresh.head, method }, labels.reader, labels.repositoryReader);
	// Only --direct reaches here without auto-merge on; it merges at once rather than arm what GitHub refuses.
	if (!fresh.unapproved && (repository.allow_auto_merge !== true || immediateMerge(fresh.mergeState, fresh.queue)))
		return picked(await submit("merge"));
	try {
		return picked(await submit("arm"));
	} catch (error) {
		if (!cleanAutoMergeRefusal(error instanceof Error ? error.message : null)) throw error;
		// GitHub may finish computing UNKNOWN while it handles auto-merge. Reread once, without polling.
		const fresh = await labels.read();
		if (fresh.state === "OPEN") permit(fresh);
		if (
			fresh.state !== "OPEN" ||
			fresh.draft ||
			fresh.unapproved ||
			fresh.base !== snapshot.base ||
			!immediateMerge(fresh.mergeState, fresh.queue) ||
			(await requirements(labels.reader, pr, fresh.base)).landApps.length > 0
		)
			throw error;
		sameClosingInput(fresh);
		if (cleared !== undefined && fresh.body !== cleared) throw error;
		await unsignaled(fresh);
		return picked(await submit("merge"));
	}
}

/** The current checks that failed on `sha`, required or not: landing it would spend a queue build on a known failure. */
async function failedChecks(
	github: GitHubReader,
	pr: PullRequest,
	sha: string,
): Promise<LandFacts["checks"]["failing"]> {
	return (await currentChecks(github, pr, sha, await commitCheckContexts(github, pr, sha))).checks
		.map(classifyCheck)
		.filter(({ outcome }) => outcome === "failing")
		.map(({ check }) => check);
}

/** What `snapshot` alone says of landing its PR, whose active hold is the caller's own when `mine`. */
const landFacts = (snapshot: Snapshot, mine: boolean) => ({
	state: snapshot.state.toLowerCase() as LandFacts["state"],
	head: snapshot.head,
	holds: snapshot.labels.filter((label) => !mine || label !== ACTIVE_LABEL).map((label) => ({ label })),
	starterHold: starterHeld(snapshot) ? {} : null,
	awaitingPick: snapshot.awaitingPick,
	title: snapshot.title,
	body: snapshot.body,
	afkUnsure: afkUnsure(snapshot.body),
});

/** What to do about `blocker`, the first the policy found on `snapshot` given `facts`, whose hold is the caller's own when `mine`. */
function refusal(
	snapshot: Snapshot,
	facts: Partial<LandFacts>,
	{ code, detail }: PrBlocker,
	mine: boolean,
	now: number,
): Refusal {
	const { url } = snapshot;
	const head = `${url} head ${snapshot.head}`;
	switch (code) {
		case "not_open":
			return closed(snapshot);
		case "head_moved":
			return moved(snapshot);
		case "held":
			if (detail !== null) return new Refusal(holder(snapshot, detail, now));
			return mine ? new Refusal(`${url} is still a draft; run quest pr ready ${url}, then land it`) : starter(snapshot);
		case "caused_by":
			return miscaused(snapshot, detail!);
		case "conventional_title":
			return untitled(snapshot, detail!);
		case "awaiting_pick":
			return new Refusal(
				`${url} is labeled ${AWAITING_PICK_LABEL} since quest pr ready dropped its ## Waiting section, so a person picks it with quest pr land --pick, or removes the label`,
			);
		case "maintainer_wait":
			if (unreadable(snapshot.body) !== null)
				return new Refusal(`${url}: ${detail}, then run quest pr ready ${url} and land it again`);
			return new Refusal(
				`${url} still has a ## Waiting section, which no pick lands; run quest pr ready ${url} once it is settled, then land it again`,
			);
		case "afk_unsure":
			return new Refusal(
				`${url} has ${detail} unsettled AFK (unsure) ${detail === "1" ? "decision" : "decisions"}; settle each \`AFK (unsure):\` decision in \`## Decisions\` with /quest-back first, then land it again`,
			);
		case "failed_checks": {
			const failed = facts.checks!.failing.filter(({ name }) => name !== QUEUE_CHECK);
			const names = failed.map((check) => (check.url === null ? check.name : `${check.name} (${check.url})`));
			// A commit status cannot be rerun: a failing review needs another round or the maintainer's acceptance.
			const reviewed = failed.some(({ name }) => name === REVIEW_CONTEXT)
				? "; a failing quest review needs another quest review round or the user's own pick to run quest review accept"
				: "";
			return new Refusal(
				`${head} failed ${names.length === 1 ? "a check" : "checks"}: ${names.sort().join(", ")}; fix the PR or rerun the check, then land it again${reviewed}`,
			);
		}
		case "signal":
			return new Refusal(
				`${head} is held by ${describe(facts.signals!)}; push a fix, or answer each: reply in a finding's thread, or link its review or the decision in a comment that answers it; then land it again`,
			);
		case "unreviewed":
		case "security_pass":
			return new Refusal(`${url} head ${detail}; run quest review on it, then land it again`);
		case "decisions_pending": {
			if (detail !== null) return new Refusal(`${url}: ${detail} A person may pick it with quest pr land --pick.`);
			const reviewOrch = orchestratorSettlesReview(facts.orchestratorDecisions, facts.askFirst);
			return new Refusal(
				facts.trusted
					? `${url}'s review flagged decisions the ${reviewOrch ? "maintainer or orchestrator has" : "maintainer has"} not settled: list each in \`## Review\` with /quest-review and record its answer as a ${reviewOrch ? "`Maintainer:` or `Orchestrator:`" : "`Maintainer:`"} entry in \`## Decisions\`, then land it again; a person may pick it as is with quest pr land --pick`
					: `${url}'s review flagged decisions, and its author cannot push, so nothing in its body settles them; a person picks it with quest pr land --pick`,
			);
		}
		case "ask_first":
		case "breaking":
			return new Refusal(
				`${url} cannot land automatically because ${detail}; ${detail === UNATTESTED ? "run quest review on its head, or " : ""}a person picks it with quest pr land --pick`,
			);
		case "agent_rules":
		case "protected_path":
		case "quest_drop":
		case "destructive_migration":
		case "repo_decisions":
			return new Refusal(
				`${url} cannot land automatically because ${detail}; a person picks it with quest pr land --pick`,
			);
		default:
			return new Refusal(`${url} is blocked by ${code}${detail === null ? "" : `: ${detail}`}`);
	}
}

/** GraphQL error types that fault the token or the request, not the PR GitHub would enqueue. */
export const UNREFUSED = ["FORBIDDEN", "NOT_FOUND", "INSUFFICIENT_SCOPES", "INTERNAL"];

/**
 * Pick `snapshot`'s head to land through the base's merge queue, as {@link land} checked it, with
 * `queueHead`. The queue builds each PR on the current base, so a head behind it is enqueued
 * as is. GitHub's queue events and auto-merge request record the pick, naming who made it.
 * A pick GitHub refuses, such as one that conflicts or fails its required checks, fails:
 * the PR needs a fix before it can land.
 */
async function pick(labels: Labels, snapshot: Snapshot, method: Method): Promise<LandingReceipt> {
	if (snapshot.queued) return { head: snapshot.head, outcome: "queued" };
	try {
		return await queueHead(
			labels.github,
			{
				id: snapshot.id,
				head: snapshot.head,
				mergeState: snapshot.mergeState,
				unapproved: snapshot.unapproved,
				method,
			},
			labels.reader,
			labels.repositoryReader,
		);
	} catch (error) {
		if (!(error instanceof GitHubGraphQLError) || error.types.some((type) => UNREFUSED.includes(type ?? "")))
			throw error;
		// A head that moved since is no longer the one being landed; say so rather than ask for a fix.
		const fresh = await labels.read();
		headAt(fresh, snapshot.head);
		if (fresh.state === "MERGED") return { head: snapshot.head, outcome: "merged" };
		open(fresh);
		// Already queued, as when this repeats an earlier landing: GitHub refused nothing that matters.
		if (fresh.queued) return { head: snapshot.head, outcome: "queued" };
		throw new Refusal(
			`${snapshot.url}: GitHub refused to enqueue ${snapshot.head} (${error.message}); fix the PR, for example with /quest-iterate, and land it again`,
		);
	}
}

/**
 * Finish `work` under `hold`, which may be a label just swapped in for the caller's.
 * A failure names the hold, so the caller keeps the token it needs to release or retry.
 */
async function holding(hold: Hold, work: () => Promise<void>): Promise<Hold> {
	try {
		await work();
	} catch (error) {
		const message = `${error instanceof Error ? error.message : String(error)}; this session holds ${hold.label} as token ${hold.token}`;
		throw error instanceof Refusal ? new Refusal(message) : new Error(message, { cause: error });
	}
	return hold;
}

/** Remove the label `token` holds. A label already gone is released; one added again since is not ours. */
export async function release(
	pr: PullRequest,
	token: string,
	deps: GitHubDependencies,
	reader?: RepositoryReader,
): Promise<Hold> {
	const labels = new Labels(pr, deps, true, reader === undefined ? undefined : await reader(pr), reader);
	const snapshot = await labels.read();
	const event = added(snapshot, token);
	if (!snapshot.labels.includes(event.label)) {
		deps.warn(`${event.label} is already off ${snapshot.url}`);
		await labels.retract(snapshot.url, event);
		return { label: event.label, token };
	}
	held(snapshot, token);
	await letGo(labels, snapshot, token);
	return { label: event.label, token };
}

/** Remove the label `token` holds, then its claims: the other way around, a claim made between would seem to win. */
async function letGo(labels: Labels, snapshot: Awaited<ReturnType<Labels["read"]>>, token: string): Promise<void> {
	await labels.remove(snapshot, ACTIVE_LABEL);
	await labels.retract(snapshot.url, added(snapshot, token));
}

/** The event `token` names, or a refusal when it added no label. */
function added(snapshot: Snapshot, token: string): LabelEvent & { label: string } {
	const event = snapshot.events.find((candidate) => candidate.id === token);
	if (event === undefined || event.label === null) throw new Refusal(unknown(snapshot, token));
	return { ...event, label: event.label };
}

/** Keep the active hold only while the token still names it and no other session holds the PR. */
export function keep(snapshot: Snapshot, token: string, now: number): Hold {
	const mine = held(snapshot, token);
	unheld(snapshot, mine, now);
	if (mine !== ACTIVE_LABEL) {
		throw new Refusal(`${token} names the ${mine} hold on ${snapshot.url}, which this session does not own`);
	}
	return { label: mine, token };
}

/** Refuse once the head is no longer `sha`, the head being landed. */
function headAt(snapshot: Snapshot, sha: string): void {
	if (snapshot.head.toLowerCase() !== sha.toLowerCase()) {
		throw moved(snapshot);
	}
}

const moved = ({ url, head }: Snapshot) =>
	new Refusal(`${url} head moved to ${head}; check the new head before landing it`);

function open(snapshot: Snapshot): void {
	if (snapshot.state !== "OPEN") throw closed(snapshot);
}

/** A coordinator replay can recognize a merge only on the very head it tried to land. */
export class NotOpen extends Refusal {
	constructor(
		readonly url: string,
		readonly state: Snapshot["state"],
		readonly head: string,
	) {
		super(`${url} is ${state.toLowerCase()}; a push now would bring its branch back`);
	}
}

const closed = ({ url, state, head }: Snapshot) => new NotOpen(url, state, head);

/** Refuse a PR whose `## Caused by` names a culprit in a form the records cannot read, giving the form to write. */
function validCausedBy(snapshot: Snapshot): void {
	const problem = causedByRefused(snapshot.body);
	if (problem !== null) throw miscaused(snapshot, problem);
}

const miscaused = ({ url }: Snapshot, problem: string) =>
	new Refusal(
		`${url}: ${problem}. Write each culprit as "- [owner/repo#N](https://github.com/owner/repo/pull/N) - what it got wrong (found by check; severity medium)" with quest pr edit, then rerun this command`,
	);

/** What makes the live base of `snapshot` require a Conventional Commits title of it, or null. */
const titlesOf = async (github: GitHubReader, pr: PullRequest, snapshot: Snapshot) =>
	titlePolicy(await baseTitles(github, pr, snapshot.base), {
		branch: snapshot.branch,
		inBase: !snapshot.crossRepository,
		bot: snapshot.bot,
	});

/** Refuse a PR whose title its base's policy does not take, as landing would. */
async function validTitle(github: GitHubReader, pr: PullRequest, snapshot: Snapshot): Promise<void> {
	const problem = titleRefused({ title: snapshot.title, titlePolicy: await titlesOf(github, pr, snapshot) });
	if (problem !== null) throw untitled(snapshot, problem);
}

const untitled = ({ url }: Snapshot, problem: string) =>
	new Refusal(`${url}: ${problem.replace("<pr>", () => url)}, then rerun this command`);

/**
 * Refuse while another session holds the PR: a hold label other than `mine`,
 * or, when this session holds none and is not taking over, a draft its starter still holds.
 */
export function unheld(snapshot: Snapshot, mine: string | undefined, now: number, takeover = false): void {
	const other = snapshot.labels.find((name) => name !== mine);
	if (other !== undefined) throw new Refusal(holder(snapshot, other, now));
	if (mine === undefined && !takeover && starterHeld(snapshot)) throw starter(snapshot);
}

const starter = ({ url }: Snapshot) =>
	new Refusal(
		`${url} is a draft its starter still holds: its body has no ## Waiting section, so taking it over is the user's choice. If its session ended, run quest pr hold ${url} --takeover=ended; once the user approves or your own delegate finished, run quest pr hold ${url} --takeover=starter`,
	);

/** The label `token` holds on the PR, or a refusal when it holds none. */
function held(snapshot: Snapshot, token: string): string {
	const event = added(snapshot, token);
	if (!snapshot.labels.includes(event.label)) {
		throw new Refusal(
			`${event.label} is off ${snapshot.url} since ${token} added it, so this session no longer holds it; run quest pr hold ${snapshot.url} to take it again`,
		);
	}
	if (heldToken(snapshot, event.label) !== token) {
		throw new Refusal(
			`${event.label} was added to ${snapshot.url} again after ${token}, so another session holds it; stop and report it. If that session ended, run quest pr hold ${snapshot.url} --takeover=ended`,
		);
	}
	return event.label;
}

function unknown(snapshot: Snapshot, token: string): string {
	return `${token} is not an event that added a label to ${snapshot.url} among its last 100; pass the token quest pr hold printed, or run quest pr hold ${snapshot.url} without one to take it`;
}

/**
 * Who holds `label`, for a person deciding whether to wait or take over a stale hold.
 * It never prints the holder's token: a refused session that has it in hand reads
 * it as permission to continue. `quest pr status` shows it to whoever takes over.
 */
function holder(snapshot: Snapshot, label: string, now: number): string {
	const added = latestHold(snapshot.events, label);
	const since = added ? `, added ${ago(now, added.time)}` : "";
	return `${snapshot.url} is held by ${label}${since}, so stop and report it; taking over a stale hold is the user's choice. If its session ended, run quest pr hold ${snapshot.url} --takeover=ended`;
}

/** One PR's labels on GitHub. */
class Labels {
	readonly github: GitHub;
	readonly reader: GitHubReader;
	readonly repositoryReader?: RepositoryReader;
	readonly #appReader: boolean;

	constructor(
		readonly pr: PullRequest,
		private readonly deps: GitHubDependencies,
		retryMutations = true,
		reader?: GitHubReader,
		repositoryReader?: RepositoryReader,
	) {
		this.github = new GitHub(deps, Infinity, retryMutations);
		this.#appReader =
			reader !== undefined && !(typeof reader.deps.readToken === "string" && reader.deps.readToken === deps.token);
		this.reader = reader ?? this.github;
		this.repositoryReader = repositoryReader;
	}

	read() {
		return readSnapshot(this.reader, this.pr);
	}

	private has(snapshot: Awaited<ReturnType<typeof readSnapshot>>, name: keyof LabelIds): boolean {
		return name === AWAITING_PICK_LABEL ? snapshot.awaitingPick : snapshot.labels.includes(name);
	}

	/** The login {@link comment} posts as. */
	commenter(): Promise<string> {
		return this.#appReader ? this.personalViewer() : this.github.viewer();
	}

	/** Comment `body` on the PR once: a retry finds the comment an answer was lost for. */
	async comment(body: string): Promise<void> {
		const path = `${repositoryPath(this.pr)}/issues/${this.pr.number}/comments`;
		const viewer = await this.commenter();
		await this.github.request(path, {
			body: { body },
			repeat: async () => {
				const found = (await this.reader.all(`${path}?per_page=100`)).find(
					(row) => row.body === body && row.user != null && object(row.user).login === viewer,
				);
				return found === undefined ? undefined : Response.json(found, { status: 201 });
			},
		});
	}

	/** Add a label and return the label events GitHub's reply lists, which may lack the new one. */
	async add(snapshot: Awaited<ReturnType<typeof readSnapshot>>, name: keyof LabelIds): Promise<LabelEvent[]> {
		const repository = repositoryPath(this.pr);
		if (snapshot.labelIds[name] === null) {
			await this.github.request(`${repository}/labels`, {
				body: { name, color: "5319E7" },
				allow: [422],
				repeat: async () => {
					const response = await this.reader.request(`${repository}/labels/${encodeURIComponent(name)}`, {
						allow: [404],
					});
					return response.status === 404 ? undefined : response;
				},
			});
		}
		await this.github.request(`${repository}/issues/${this.pr.number}/labels`, {
			body: { labels: [name] },
			repeat: async () => {
				const current = await this.read();
				if (!this.has(current, name)) return undefined;
				return Response.json({ labels: current.labels.map((label) => ({ name: label })) });
			},
		});
		const before = new Set(snapshot.events.map(({ id }) => id));
		for (let reads = 0; ; reads++) {
			const current = await this.read();
			if (current.events.some((event) => event.label === name && !before.has(event.id))) return current.events;
			if (reads === CLAIM_READS - 1)
				throw new Error(
					`added ${name} to ${snapshot.url}, but GitHub does not list its label event; run the same command again`,
				);
			await this.deps.sleep(CLAIM_POLL_MS);
		}
	}

	async remove(snapshot: Awaited<ReturnType<typeof readSnapshot>>, name: keyof LabelIds): Promise<void> {
		if (snapshot.labelIds[name] === null) throw new Error(`label ${name} missing from repository`);
		// A lost reply can hide a successful removal followed by a new session taking the same label. The repeat
		// callback may then clean up our old claim. A rate-limited DELETE never ran, so only recheck ownership.
		const token = name === ACTIVE_LABEL ? heldToken(snapshot, name) : undefined;
		// Abort a resend when the label is already gone. Sending another DELETE could remove a new hold.
		const removed = new Error("label already removed");
		await this.github
			.request(`${repositoryPath(this.pr)}/issues/${this.pr.number}/labels/${encodeURIComponent(name)}`, {
				method: "DELETE",
				allow: [404],
				repeat: async () => {
					const current = await this.read();
					if (!this.has(current, name)) return new Response(null, { status: 204 });
					if (token !== undefined && heldToken(current, name) !== token) {
						await this.retract(snapshot.url, added(snapshot, token));
						held(current, token);
					}
					return undefined;
				},
				resend: async () => {
					const current = await this.read();
					if (!this.has(current, name)) throw removed;
					if (token !== undefined) held(current, token);
				},
			})
			.catch((error: unknown) => {
				if (error !== removed) throw error;
			});
	}

	/**
	 * Claim `subject`, a hold's token or its takeover, with a comment, and return whether no claim on it came before;
	 * one that loses is deleted. Every session posts before it reads, so of two at once the later sees the earlier.
	 * `since` is when the label was added.
	 */
	async contest(subject: string, nonce: string, since: number): Promise<boolean> {
		const mine = `${subject}.${nonce}`;
		let claims = await this.claims(subject, since);
		if (claims.length === 0) {
			const body = holdClaim(mine);
			await this.github.request(`${this.path}/${this.pr.number}/comments`, {
				body: { body },
				repeat: async () => {
					const found = (await this.claims(subject, since)).find((claim) => claim.nonce === mine);
					return found === undefined ? undefined : Response.json({ id: found.id }, { status: 201 });
				},
			});
			// A listing can lag the write. Until it shows this claim, it may hide an earlier one too.
			for (let reads = 1; ; reads++) {
				claims = await this.claims(subject, since);
				if (claims.some((claim) => claim.nonce === mine)) break;
				if (reads === CLAIM_READS)
					throw new Error("GitHub does not list the hold claim just posted on this PR; run the same command again");
				await this.deps.sleep(CLAIM_POLL_MS);
			}
		}
		if (claims[0]!.nonce === mine) return true;
		for (const claim of claims) if (claim.nonce === mine) await this.delete(claim);
		return false;
	}

	/** Delete the claim `mine` names. */
	async withdraw(mine: string, since: number): Promise<void> {
		for (const claim of await this.claims(mine.slice(0, mine.lastIndexOf(".")), since))
			if (claim.nonce === mine) await this.delete(claim);
	}

	/**
	 * Delete the claims that won the hold `event` gave, and its takeover, now that it is over. A later one is its own
	 * session's to delete, which may be about to look for it. None counts any more, so a failure only warns.
	 */
	async retract(url: string, { id, time }: Pick<LabelEvent, "id" | "time">): Promise<void> {
		try {
			for (const subject of [id, takeoverOf(id)]) {
				const [won] = await this.claims(subject, time);
				if (won !== undefined) await this.delete(won);
			}
		} catch (error) {
			this.deps.warn(
				`the hold on ${url} is over, but its claim comment is still there: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private get path(): string {
		return `${repositoryPath(this.pr)}/issues`;
	}

	/** The claims on `subject`, earliest first. Anyone may comment, so only those who may take a hold count. */
	private async claims(subject: string, since: number): Promise<{ id: number; nonce: string }[]> {
		const from = new Date(since - 1000).toISOString();
		const [rows, viewer] = await Promise.all([
			// A repository-scoped App token can report organization members as CONTRIBUTOR or NONE. Claim ordering is
			// a safety check for concurrent holds, so list comments with the personal REST credential that posts them.
			this.github.all(`${this.path}/${this.pr.number}/comments?since=${from}&per_page=100`),
			this.commenter(),
		]);
		return rows
			.flatMap((row) => {
				const nonce = holdClaimNonce(row.body);
				if (nonce === null || nonce.slice(0, nonce.lastIndexOf(".")) !== subject) return [];
				const own = row.user != null && object(row.user).login === viewer;
				if (!own && !["OWNER", "MEMBER", "COLLABORATOR"].includes(String(row.author_association))) return [];
				return [{ id: Number(row.id), nonce }];
			})
			.sort((a, b) => a.id - b.id);
	}

	private async delete({ id }: { id: number }): Promise<void> {
		await this.github.request(`${this.path}/comments/${id}`, {
			method: "DELETE",
			allow: [404],
			...(this.#appReader && {
				repeat: async () => {
					const found = (await this.reader.all(`${this.path}/${this.pr.number}/comments?per_page=100`)).some(
						(row) => Number(row.id) === id,
					);
					return found ? undefined : new Response(null, { status: 204 });
				},
			}),
		});
	}

	private async personalViewer(): Promise<string> {
		const data = object(await (await this.github.request("/user")).json());
		return string(data.login);
	}
}

/** How often, and how far apart, a posted claim is looked for before the take fails. */
const CLAIM_READS = 5;
const CLAIM_POLL_MS = 1000;
