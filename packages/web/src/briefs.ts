import { Access, holds } from "./access";
import { excerpt } from "./cards";
import * as fanout from "./fanout";
import { GITHUB, GitHubGraphQLError } from "./github";
import { installationClient } from "./installation";
import * as records from "./records";
import { type LocalReview, localReviews } from "./review";
import { type ShownRound, shownRounds, withPosted } from "./rounds";
import * as slugs from "./slugs";
import * as spend from "./spend";

export interface Target extends fanout.Repository {
	slug: string;
	installation: number;
	maintained: number;
	commit_sha: string | null;
}

/** Looks up a short slug only in repositories the viewer can read. */
export function target(env: Env, viewer: number, slug: string): Promise<Target | null> {
	return env.DB.prepare(
		`SELECT r.id, r.slug, r.owner, r.name, r.default_branch, r.installation_id AS installation, r.commit_sha,
			${holds(Access.maintain)} AS maintained FROM repositories r
		WHERE r.slug = ?2 AND ${holds(Access.read)}`,
	)
		.bind(viewer, slug)
		.first<Target>();
}

const QUEST = `query ShortQuest($owner: String!, $repo: String!, $expression: String!) {
	repository(owner: $owner, name: $repo) {
		databaseId
		object(expression: $expression) { ... on Blob { text isTruncated } }
	}
}`;

/** The quest document at the indexed commit, independent of which Worker version owns the repository object. */
export async function quest(
	env: Env,
	viewer: number,
	repo: Target,
	path: string,
): Promise<{
	commit: string;
	text: string;
} | null> {
	const commit = repo.commit_sha;
	if (commit === null) return null;
	const answer = await onGitHub<{
		repository: { databaseId: number; object: { text?: string; isTruncated?: boolean } | null } | null;
	}>(env, viewer, repo, QUEST, { expression: `${commit}:${path}` });
	const found = answer?.repository;
	if (found?.databaseId !== repo.id) return null;
	if (found.object?.isTruncated) throw new Error(`GitHub truncated the indexed quest document ${path}.`);
	return typeof found.object?.text === "string" ? { commit, text: found.object.text } : null;
}

interface PullRow {
	title: string;
	url: string;
	state: "draft" | "open" | "closed" | "merged";
	summary: string | null;
	size: string | null;
	tier: string | null;
	reviews: string | null;
	posted: string;
	head: string;
}

interface Review {
	reviewer: string;
	rounds: number;
	score: number | null;
}

interface Finding {
	title: string | null;
	severity: string | null;
	path: string | null;
	line: number | null;
}

interface PromptLink {
	id: number;
	message: string;
}

export interface Item {
	kind: "pull" | "issue";
	number: number;
	repository: string;
	title: string;
	githubUrl: string;
	state: PullRow["state"];
	head: string | null;
	size: string | null;
	risk: string | null;
	summary: string | null;
	reviews: Review[];
	findings: Finding[];
	prompts: (PromptLink & { url: string })[];
	cost: { usd: number; complete: boolean } | null;
}

