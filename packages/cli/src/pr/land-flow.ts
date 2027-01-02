// `quest pr land` takes no label: the pinned auto-merge or merge-queue entry it creates is the queue signal.
import { type LandingReceipt, type Method, type PullRequest, Refusal } from "@kixel-ai/quest-core/forge";
import { ACTIVE_LABEL, AWAITING_PICK_LABEL, heldToken } from "@kixel-ai/quest-core/hold";
import { landPickComment } from "@kixel-ai/quest-core/land-pick";
import { afkUnsure, unreadable } from "@kixel-ai/quest-core/pr-body";
import {
	evaluatePr,
	type LandFacts,
	orchestratorSettlesReview,
	type PrBlocker,
	pickNeeded,
	QUEUE_CHECK,
	REVIEW_CONTEXT,
	UNATTESTED,
} from "@kixel-ai/quest-core/pr-policy";
import { formatFinding } from "@kixel-ai/quest-core/rules";
import {
	commitCheckContexts,
	currentChecks,
	reported,
	reportedWorkflowPaths,
	requiredContext,
	unfinishedWorkflowChecks,
} from "@kixel-ai/quest-github/checks";
import {
	ALLOWS,
	type GitHubDependencies,
	GitHubGraphQLError,
	type GitHubReader,
	METHOD_NAMES,
	type ObjectValue,
	object,
	type RepositoryReader,
	type Requirements,
	repositoryPath,
	requirements,
	string,
} from "@kixel-ai/quest-github/client";
import { baseWorkflows, disabledWorkflowPaths, headFiles, workflowPathsAt } from "@kixel-ai/quest-github/files";
import { type Snapshot, starterHeld } from "@kixel-ai/quest-github/hold";
import { LAND_CHECK } from "@kixel-ai/quest-github/land";
import { cleanAutoMergeRefusal, immediateMerge, queueHead } from "@kixel-ai/quest-github/merge";
import { contributorClearance, pathProtected, unreviewedProtected } from "@kixel-ai/quest-github/review-trust";
import { describe, landPicked, landUnreviewed, readSignals } from "@kixel-ai/quest-github/signals";
import { classifyCheck } from "@kixel-ai/quest-github/status";
import { gitHubWriteToken } from "./github";
import { closed, holder, Labels, letGo, open, starter } from "./hold-lock";
import { enqueue } from "./land";
import type { LandingCheck } from "./landed";
import { baseDecisions, needsFilePick, readGates, readLandingFacts } from "./landing-gates";
import { expectedPrWorkflows, unreportedPrWorkflows } from "./next/checks";
import { changedClosures, landingHead, miscaused, titlesOf, untitled } from "./ready";
import { retire } from "./retire";
import { PARKING } from "./routine";

/** A bot head is otherwise blocked only because GitHub has not indexed its push activity yet. */
export class ActivityUnlistedRefusal extends Refusal {}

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
	readers: { reader?: GitHubReader; repositoryReader?: RepositoryReader } = {},
): Promise<LandingReceipt> {
	const { auto = true } = request;
	if (auto && request.allowUnreviewed)
		throw new Refusal("--allow-unreviewed cannot land automatically; only a person's emergency landing may use it");
	const labels = new Labels(pr, deps, request.retryMutations !== false, readers.reader, readers.repositoryReader);
	const checked = await inspect(labels, request, deps);
	const route = await routeFor(checked);
	const fresh = await prepare(checked, route);
	const receipt = await submit(checked, route, fresh);
	const { repository, snapshot } = checked;
	if (typeof repository.id === "number" && typeof repository.full_name === "string")
		request.picked?.(repository.id, repository.full_name.toLowerCase(), receipt.head);
	if (snapshot.awaitingPick)
		await labels.remove(snapshot, AWAITING_PICK_LABEL).catch((error: unknown) => {
			const why = error instanceof Error ? error.message : String(error);
			deps.warn(`${snapshot.url} was picked, but ${AWAITING_PICK_LABEL} is still on it: ${why}`);
		});
	return receipt;
}

/** Everything subsequent stages need from preflight, including the same authenticated readers and policy checks. */
type Checked = Awaited<ReturnType<typeof inspect>>;

