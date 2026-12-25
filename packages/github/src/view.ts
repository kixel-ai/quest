// A PR's title, body, and discussion as GitHub gives them: what `gh pr view --comments` shows, with its review
// threads' comments too.
import type { Comment, PullRequest, PullView } from "@kixel-ai/quest-core/forge";
import { actor, array, type GitHubReader, type ObjectValue, object, string } from "./client";
import { isBot, login, readActivity } from "./online-review";
import { writersOf } from "./signals";

/** `pull`'s title, body, comments, submitted reviews, and review threads. */
export async function pullView(github: GitHubReader, pull: PullRequest): Promise<PullView> {
	const data = await github.graphql(
		"query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { " +
			"pullRequest(number: $number) { url title body state isDraft author { __typename login } authorAssociation } } }",
		{ owner: pull.owner, name: pull.repo, number: pull.number },
	);
	const found = object(data.repository).pullRequest;
	if (found === null || found === undefined)
		throw new Error(`GitHub has no PR #${pull.number} in ${pull.owner}/${pull.repo} for this token`);
	const pr = object(found);
	const activity = (await readActivity(github, pull, [pull.number])).get(pull.number)!;
	const threads = activity.reviewThreads.map((thread) => ({ thread, comments: array(object(thread.comments).nodes) }));
	// A pending review is the viewer's own unsubmitted draft.
	const reviews = activity.reviews.filter((review) => typeof review.submittedAt === "string");
	const posts = [pr, ...activity.comments, ...reviews, ...threads.flatMap(({ comments }) => comments)];
	const writers = await writersOf(
		github,
		pull,
		posts.map((post) => ({ actor: post.author, association: post.authorAssociation })),
		"unverified",
	);
	const access = ({ author }: ObjectValue): Comment["access"] =>
		!isBot(author) && writers.has(login(author) ?? "") ? "write" : "non-writer";
	const comment = (node: ObjectValue): Comment => ({
		author: actor(node.author),
		access: access(node),
		body: String(node.body ?? ""),
		createdAt: String(node.createdAt),
		url: string(node.url),
	});
	return {
		url: string(pr.url),
		title: String(pr.title),
		author: actor(pr.author),
		access: access(pr),
		state: String(pr.state).toLowerCase() as PullView["state"],
		draft: pr.isDraft === true,
		body: String(pr.body ?? ""),
		comments: activity.comments.map(comment),
		reviews: reviews.map((review) => ({
			reviewer: actor(review.author),
			access: access(review),
			state: String(review.state).toLowerCase(),
			body: String(review.body ?? ""),
			commit: review.commit ? string(object(review.commit).oid) : null,
			submittedAt: String(review.submittedAt),
			url: string(review.url),
		})),
		threads: threads.map(({ thread, comments }) => ({
			id: string(thread.id),
			path: String(thread.path),
			line:
				typeof thread.line === "number"
					? thread.line
					: typeof thread.originalLine === "number"
						? thread.originalLine
						: null,
			outdated: thread.isOutdated === true,
			resolved: thread.isResolved === true,
			comments: comments.map(comment),
		})),
	};
}