/** One issue or PR, using the PR index before charging a GitHub read to the viewer. */
export async function item(env: Env, viewer: number, repo: Target, number: number): Promise<Item | null> {
	const repository = `${repo.owner}/${repo.name}`;
	const db = fanout.index(env, repo.id);
	const pull = await db
		.prepare(
			`SELECT title, url, CASE WHEN draft THEN 'draft' ELSE 'open' END AS state, summary, size,
			json_extract(risk, '$.tier') AS tier, local_reviews AS reviews, ${shownRounds("p")} AS posted, head_sha AS head
			FROM pulls p WHERE repository_id = ?1 AND number = ?2
		UNION ALL
		SELECT title, url, CASE WHEN merged_at IS NULL THEN 'closed' ELSE 'merged' END,
			summary, size, tier, reviewers, ${shownRounds("c")}, head_sha FROM closed_pulls c
			WHERE repository_id = ?1 AND number = ?2
		LIMIT 1`,
		)
		.bind(repo.id, number)
		.first<PullRow>();
	if (!pull) return fromGitHub(env, viewer, repo, number);

	const open = pull.state === "open" || pull.state === "draft";
	const posted: ShownRound[] = JSON.parse(pull.posted);
	const [totals, online, prompts] = await Promise.all([
		records.pull(env, viewer, repo.id, number),
		open
			? db
					.prepare(
						`SELECT f.title, f.severity, f.path, f.start_line AS line FROM review_findings f
			JOIN review_rounds r ON r.repository_id = f.repository_id AND r.number = f.number AND r.id = f.round_id
			WHERE f.repository_id = ?1 AND f.number = ?2 AND f.origin = 'forge' AND f.outcome = 'uncertain' AND r.head = ?3
			ORDER BY r.at, f.id`,
					)
					.bind(repo.id, number, pull.head)
					.all<Finding>()
					.then(({ results }) => results)
			: [],
		repo.maintained
			? db
					.prepare(
						"SELECT id, message FROM prompts WHERE repository_id = ? AND pull = ? AND present = 1 AND answered_at IS NULL ORDER BY position",
					)
					.bind(repo.id, number)
					.all<PromptLink>()
					.then(({ results }) => results)
			: [],
	]);
	const unresolved = open
		? posted.flatMap((round) =>
				round.head === pull.head
					? round.findings
							.filter((finding) => finding.outcome === "uncertain")
							.map(({ title, severity, path, start }) => ({ title, severity, path, line: start }))
					: [],
			)
		: [];

	return {
		kind: "pull",
		number,
		repository,
		title: pull.title,
		githubUrl: pull.url,
		state: pull.state,
		head: pull.head,
		size: pull.size,
		risk: pull.tier,
		summary: pull.summary,
		reviews: reviewsOf(withPosted(pull.reviews === null ? [] : JSON.parse(pull.reviews), posted)),
		findings: [...unresolved, ...online],
		prompts: prompts.map((prompt) => ({ ...prompt, url: slugs.promptPath(repo.id, prompt.id) })),
		cost: totals && totals.sessions > 0 ? { usd: totals.cost, complete: totals.complete } : null,
	};
}

function reviewsOf(reviews: LocalReview[]): Review[] {
	return reviews.map((r) => ({ reviewer: r.seat, rounds: r.rounds ?? 0, score: r.score ?? null }));
}

interface GitHubItem {
	__typename: "Issue" | "PullRequest";
	title: string;
	body: string;
	state: "OPEN" | "CLOSED" | "MERGED";
	isDraft?: boolean;
	headRefOid?: string;
	repository: { databaseId: number };
}

const ITEM = `query ShortItem($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) {
		issueOrPullRequest(number: $number) {
			__typename
			... on Issue { title body state repository { databaseId } }
			... on PullRequest { title body state isDraft headRefOid repository { databaseId } }
		}
	}
}`;

async function fromGitHub(env: Env, viewer: number, repo: Target, number: number): Promise<Item | null> {
	const repository = `${repo.owner}/${repo.name}`;
	const base = `${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
	const answer = await onGitHub<{ repository: { issueOrPullRequest: GitHubItem | null } | null }>(
		env,
		viewer,
		repo,
		ITEM,
		{ number },
	);
	const found = answer?.repository?.issueOrPullRequest;
	// A transferred issue or a recreated repository name must not widen the viewer's D1 grant.
	if (found?.repository.databaseId !== repo.id) return null;
	const pull = found.__typename === "PullRequest";
	const state =
		found.state === "OPEN" ? (found.isDraft ? "draft" : "open") : found.state === "MERGED" ? "merged" : "closed";
	return {
		kind: pull ? "pull" : "issue",
		number,
		repository,
		title: found.title,
		githubUrl: `${GITHUB}/${base}/${pull ? "pull" : "issues"}/${number}`,
		state,
		head: found.headRefOid ?? null,
		size: null,
		risk: null,
		summary: pull ? excerpt(found.body, "Summary") : found.body.slice(0, 1200) || null,
		reviews: pull ? reviewsOf(localReviews(found.body)) : [],
		findings: [],
		prompts: [],
		cost: null,
	};
}

/** Each uncached read draws on the same per-viewer installation budget as a CLI read. */
function onGitHub<T>(
	env: Env,
	viewer: number,
	repo: Target,
	query: string,
	args: Record<string, unknown>,
): Promise<T | null> {
	return spend.charged(env, { asker: viewer }, async () => {
		const client = await installationClient(env, repo.installation, Date.now());
		try {
			return await client.graphql<T>(query, { owner: repo.owner, repo: repo.name, ...args });
		} catch (error) {
			if (
				error instanceof GitHubGraphQLError &&
				error.errors.length > 0 &&
				error.errors.every((e) => e.type === "NOT_FOUND")
			)
				return null;
			throw error;
		}
	});
}
