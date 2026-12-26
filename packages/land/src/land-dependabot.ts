// `quest-land --dependabot`: request landing at most once per head for each Dependabot PR `classifyBot` accepts, and
// turn off a request GitHub kept armed across a push, on GitHub's merge queue and the watcher's own alike.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyBot, DEPENDABOT } from "@kixel-ai/quest-cli/pr/bot";
import { land } from "@kixel-ai/quest-cli/pr/hold";
import type { LandingCheck } from "@kixel-ai/quest-cli/pr/landed";
import { Refusal, type Repository } from "@kixel-ai/quest-core/forge";
import { autoMergeOptOut, MANIFEST_FILE, manifestIncludes } from "@kixel-ai/quest-core/manifest";
import { enabledHead, headBefore } from "@kixel-ai/quest-github/activity";
import {
	array,
	GitHub,
	type GitHubDependencies,
	GitHubGraphQLError,
	GitHubOutage,
	type ObjectValue,
	object,
	repositoryPath,
	requirements,
	string,
	WRITE,
} from "@kixel-ai/quest-github/client";
import { fileTexts } from "@kixel-ai/quest-github/files";
import { LAND_CHECK } from "@kixel-ai/quest-github/land";
import { resolvesThreads, unresolved } from "./land";
import { interrupted, save, transient } from "./land-daemon";
import { requeuedHeads } from "./land-recovery";

/** The heads already requested, by PR number, whoever requested them; both queues share it. */
export const DEPENDABOT_STATE = "dependabot.json";

/**
 * How long a refusal is reused while the PR's head, `updated_at`, and base rules stay the same. A check's rerun changes
 * none of them, so this bounds how late one that passes is noticed.
 */
export const REFUSAL_TTL = 15 * 60_000;

/** The PR's live state, and when each request to land it was made, by anyone, oldest first. */
const PICKS = `query DependabotPicks($id: ID!) { viewer { login } node(id: $id) { ... on PullRequest {
	state baseRefName headRefOid headRefName headRepository { nameWithOwner } reviewDecision
	mergeQueueEntry { id } autoMergeRequest { enabledAt commitBody }
	picks: timelineItems(last: 100, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, AUTO_MERGE_ENABLED_EVENT, AUTO_SQUASH_ENABLED_EVENT, AUTO_REBASE_ENABLED_EVENT]) {
		pageInfo { hasPreviousPage }
		nodes {
			__typename
			... on AddedToMergeQueueEvent { createdAt actor { login } }
			... on AutoMergeEnabledEvent { createdAt actor { login } }
			... on AutoSquashEnabledEvent { createdAt actor { login } }
			... on AutoRebaseEnabledEvent { createdAt actor { login } }
		}
	}
} } }`;

/** The PR `id` as {@link PICKS} reads it, and whether it is no longer open at `head`. */
async function readPicks(github: GitHub, id: string, head: string, base?: string) {
	const data = await github.graphql(PICKS, { id });
	const pull = object(data.node);
	return {
		pull,
		app: login(data.viewer),
		picks: array(object(pull.picks).nodes),
		request: pull.autoMergeRequest == null ? null : string(object(pull.autoMergeRequest).enabledAt),
		entry: pull.mergeQueueEntry == null ? null : string(object(pull.mergeQueueEntry).id),
		moved: pull.state !== "OPEN" || pull.headRefOid !== head || (base !== undefined && pull.baseRefName !== base),
	};
}

/** An account's login, without the `[bot]` GraphQL gives a bot only as a user. */
const login = (value: unknown) => (value == null ? "" : string(object(value).login).replace(/\[bot\]$/, ""));

export interface DependabotOptions {
	repository: Repository;
	base: string;
	/** The daemon's state directory. */
	state: string;
	/** Path patterns whose PRs a maintainer lands. */
	deny: readonly string[];
	/** The quest check each head must pass. */
	check: LandingCheck;
}

/** GitHub has not listed yet what tells an earlier request's head, which the next pass may read. */
class Unlisted extends Refusal {}

/** A maintainer must land the head, so it is not judged again until the head or its base's rules change. */
class Handoff extends Refusal {}

/** What the base says of every PR into it, read once a pass. */
interface Base {
	/** All of it, to tell when an outcome that rests on it is stale. */
	key: string;
	/** Why it lands no PR nobody picked, or null. */
	optOut: string | null;
	/** Whether it requires review threads resolved. */
	resolution: boolean;
}

