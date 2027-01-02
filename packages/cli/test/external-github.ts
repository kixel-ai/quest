// A new GitHub repository behind a local HTTP server, for a real `quest` process to run its whole workflow against.
// Its branches and commits are those of the bare repository the process pushes to; PRs, comments, and REST routes are
// `FakeGitHub`'s. It has no Apps, rulesets, required checks, or merge queue. Its settings are GitHub's defaults, but for
// what docs/getting-started.md asks: it allows auto-merge and only one merge method.

import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { REVIEW_CONTEXT } from "@kixel-ai/quest-github/review-trust";
import { FakeGitHub, git, type Pull, tip } from "./claim-fakes";
import { onTestEnd } from "./fixture";
import { execute, type Node } from "./graphql-fake";

/** The one account: the repository's owner, who runs every command. */
const LOGIN = "writer";
const NAME = "example/project";
const USER = { __typename: "User", login: LOGIN };

const page = (nodes: unknown[]): Node => ({
	nodes,
	pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
});

/** `nodes` as a connection whose `first` or `last` bounds it. */
const connection =
	(nodes: unknown[]) =>
	({ first, last }: Node): Node =>
		page(typeof last === "number" ? nodes.slice(-last) : nodes.slice(0, typeof first === "number" ? first : undefined));

/** GitHub's name for a timeline item's type: `LabeledEvent` is `LABELED_EVENT`. */
const itemType = (typename: unknown) =>
	String(typename)
		.replace(/(?<=[a-z])(?=[A-Z])/g, "_")
		.toUpperCase();

interface Status {
	id: number;
	context: string;
	state: string;
	description: string | null;
	targetUrl: string | null;
	createdAt: string;
}

interface CheckRun {
	databaseId: number;
	name: string;
	status: string;
	conclusion: string | null;
	completedAt: string | null;
	detailsUrl: string | null;
	suiteId: number;
	suiteStatus: string;
	workflowPath: string | null;
}

export class ExternalGitHub extends FakeGitHub {
	/** The requests the fake refused since it models no answer, which a test expects none of. */
	readonly unmodeled: string[] = [];
	/** Each commit's statuses, newest last. */
	private readonly statuses = new Map<string, Status[]>();
	/** Each commit's Actions check runs, newest last. */
	private readonly checkRuns = new Map<string, CheckRun[]>();
	/** Optional review decision override per PR number (e.g. `CHANGES_REQUESTED`). */
	readonly reviewDecisions = new Map<number, string | null>();
	/** Repository-relative workflow paths marked disabled in GitHub Actions settings. */
	readonly disabledWorkflows = new Set<string>();
	/** Simulate an incomplete `/actions/workflows` response (`{"total_count":N,"workflows":[]}`). */
	incompleteWorkflows = false;
	private posted = 0;

	constructor(override readonly bare: string) {
		super();
		this.repo(NAME, {
			fork: false,
			default_branch: "main",
			permissions: { push: true },
			allow_auto_merge: true,
			allow_merge_commit: true,
			allow_squash_merge: false,
			allow_rebase_merge: false,
		});
	}