async function inspect(labels: Labels, request: LandRequest, deps: GitHubDependencies) {
	const { pr } = labels;
	const { sha, auto = true, prefix = "", token = null } = request;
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
	const needs = await requirements(labels.reader, pr, snapshot.base);
	const initialChecks = await liveChecks(labels.reader, pr, sha, needs);
	permit(snapshot, initialChecks);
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
	const parks = gates.exempt && PARKING.test(snapshot.branch);
	const changedPaths =
		policy?.changed?.paths ??
		(compared === null
			? null
			: compared.flatMap((file) => [
					string(file.filename),
					...(typeof file.previous_filename === "string" ? [file.previous_filename] : []),
				]));
	const unreportedFor = async (fresh: Snapshot, checkState: LiveChecks): Promise<string[]> => {
		if (!auto || parks || checkState.gated || checkState.queued) return [];
		if (checkState.checks.failing.length > 0 || checkState.checks.pending.length > 0) return [];
		const workflows = await baseWorkflows(labels.reader, pr, fresh.base);
		const filter = {
			base: fresh.base,
			branch: fresh.branch,
			fork: fresh.crossRepository,
			files: changedPaths,
		};
		const missing = expectedPrWorkflows(workflows, filter).filter((path) => !checkState.reportedWorkflows.has(path));
		if (missing.length === 0) return [];
		const [headPaths, disabledPaths] = await Promise.all([
			workflowPathsAt(labels.reader, pr, fresh.head),
			disabledWorkflowPaths(labels.reader, pr),
		]);
		return unreportedPrWorkflows(workflows, filter, {
			reportedPaths: checkState.reportedWorkflows,
			headPaths,
			disabledPaths,
		});
	};
	const recheckChecks = async (fresh: Snapshot) => {
		const freshNeeds = await requirements(labels.reader, pr, fresh.base);
		if (!sameProtection(needs, freshNeeds))
			throw new Refusal(`${snapshot.url} branch protection settings changed on ${fresh.base}; land it again`);
		const checkState = await liveChecks(labels.reader, pr, sha, freshNeeds);
		// Re-read base opt-out and workflow expectations against the live base ref, since `baseRefOid` can lag.
		const updatedOptOut = auto ? (await baseDecisions(labels.reader, pr, fresh.base)).optOut : undefined;
		const unreportedWorkflows = auto ? await unreportedFor(fresh, checkState) : undefined;
		permit(fresh, {
			...checkState,
			parks,
			...(updatedOptOut !== undefined && { optOut: updatedOptOut }),
			...(unreportedWorkflows !== undefined && { unreportedWorkflows }),
		});
	};
	if (auto) {
		const unreportedWorkflows = await unreportedFor(snapshot, initialChecks);
		permit(snapshot, { parks, unreportedWorkflows, optOut: gates.optOut });
	}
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
	const findings = await request.check(head);
	if (findings.length > 0)
		throw new Refusal(
			`${snapshot.url} head ${sha} fails quest check against ${snapshot.base}:\n${findings.map(formatFinding).join("\n")}\nfix the PR, then land it again`,
		);
	const repository = object(await (await labels.github.request(repositoryPath(pr))).json());
	const trunk = string(repository.default_branch);
	return {
		labels,
		request,
		deps,
		snapshot,
		head,
		repository,
		trunk,
		needs,
		permit,
		recheckChecks,
		unsignaled,
		sameClosingInput,
		unchanged,
		holds,
		recordOverride,
		cleared,
		needed,
		gates,
		policy,
	};
}

/** Choose and validate a route before the first write, even a retirement or a release. */
type Route = { kind: "quest" | "native" | "merge"; method: Method };