/** The landing step one daemon runs on each full pass of either queue. */
export class Dependabot {
	private readonly requested: Record<number, string[]>;
	/** Queue events the watcher removed, keyed by their timeline timestamp so a later retry can skip them. */
	private readonly dequeuedAt: Record<number, string[]>;
	/** Outcomes later passes reuse rather than read the PR again: what each rests on, and until when. */
	private readonly settled = new Map<number, { key: string; until: number }>();
	/** What was logged about each PR's head, so each reason is logged once. */
	private readonly logged = new Map<number, { head: string; reasons: Set<string> }>();
	/** PRs in `requested` found closed without merging, which a reopen puts back in the listing. */
	private readonly closed = new Set<number>();

	constructor(private readonly options: DependabotOptions) {
		const path = join(options.state, DEPENDABOT_STATE);
		if (!existsSync(path)) {
			this.requested = {};
			this.dequeuedAt = {};
		} else {
			const state: unknown = JSON.parse(readFileSync(path, "utf8"));
			const value = state as { requested: Record<number, string[]>; dequeued: Record<number, string[]> };
			this.requested = value.requested;
			this.dequeuedAt = value.dequeued;
		}
	}

	/** Visit the base's open, non-draft Dependabot PRs. What stops one is logged once and leaves the rest to go on. */
	async pass(deps: GitHubDependencies): Promise<string[]> {
		const { repository, base } = this.options;
		const github = new GitHub(deps, Infinity, false);
		const lines: string[] = [];
		const path = `${repositoryPath(repository)}/pulls`;
		const open = await github.all(`${path}?state=open&base=${encodeURIComponent(base)}&per_page=100`);
		const pulls = open.filter((pull) => pull.user != null && object(pull.user).login === DEPENDABOT);
		await this.prune(github, new Set(open.map((pull) => Number(pull.number))));
		if (pulls.length === 0) return lines;
		const needs = await requirements(github, repository, base);
		// Without a queue GitHub would merge around the watcher, and the own queue refuses such a base itself.
		if (
			!needs.rules.some((rule) => rule.type === "merge_queue") &&
			!needs.checks.some(({ name }) => name === LAND_CHECK)
		)
			return lines;
		const root = (await fileTexts(github, repository, base, [MANIFEST_FILE])).get(MANIFEST_FILE) ?? null;
		const manifests = new Map([
			[MANIFEST_FILE, root],
			...(await fileTexts(github, repository, base, root === null ? [] : manifestIncludes(root))),
		]);
		const optOut = autoMergeOptOut((path) => {
			const text = manifests.get(path) ?? null;
			return text === null ? null : { kind: "file", text };
		});
		const judged: Base = {
			key: JSON.stringify([needs, optOut]),
			optOut,
			resolution: resolvesThreads(needs.rules),
		};
		for (const pull of pulls) {
			if (pull.draft === true) continue;
			const number = Number(pull.number);
			const head = string(object(pull.head).sha);
			const say = (reason: string) => {
				let logged = this.logged.get(number);
				if (logged?.head !== head) {
					logged = { head, reasons: new Set() };
					this.logged.set(number, logged);
				}
				// A path or a finding may hold a line break, which would pass for another log line.
				const line = reason.replace(/\s+/g, " ");
				if (!logged.reasons.has(line)) lines.push(`dependabot ${number} ${head}: ${line}`);
				logged.reasons.add(line);
			};
			try {
				await this.visit(github, deps, pull, { number, head, base: judged }, say);
			} catch (error) {
				if (interrupted(error)) throw error;
				say(error instanceof Error ? error.message : String(error));
			}
		}
		return lines;
	}