	/** Serve it on a local port until the test ends. Returns its origin. */
	async listen(): Promise<string> {
		const server = createServer((request, response) => {
			const chunks: Buffer[] = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.on("end", async () => {
				const body = Buffer.concat(chunks).toString();
				const url = new URL(request.url!, "https://api.github.com");
				const answer = await this.answer(url, {
					method: request.method!,
					headers: request.headers as Record<string, string>,
					...(body === "" ? {} : { body }),
				});
				response.writeHead(answer.status, { "content-type": "application/json", date: new Date().toUTCString() });
				response.end(await answer.text());
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		onTestEnd(async () => {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		});
		return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	}

	/** The `quest review` status on `sha`. */
	reviewOf(sha: string): Status | undefined {
		return (this.statuses.get(sha) ?? []).filter(({ context }) => context === REVIEW_CONTEXT).at(-1);
	}

	/** Post a GitHub Actions CheckRun on `sha`, optionally tied to a workflow file and suite status. */
	postCheckRun(
		sha: string,
		{
			name,
			status = "COMPLETED",
			conclusion = "SUCCESS",
			suiteId = 1,
			suiteStatus = status,
			workflowPath = null,
		}: {
			name: string;
			status?: string;
			conclusion?: string | null;
			suiteId?: number;
			suiteStatus?: string;
			workflowPath?: string | null;
		},
	): void {
		const run: CheckRun = {
			databaseId: ++this.posted,
			name,
			status,
			conclusion,
			completedAt: status === "COMPLETED" ? new Date().toISOString() : null,
			detailsUrl: `https://github.com/${NAME}/runs/${this.posted}`,
			suiteId,
			suiteStatus,
			workflowPath,
		};
		this.checkRuns.set(sha, [...(this.checkRuns.get(sha) ?? []), run]);
	}

	/** Set a status on `sha`, given as GitHub's REST API takes one. */
	post(sha: string, { context, state, description, target_url }: Node): Status {
		const status: Status = {
			id: ++this.posted,
			context: String(context),
			state: String(state).toUpperCase(),
			description: (description as string | undefined) ?? null,
			targetUrl: (target_url as string | undefined) ?? null,
			createdAt: new Date().toISOString(),
		};
		this.statuses.set(sha, [...(this.statuses.get(sha) ?? []), status]);
		return status;
	}

	private async answer(url: URL, init: RequestInit): Promise<Response> {
		try {
			this.follow(this.bare);
			if (url.pathname !== "/graphql") return this.handle(url, init);
			const { query, variables = {} } = JSON.parse(String(init.body)) as { query: string; variables?: Node };
			return await this.graphql(query, variables);
		} catch (error) {
			this.unmodeled.push(`${init.method} ${url.pathname}: ${(error as Error).message}`);
			return Response.json({ message: (error as Error).message }, { status: 422 });
		}
	}

	protected override handle(url: URL, init: RequestInit): Response {
		const method = init.method ?? "GET";
		const body = init.body ? (JSON.parse(String(init.body)) as Node) : {};
		const path = url.pathname.startsWith(`/repos/${NAME}/`) ? url.pathname.slice(`/repos/${NAME}/`.length) : "";
		const at = (pattern: RegExp) => pattern.exec(decodeURIComponent(path))?.slice(1);

		let match = at(/^statuses\/([0-9a-f]{40})$/);
		if (match && method === "POST") {
			const status = this.post(match[0]!, body);
			return Response.json(this.restStatus(status), { status: 201 });
		}
		match = at(/^commits\/([0-9a-f]{40})\/statuses$/);
		if (match && method === "GET")
			return Response.json(
				[...(this.statuses.get(match[0]!) ?? [])].reverse().map((status) => this.restStatus(status)),
			);
		if (at(/^collaborators\/writer\/permission$/)) return Response.json({ permission: "admin" });
		match = at(/^compare\/(.+)\.\.\.(.+)$/);
		if (match) return this.compare(match[0]!, match[1]!, new Headers(init.headers).get("accept") ?? "");
		match = at(/^git\/ref\/heads\/(.+)$/);
		if (match) return Response.json({ object: { sha: this.sha(match[0]!) } });
		match = at(/^pulls\/(\d+)$/);
		if (match && method === "GET") {
			const pull = this.find(Number(match[0]));
			const repo = this.repos.get(NAME)!;
			return Response.json({
				...pull,
				title: "Work",
				user: { login: LOGIN, type: "User" },
				author_association: "OWNER",
				base: { ref: pull.into ?? "main", sha: this.sha("main"), repo },
				head: { ...pull.head, repo },
				mergeable: true,
			});
		}
		// No push since the fake opened, no workflow run, and no issue to import.
		if (at(/^(?:activity|issues)$/)) return Response.json([]);
		if (at(/^actions\/runs$/)) return Response.json({ total_count: 0, workflow_runs: [] });
		if (at(/^actions\/workflows$/)) {
			const listed = git(this.bare, "ls-tree", "main", ".github/workflows");
			const entries =
				listed === ""
					? []
					: git(this.bare, "ls-tree", "main:.github/workflows")
							.split("\n")
							.filter(Boolean)
							.map((line) => line.split("\t")[1]!)
							.filter((name) => /\.ya?ml$/i.test(name))
							.map((name, index) => {
								const path = `.github/workflows/${name}`;
								return {
									id: index + 1,
									name,
									path,
									state: this.disabledWorkflows.has(path) ? "disabled_manually" : "active",
								};
							});
			return Response.json({
				total_count: entries.length,
				workflows: this.incompleteWorkflows ? [] : entries,
			});
		}

		const answer = super.handle(url, init);
		if (answer.status === 404) throw new Error("no route, or nothing there");
		return answer;
	}

	private restStatus({ id, context, state, description, targetUrl, createdAt }: Status): Node {
		return {
			id,
			node_id: `SC_${id}`,
			context,
			state: state.toLowerCase(),
			description,
			target_url: targetUrl,
			created_at: createdAt,
			creator: { login: LOGIN, type: "User" },
		};
	}

	/** The commit a branch, full ref, or SHA names. */
	private sha(name: string): string {
		return git(this.bare, "rev-parse", "--verify", `${name}^{commit}`);
	}

	private log(range: string, ...args: string[]): string[] {
		return git(this.bare, "log", "--reverse", ...args, range)
			.split("\n")
			.filter(Boolean);
	}

	private changed(from: string, to: string): { path: string; kind: string }[] {
		const KINDS: Record<string, string> = { A: "added", M: "modified", D: "deleted" };
		return git(this.bare, "diff", "--no-renames", "--name-status", `${from}...${to}`)
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const [kind, path] = line.split("\t") as [string, string];
				return { path, kind: KINDS[kind]! };
			});
	}

	private compare(from: string, to: string, accept: string): Response {
		const [base, head] = [this.sha(from), this.sha(to)];
		if (accept.includes("diff")) return new Response(git(this.bare, "diff", `${base}...${head}`));
		const [behind, ahead] = git(this.bare, "rev-list", "--left-right", "--count", `${base}...${head}`)
			.split("\t")
			.map(Number) as [number, number];
		const commits = this.log(`${base}..${head}`, "--format=%H").map((sha) => ({ sha }));
		return Response.json({
			status: ahead > 0 ? (behind > 0 ? "diverged" : "ahead") : behind > 0 ? "behind" : "identical",
			ahead_by: ahead,
			behind_by: behind,
			total_commits: commits.length,
			commits,
			base_commit: { sha: base },
			merge_base_commit: { sha: git(this.bare, "merge-base", base, head) },
			files: this.changed(base, head).map(({ path, kind }) => ({
				filename: path,
				status: kind === "deleted" ? "removed" : kind,
			})),
		});
	}

	private commit(sha: string): Node {
		const statuses = this.statuses.get(sha) ?? [];
		const latest = [...new Map(statuses.map((status) => [status.context, status])).values()].map((status) => ({
			__typename: "StatusContext",
			isRequired: false,
			creator: USER,
			...status,
			id: `SC_${status.id}`,
		}));
		const runs = (this.checkRuns.get(sha) ?? []).map((run) => ({
			__typename: "CheckRun",
			databaseId: run.databaseId,
			name: run.name,
			status: run.status,
			conclusion: run.conclusion,
			completedAt: run.completedAt,
			detailsUrl: run.detailsUrl,
			isRequired: false,
			checkSuite: {
				databaseId: run.suiteId,
				status: run.suiteStatus,
				app: { databaseId: 15368 },
				workflowRun: run.workflowPath ? { file: { path: run.workflowPath, repositoryName: NAME } } : null,
			},
		}));
		const contexts = [...latest, ...runs];
		return {
			__typename: "Commit",
			oid: sha,
			committedDate: new Date(git(this.bare, "show", "-s", "--format=%cI", sha)).toISOString(),
			status:
				latest.length === 0
					? null
					: { context: ({ name }: Node) => latest.find(({ context }) => context === name) ?? null },
			statusCheckRollup:
				contexts.length === 0 ? null : { __typename: "StatusCheckRollup", contexts: connection(contexts) },
		};
	}

	private pull(pull: Pull): Node {
		const { number } = pull;
		const base = pull.into ?? "main";
		// A merged head's branch may be gone, and its commits stay.
		const head = pull.head.sha ?? tip(this.bare, pull.head.ref);
		const fork = git(this.bare, "merge-base", base, head);
		const comments = (pull.comments ?? []).map((comment) => ({
			__typename: "IssueComment",
			id: `IC_${comment.id}`,
			fullDatabaseId: String(comment.id),
			author: USER,
			authorAssociation: "OWNER",
			body: comment.body,
			createdAt: comment.created_at,
			url: comment.html_url,
		}));
		const repository = { id: "R", databaseId: this.repos.get(NAME)!.id, nameWithOwner: NAME };
		return {
			__typename: "PullRequest",
			id: `PR_${number}`,
			number,
			url: pull.html_url,
			title: "Work",
			body: pull.body,
			state: pull.merged_at ? "MERGED" : pull.state.toUpperCase(),
			merged: Boolean(pull.merged_at),
			mergeCommit: null,
			isDraft: pull.draft,
			author: USER,
			authorAssociation: "OWNER",
			viewerDidAuthor: true,
			viewerCanLabel: true,
			createdAt: pull.created_at,
			updatedAt: pull.updated_at,
			repository,
			baseRepository: repository,
			baseRefName: base,
			baseRefOid: this.sha(base),
			baseRef: { refUpdateRule: null, rules: connection([]), target: { oid: this.sha(base) } },
			isCrossRepository: false,
			headRepository: repository,
			headRefName: pull.head.ref,
			headRefOid: head,
			mergeable: "MERGEABLE",
			mergeStateStatus: pull.draft ? "DRAFT" : "CLEAN",
			reviewDecision: this.reviewDecisions.get(number) ?? null,
			isMergeQueueEnabled: false,
			isInMergeQueue: false,
			mergeQueueEntry: null,
			autoMergeRequest: null,
			labels: connection([]),
			timelineItems: ({ itemTypes, ...bounds }: Node) =>
				connection(comments.filter((item) => (itemTypes as string[]).includes(itemType(item.__typename))))(bounds),
			commits: connection(this.log(`${fork}..${head}`, "--format=%H").map((sha) => ({ commit: this.commit(sha) }))),
			changedFiles: this.changed(fork, head).length,
			files: connection(this.changed(fork, head).map(({ path, kind }) => ({ path, changeType: kind.toUpperCase() }))),
			comments: connection(comments),
			reviews: connection([]),
			reviewThreads: connection([]),
			reactions: connection([]),
			userContentEdits: connection([]),
		};
	}

	private find(number: unknown): Pull {
		const pull = this.pulls.find((each) => each.number === number);
		if (pull === undefined) throw new Error(`no PR ${number}`);
		return pull;
	}

	private async graphql(query: string, variables: Node): Promise<Response> {
		const repository: Node = {
			__typename: "Repository",
			id: "R",
			databaseId: this.repos.get(NAME)!.id,
			nameWithOwner: NAME,
			name: "project",
			owner: { login: "example" },
			viewerPermission: "ADMIN",
			isPrivate: false,
			isFork: false,
			parent: null,
			pullRequest: ({ number }: Node) => this.pull(this.find(number)),
			pullRequests: ({ states, headRefName, ...bounds }: Node) =>
				connection(
					this.pulls
						.filter((pull) => !headRefName || pull.head.ref === headRefName)
						.map((pull) => this.pull(pull))
						.filter(({ state }) => [states].flat().includes(state)),
				)(bounds),
			label: null,
			issues: connection([]),
			ref: ({ qualifiedName }: Node) => {
				const oid = git(this.bare, "for-each-ref", "--format=%(objectname)", String(qualifiedName));
				return oid === "" ? null : { name: qualifiedName, target: { oid } };
			},
			object: ({ expression, oid }: Node) => {
				if (oid !== undefined) return this.commit(this.sha(String(oid)));
				const expr = String(expression);
				const at = expr.indexOf(":");
				const [revision, path] = [expr.slice(0, at), expr.slice(at + 1)];
				const listed = git(this.bare, "ls-tree", revision, path);
				if (listed === "") return null;
				if (listed.split(" ")[1] === "tree") {
					const entries = git(this.bare, "ls-tree", `${revision}:${path}`)
						.split("\n")
						.filter(Boolean)
						.map((line) => {
							const [meta, name] = line.split("\t") as [string, string];
							const type = meta.split(" ")[1]!;
							const text = type === "blob" ? this.text(`${revision}:${path}/${name}`) : null;
							return {
								name,
								type,
								object: text === null ? null : { __typename: "Blob", text, isTruncated: false, isBinary: false },
							};
						});
					return { __typename: "Tree", entries };
				}
				const text = this.text(expr);
				return text === null ? null : { __typename: "Blob", text, isTruncated: false, isBinary: false };
			},
		};
		const pullOf = (id: unknown) => this.find(Number(String(id).slice("PR_".length)));
		const change =
			(apply: (pull: Pull, input: Node) => Node) =>
			({ input }: { input: Node }) =>
				apply(pullOf(input.pullRequestId), input);
		const mutations = {
			markPullRequestReadyForReview: change((pull) => {
				pull.draft = false;
				return { clientMutationId: null, pullRequest: this.pull(pull) };
			}),
			mergePullRequest: change((pull, { expectedHeadOid, mergeMethod }) => {
				if (pull.head.sha !== expectedHeadOid) throw new Error("Head ref has moved");
				if (mergeMethod !== "MERGE") throw new Error(`the fake lands no ${mergeMethod}`);
				const tree = git(this.bare, "rev-parse", `${expectedHeadOid}^{tree}`);
				const parent = this.sha("main");
				if (git(this.bare, "merge-base", parent, String(expectedHeadOid)) !== parent)
					throw new Error("the fake merges only a head on main's tip");
				const args = ["-c", "user.name=GitHub", "-c", "user.email=noreply@github.com", "commit-tree", tree];
				args.push("-p", parent, "-p", String(expectedHeadOid), "-m", "Merge");
				git(this.bare, "update-ref", "refs/heads/main", git(this.bare, ...args));
				pull.state = "closed";
				pull.merged_at = new Date().toISOString();
				return { clientMutationId: null, pullRequest: this.pull(pull) };
			}),
		};
		const roots = {
			query: {
				viewer: USER,
				repository: ({ owner, name }: Node) => (`${owner}/${name}` === NAME ? repository : null),
				node: ({ id }: Node) => (id === "R" ? repository : this.pull(pullOf(id))),
			},
			mutation: mutations,
		};
		return Response.json({ data: await execute(query, variables, roots) });
	}

	/** The text at `<revision>:<path>`, or null where there is no such file. */
	private text(expression: string): string | null {
		const at = expression.indexOf(":");
		const [revision, path] = [expression.slice(0, at), expression.slice(at + 1)];
		if (git(this.bare, "ls-tree", revision, path) === "") return null;
		return execFileSync("git", ["cat-file", "blob", expression], { cwd: this.bare, encoding: "utf8" });
	}
}