async function routeFor({ labels, request, deps, snapshot, repository, needs }: Checked): Promise<Route> {
	const { pr } = labels;
	const { method: named, unattended = false, direct = false } = request;
	if (needs.landApps.length > 0) {
		if (named !== undefined) deps.warn(`${snapshot.url} lands through quest land, which applies its own merge method`);
		const method = signalMethod(repository, needs.allowedMergeMethods, named, snapshot.url, snapshot.base);
		return { kind: "quest", method };
	}
	// A merge queue is the repository's own gate: it applies its own method and needs no auto-merge setting.
	if (snapshot.queue) {
		if (named !== undefined && named !== "merge")
			deps.warn(`${snapshot.url} lands through a merge queue, which applies its own merge method`);
		return { kind: "native", method: named ?? "merge" };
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
	return { kind: "merge", method };
}

/** Revalidate the checked inputs around writes, releasing our hold only once every gate allows landing. */
async function prepare(checked: Checked, route: Route): Promise<Snapshot> {
	const {
		labels,
		request,
		deps,
		snapshot,
		repository,
		trunk,
		head,
		unchanged,
		recheckChecks,
		unsignaled,
		holds,
		recordOverride,
	} = checked;
	const { pr } = labels;
	const { sha, token } = request;
	const readyToLand = async () => {
		const fresh = await unchanged();
		await recheckChecks(fresh);
		await unsignaled(fresh);
		if (route.kind !== "quest" && !fresh.queue && fresh.unapproved && repository.allow_auto_merge !== true)
			throw new Refusal(
				`${snapshot.url} lacks the approval its base requires, which a merge now would bypass; land it once it is approved`,
			);
		return fresh;
	};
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
	await recordPick(checked, route, last);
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
}

/** Record a person's pick of what only they may land, so every later gate, such as the queue's, honors it. */
async function recordPick({ labels, request, needed, gates, policy }: Checked, route: Route, fresh: Snapshot) {
	if (request.auto !== false) return;
	const { pr } = labels;
	const { sha } = request;
	const asks = needed(fresh);
	const files = fresh.queue && route.kind !== "quest" && policy && needsFilePick(policy, gates.exempt);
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
}

async function submit(checked: Checked, { kind, method }: Route, fresh: Snapshot): Promise<LandingReceipt> {
	const { labels, request, snapshot, repository, permit, recheckChecks, sameClosingInput, cleared, unsignaled } =
		checked;
	const { pr, github, reader, repositoryReader } = labels;
	if (kind === "quest")
		return enqueue(github, snapshot.id, snapshot.head, method, reader, request.auto === false, repositoryReader);
	if (kind === "native") return pick(labels, fresh, method);
	const send = (action: "merge" | "arm") =>
		github.land({ action, id: fresh.id, head: fresh.head, method }, reader, repositoryReader);
	// Only --direct reaches here without auto-merge on; it merges at once rather than arm what GitHub refuses.
	if (!fresh.unapproved && (repository.allow_auto_merge !== true || immediateMerge(fresh.mergeState, fresh.queue)))
		return await send("merge");
	try {
		return await send("arm");
	} catch (error) {
		if (!cleanAutoMergeRefusal(error instanceof Error ? error.message : null)) throw error;
		// GitHub may finish computing UNKNOWN while it handles auto-merge. Reread once, without polling.
		const fresh = await labels.read();
		if (fresh.state === "OPEN") {
			permit(fresh);
			await recheckChecks(fresh);
		}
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
		return await send("merge");
	}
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

interface LiveChecks {
	checks: { failing: LandFacts["checks"]["failing"]; pending: LandFacts["checks"]["pending"]; passed: number };
	reviewOnHead: boolean;
	queued: boolean;
	gated: boolean;
	reportedWorkflows: ReadonlySet<string>;
}

/** Whether two branch-protection reads still name the same queue, landing-gate apps, checks, workflows, and PR rules. */
function sameProtection(a: Requirements, b: Requirements): boolean {
	return (
		a.mergeQueue === b.mergeQueue &&
		a.classic === b.classic &&
		a.resolvesThreads === b.resolvesThreads &&
		a.requiredApprovals === b.requiredApprovals &&
		a.allowedMergeMethods.length === b.allowedMergeMethods.length &&
		a.allowedMergeMethods.every((method, index) => method === b.allowedMergeMethods[index]) &&
		a.landApps.length === b.landApps.length &&
		a.landApps.every((app, index) => app === b.landApps[index]) &&
		a.checks.length === b.checks.length &&
		a.checks.every((check, index) => check.name === b.checks[index]?.name && check.app === b.checks[index]?.app) &&
		a.workflows.length === b.workflows.length &&
		a.workflows.every((workflow, index) => workflow === b.workflows[index])
	);
}

/** Live checks on `sha` classified against `needs`: failing, pending (including unfinished suites), and passed count. */
async function liveChecks(
	github: GitHubReader,
	pr: PullRequest,
	sha: string,
	needs: Requirements,
): Promise<LiveChecks> {
	const { checks: current, runs } = await currentChecks(github, pr, sha, await commitCheckContexts(github, pr, sha));
	const failing: LandFacts["checks"]["failing"] = [];
	const pending: LandFacts["checks"]["pending"] = [];
	let passed = 0;
	let reviewOnHead = false;
	const requiredNeeds = {
		checks: needs.checks.filter((check) => check.name !== LAND_CHECK),
		workflows: needs.workflows,
	};
	for (const context of current) {
		const { check, outcome } = classifyCheck(context);
		check.required = requiredContext(reported(context), requiredNeeds, check.required);
		if (outcome === "failing") failing.push(check);
		else if (outcome === "pending") pending.push(check);
		else {
			passed++;
			if (check.name === REVIEW_CONTEXT) reviewOnHead = true;
		}
	}
	pending.push(...unfinishedWorkflowChecks(current, runs, requiredNeeds, pr));
	const queued = needs.mergeQueue || needs.landApps.length > 0;
	const gated = queued || needs.checks.length > 0 || needs.workflows.length > 0;
	return {
		checks: { failing, pending, passed },
		reviewOnHead,
		queued,
		gated,
		reportedWorkflows: reportedWorkflowPaths(current, pr),
	};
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
	reviewDecision: snapshot.reviewDecision,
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
		case "auto_merge_off":
			return new Refusal(
				`${url} cannot land automatically because ${detail}; a person picks it with quest pr land --pick`,
			);
		case "changes_requested":
			return new Refusal(
				`${url} cannot land automatically because a reviewer requested changes; address the review or a person picks it with quest pr land --pick`,
			);
		case "checks_pending":
			return new Refusal(
				`${head} cannot land automatically because ${detail}; wait for them to finish or a person picks it with quest pr land --pick`,
			);
		case "checks_unreported":
			return new Refusal(
				`${head} cannot land automatically because ${detail}; wait for checks to report or a person picks it with quest pr land --pick`,
			);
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

/** Refuse once the head is no longer `sha`, the head being landed. */
function headAt(snapshot: Snapshot, sha: string): void {
	if (snapshot.head.toLowerCase() !== sha.toLowerCase()) {
		throw moved(snapshot);
	}
}

const moved = ({ url, head }: Snapshot) =>
	new Refusal(`${url} head moved to ${head}; check the new head before landing it`);
