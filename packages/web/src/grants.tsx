import * as fanout from "./fanout";
import { Badge, Card, Live, type Tone } from "./ui/kit";

// The repositories a person was invited to as an outside collaborator, each one's open pull requests with their review
// and checks, from the index, and nothing of costs, stats, or anyone's sessions. An outside collaborator's home, and how
// a member invited to another account's repository finds it, since their member pages never show it.

/** Where an outside collaborator lands, and the only page they see beside their sign-ins. */
export const PATH = "/grants";

/** An open pull request as the grants page lists it. */
interface Pull {
	number: number;
	title: string;
	url: string;
	draft: number;
	review: string | null;
	checks: string | null;
}

/** One granted repository and its open pull requests, newest first, from the page's starting point. */
export interface Granted {
	name: string;
	level: number;
	pulls: Pull[];
	/** Whether it has older open pull requests than the last listed, which the page links to. */
	more: boolean;
}

/** How many of a repository's open pull requests the page lists at once, newest first. */
const SHOWN = 50;

/** Which page to read: one repository's open pull requests older than `before`, or the newest of every one. */
export interface From {
	repository: string;
	before: number;
}

/**
 * The repositories `person` holds a grant on, each with its newest open pull requests, or with `from`, that one
 * repository's next page.
 */
export async function list(env: Env, person: number, from: From | null = null): Promise<Granted[]> {
	const { results } = await env.DB.prepare(
		`SELECT r.id, r.owner, r.name, r.default_branch, g.level FROM repo_grants g JOIN repositories r ON r.id = g.repository_id
		JOIN installations i ON i.id = r.installation_id AND i.account_id = g.account_id
		WHERE g.github_id = ?1 AND (?2 IS NULL OR lower(r.owner || '/' || r.name) = lower(?2))
			-- Not under an account they belong to, where a membership read that failed lists their own organization's.
			AND NOT EXISTS (SELECT 1 FROM org_memberships m WHERE m.github_id = ?1 AND m.account_id = g.account_id)
		ORDER BY r.owner COLLATE NOCASE, r.name COLLATE NOCASE`,
	)
		.bind(person, from?.repository ?? null)
		.all<fanout.Repository & { level: number }>();
	return fanout.each(env, results, async (db, repo) => {
		// One more than shown, to tell whether there is another page.
		const { results: pulls } = await db
			.prepare(
				`SELECT number, title, url, draft, json_extract(review_record, '$.state') AS review,
					json_extract(checks, '$.state') AS checks
				FROM pulls WHERE repository_id = ? AND number < ? ORDER BY number DESC LIMIT ${SHOWN + 1}`,
			)
			.bind(repo.id, from?.before ?? Number.MAX_SAFE_INTEGER)
			.all<Pull>();
		return {
			name: `${repo.owner}/${repo.name}`,
			level: repo.level,
			pulls: pulls.slice(0, SHOWN),
			more: pulls.length > SHOWN,
		};
	});
}

const REVIEW_TONES: Record<string, Tone> = { current: "success", "diff-identical": "success", stale: "warning" };
const CHECK_TONES: Record<string, Tone> = { success: "success", failure: "danger", error: "danger", pending: "info" };

/** The grants page's content; `paged` when it shows one repository's older pull requests. */
export function Grants(props: { granted: Granted[]; paged: boolean }) {
	return (
		<Live id="grants">
			<h2>Invited repositories</h2>
			<p class="meta">
				You were invited to these as an outside collaborator, so <code>quest</code> reads and posts here for them.
			</p>
			{props.granted.length === 0 && <p>None right now.</p>}
			{props.granted.map((repo) => (
				<Card>
					<h3 class="mt-0 mb-2 flex flex-wrap items-center gap-2">
						<a href={`https://github.com/${repo.name}`}>{repo.name}</a>
						<Badge tone="neutral">{repo.level >= 2 ? "write" : "read"}</Badge>
					</h3>
					{repo.pulls.length === 0 ? (
						props.paged ? (
							<p class="meta my-0">
								No older open pull requests. <a href={PATH}>Newest</a>
							</p>
						) : (
							<p class="meta my-0">No open pull requests.</p>
						)
					) : (
						<ul class="my-0 list-none space-y-1 pl-0">
							{repo.pulls.map((pull) => (
								<li class="flex flex-wrap items-center gap-2 wrap-anywhere">
									<a href={pull.url}>#{pull.number}</a>
									<span>{pull.title}</span>
									{pull.draft === 1 && <Badge tone="neutral">draft</Badge>}
									{pull.review !== null ? (
										<Badge tone={REVIEW_TONES[pull.review] ?? "neutral"}>{`review ${pull.review}`}</Badge>
									) : (
										<Badge tone="neutral">no passing review</Badge>
									)}
									{pull.checks !== null && (
										<Badge
											tone={CHECK_TONES[pull.checks.toLowerCase()] ?? "neutral"}
										>{`checks ${pull.checks.toLowerCase()}`}</Badge>
									)}
								</li>
							))}
						</ul>
					)}
					{repo.more && (
						<p class="meta mb-0">
							<a
								href={`${PATH}?repo=${encodeURIComponent(repo.name)}&before=${repo.pulls[repo.pulls.length - 1]?.number ?? 0}`}
							>
								Older open pull requests
							</a>
						</p>
					)}
				</Card>
			))}
		</Live>
	);
}
