// Reviews, and the comments and statuses that carry them.

import { createHash } from "node:crypto";
import { mergeBaseOf } from "./contents";
import { json, type Query } from "./route";
import { actorOf, type Comment, defaultOf, headOf, page, type Repo, updatedAt } from "./world";

/** A PR's head, reviews, threads, and comments, as the online-review reader asks for them. */
function activityOf(repo: Repo, number: number) {
	const pull = repo.pulls.find((p) => p.number === number);
	if (!pull) return null;
	const head = headOf(repo, pull);
	const url = `https://github.com/${repo.owner}/${repo.name}/pull/${number}`;
	const picks: Comment[] =
		pull.contributor && !pull.unpicked
			? [{ author: repo.maintainers[0] ?? repo.owner, body: `Maintainer decision: land ${head}`, at: updatedAt }]
			: [];
	return {
		headRefOid: head,
		commits: page([{ commit: { oid: head, committedDate: updatedAt } }]),
		reviews: page(
			(pull.reviews ?? []).map((review, index) => ({
				id: `R_${number}_${index}`,
				url: `${url}#pullrequestreview-${index}`,
				author: actorOf(review.author),
				authorAssociation: review.author === repo.owner ? "OWNER" : "COLLABORATOR",
				body: review.body ?? "",
				submittedAt: updatedAt,
				commit: { oid: review.commit ?? head },
			})),
		),
		reviewThreads: page(
			(pull.threads ?? []).map((thread, index) => ({
				id: `T_${number}_${index}`,
				isResolved: thread.resolved === true,
				resolvedBy: null,
				comments: page(
					thread.comments.map((comment, at) => ({
						author: actorOf(comment.author),
						body: comment.body,
						url: `${url}#discussion_r${index}${at}`,
						pullRequestReview: null,
					})),
				),
			})),
		),
		comments: page(
			[...(pull.comments ?? []), ...picks].map((comment, index) => ({
				author: actorOf(comment.author),
				authorAssociation: comment.author === repo.owner ? "OWNER" : "COLLABORATOR",
				body: comment.body,
				createdAt: comment.at,
				url: `${url}#issuecomment-${index}`,
			})),
		),
	};
}

/** A PR body's digest as a `quest review` status binds it: 128 bits of its SHA-256, in base64url. */
const securityDigest = (body: string) =>
	createHash("sha256").update(body).digest().subarray(0, 16).toString("base64url");

/** Reviews, threads, and comments. */
export function reviewQueries(repo: Repo, { query, variables }: Query): Response | null {
	if (query.includes("query LandingComments(")) {
		const pull = repo.pulls.find((p) => p.number === variables.number)!;
		const comments = page(
			(pull.comments ?? []).map((c) => ({ author: actorOf(c.author), body: c.body, lastEditedAt: null })),
		);
		return json({ data: { repository: { pullRequest: { comments } } } });
	}
	// A maintainer's status on each head, as `quest review` sets it; a contributor's only once its pull names a security pass.
	if (query.includes("query ReviewStatuses")) {
		const pull = repo.pulls.find((p) => p.number === variables.number);
		const head = pull && headOf(repo, pull);
		const base = pull?.base ?? defaultOf(repo);
		const attested = pull?.security
			? `Risk low, risk file none, body ${securityDigest(pull.security.body ?? pull.body ?? "")}, security ${pull.security.pass}: passed`
			: pull?.contributor || pull?.reviewed === null
				? null
				: `Review: passed${pull?.reviewed ?? ", asks none"}`;
		const nodes =
			attested !== null && head
				? [
						{
							commit: {
								oid: head,
								status: {
									context: {
										id: `SC_${head.slice(0, 8)}`,
										state: "SUCCESS",
										description: attested,
										targetUrl: `https://github.com/${repo.owner}/${repo.name}/compare/${mergeBaseOf(repo, repo.branches[base]!, head)}...${head}`,
										createdAt: "2026-10-26T00:00:00Z",
										creator: { __typename: "User", login: repo.maintainers?.[0] ?? repo.owner },
									},
								},
							},
						},
					]
				: [];
		return json({
			data: {
				repository: {
					pullRequest: { commits: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes } },
				},
			},
		});
	}
	// A batch of PRs' reviews, threads, and comments, as the online-review reader asks with one alias per PR.
	const aliases = [...query.matchAll(/\bp(\d+): pullRequest\(number: \d+\)/g)].map((match) => Number(match[1]));
	if (aliases.length)
		return json({ data: { repository: Object.fromEntries(aliases.map((n) => [`p${n}`, activityOf(repo, n)])) } });
	return null;
}
