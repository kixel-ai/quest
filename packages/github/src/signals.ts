// What holds a PR's head from landing besides its checks: a finding on the head that no writer has answered, from an
// online reviewer the base requires, and a maintainer decision recorded in a comment after the head was committed that
// nothing has answered. An optional reviewer's findings, such as CodeRabbit's on a base that requires none of its
// checks, are suggestions and hold nothing.
import type { PullRequest, Repository, Signal } from "@kixel-ai/quest-core/forge";
import { holdClaimNonce } from "@kixel-ai/quest-core/hold";
import { LAND_PICK } from "@kixel-ai/quest-core/land-pick";
import { ACTIONS_APP } from "./checks";
import {
	array,
	ChangedWhileReading,
	type GitHubReader,
	type ObjectValue,
	object,
	type Requirements,
	repositoryPath,
	requirements,
	string,
} from "./client";
import { type Activity, bodyFindings, isBot, login, readActivity, reviewerOf } from "./online-review";
import { permission } from "./permission";

/** The picked heads whose signals a later commit carries unread, and when the pick was made. */
export interface Carried {
	heads: string[];
	picked: string;
}

/**
 * The marker a comment's first line opens with to record a maintainer or orchestrator decision, after markup such as
 * `**` but not in a quote or code, which four leading spaces or a tab also start.
 */
