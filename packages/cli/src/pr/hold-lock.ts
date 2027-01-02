// `quest pr hold` and `release`: one session works on a PR at
// a time. It holds the `quest:active` label, and the ID of the timeline event
// that added the label is its hold token, since sessions often share an account.
// GitHub records no event for adding a label already there, so two sessions adding
// it at once see one token; the earliest claim comment naming that token owns it.

import { randomUUID } from "node:crypto";
import { type Hold, type PullRequest, Refusal } from "@kixel-ai/quest-core/forge";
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
import { QUEUE_CHECK } from "@kixel-ai/quest-core/pr-policy";
import { commitCheckContexts, currentChecks } from "@kixel-ai/quest-github/checks";
import {
	GitHub,
	type GitHubDependencies,
	type GitHubReader,
	type ObjectValue,
	object,
	type RepositoryReader,
	repositoryPath,
	string,
} from "@kixel-ai/quest-github/client";
import {
	ago,
	type LabelEvent,
	type LabelIds,
	readSnapshot,
	type Snapshot,
	starterHeld,
} from "@kixel-ai/quest-github/hold";
import { permission } from "@kixel-ai/quest-github/permission";
import { classifyCheck } from "@kixel-ai/quest-github/status";
import type { SessionHold, SessionRecord } from "./session-holds";

type LabelSnapshot = Awaited<ReturnType<typeof readSnapshot>>;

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

/** Take `pr`, keep the hold `token` names, or skip the label for a fork author without write access. */
export async function take(
	pr: PullRequest,
	token: string | null,
	deps: GitHubDependencies,
	options: TakeOptions = {},
	reader?: RepositoryReader,
): Promise<Hold | null> {
	const { record = null, taken } = options;
	const labels = await Labels.forPull(pr, deps, reader);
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
			if (kept?.voided && kept.nonce)
				await labels.withdraw(`${takeoverOf(kept.voided.id)}.${kept.nonce}`, kept.voided.time);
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
	snapshot: LabelSnapshot,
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
				await labels.requireWriter();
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
		if (snapshot.forkAuthorAccess === "read" || snapshot.forkAuthorAccess === "triage") {
			deps.warn(
				`${snapshot.url}: your fork PR is in a repository you cannot push to, so you are continuing without a hold`,
			);
			taken?.(snapshot);
			return null;
		}
		await labels.requireWriter();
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
	// Verify write permission unconditionally before contesting, including crash-restarts resuming a pending claim.
	await labels.requireWriter(true);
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

/** Remove the label `token` holds. A label already gone is released; one added again since is not ours. */
export async function release(
	pr: PullRequest,
	token: string,
	deps: GitHubDependencies,
	reader?: RepositoryReader,
): Promise<Hold> {
	const labels = await Labels.forPull(pr, deps, reader);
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
export async function letGo(labels: Labels, snapshot: LabelSnapshot, token: string): Promise<void> {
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

export function open(snapshot: Snapshot): void {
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

export const closed = ({ url, state, head }: Snapshot) => new NotOpen(url, state, head);

/**
 * Refuse while another session holds the PR: a hold label other than `mine`,
 * or, when this session holds none and is not taking over, a draft its starter still holds.
 */
export function unheld(snapshot: Snapshot, mine: string | undefined, now: number, takeover = false): void {
	const other = snapshot.labels.find((name) => name !== mine);
	if (other !== undefined) throw new Refusal(holder(snapshot, other, now));
	if (mine === undefined && !takeover && starterHeld(snapshot)) throw starter(snapshot);
}

export const starter = ({ url }: Snapshot) =>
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
export function holder(snapshot: Snapshot, label: string, now: number): string {
	const added = latestHold(snapshot.events, label);
	const since = added ? `, added ${ago(now, added.time)}` : "";
	return `${snapshot.url} is held by ${label}${since}, so stop and report it; taking over a stale hold is the user's choice. If its session ended, run quest pr hold ${snapshot.url} --takeover=ended`;
}

/** One PR's labels on GitHub. */
export class Labels {
	readonly github: GitHub;
	readonly reader: GitHubReader;
	readonly repositoryReader?: RepositoryReader;
	readonly #appReader: boolean;

	static async forPull(pr: PullRequest, deps: GitHubDependencies, reader?: RepositoryReader): Promise<Labels> {
		return new Labels(pr, deps, true, await reader?.(pr), reader);
	}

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

	read(): Promise<LabelSnapshot> {
		return readSnapshot(this.reader, this.pr);
	}

	private has(snapshot: Snapshot, name: keyof LabelIds): boolean {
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
	async add(snapshot: LabelSnapshot, name: keyof LabelIds): Promise<LabelEvent[]> {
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

	async remove(snapshot: LabelSnapshot, name: keyof LabelIds): Promise<void> {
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

	/**
	 * Triage can add the label but cannot win its claim. Refuse before leaving a label nobody owns. Once the label is
	 * already on the PR, an unreadable lookup throws a plain `Error` so the pending local record survives for retry.
	 */
	async requireWriter(labeled = false): Promise<void> {
		const login = await this.commenter();
		const access = await permission(this.github, this.pr, login);
		if ("unreadable" in access) {
			const message = `cannot read the permission of ${login}: ${access.unreadable}`;
			throw labeled ? new Error(message) : new Refusal(message);
		}
		if (access.kind !== "write")
			throw new Refusal(
				labeled
					? `${login} needs write permission to take a PR hold (${ACTIVE_LABEL} is still on the PR). Use a personal token with write access`
					: `${login} needs write permission to take a PR hold. Use a personal token with write access`,
			);
	}

	private async writer(login: string): Promise<boolean> {
		// The configured reader may belong to a secondary account with no push access.
		const access = await permission(this.github, this.pr, login);
		if ("unreadable" in access) throw new Error(`cannot read the permission of ${login}: ${access.unreadable}`);
		return access.kind === "write";
	}

	/** The claims on `subject`, earliest first. Every session must count the same writers, including itself. */
	private async claims(subject: string, since: number): Promise<{ id: number; nonce: string }[]> {
		const from = new Date(since - 1000).toISOString();
		const rows = await this.github.all(`${this.path}/${this.pr.number}/comments?since=${from}&per_page=100`);
		const claims = [];
		// Only look up matching authors, once each per scan. A later scan must see a revocation.
		const writers = new Map<string, boolean>();
		for (const row of rows) {
			const nonce = holdClaimNonce(row.body);
			if (nonce === null || nonce.slice(0, nonce.lastIndexOf(".")) !== subject || row.user == null) continue;
			const login = string(object(row.user).login);
			if (!writers.has(login)) writers.set(login, await this.writer(login));
			if (writers.get(login)) claims.push({ id: Number(row.id), nonce });
		}
		return claims.sort((a, b) => a.id - b.id);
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
