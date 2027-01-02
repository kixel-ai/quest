// Merged-PR audit range resolution and per-base watermark recording (`refs/notes/quest-audit/<base>`).

import { randomUUID } from "node:crypto";
import { InputError } from "@kixel-ai/quest-core/errors";
import type { Repository } from "@kixel-ai/quest-core/forge";
import {
	GitHubGraphQLError,
	type GitHubReader,
	type ObjectValue,
	object,
	repositoryPath,
	string,
} from "@kixel-ai/quest-github/client";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { rootManifest } from "./ci/manifest";
import { parsePull, readRemote, remoteRepository } from "./pr/github";
import { GitError, git, unreachable } from "./sys/git";

/** Prefix of the standard Git notes refs storing per-base audit watermarks on the remote. */
export const AUDIT_NOTES_PREFIX = "refs/notes/quest-audit";

/** Default lookback window when neither a note nor a prior audit PR exists. */
export const DEFAULT_AUDIT_WINDOW = "24h";

const SHA = /^[0-9a-f]{40}$/i;
const DURATION = /^([1-9]\d*)([mhdw])$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T[\d:.+-]+Z?)?$/;
const AUDITED_THROUGH = /^Audited-Through:\s*([0-9a-f]{40})\b/im;
const PR_FROM_SUBJECT = /(?:\(#([1-9]\d*)\)\s*$|^Merge pull request #([1-9]\d*)\b)/;
const AUDIT_BRANCH = /^quest-plan\/audit(?:[-/]|$)/i;

const UNIT_MS: Record<string, number> = {
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
	w: 604_800_000,
};

/** What `quest audit --json` prints. */
export const auditOutput = s.object({
	base: s.string({ min: 1 }),
	head: s.sha,
	since: s.object({
		source: s.enum(["note", "pr", "ref", "window", "default"] as const),
		commit: s.nullable(s.sha),
		at: s.nullable(s.string({ min: 1 })),
		pr: s.nullable(s.string({ min: 1 })),
		outcome: s.nullable(s.enum(["clean", "planned"] as const)),
		window: s.nullable(s.string({ min: 1 })),
	}),
	commits: s.array(
		s.object({
			sha: s.sha,
			date: s.string({ min: 1 }),
			subject: s.string(),
			author: s.string(),
			pr: s.nullable(s.ordinal),
			files: s.whole,
			additions: s.whole,
			deletions: s.whole,
		}),
	),
	pulls: s.array(
		s.object({
			number: s.ordinal,
			url: s.string({ min: 1 }),
			title: s.string(),
			author: s.nullable(s.string()),
			branch: s.string(),
			landedAt: s.string({ min: 1 }),
			additions: s.whole,
			deletions: s.whole,
			changedFiles: s.whole,
			commit: s.sha,
		}),
	),
});

/** What `quest audit mark --json` prints. */
export const auditMarkOutput = s.object({
	base: s.string({ min: 1 }),
	commit: s.sha,
	ref: s.string({ min: 1 }),
	outcome: s.enum(["clean", "planned"] as const),
	pr: s.nullable(s.string({ min: 1 })),
	at: s.string({ min: 1 }),
});

export type AuditReport = Infer<typeof auditOutput>;
export type AuditMark = Infer<typeof auditMarkOutput>;
export type AuditCommit = AuditReport["commits"][number];
export type AuditPull = AuditReport["pulls"][number];

/** Parsed contents of one `refs/notes/quest-audit/<base>` note. */
export interface AuditNote {
	outcome: "clean" | "planned" | null;
	pr: string | null;
	at: string | null;
}

/** Narrow GitHub client interface needed by {@link auditRange}. */
export type AuditGitHub = Pick<GitHubReader, "graphql" | "request">;

/** Options for {@link auditRange}. */
export interface AuditRangeOptions {
	base?: string;
	since?: string;
	remote?: string;
	offline?: boolean;
	now?: () => number;
	reader?: (repository: Repository) => Promise<AuditGitHub>;
}

/** Options for {@link markAudit}. */
export interface MarkAuditOptions {
	base?: string;
	remote?: string;
	pr?: string;
	clean?: boolean;
	now?: () => number;
}

/** The per-base notes ref holding audit watermarks for `base`. */
export function auditNotesRef(top: string, base: string): string {
	const ref = `${AUDIT_NOTES_PREFIX}/${base}`;
	const valid = git(top, ["check-ref-format", ref], { allowFailure: true });
	if (valid.status !== 0) throw new InputError(`invalid base branch name for audit notes: ${base}`);
	return ref;
}

/** Parse a duration such as `24h` or `7d` into milliseconds, or null when `spec` is not one. */
export function parseDuration(spec: string): number | null {
	const match = DURATION.exec(spec.trim());
	if (!match) return null;
	return Number(match[1]) * UNIT_MS[match[2]!.toLowerCase()]!;
}

/** Extract the PR number from a squash, queue-landed, or GitHub merge commit subject, or null. */
export function extractCommitPr(subject: string): number | null {
	const match = PR_FROM_SUBJECT.exec(subject.trim());
	if (!match) return null;
	const raw = match[1] ?? match[2];
	return raw ? Number(raw) : null;
}

/** Extract an `Audited-Through: <40-hex>` SHA from a PR or commit body, or null. */
export function extractAuditedThrough(body: string): string | null {
	const match = AUDITED_THROUGH.exec(body);
	return match ? match[1]!.toLowerCase() : null;
}

/** Parse a `refs/notes/quest-audit/<base>` note body into its structured fields. */
export function parseAuditNote(text: string): AuditNote {
	let outcome: "clean" | "planned" | null = null;
	let pr: string | null = null;
	let at: string | null = null;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		const colon = line.indexOf(":");
		if (colon < 1) continue;
		const key = line.slice(0, colon).trim().toLowerCase();
		const value = line.slice(colon + 1).trim();
		if (value === "") continue;
		if (key === "outcome" && (value === "clean" || value === "planned")) outcome = value;
		else if (key === "pr") pr = value;
		else if (key === "at") at = value;
	}
	return { outcome, pr, at };
}

/** Format an audit note body deterministically. */
export function formatAuditNote(note: { outcome: "clean" | "planned"; pr: string | null; at: string }): string {
	const lines = [`outcome: ${note.outcome}`];
	if (note.pr !== null) lines.push(`pr: ${note.pr}`);
	lines.push(`at: ${note.at}`);
	return `${lines.join("\n")}\n`;
}

/** Resolve the base branch name: explicit flag, `[repo] merge` in `quest.toml`, `<remote>/HEAD`, else `main`. */
export function resolveAuditBase(top: string, explicit: string | undefined, remote: string): string {
	if (explicit !== undefined && explicit.trim() !== "") return explicit.trim();
	const configured = rootManifest(top)?.repo.merge;
	if (configured) return configured;
	const head = git(top, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`], { allowFailure: true });
	const prefix = `refs/remotes/${remote}/`;
	if (head.status === 0 && head.stdout.trim().startsWith(prefix)) return head.stdout.trim().slice(prefix.length);
	return "main";
}

function isAncestor(top: string, ancestor: string, descendant: string): boolean {
	const res = git(top, ["merge-base", "--is-ancestor", ancestor, descendant], { allowFailure: true });
	return res.status === 0;
}

/** Whether `commit` lies on the first-parent chain of `head`. */
function isFirstParent(top: string, commit: string, head: string): boolean {
	if (commit === head) return true;
	if (!isAncestor(top, commit, head)) return false;
	const chain = git(top, ["rev-list", "--first-parent", head]).split(/\r?\n/);
	return chain.some((line) => line.toLowerCase() === commit);
}

function isShallow(top: string): boolean {
	return git(top, ["rev-parse", "--is-shallow-repository"]).trim() === "true";
}

function remoteRefOid(top: string, remote: string, ref: string): string | null {
	const output = git(top, ["ls-remote", remote, ref]);
	for (const line of output.split(/\r?\n/)) {
		const [oid, name] = line.split("\t");
		if (name === ref && oid && SHA.test(oid)) return oid.toLowerCase();
	}
	return null;
}

function withTempNotesRef<T>(top: string, run: (ref: string) => T): T {
	// `git notes --ref=<ref>` takes `<ref>` verbatim only under `refs/notes/`.
	const ref = `refs/notes/quest-audit-tmp/${process.pid}-${randomUUID()}`;
	try {
		return run(ref);
	} finally {
		git(top, ["update-ref", "-d", ref], { allowFailure: true });
	}
}

async function withTempNotesRefAsync<T>(top: string, run: (ref: string) => Promise<T>): Promise<T> {
	const ref = `refs/notes/quest-audit-tmp/${process.pid}-${randomUUID()}`;
	try {
		return await run(ref);
	} finally {
		git(top, ["update-ref", "-d", ref], { allowFailure: true });
	}
}

/** Find the newest first-parent commit on `head` that holds a note in `notesRef`. */
function latestNotedCommit(
	top: string,
	head: string,
	notesRef: string,
): { commit: string; note: AuditNote; date: string } | null {
	const listed = git(top, ["notes", `--ref=${notesRef}`, "list"], { allowFailure: true });
	if (listed.status !== 0 || listed.stdout.trim() === "") return null;
	const noted = new Set<string>();
	for (const line of listed.stdout.trim().split(/\r?\n/)) {
		const parts = line.trim().split(/\s+/);
		if (parts.length === 2 && SHA.test(parts[1]!)) noted.add(parts[1]!.toLowerCase());
	}
	if (noted.size === 0) return null;
	const history = git(top, ["rev-list", "--first-parent", head]).split(/\r?\n/).filter(Boolean);
	for (const raw of history) {
		const sha = raw.toLowerCase();
		if (!noted.has(sha)) continue;
		const body = git(top, ["notes", `--ref=${notesRef}`, "show", sha]);
		const note = parseAuditNote(body);
		const date = git(top, ["show", "-s", "--format=%cI", sha]);
		return { commit: sha, note, date };
	}
	return null;
}

/** Scan recent first-parent commits on `head` for an `Audited-Through:` trailer when offline or non-GitHub. */
function latestTrailerCutoff(top: string, head: string): { commit: string; at: string } | null {
	const raw = git(top, ["log", "--first-parent", "-n", "200", "--format=%H%x1f%cI%x1f%B%x1e", head]);
	for (const record of raw.split("\x1e")) {
		const trimmed = record.trim();
		if (!trimmed) continue;
		const [sha, date, body] = trimmed.split("\x1f");
		if (!sha || !date || !body) continue;
		const target = extractAuditedThrough(body);
		if (target && isAncestor(top, target, head)) return { commit: target, at: date };
	}
	return null;
}

interface PriorAuditPr {
	commit: string;
	pr: string;
	at: string;
}

/** Query GitHub search for the most recent merged `quest-plan/audit-*` PR into `base`. */
async function findPriorAuditPr(
	github: AuditGitHub,
	repository: Repository,
	top: string,
	head: string,
	base: string,
): Promise<PriorAuditPr | null> {
	const searchQuery = `repo:${repository.owner}/${repository.repo} is:pr is:merged base:${base} head:quest-plan/audit sort:updated-desc`;
	const data = await github.graphql(
		`query PriorAuditPr($query: String!) {
	search(type: ISSUE, query: $query, first: 20) {
		nodes {
			... on PullRequest {
				url
				headRefName
				mergedAt
				body
				mergeCommit { oid }
			}
		}
	}
}`,
		{ query: searchQuery },
	);
	const nodes = (object(data.search).nodes ?? []) as unknown[];
	const candidates: { url: string; mergedAt: string; body: string; mergeOid: string | null }[] = [];
	for (const raw of nodes) {
		if (raw == null || typeof raw !== "object") continue;
		const pr = raw as ObjectValue;
		const headRef = typeof pr.headRefName === "string" ? pr.headRefName : "";
		if (!AUDIT_BRANCH.test(headRef)) continue;
		const body = typeof pr.body === "string" ? pr.body : "";
		const url = typeof pr.url === "string" ? pr.url : "";
		const mergedAt = typeof pr.mergedAt === "string" ? pr.mergedAt : "";
		const mergeCommit = pr.mergeCommit && typeof pr.mergeCommit === "object" ? (pr.mergeCommit as ObjectValue) : null;
		const mergeOid = mergeCommit && typeof mergeCommit.oid === "string" ? mergeCommit.oid.toLowerCase() : null;
		candidates.push({ url, mergedAt, body, mergeOid });
	}
	candidates.sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
	for (const candidate of candidates) {
		const through = extractAuditedThrough(candidate.body);
		if (through && isAncestor(top, through, head))
			return { commit: through, pr: candidate.url, at: candidate.mergedAt };
		if (candidate.mergeOid && isAncestor(top, candidate.mergeOid, head))
			return { commit: candidate.mergeOid, pr: candidate.url, at: candidate.mergedAt };
	}
	return null;
}

/** Read first-parent commits and `--numstat` totals for `revArgs` passed to `git log`. */
function readCommits(top: string, revArgs: string[]): AuditCommit[] {
	const raw = git(top, ["log", "--first-parent", "--numstat", "--format=%x1e%H%x1f%cI%x1f%an%x1f%s%x1f", ...revArgs]);
	const commits: AuditCommit[] = [];
	for (const block of raw.split("\x1e")) {
		if (!block) continue;
		const [sha, date, author, subject, rest = ""] = block.split("\x1f");
		if (!sha || !date || subject === undefined || author === undefined) continue;
		let files = 0;
		let additions = 0;
		let deletions = 0;
		for (const line of rest.split(/\r?\n/)) {
			if (!line) continue;
			const parts = line.split("\t");
			if (parts.length < 3) continue;
			files++;
			const add = Number(parts[0]);
			const del = Number(parts[1]);
			if (Number.isFinite(add)) additions += add;
			if (Number.isFinite(del)) deletions += del;
		}
		commits.push({
			sha: sha.toLowerCase(),
			date,
			subject,
			author,
			pr: extractCommitPr(subject),
			files,
			additions,
			deletions,
		});
	}
	return commits;
}

const PR_FIELDS = `
	number
	url
	title
	state
	baseRefName
	headRefName
	mergedAt
	additions
	deletions
	changedFiles
	author { login }
`;

function toAuditPull(pr: ObjectValue, commit: AuditCommit): AuditPull {
	const authorObj = pr.author && typeof pr.author === "object" ? (pr.author as ObjectValue) : null;
	return {
		number: Number(pr.number),
		url: string(pr.url),
		title: string(pr.title),
		author: authorObj && typeof authorObj.login === "string" ? authorObj.login : null,
		branch: string(pr.headRefName),
		landedAt: typeof pr.mergedAt === "string" ? pr.mergedAt : commit.date,
		additions: Number(pr.additions),
		deletions: Number(pr.deletions),
		changedFiles: Number(pr.changedFiles),
		commit: commit.sha,
	};
}

/** Look up one PR by number via REST, returning null for issues or missing numbers (404/410). */
async function restPull(
	github: AuditGitHub,
	repository: Repository,
	number: number,
	commit: AuditCommit,
): Promise<AuditPull | null> {
	const response = await github.request(`${repositoryPath(repository)}/pulls/${number}`, { allow: [404, 410] });
	if (!response.ok) return null;
	const pr = object(await response.json());
	const user = pr.user && typeof pr.user === "object" ? (pr.user as ObjectValue) : null;
	const head = pr.head && typeof pr.head === "object" ? (pr.head as ObjectValue) : null;
	return {
		number: Number(pr.number),
		url: string(pr.html_url),
		title: string(pr.title),
		author: user && typeof user.login === "string" ? user.login : null,
		branch: head && typeof head.ref === "string" ? head.ref : "",
		landedAt: typeof pr.merged_at === "string" ? pr.merged_at : commit.date,
		additions: typeof pr.additions === "number" ? pr.additions : commit.additions,
		deletions: typeof pr.deletions === "number" ? pr.deletions : commit.deletions,
		changedFiles: typeof pr.changed_files === "number" ? pr.changed_files : commit.files,
		commit: commit.sha,
	};
}

/**
 * Enrich landed commits with their GitHub PR metadata:
 * - Commits whose subject cites `(#N)` or `Merge pull request #N` are queried in batches via `issueOrPullRequest`,
 *   falling back to individual REST `/pulls/:n` lookups when a chunk fails with a GraphQL error (such as a nonexistent
 *   number cited from upstream history).
 * - Commits without a subject PR number (such as rebase-merged PRs) are resolved via `associatedPullRequests` on the
 *   commit object, filtered to closed/merged PRs targeting `base`.
 */
async function enrichPulls(
	github: AuditGitHub,
	repository: Repository,
	base: string,
	commits: readonly AuditCommit[],
): Promise<AuditPull[]> {
	const byNumber = new Map<number, AuditCommit>();
	for (const commit of commits) {
		if (commit.pr !== null && !byNumber.has(commit.pr)) byNumber.set(commit.pr, commit);
	}

	const found = new Map<number, AuditPull>();
	const resolvedCommits = new Set<string>();
	const chunkSize = 20;

	const numbers = [...byNumber.keys()];
	for (let start = 0; start < numbers.length; start += chunkSize) {
		const chunk = numbers.slice(start, start + chunkSize);
		const fields = chunk.map(
			(number) =>
				`p${number}: issueOrPullRequest(number: ${number}) { __typename ... on PullRequest { ${PR_FIELDS} } }`,
		);
		try {
			const data = await github.graphql(
				`query AuditPulls($owner: String!, $repo: String!) {
	repository(owner: $owner, name: $repo) {
		${fields.join("\n")}
	}
}`,
				{ owner: repository.owner, repo: repository.repo },
			);
			if (data.repository == null) throw new Error(`cannot read ${repository.owner}/${repository.repo}`);
			const repo = object(data.repository);
			for (const number of chunk) {
				const node = repo[`p${number}`];
				if (node == null || typeof node !== "object") continue;
				const pr = node as ObjectValue;
				if (pr.__typename !== "PullRequest") continue;
				const commit = byNumber.get(number)!;
				found.set(number, toAuditPull(pr, commit));
				resolvedCommits.add(commit.sha);
			}
		} catch (error) {
			if (!(error instanceof GitHubGraphQLError)) throw error;
			for (const number of chunk) {
				const commit = byNumber.get(number)!;
				const pull = await restPull(github, repository, number, commit);
				if (pull !== null) {
					found.set(number, pull);
					resolvedCommits.add(commit.sha);
				}
			}
		}
	}

	// Resolve commits with no subject PR number, plus any whose cited number turned out to be an issue or absent.
	const unresolved = commits.filter((commit) => !resolvedCommits.has(commit.sha));
	for (let start = 0; start < unresolved.length; start += chunkSize) {
		const chunk = unresolved.slice(start, start + chunkSize);
		const fields = chunk.map(
			(commit, index) =>
				`c${index}: object(oid: "${commit.sha}") { ... on Commit { associatedPullRequests(first: 5) { nodes { ${PR_FIELDS} } } } }`,
		);
		const data = await github.graphql(
			`query AuditCommitPulls($owner: String!, $repo: String!) {
	repository(owner: $owner, name: $repo) {
		${fields.join("\n")}
	}
}`,
			{ owner: repository.owner, repo: repository.repo },
		);
		if (data.repository == null) throw new Error(`cannot read ${repository.owner}/${repository.repo}`);
		const repo = object(data.repository);
		for (let index = 0; index < chunk.length; index++) {
			const commit = chunk[index]!;
			const node = repo[`c${index}`];
			if (node == null || typeof node !== "object") continue;
			const assoc = (node as ObjectValue).associatedPullRequests;
			if (assoc == null || typeof assoc !== "object") continue;
			const nodes = ((assoc as ObjectValue).nodes ?? []) as unknown[];
			for (const raw of nodes) {
				if (raw == null || typeof raw !== "object") continue;
				const pr = raw as ObjectValue;
				if (pr.baseRefName !== base || pr.state === "OPEN") continue;
				const number = Number(pr.number);
				if (!found.has(number)) found.set(number, toAuditPull(pr, commit));
			}
		}
	}

	// Preserve commit order (newest first) across both numbered and rebase-merged PRs.
	const commitOrder = new Map(commits.map((commit, index) => [commit.sha, index]));
	return [...found.values()].sort((a, b) => (commitOrder.get(a.commit) ?? 0) - (commitOrder.get(b.commit) ?? 0));
}

/** Resolve the audit cutoff since the last audit and list commits and PRs landed on `base`. */
export async function auditRange(root: string, options: AuditRangeOptions = {}): Promise<AuditReport> {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const remoteName = options.remote ?? "origin";
	const offline = options.offline ?? false;
	const now = options.now ?? Date.now;
	const remote = readRemote(top, remoteName);
	if (!offline && remote === null) throw new InputError(`no ${remoteName} remote`);
	const base = resolveAuditBase(top, options.base, remoteName);
	const notesRef = auditNotesRef(top, base);
	const remoteBranchRef = `refs/remotes/${remoteName}/${base}`;

	if (!offline) {
		git(top, ["fetch", "--no-tags", "--quiet", remoteName, `+refs/heads/${base}:${remoteBranchRef}`]);
	}
	const headRef =
		git(top, ["rev-parse", "--verify", "--quiet", `${remoteBranchRef}^{commit}`], { allowFailure: true }).status === 0
			? remoteBranchRef
			: `refs/heads/${base}`;
	const resolvedHead = git(top, ["rev-parse", "--verify", `${headRef}^{commit}`], { allowFailure: true });
	if (resolvedHead.status !== 0)
		throw new InputError(`cannot resolve base branch ${base} (${remoteBranchRef} or refs/heads/${base})`);
	const head = resolvedHead.stdout.trim().toLowerCase();

	if (options.since === undefined && isShallow(top)) {
		throw new InputError(
			"cannot resolve the last audit watermark in a shallow clone; unshallow it (`git fetch --unshallow`) or pass --since",
		);
	}

	const repository = remote !== null ? remoteRepository(remote).repository : null;
	let cachedReader: AuditGitHub | null = null;
	const getReader = async (): Promise<AuditGitHub | null> => {
		if (offline || repository === null || !options.reader) return null;
		cachedReader ??= await options.reader(repository);
		return cachedReader;
	};

	let since: AuditReport["since"];
	let commits: AuditCommit[];

	if (options.since !== undefined) {
		const spec = options.since.trim();
		if (spec === "") throw new InputError("--since cannot be empty");
		const ms = parseDuration(spec);
		if (ms !== null) {
			const at = new Date(now() - ms).toISOString();
			since = { source: "window", commit: null, at, pr: null, outcome: null, window: spec };
			commits = readCommits(top, [`--since=${at}`, head]);
		} else if (ISO_DATE.test(spec)) {
			const parsed = Date.parse(spec);
			if (Number.isNaN(parsed)) throw new InputError(`invalid --since date: ${spec}`);
			const at = new Date(parsed).toISOString();
			since = { source: "window", commit: null, at, pr: null, outcome: null, window: spec };
			commits = readCommits(top, [`--since=${at}`, head]);
		} else {
			const resolved = git(top, ["rev-parse", "--verify", `${spec}^{commit}`], { allowFailure: true });
			if (resolved.status !== 0)
				throw new InputError(`--since ${spec} is neither a duration (e.g. 24h, 7d), ISO date, nor a valid commit`);
			const commit = resolved.stdout.trim().toLowerCase();
			if (!isAncestor(top, commit, head))
				throw new InputError(
					`--since ${spec} (${commit.slice(0, 12)}) is not an ancestor of ${base} (${head.slice(0, 12)})`,
				);
			const at = git(top, ["show", "-s", "--format=%cI", commit]);
			since = { source: "ref", commit, at, pr: null, outcome: null, window: null };
			commits = readCommits(top, [`${commit}..${head}`]);
		}
	} else {
		const noted = await withTempNotesRefAsync(top, async (tempNotes) => {
			if (!offline) {
				const remoteOid = remoteRefOid(top, remoteName, notesRef);
				if (remoteOid === null) return null;
				git(top, ["fetch", "--no-tags", "--quiet", remoteName, `+${notesRef}:${tempNotes}`]);
				// Persist locally so subsequent `--offline` runs see the fetched watermark.
				git(top, ["update-ref", notesRef, tempNotes]);
				return latestNotedCommit(top, head, tempNotes);
			}
			return latestNotedCommit(top, head, notesRef);
		});

		if (noted !== null) {
			since = {
				source: "note",
				commit: noted.commit,
				at: noted.note.at ?? noted.date,
				pr: noted.note.pr,
				outcome: noted.note.outcome,
				window: null,
			};
			commits = readCommits(top, [`${noted.commit}..${head}`]);
		} else {
			const github = await getReader();
			const priorPr =
				github !== null && repository !== null ? await findPriorAuditPr(github, repository, top, head, base) : null;
			if (priorPr !== null) {
				since = {
					source: "pr",
					commit: priorPr.commit,
					at: priorPr.at,
					pr: priorPr.pr,
					outcome: "planned",
					window: null,
				};
				commits = readCommits(top, [`${priorPr.commit}..${head}`]);
			} else {
				const trailer = latestTrailerCutoff(top, head);
				if (trailer !== null) {
					since = {
						source: "pr",
						commit: trailer.commit,
						at: trailer.at,
						pr: null,
						outcome: "planned",
						window: null,
					};
					commits = readCommits(top, [`${trailer.commit}..${head}`]);
				} else {
					const at = new Date(now() - parseDuration(DEFAULT_AUDIT_WINDOW)!).toISOString();
					since = {
						source: "default",
						commit: null,
						at,
						pr: null,
						outcome: null,
						window: DEFAULT_AUDIT_WINDOW,
					};
					commits = readCommits(top, [`--since=${at}`, head]);
				}
			}
		}
	}

	let pulls: AuditPull[] = [];
	if (commits.length > 0) {
		const github = await getReader();
		if (github !== null && repository !== null) pulls = await enrichPulls(github, repository, base, commits);
	}

	return { base, head, since, commits, pulls };
}

/** Record an audit watermark note on `commit` and push `refs/notes/quest-audit/<base>` atomically. */
export function markAudit(root: string, commitSpec: string, options: MarkAuditOptions = {}): AuditMark {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const remoteName = options.remote ?? "origin";
	const now = options.now ?? Date.now;
	const remote = readRemote(top, remoteName);
	if (remote === null) throw new InputError(`no ${remoteName} remote`);

	// Refuse a split remote (fetch upstream, push fork) so the watermark always lands where audits read it.
	const fetchUrl = remote.used().fetch;
	const pushUrl = remote.used().push;
	if (fetchUrl !== pushUrl) {
		const fetchRepo = remoteRepository(remote, false).repository;
		const pushRepo = remoteRepository(remote, true).repository;
		const sameRepo =
			fetchRepo !== null &&
			pushRepo !== null &&
			fetchRepo.owner.toLowerCase() === pushRepo.owner.toLowerCase() &&
			fetchRepo.repo.toLowerCase() === pushRepo.repo.toLowerCase();
		if (!sameRepo)
			throw new InputError(
				`remote ${remoteName} fetches from ${fetchUrl} but pushes to ${pushUrl}; refusing to push audit watermark to a different repository`,
			);
	}

	let prUrl: string | null = null;
	if (options.pr !== undefined) {
		const parsed = parsePull(options.pr.trim());
		if (parsed === null) throw new InputError(`--pr must be a GitHub PR URL: ${options.pr}`);
		prUrl = `https://github.com/${parsed.owner}/${parsed.repo}/pull/${parsed.number}`;
	} else if (!options.clean) {
		throw new InputError("specify either --clean or --pr <url> when marking an audit watermark");
	}

	const base = resolveAuditBase(top, options.base, remoteName);
	const notesRef = auditNotesRef(top, base);
	const remoteBranchRef = `refs/remotes/${remoteName}/${base}`;

	git(top, ["fetch", "--no-tags", "--quiet", remoteName, `+refs/heads/${base}:${remoteBranchRef}`]);
	const head = git(top, ["rev-parse", "--verify", `${remoteBranchRef}^{commit}`]).toLowerCase();
	const resolved = git(top, ["rev-parse", "--verify", `${commitSpec.trim()}^{commit}`], { allowFailure: true });
	if (resolved.status !== 0) throw new InputError(`unknown commit: ${commitSpec}`);
	const commit = resolved.stdout.trim().toLowerCase();
	if (!isFirstParent(top, commit, head))
		throw new InputError(
			`commit ${commit.slice(0, 12)} is not on the first-parent history of ${remoteName}/${base} (${head.slice(0, 12)})`,
		);

	const outcome: "clean" | "planned" = prUrl !== null ? "planned" : "clean";
	const at = new Date(now()).toISOString();
	const message = formatAuditNote({ outcome, pr: prUrl, at });

	const userName = git(top, ["config", "--get", "user.name"]) || "quest";
	const userEmail = git(top, ["config", "--get", "user.email"]) || "quest@kixel.ai";

	const maxAttempts = 3;
	withTempNotesRef(top, (tempNotes) => {
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			const oldOid = remoteRefOid(top, remoteName, notesRef);
			if (oldOid !== null) {
				git(top, ["fetch", "--no-tags", "--quiet", remoteName, `+${notesRef}:${tempNotes}`]);
			} else {
				git(top, ["update-ref", "-d", tempNotes], { allowFailure: true });
			}
			git(top, [
				"-c",
				`user.name=${userName}`,
				"-c",
				`user.email=${userEmail}`,
				"notes",
				`--ref=${tempNotes}`,
				"add",
				"-f",
				"-m",
				message,
				commit,
			]);
			const pushed = git(
				top,
				["push", "--quiet", remoteName, `--force-with-lease=${notesRef}:${oldOid ?? ""}`, `${tempNotes}:${notesRef}`],
				{ allowFailure: true },
			);
			if (pushed.status === 0) {
				// Keep the local ref synced so `--offline` audits read the newly pushed watermark.
				git(top, ["update-ref", notesRef, tempNotes]);
				return;
			}
			const leaseRace =
				!unreachable(pushed) && /stale info|rejected|fetch first|cannot lock ref|non-fast-forward/i.test(pushed.stderr);
			if (!leaseRace || attempt === maxAttempts)
				throw new GitError("push", pushed.status, pushed.stdout, pushed.stderr);
		}
	});

	return { base, commit, ref: notesRef, outcome, pr: prUrl, at };
}

/** Human-readable lines for `quest audit`. */
export function formatAuditLines(report: AuditReport): string[] {
	const detail =
		report.since.commit !== null
			? `${report.since.source} ${report.since.commit.slice(0, 12)}${report.since.pr ? ` (${report.since.pr})` : ""}`
			: `${report.since.source} ${report.since.window ?? report.since.at ?? ""}`.trim();
	const header = `base ${report.base} @ ${report.head.slice(0, 12)}, since ${detail}: ${report.commits.length} commit${report.commits.length === 1 ? "" : "s"} (${report.pulls.length} PR${report.pulls.length === 1 ? "" : "s"})`;
	if (report.commits.length === 0) return [header];
	const pullByCommit = new Map(report.pulls.map((pull) => [pull.commit, pull]));
	const lines = [header];
	for (const commit of report.commits) {
		const pull = pullByCommit.get(commit.sha);
		const prNumber = commit.pr ?? pull?.number ?? null;
		const tag = prNumber !== null ? ` #${prNumber}` : "";
		const diff = `(+${commit.additions}/-${commit.deletions}, ${commit.files}f)`;
		const url = pull ? ` ${pull.url}` : "";
		lines.push(`${commit.sha.slice(0, 12)} ${commit.date.slice(0, 10)}${tag} ${commit.subject} ${diff}${url}`);
	}
	return lines;
}