	private async visit(
		github: GitHub,
		deps: GitHubDependencies,
		pull: ObjectValue,
		{ number, head, base }: { number: number; head: string; base: Base },
		say: (reason: string) => void,
	): Promise<void> {
		const { repository, state, deny, check } = this.options;
		// The watcher pushed or re-enqueued this head for a pick it is still recovering.
		if (requeuedHeads(state, number)?.heads.includes(head)) return;
		const id = string(pull.node_id);
		if (pull.auto_merge != null && !(await this.disarmed(github, number, id, head, say))) return;
		if (this.requested[number]?.includes(head)) {
			await this.dequeued(github, number, id, head, say, false, true);
			return;
		}

		const handoff = `${head} ${base.key}`;
		const refusal = `${handoff} ${String(pull.updated_at)}`;
		const settled = this.settled.get(number);
		if (settled && (settled.key === handoff || settled.key === refusal) && deps.now() < settled.until) {
			await this.dequeued(github, number, id, head, say, true);
			return;
		}
		const pr = { ...repository, number };
		/** How far {@link claim} got: null until every gate passed, then whether it recorded the head. */
		let claimed: boolean | null = null;
		try {
			if (base.optOut !== null) throw new Handoff(base.optOut);
			const action = await classifyBot(github, pr, { head, deny });
			if (action.action === "writer_handoff") throw new Handoff(action.reason);
			// Retargeted since the listing: the watcher of its new base visits it.
			if (action.base !== this.options.base) return;
			const { pull: live } = await readPicks(github, id, head, this.options.base);
			// The own queue ejects a pick for either of these, and `land()` checks neither.
			if (live.reviewDecision === "CHANGES_REQUESTED") throw new Refusal("a reviewer requested changes");
			if (base.resolution && (await unresolved(github, id)) > 0)
				throw new Refusal("it has unresolved review threads, which its base requires resolved");
			// An unread pick could have been this head's.
			if (object(object(live.picks).pageInfo).hasPreviousPage === true)
				throw new Handoff("it was queued or armed more times than one read lists");
			const { outcome } = await land(
				pr,
				{
					sha: head,
					auto: true,
					base: action.base,
					check,
					requesting: async () => {
						claimed = false;
						claimed = await this.claim(github, number, id, head, say);
						if (!claimed) throw new Unlisted("cannot tell yet which head an earlier request was for");
					},
					retryMutations: false,
				},
				deps,
			);
			say(outcome);
		} catch (error) {
			if (!(error instanceof Error) || interrupted(error) || transient(error) || error instanceof GitHubOutage)
				throw error;
			// GitHub's own refusal made no request, unlike a lost answer.
			const refused = error instanceof Refusal || error instanceof GitHubGraphQLError;
			if (claimed && refused) this.forget(number, head);
			// Never requested, so what an earlier head's request queued goes too.
			if (claimed === null && !(await this.dequeued(github, number, id, head, say, true))) return;
			if (error instanceof Handoff) this.settled.set(number, { key: handoff, until: Number.POSITIVE_INFINITY });
			else if (refused && !(error instanceof Unlisted))
				this.settled.set(number, { key: refusal, until: deps.now() + REFUSAL_TTL });
			say(error instanceof Handoff ? `needs a maintainer: ${error.message}` : error.message);
		}
	}

	/**
	 * Whether the PR has no auto-merge request left, once one made for an earlier head is turned off, held or not. One
	 * for the current head is recorded and stays, as does one GitHub cannot yet tell the head of.
	 */
	private async disarmed(
		github: GitHub,
		number: number,
		id: string,
		head: string,
		say: (reason: string) => void,
	): Promise<boolean> {
		const read = () => readPicks(github, id, head, this.options.base);
		const { pull, request, moved } = await read();
		if (moved) return false;
		if (request === null) return true;
		const armed = await enabledHead(github, pull, say);
		if (armed === null) {
			say("waiting for GitHub to tell which head its auto-merge was enabled on");
			return false;
		}
		this.record(number, armed);
		if (armed === head) return false;
		const now = await read();
		if (now.moved) return false;
		if (now.request === null) return true;
		// Someone armed it again since: the next pass reads that request.
		if (now.request !== request) return false;
		try {
			await github.graphql(
				"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
				{ id },
			);
		} catch (error) {
			// Someone else turned it off first.
			if (!(error instanceof GitHubGraphQLError) || (await read()).request !== null) throw error;
			return true;
		}
		say(`turned off the auto-merge enabled on ${armed}`);
		return true;
	}