const DECISION = /^ {0,3}(?![ \t])[^A-Za-z>`~\n]*(?:Maintainer|Orchestrator) decision\b/i;
/** A body's first line of prose, past markup such as a bot's HTML comments and images, cut short. */
const firstLine = (body: string) =>
	body
		.replace(/<!--[\s\S]*?-->|<[^>\n]*>/g, "")
		.split("\n")
		.map((line) => line.replace(/\*\*|__/g, "").trim())
		.find((line) => /[A-Za-z]/.test(line))
		?.slice(0, 120) ?? "";

/** The `#...` anchor of a GitHub URL. */
const anchorOf = (url: string) => url.slice(url.lastIndexOf("#"));

/** Whether `body` links `url`'s anchor whole, not as the start of a longer ID such as `#issuecomment-90` for `-9`. */
const links = (body: string, url: string) =>
	body
		.split(anchorOf(url))
		.slice(1)
		.some((rest) => !/^[\w-]/.test(rest));

/** A signal as {@link signals} finds it: a finding also names the bot account that posted it, if any, and its commit. */
type Found = Signal & { poster?: string | null; commit?: string };

/**
 * The signals on `pull`'s head, given which accounts can push to its repository, before {@link readSignals} drops
 * those of reviewers the base does not require. A finding is an online
 * reviewer's, from its latest pass over the head: a review thread it opened that is unresolved with no writer's reply,
 * or a `[P<n>]` line of that pass's body that no writer's later comment links. A
 * decision is a writer's comment opening with {@link DECISION}, posted after the head was committed, that no writer's
 * later comment links: a head committed before a decision cannot have applied it. A bot is never a writer.
 * `carried` names heads a writer picked that a commit since carries forward unread, such as the queue's: findings on
 * them hold too, and so does a decision posted after its pick.
 */
export function signals(pull: Activity, writers: ReadonlySet<string>, carried?: Carried): Found[] {
	const writer = (actor: unknown) => !isBot(actor) && writers.has(login(actor) ?? "");
	const found: Found[] = [];
	const heads = new Set([pull.head, ...(carried?.heads ?? [])]);
	const reviews = pull.reviews.map((review) => ({
		id: String(review.id),
		url: String(review.url),
		// A review names its reviewer in its body only under a bot's or a writer's account, so a forged one replaces nothing.
		reviewer: isBot(review.author) || writer(review.author) ? reviewerOf(review) : null,
		// The account whose required check can make the reviewer required: a bot's, never a person's.
		poster: isBot(review.author) ? login(review.author) : null,
		body: typeof review.body === "string" ? review.body : "",
		at: Date.parse(String(review.submittedAt)),
		commit: review.commit != null ? String(object(review.commit).oid) : "",
		// A dismissed review is withdrawn: it holds nothing.
		head: review.state !== "DISMISSED" && review.commit != null && heads.has(String(object(review.commit).oid)),
	}));
	const byId = new Map(reviews.map((review) => [review.id, review]));
	const opened = new Set(
		pull.reviewThreads.flatMap((thread) => {
			const review = array(object(thread.comments).nodes)[0]?.pullRequestReview;
			return review ? [String(object(review).id)] : [];
		}),
	);
	const comments = pull.comments
		.map((comment) => ({
			author: comment.author,
			writer: writer(comment.author),
			body: String(comment.body ?? ""),
			url: String(comment.url ?? ""),
			at: Date.parse(String(comment.createdAt)),
		}))
		.sort((a, b) => a.at - b.at);

	for (const thread of pull.reviewThreads) {
		if (thread.isResolved === true) continue;
		const [first, ...replies] = array(object(thread.comments).nodes);
		const opener = first?.pullRequestReview ? byId.get(String(object(first.pullRequestReview).id)) : undefined;
		if (!opener?.reviewer || !opener.head) continue;
		// A named reviewer posts under a person's account, so only its name, on the reply or the review holding it, tells
		// its replies from an answer.
		const own = (comment: ObjectValue) =>
			opener.body.startsWith("Automated review by") &&
			(reviewerOf(comment) === opener.reviewer ||
				(comment.pullRequestReview != null &&
					byId.get(String(object(comment.pullRequestReview).id))?.reviewer === opener.reviewer));
		if (replies.some((reply) => !own(reply) && writer(reply.author))) continue;
		found.push({
			kind: "finding",
			url: String(first!.url ?? opener.url),
			author: opener.reviewer,
			text: firstLine(String(first!.body ?? "")),
			poster: opener.poster,
			commit: opener.commit,
		});
	}

	// Each reviewer's latest pass over each head lists what it still finds there; a pass may only open threads. A late
	// pass over a carried head says nothing of another, nor one posted under another account of one under a bot's.
	const latest = new Map<string, (typeof reviews)[number]>();
	for (const review of reviews)
		if (review.reviewer !== null && review.head && (review.body.trim() !== "" || opened.has(review.id))) {
			const key = `${review.reviewer}\n${review.poster ?? ""}\n${review.commit}`;
			const prior = latest.get(key);
			if (!prior || prior.at <= review.at) latest.set(key, review);
		}
	const passes = [...latest.values()]
		.map((pass) => ({ ...pass, titles: bodyFindings(pass.body).map((finding) => finding.title), answered: false }))
		.filter((pass) => pass.titles.length > 0)
		.sort((a, b) => a.at - b.at);
	// A writer answers a pass by linking it; an answer word alone cannot tell which finding it meant.
	for (const pass of passes)
		pass.answered = comments.some(
			(comment) => comment.writer && comment.at >= pass.at && links(comment.body, pass.url),
		);
	for (const pass of passes)
		if (!pass.answered)
			for (const title of pass.titles)
				found.push({
					kind: "finding",
					url: pass.url,
					author: pass.reviewer!,
					text: title,
					poster: pass.poster,
					commit: pass.commit,
				});

	const committed = Math.min(Date.parse(pull.committed), carried ? Date.parse(carried.picked) : Infinity);
	for (const decision of comments) {
		if (!decision.writer || !DECISION.test(decision.body) || decision.at <= committed) continue;
		// Head-bound land approvals are forge evidence, not unresolved signals.
		if (LAND_PICK.test(decision.body)) continue;
		if (comments.some((reply) => reply.writer && reply.at > decision.at && links(reply.body, decision.url))) continue;
		found.push({
			kind: "decision",
			url: decision.url,
			author: login(decision.author) ?? "-",
			text: firstLine(decision.body),
		});
	}
	return found;
}

/** An account whose push access is in question: its login, whether it is a bot, and its association with the repository. */
interface Account {
	login: string;
	bot: boolean;
	association: unknown;
}

/**
 * How {@link canPush} handles an unreadable collaborator lookup (such as HTTP 403 from a token without push access):
 * `"throw"` (the default, used by landing gates) always throws; `"contributor"` fails closed to false for associations
 * other than MEMBER and COLLABORATOR so read-only contributor commands keep working, while still throwing for MEMBER
 * and COLLABORATOR; `"unverified"` fails closed to false for every association, for labels that claim only verified
 * access.
 */
type UnreadableAccess = "throw" | "contributor" | "unverified";

/**
 * Whether `account` can push to `repository`. Bots and deleted (`ghost`) accounts never can; an author association of
 * OWNER always can. Every other association — including MEMBER, COLLABORATOR, CONTRIBUTOR, and NONE — queries
 * {@link permission}, because repo-scoped GitHub App tokens without org `members: read` mask org owners and team
 * members as CONTRIBUTOR or NONE on repositories where they are not direct collaborators, while MEMBER and
 * COLLABORATOR may only hold read access. Server and transport errors always throw; unreadable lookups follow
 * `unreadable`, defaulting to `"throw"` so no failure silently drops a writer on landing gates.
 */
export async function canPush(
	client: GitHubReader,
	repository: Repository,
	account: Account,
	unreadable: UnreadableAccess = "throw",
): Promise<boolean> {
	if (account.bot || !account.login || account.login.toLowerCase() === "ghost") return false;
	if (account.association === "OWNER") return true;
	const result = await permission(client, repository, account.login);
	if ("unreadable" in result) {
		if (unreadable === "unverified") return false;
		if (unreadable === "contributor" && account.association !== "MEMBER" && account.association !== "COLLABORATOR")
			return false;
		throw new Error(`cannot read the permission of ${account.login}: ${result.unreadable}`);
	}
	return result.kind === "write";
}

/** A PR author's login and whether they can push to the PR's base repository. */
export interface Author {
	login: string;
	access: "write" | "read";
}

/**
 * The access of a PR's GraphQL `author`, or null when GitHub shows none, as for a deleted account. Defaults to
 * `unreadable = "contributor"` so contributor-facing reads fail closed to `"read"` for non-MEMBER/COLLABORATOR authors
 * when the token cannot read collaborators.
 */
export async function authorAccess(
	client: GitHubReader,
	repository: Repository,
	author: unknown,
	association: unknown,
	unreadable: UnreadableAccess = "contributor",
): Promise<Author | null> {
	const name = login(author);
	if (name === null) return null;
	const writer = await canPush(client, repository, { login: name, bot: isBot(author), association }, unreadable);
	return { login: name, access: writer ? "write" : "read" };
}

const associationRank = (association: unknown): number => {
	if (association === "OWNER") return 2;
	if (association === "MEMBER" || association === "COLLABORATOR") return 1;
	return 0;
};

/**
 * Which of `actors` can push to `repository`. Bots never can; human logins are deduplicated case-insensitively,
 * keeping the strongest association seen (`OWNER` > `MEMBER`/`COLLABORATOR` > other) so a weaker entry never hides an
 * OWNER short-circuit or a MEMBER/COLLABORATOR unreadable-permission failure.
 */
export async function writersOf(
	client: GitHubReader,
	repository: Repository,
	actors: { actor: unknown; association: unknown }[],
	unreadable: UnreadableAccess = "throw",
): Promise<Set<string>> {
	const writers = new Set<string>();
	const byLogin = new Map<string, { names: Set<string>; association: unknown; rank: number }>();
	for (const { actor, association } of actors) {
		const name = login(actor);
		if (name === null || isBot(actor)) continue;
		const key = name.toLowerCase();
		const rank = associationRank(association);
		const prior = byLogin.get(key);
		if (!prior) {
			byLogin.set(key, { names: new Set([name]), association, rank });
		} else {
			prior.names.add(name);
			if (rank > prior.rank) {
				prior.association = association;
				prior.rank = rank;
			}
		}
	}
	await Promise.all(
		[...byLogin.values()].map(async ({ names, association }) => {
			const canonical = names.values().next().value!;
			if (await canPush(client, repository, { login: canonical, bot: false, association }, unreadable))
				for (const name of names) writers.add(name);
		}),
	);
	return writers;
}

/** The head's check contexts, each with whether the PR's base requires it and the account that posts it. */
const REQUIRED_CONTEXTS = (numberExpr: string, after: string) => `statusCheckRollup {
		contexts(first: 100${after}) {
			pageInfo { hasNextPage endCursor }
			nodes {
				__typename
				... on CheckRun { isRequired(pullRequestNumber: ${numberExpr}) checkSuite { app { slug } } }
				... on StatusContext { isRequired(pullRequestNumber: ${numberExpr}) creator { __typename login } }
			}
		}
	}`;

const REQUIRED = `query RequiredPosters($owner: String!, $name: String!, $number: Int!, $oid: GitObjectID!, $after: String) {
	repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit { ${REQUIRED_CONTEXTS("$number", ", after: $after")} } } }
}`;

/** Maximum commits checked per batched `RequiredPostersBatch` query (10 × 100 contexts = 1 GraphQL point). */
const REQUIRED_BATCH = 10;

function collectPosters(commit: unknown, number: number, head: string, posters: Set<string>): string | null {
	if (commit === null || commit === undefined) throw new Error(`commit ${head} of PR #${number} is missing`);
	const rollup = object(commit).statusCheckRollup;
	if (rollup === null || rollup === undefined) return null;
	const page = object(object(rollup).contexts);
	for (const context of array(page.nodes)) {
		if (context.isRequired !== true) continue;
		const app = object(object(context.checkSuite ?? {}).app ?? {});
		const poster =
			context.__typename === "CheckRun"
				? typeof app.slug === "string"
					? `${app.slug}[bot]`
					: null
				: login(context.creator);
		if (poster !== null) posters.add(poster);
	}
	const info = object(page.pageInfo);
	return info.hasNextPage === true ? string(info.endCursor) : null;
}

/**
 * The accounts that post a check `number`'s base requires on `head`, as GitHub judges it for the PR: a check run's app
 * as its bot, and a commit status's creator. A reviewer posting under one of them is one the base requires. Every
 * GitHub Actions workflow posts as `github-actions[bot]`, so a reviewer posting as that account is required wherever
 * any Actions job is, and one posting as its own bot from a required workflow is not.
 */
export async function requiredPosters(
	client: GitHubReader,
	repository: Repository,
	number: number,
	head: string,
	after: string | null = null,
): Promise<Set<string>> {
	const posters = new Set<string>();
	for (let cursor = after; ; ) {
		const data = await client.graphql(REQUIRED, {
			owner: repository.owner,
			name: repository.repo,
			number,
			oid: head,
			after: cursor,
		});
		const next = collectPosters(object(data.repository).object, number, head, posters);
		if (next === null) return posters;
		cursor = next;
	}
}

/**
 * Which of `posters`, bot logins such as `rabbit[bot]`, are apps whose checks `needs` names, so the base requires them
 * even before {@link requiredPosters} sees one of their checks on the head. A requirement that takes a check from any
 * app names no poster, and neither does a private app the token cannot read.
 */
export async function requiredApps(
	client: GitHubReader,
	needs: Pick<Requirements, "checks" | "workflows">,
	posters: Iterable<string>,
): Promise<Set<string>> {
	// An Actions job's review comes from a run already reporting, and one that only builds the queue never reports here.
	const apps = new Set(needs.checks.flatMap(({ app }) => (app === null || app === ACTIONS_APP ? [] : [app])));
	if (needs.workflows.length > 0) apps.add(ACTIONS_APP);
	const required = new Set<string>();
	if (apps.size === 0) return required;
	for (const poster of new Set(posters)) {
		const slug = poster.replace(/\[bot\]$/, "");
		const response = await client.request(`/apps/${encodeURIComponent(slug)}`, { allow: [403, 404] });
		if (response.ok && apps.has(Number(object(await response.json()).id))) required.add(poster);
	}
	return required;
}

/** Read {@link requiredPosters} for many `(number, commit)` pairs in batches, paging any commit past 100 contexts. */
async function readRequiredPosters(
	client: GitHubReader,
	repository: Repository,
	pairs: { key: string; number: number; commit: string }[],
): Promise<Map<string, Set<string>>> {
	const results = new Map<string, Set<string>>();
	for (let start = 0; start < pairs.length; start += REQUIRED_BATCH) {
		const batch = pairs.slice(start, start + REQUIRED_BATCH);
		const varDecls = batch.map((_, i) => `$n${i}: Int!, $o${i}: GitObjectID!`).join(", ");
		const fields = batch
			.map((_, i) => `c${i}: object(oid: $o${i}) { ... on Commit { ${REQUIRED_CONTEXTS(`$n${i}`, "")} } }`)
			.join(" ");
		const variables: ObjectValue = { owner: repository.owner, name: repository.repo };
		for (let i = 0; i < batch.length; i++) {
			variables[`n${i}`] = batch[i]!.number;
			variables[`o${i}`] = batch[i]!.commit;
		}
		const data = await client.graphql(
			`query RequiredPostersBatch($owner: String!, $name: String!, ${varDecls}) { repository(owner: $owner, name: $name) { ${fields} } }`,
			variables,
		);
		const repo = object(data.repository);
		for (let i = 0; i < batch.length; i++) {
			const { key, number, commit } = batch[i]!;
			const posters = new Set<string>();
			const next = collectPosters(repo[`c${i}`], number, commit, posters);
			if (next !== null)
				for (const poster of await requiredPosters(client, repository, number, commit, next)) posters.add(poster);
			results.set(key, posters);
		}
	}
	return results;
}

/**
 * Conversation comments, review bodies, and inline review comments on `pull` posted by verified non-bot accounts in
 * `writers`, sorted chronologically (oldest first) before any prompt truncation.
 */
export function verifiedWriterComments(
	pull: Activity,
	writers: ReadonlySet<string>,
): { login: string; at: string; on?: string; body: string }[] {
	const rows: { row: ObjectValue; at: unknown; on?: string }[] = [
		...pull.comments.map((row) => ({ row, at: row.createdAt })),
		...pull.reviews.map((row) => ({ row, at: row.submittedAt })),
	];
	for (const thread of pull.reviewThreads) {
		const path = typeof thread.path === "string" && thread.path !== "" ? thread.path : undefined;
		const on = path === undefined ? undefined : typeof thread.line === "number" ? `${path}:${thread.line}` : path;
		for (const row of array(object(thread.comments).nodes)) rows.push({ row, at: row.createdAt, on });
	}
	const found: { login: string; at: string; on?: string; body: string }[] = [];
	for (const { row, at, on } of rows) {
		const body = typeof row.body === "string" ? row.body.trim() : "";
		const user = row.author == null ? null : object(row.author);
		if (
			body === "" ||
			holdClaimNonce(body) !== null ||
			typeof at !== "string" ||
			user === null ||
			user.__typename !== "User"
		)
			continue;
		const who = string(user.login);
		if (!writers.has(who)) continue;
		found.push({ login: who, at, ...(on !== undefined && { on }), body });
	}
	return found.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/**
 * The signals on each PR's current head, by number, with the head they were read for, and those `carried` carries.
 * A finding holds only when the base requires the bot account that posted it: one that posts a required check on the
 * commit it reviewed, which a carried head keeps after a push, or whose app the base's rules name, as
 * {@link requiredApps} reads them. An optional reviewer's, and one posted under a person's account, are left out.
 */
export async function readSignals(
	client: GitHubReader,
	repository: Repository,
	numbers: number[],
	carried?: ReadonlyMap<number, Carried>,
	options?: { unreadable?: UnreadableAccess },
): Promise<Map<number, { head: string; signals: Signal[] }>> {
	const pulls = await readActivity(client, repository, numbers);
	for (const [number, pull] of pulls)
		if (pull.moved) throw new ChangedWhileReading(`the head of PR #${number} changed while it was read; retry`);
	const actors = [...pulls.values()].flatMap((pull) => [
		...pull.reviews.map((review) => ({ actor: review.author, association: review.authorAssociation })),
		...pull.comments.map((comment) => ({ actor: comment.author, association: comment.authorAssociation })),
		...pull.reviewThreads.flatMap((thread) =>
			array(object(thread.comments).nodes).map((comment) => ({
				actor: comment.author,
				association: comment.authorAssociation,
			})),
		),
	]);
	const writers = await writersOf(client, repository, actors, options?.unreadable);
	const read = new Map<number, { head: string; signals: Signal[] }>();
	const byPull = new Map<number, { pull: Activity; found: Found[] }>();
	const needed = new Map<string, { key: string; number: number; commit: string }>();
	for (const [number, pull] of pulls) {
		const found = signals(pull, writers, carried?.get(number));
		byPull.set(number, { pull, found });
		// Only a commit with a bot's finding pays for reading which accounts post the checks its base requires.
		for (const { poster, commit } of found) {
			if (!poster || !commit) continue;
			const key = `${number}\0${commit}`;
			if (!needed.has(key)) needed.set(key, { key, number, commit });
		}
	}
	const required = await readRequiredPosters(client, repository, [...needed.values()]);
	const bases = new Map<string, Requirements>();
	for (const [number, { pull, found }] of byPull) {
		const posts = ({ poster, commit }: Found) =>
			!!poster && !!commit && required.get(`${number}\0${commit}`)!.has(poster);
		// Only a finding no required check vouches for yet pays for reading the base's rules.
		const unvouched = found.flatMap((each) => (each.poster && !posts(each) ? [each.poster] : []));
		let named = new Set<string>();
		if (pull.base !== undefined && unvouched.length > 0) {
			const needs = bases.get(pull.base) ?? (await requirements(client, repository, pull.base));
			bases.set(pull.base, needs);
			named = await requiredApps(client, needs, unvouched);
		}
		read.set(number, {
			head: pull.head,
			signals: found
				.filter((each) => each.kind !== "finding" || posts(each) || named.has(each.poster ?? ""))
				.map(({ kind, url, author, text }) => ({ kind, url, author, text })),
		});
	}
	return read;
}

/** Signals as one line each, for a refusal or a comment. */
export function describe(found: Signal[]): string {
	return found.map((signal) => `${signal.kind} by ${signal.author}: ${signal.text} (${signal.url})`).join("; ");
}

/**
 * The first line of a writer's comment that picks a takeover of a contributor's PR, after the markup a decision's
 * opening allows, with nothing else on it: `Maintainer decision: takeover`. Any explanation goes on the lines after.
 */
const TAKEOVER = /^ {0,3}(?![ \t])[^A-Za-z>`~\n]*Maintainer decision\b[*_ \t]*:?[*_ \t]*take ?over[*_ \t]*(?:\r?\n|$)/i;

/** Whether an account that can push to `repository` recorded a takeover of PR `number` in a comment. */
export const tookOver = (client: GitHubReader, repository: Repository, number: number): Promise<boolean> =>
	writerSaid(client, repository, number, (body) => TAKEOVER.test(body));

/**
 * Whether an account that can push to `repository` picked one of `heads` of PR `number` to land in a comment: the head
 * itself, or one the caller proved it only regenerates.
 */
export const landPicked = (
	client: GitHubReader,
	repository: Repository,
	number: number,
	heads: readonly string[],
): Promise<boolean> => {
	const picked = new Set(heads.map((head) => head.toLowerCase()));
	return writerSaid(client, repository, number, (body) => {
		const [, unreviewed, sha] = LAND_PICK.exec(body) ?? [];
		return sha !== undefined && unreviewed === undefined && picked.has(sha.toLowerCase());
	});
};

/** Whether a writer's comment approves an unreviewed landing of one of the named heads. */
export const landUnreviewed = (
	client: GitHubReader,
	pr: PullRequest,
	sha: string,
	carried: readonly string[] = [],
	fallback = false,
): Promise<boolean> => {
	const wanted = new Set([sha, ...carried].map((head) => head.toLowerCase()));
	return writerSaid(
		client,
		pr,
		pr.number,
		(body) => {
			const [, unreviewed, sha] = LAND_PICK.exec(body) ?? [];
			return unreviewed !== undefined && sha !== undefined && wanted.has(sha.toLowerCase());
		},
		fallback,
	);
};

/** Whether a comment on PR `number` that `says` accepts is by an account that can push to `repository`, never a bot. */
async function writerSaid(
	client: GitHubReader,
	repository: Repository,
	number: number,
	says: (body: string) => boolean,
	fallback = false,
): Promise<boolean> {
	const pull = (await readActivity(client, repository, [number])).get(number)!;
	let picks = pull.comments.filter((comment) => says(String(comment.body ?? "")));
	if (fallback && picks.length === 0) {
		// Activity can lag a freshly posted comment. The REST fallback keeps the account type so a bot cannot impersonate a
		// person's pick while the GraphQL connection catches up.
		picks = (await client.all(`${repositoryPath(repository)}/issues/${number}/comments?per_page=100`))
			.map((row) => {
				const author = row.user == null ? null : object(row.user);
				return {
					author: author === null ? null : { ...author, __typename: author.type === "Bot" ? "Bot" : "User" },
					authorAssociation: row.author_association,
					body: row.body,
				};
			})
			.filter((comment) => says(String(comment.body ?? "")));
	}
	const writers = await writersOf(
		client,
		repository,
		picks.map((comment) => ({ actor: comment.author, association: comment.authorAssociation })),
	);
	return picks.some((comment) => !isBot(comment.author) && writers.has(login(comment.author) ?? ""));
}

/**
 * The author of PR `number` as the REST API shows them now, whether they are a bot and can push to `repository`, the
 * body they wrote, and whether its head is in the base repository itself (never once its fork is deleted). A deleted
 * account shows as ghost, who can push nowhere.
 */
export async function pullAuthor(
	client: GitHubReader,
	repository: Repository,
	number: number,
): Promise<{ login: string; bot: boolean; writer: boolean; body: string; inBase: boolean }> {
	const data = object(
		await (await client.request(`/repos/${repository.owner}/${repository.repo}/pulls/${number}`)).json(),
	);
	return authorOf(client, repository, data);
}

/** Resolve author permissions against the same REST snapshot that supplied a review's head and body. */
export async function authorOf(client: GitHubReader, repository: Repository, data: ObjectValue) {
	const user = data.user == null ? {} : object(data.user);
	const name = typeof user.login === "string" ? user.login : "ghost";
	const bot = user.type === "Bot";
	const id = (side: unknown) =>
		side == null ? undefined : object(side).repo == null ? undefined : object(object(side).repo).id;
	const head = id(data.head);
	return {
		login: name,
		bot,
		writer: await canPush(client, repository, { login: name, bot, association: data.author_association }),
		body: typeof data.body === "string" ? data.body : "",
		inBase: typeof head === "number" && head === id(data.base),
	};
}
