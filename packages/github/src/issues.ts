// The inbox for quest import. Keep issue prose out of the coordinator's input until it chooses a confined reviewer.
import { type Doc, isQuest, parse } from "@kixel-ai/quest-core/doc";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { issueOwners, issueReferences } from "@kixel-ai/quest-core/issues";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { pages } from "./claims";
import { array, type GitHubReader, link, type ObjectValue, object, repositoryPath, string } from "./client";
import { isBot, login } from "./online-review";
import { canPush } from "./signals";

const issue = { number: s.ordinal, url: s.text, author: s.nullable(s.text) };
const covered = { ...issue, coveringPrs: s.array(s.text) };

export const issuesOutput = s.object({
	untriaged: s.array(s.object(issue)),
	ownedInBase: s.array(s.object({ ...covered, quest: s.text })),
	coveredByPr: s.array(s.object(covered)),
});

type Inbox = Infer<typeof issuesOutput>;

const OPEN = `query IssueCoverage($owner: String!, $repo: String!, $after: String) {
	repository(owner: $owner, name: $repo) {
		pullRequests(states: OPEN, first: 100, after: $after) {
			pageInfo { hasNextPage endCursor }
			nodes {
				number url body headRefName changedFiles author { __typename login } authorAssociation
				closingIssuesReferences(first: 100) {
					pageInfo { hasNextPage }
					nodes { number repository { nameWithOwner } }
				}
			}
		}
	}
}`;

/** Drop each page's bodies as we go. The REST issues endpoint includes pull requests. */
async function inbox(github: GitHubReader, repository: Repository): Promise<Inbox["untriaged"]> {
	const found = new Map<number, Inbox["untriaged"][number]>();
	let path: string | undefined = `${repositoryPath(repository)}/issues?state=open&per_page=100`;
	while (path) {
		const { rows, response } = await github.list(path);
		for (const row of rows) {
			if (row.pull_request || array(row.labels).some((label) => string(label.name).toLowerCase() === "quest")) continue;
			const number = Number(row.number);
			found.set(number, { number, url: string(row.html_url), author: login(row.user) });
		}
		path = link(response, "next");
	}
	return [...found.values()].sort((a, b) => a.number - b.number);
}

/** A patch may omit the section heading or a link definition. Read each changed quest's complete blob by its immutable ID. */
async function* planned(github: GitHubReader, repository: Repository, prefix: string, pull: ObjectValue) {
	const base = repositoryPath(repository);
	const files = await github.all(`${base}/pulls/${pull.number}/files?per_page=100`);
	if (files.length !== pull.changedFiles) throw new Error(`incomplete changed file list for ${pull.url}`);
	for (const file of files) {
		const path = string(file.filename);
		if (file.status === "removed" || !path.startsWith(`${prefix}quest/`) || !isQuest(path)) continue;
		const blob = await github.request(`${base}/git/blobs/${encodeURIComponent(string(file.sha))}`, {
			accept: "application/vnd.github.raw+json",
		});
		for (const { issue } of issueOwners(parse(path, await blob.text()))) yield issue;
	}
}

/** GitHub's own links count for any author. Only writers can add coverage through prose or a planning branch. */
async function coverage(github: GitHubReader, repository: Repository, prefix: string, name: string) {
	const byIssue = new Map<string, Set<string>>();
	const writers = new Map<string, boolean>();
	for await (const pull of pages(async (after) => {
		const data = await github.graphql(OPEN, { ...repository, after });
		return object(data.repository).pullRequests;
	})) {
		const url = string(pull.url);
		const add = (key: string) => {
			const urls = byIssue.get(key) ?? new Set<string>();
			urls.add(url);
			byIssue.set(key, urls);
		};
		const closing = object(pull.closingIssuesReferences);
		if (object(closing.pageInfo).hasNextPage === true)
			github.deps.warn(`GitHub truncated closing references for ${url}; unlisted issues remain untriaged`);
		for (const ref of array(closing.nodes))
			add(`${string(object(ref.repository).nameWithOwner).toLowerCase()}#${ref.number}`);

		const author = login(pull.author);
		if (!author || isBot(pull.author)) continue;
		const planning = /^(?:quest-import|quest-plan)\//.test(string(pull.headRefName));
		if (!planning && pull.body === "") continue;
		const key = author.toLowerCase();
		if (!writers.has(key))
			writers.set(
				key,
				await canPush(
					github,
					repository,
					{ login: author, bot: false, association: pull.authorAssociation },
					"contributor",
				),
			);
		if (!writers.get(key)) continue;
		if (typeof pull.body === "string" && pull.body !== "")
			for (const ref of issueReferences(pull.body, name, true)) add(ref);
		if (planning) for await (const ref of planned(github, repository, prefix, pull)) add(ref);
	}
	return byIssue;
}

/** Every open issue without the quest label, once. Base ownership wins even while its implementation PR is open. */
export async function listIssues(
	github: GitHubReader,
	repository: Repository,
	prefix: string,
	docs: Doc[],
): Promise<Inbox> {
	const name = `${repository.owner}/${repository.repo}`.toLowerCase();
	const owners = new Map<string, string>();
	for (const doc of docs) for (const { issue } of issueOwners(doc)) owners.set(issue, doc.path);
	const [issues, pulls] = await Promise.all([inbox(github, repository), coverage(github, repository, prefix, name)]);
	const result: Inbox = { untriaged: [], ownedInBase: [], coveredByPr: [] };
	for (const issue of issues) {
		const key = `${name}#${issue.number}`;
		const quest = owners.get(key);
		const coveringPrs = [...(pulls.get(key) ?? [])].sort();
		if (quest) result.ownedInBase.push({ ...issue, quest, coveringPrs });
		else if (coveringPrs.length) result.coveredByPr.push({ ...issue, coveringPrs });
		else result.untriaged.push(issue);
	}
	return result;
}