	/**
	 * Take a head the watcher will not land out of GitHub's merge queue when GitHub put it there for the watcher's own
	 * request on an earlier head, which it can do before a pass turns that request off. GitHub credits that entry to
	 * whoever armed the PR, so a person's entry, which may be a pick of this head, stays. False while GitHub cannot yet
	 * tell which head the request was made on.
	 */
	private async dequeued(
		github: GitHub,
		number: number,
		id: string,
		head: string,
		say: (reason: string) => void,
		removeCurrent = false,
		recorded = false,
	): Promise<boolean> {
		const { pull, app, picks, entry, moved } = await readPicks(github, id, head, this.options.base);
		if (moved || entry === null) return true;
		const added = picks.filter(({ __typename }) => __typename === "AddedToMergeQueueEvent").at(-1);
		const arm = picks.filter(({ __typename }) => __typename !== "AddedToMergeQueueEvent").at(-1);
		if (!added || !arm || login(added.actor) !== app || login(arm.actor) !== app) return true;
		if (string(added.createdAt) < string(arm.createdAt)) return true;
		const at = string(added.createdAt);
		const queued = await headBefore(github, pull, Date.parse(at), `the head was queued at ${at}`, say);
		if (queued === null) {
			say("waiting for GitHub to tell which head put it in the merge queue");
			return false;
		}
		const armedAt = string(arm.createdAt);
		const armed = await headBefore(
			github,
			pull,
			Date.parse(armedAt),
			`the head auto-merge was enabled on at ${armedAt}`,
			say,
		);
		if (armed === null) {
			say("waiting for GitHub to tell which head auto-merge was enabled on");
			return false;
		}
		const latestRecorded = this.requested[number]?.at(-1) === head;
		if (queued === head && !removeCurrent && (latestRecorded || !recorded || armed === head)) return true;
		const now = await readPicks(github, id, head, this.options.base);
		if (now.moved || now.entry !== entry) return true;
		try {
			await github.graphql(WRITE.dequeuePullRequest, { id });
		} catch (error) {
			// It left the queue first.
			if (
				!(error instanceof GitHubGraphQLError) ||
				(await readPicks(github, id, head, this.options.base)).entry !== null
			)
				throw error;
			return true;
		}
		this.rememberDequeued(number, at);
		say(`took it out of the merge queue, where the auto-merge enabled on ${armed} had put it`);
		return true;
	}

	private rememberDequeued(number: number, at: string): void {
		this.dequeuedAt[number] = [...new Set([...(this.dequeuedAt[number] ?? []), at])];
		this.save();
	}

	/**
	 * Record `head` as requested just before its request, so a crash can lose the request but never repeat it. It first
	 * records each head the PR's timeline shows anyone picked, and refuses if `head` is one, even if that pick has
	 * ended. False, recording no `head`, while GitHub cannot tell which head a pick was for.
	 */
	private async claim(
		github: GitHub,
		number: number,
		id: string,
		head: string,
		say: (reason: string) => void,
	): Promise<boolean> {
		let live = await readPicks(github, id, head, this.options.base);
		if (live.picks.length > 0) {
			const { pull, picks } = live;
			for (const at of new Set(picks.map(({ createdAt }) => string(createdAt)))) {
				if (this.dequeuedAt[number]?.includes(at)) continue;
				const picked = await headBefore(github, pull, Date.parse(at), `the head picked at ${at}`, say);
				if (picked === null) return false;
				this.record(number, picked);
			}
			// Reading the activity took time in which someone may have picked it, or taken that pick back.
			live = await readPicks(github, id, head, this.options.base);
			if (live.picks.length !== picks.length) return false;
		}
		if (live.moved || live.pull.baseRefName !== this.options.base)
			throw new Refusal("the pull request changed while its landing was requested");
		if (this.requested[number]?.includes(head) || live.entry !== null || live.request !== null) {
			this.record(number, head);
			throw new Refusal("its landing was already requested");
		}
		this.record(number, head);
		return true;
	}

	private record(number: number, head: string): void {
		const heads = this.requested[number] ?? [];
		if (heads.includes(head)) return;
		this.requested[number] = [...heads, head];
		this.save();
	}

	/** Take back {@link record}'s `head`, whose request GitHub refused. */
	private forget(number: number, head: string): void {
		this.requested[number] = this.requested[number]!.filter((other) => other !== head);
		this.save();
	}

	private save(): void {
		save(join(this.options.state, DEPENDABOT_STATE), { requested: this.requested, dequeued: this.dequeuedAt }, true);
	}

	/** Forget what earlier passes learned of PRs no longer in `open`, but the heads requested only once a PR merges. */
	private async prune(github: GitHub, open: ReadonlySet<number>): Promise<void> {
		for (const memory of [this.settled, this.logged])
			for (const number of memory.keys()) if (!open.has(number)) memory.delete(number);
		for (const number of open) this.closed.delete(number);
		for (const number of Object.keys(this.requested).map(Number)) {
			if (open.has(number) || this.closed.has(number)) continue;
			const path = `${repositoryPath(this.options.repository)}/pulls/${number}`;
			const response = await github.request(path, { allow: [404] });
			if (!response.ok || object(await response.json()).merged !== true) {
				this.closed.add(number);
				continue;
			}
			delete this.requested[number];
			delete this.dequeuedAt[number];
			this.save();
		}
	}
}
