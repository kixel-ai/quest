// Whether a PR from a quest's branch leaves that quest accurate: it deletes
// the finished quest or rewrites it to what remains, so either way the diff
// from the base touches the quest's file. Nor may it add quests: new work
// found along the way goes to GitHub issues, planned on `quest-plan/*` or
// `quest-import/*`. Reading the diff needs git, so it lives here rather than
// in the core.

import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { branchQuest, type Doc, isQuest } from "@kixel-ai/quest-core/doc";
import type { Source } from "@kixel-ai/quest-core/edit";
import type { Checkout } from "@kixel-ai/quest-core/init";
import { issueOwners, issueReferences } from "@kixel-ai/quest-core/issues";
import { commitReader } from "@kixel-ai/quest-core/manifest-parse";
import type { ReadFile } from "@kixel-ai/quest-core/manifest-types";
import { check, type Finding, formatFinding } from "@kixel-ai/quest-core/rules";
import { isPhysicalWait, onMaintainer, waits } from "@kixel-ai/quest-core/waiting";
import { manifestProblems, workingTree } from "../ci/manifest";
import { checkout as installed } from "../quest/setup";
import {
	type CommittedSource,
	checkout,
	committedCheckout,
	committedSources,
	hasQuests,
	type Note,
	parseCommitted,
} from "../quest/tree";
import { GitError, GitInterrupted, git, gitAsync } from "../sys/git";
import { conflicted } from "./conflicted";

/** Branches opened by `/quest-import`, which settle decisions before writing quests. */
const IMPORT_BRANCH = /^quest-import\//;
const QUEST_ADDING_BRANCH = /^(?:quest-(?:plan|import|run|land|sync)|takeover)\//;

/** Non-physical `Maintainer:` waits in `docs`, refused when introduced on a `quest-import/*` branch. */
function importMaintainerWaits(sources: Source[], docs: Doc[], branch: string): Keyed[] {
	const findings: Finding[] = [];
	for (const doc of docs) {
		for (const wait of waits(doc)) {
			if (!onMaintainer(wait) || isPhysicalWait(wait)) continue;
			findings.push({
				path: doc.path,
				line: wait.line,
				message:
					`branch ${branch} adds a 'Maintainer:' item in '## Waiting'; settle decisions before writing the quest ` +
					"on quest-import/* (use 'Maintainer (action):' or 'Maintainer (PC):' only for human-only steps)",
			});
		}
	}
	return keyed(sources, docs, findings);
}

/** Non-physical `Maintainer:` waits at `commit`, keyed as `checkTree` and `landingCheck` diff them. */
function committedImportWaits(dir: string, commit: string, branch: string): Keyed[] {
	const tree = committedSources(dir, commit, null, "skip");
	const docs = tree.sources.map(parseCommitted);
	return importMaintainerWaits(tree.sources, docs, branch);
}

/** Non-physical `Maintainer:` waits a `quest-import/*` working tree introduces since `fork`. */
function introducedImportWaits(root: string, sources: Source[], docs: Doc[], fork: string, branch: string): Finding[] {
	if (!IMPORT_BRANCH.test(branch)) return [];
	const headWaits = importMaintainerWaits(sources, docs, branch);
	if (headWaits.length === 0) return [];
	const beforeWaits = readable(() => committedImportWaits(root, fork, branch));
	return split(headWaits, [beforeWaits]).introduced.map(({ finding }) => finding);
}

/** Implementation PRs cannot add quests. A claim must also edit or delete the quest it names. */
export function landed(root: string, base: string, options: { branch?: string; head?: string } = {}): Finding[] {
	const name = options.branch ?? currentBranch(root);
	if (name === "" || QUEST_ADDING_BRANCH.test(name)) return [];
	const claim = name.startsWith("quest/");
	const head = options.head ?? "HEAD";
	const commit = forkPoint(root, base, head);
	// Without a head, the pathspec and `<rev>:./path` are relative to the root,
	// which may sit below the repository's top level; a bare repository has no
	// work tree to be relative to.
	const relative = options.head === undefined ? "./" : "";
	const heads = options.head === undefined ? [] : [options.head];
	// Other branches may adopt Quest or plan with a quest-only diff.
	if (!claim && (!hasQuests(root, commit) || !changesOutsideQuests(root, commit, heads))) return [];
	const path = claim ? questAt(root, commit, name, relative) : null;
	const additions = added(root, base, commit, heads, relative);
	const authored = claim
		? additions
		: additions.filter((file) => {
				const literal = `:(literal)${relative}${file}`;
				if (synced(root, commit, head, literal)) return false;
				if (!name.startsWith("revert-")) return true;
				// A GitHub revert may restore a completed quest, but cannot introduce unrelated work.
				const deletion = git(root, [
					"log",
					"--first-parent",
					"--no-renames",
					"--diff-filter=D",
					"-1",
					"--format=%H",
					commit,
					"--",
					literal,
				]);
				return !deletion || changed(root, `${deletion}^1`, heads, [literal]);
			});
	const findings = authored.map(
		(file): Finding => ({
			path: file,
			line: null,
			message:
				`branch ${name} adds a quest since ${base}; fetch the latest PR base first, ` +
				"then do the work in this PR or file a GitHub issue for it; add quests only on quest-plan/* or quest-import/* branches",
		}),
	);
	if (path === null) return findings;
	if (changed(root, commit, heads, [`:(literal)${relative}${path}`])) return findings;
	return [
		{
			path,
			line: null,
			message:
				`branch ${name} neither deletes nor edits its quest since ${base}; a PR that finishes a quest deletes ` +
				"it and every link to it, and one that leaves work rewrites it to what remains (`quest guide`, Execution)",
		},
		...findings,
	];
}

function changed(root: string, ref: string, heads: string[], paths: string[]): boolean {
	const diff = git(root, ["diff", "--quiet", "--no-ext-diff", ref, ...heads, "--", ...paths], { allowFailure: true });
	if (diff.status === 0 || diff.status === 1) return diff.status === 1;
	throw new Error(`git diff ${ref}: ${diff.stderr.trim()}`);
}

/** Only tracked changes outside quest/ turn a custom branch into implementation work. */
function changesOutsideQuests(root: string, fork: string, heads: string[]): boolean {
	return changed(root, fork, heads, [".", ":(exclude)quest/"]);
}

/** The most recent addition on the first-parent line must have taken the path from another parent. */
function synced(root: string, fork: string, head: string, literal: string): boolean {
	const parents = git(root, [
		"log",
		"--first-parent",
		"--no-renames",
		"--diff-filter=A",
		"-1",
		"--format=%P",
		`${fork}..${head}`,
		"--",
		literal,
	]);
	const exists = (ref: string) => git(root, ["ls-tree", "-z", ref, "--", literal]) !== "";
	// A local re-creation after a committed deletion is new work, even if an earlier merge brought the path in.
	return parents.split(" ").slice(1).some(exists) && exists(head);
}

/**
 * The quest documents `heads` (none: the working tree) adds since `commit` that `base` lacks, less
 * what moves an existing quest rather than adding one: each add Git pairs with a deleted quest as a
 * rename, as `quest mv` to a new name does, or else with a deleted quest of the same name (a README
 * by its directory's name), whatever its content, as `quest mv` or a recurring quest's rm-and-recreate
 * in the next milestone does; and a README in a directory new since `commit` holding one of those.
 */
function added(root: string, base: string, commit: string, heads: string[], relative: string): string[] {
	const at = (ref: string, path: string) =>
		git(root, ["cat-file", "-e", `${ref}:${relative}${path}`], { allowFailure: true }).status === 0;
	// The base already has a quest a head carries without merging it, such as a squash-landed plan it was stacked on.
	const additions = questAdditions(root, commit, heads, relative, (file) => !at(base, file));
	const allowed = new Set<string>();
	for (const [file, from] of additions) {
		if (from !== null) allowed.add(file);
	}
	const anchors = [...allowed];
	for (const file of additions.keys()) {
		if (allowed.has(file) || !file.endsWith("/README.md")) continue;
		const dir = file.slice(0, -"README.md".length);
		if (!at(commit, dir.slice(0, -1)) && anchors.some((anchor) => anchor !== file && anchor.startsWith(dir)))
			allowed.add(file);
	}
	return [...additions.keys()].filter((file) => !allowed.has(file));
}

/** Added quest files and the deletion each replaces, paired by Git rename first, then by filename. */
function questAdditions(
	root: string,
	commit: string,
	heads: string[],
	relative: string,
	include: (file: string) => boolean,
): Map<string, string | null> {
	const diff = (args: string[]) => {
		// `--relative` names paths from the root, as the pathspec is, rather than the top level.
		const scope = heads.length ? [] : ["--relative"];
		return lines(root, ["diff", ...args, "--no-ext-diff", "-z", ...scope, commit, ...heads, "--", `${relative}quest/`]);
	};
	const list = (filter: string) =>
		diff(["--no-renames", `--diff-filter=${filter}`, "--name-only"]).filter(
			(file) => file.startsWith("quest/") && isQuest(file),
		);
	const adds = list("A");
	if (!heads.length)
		adds.push(
			...lines(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", `${relative}quest/`]).filter(
				(file) => file.startsWith("quest/") && isQuest(file),
			),
		);
	const quests = new Map<string, string | null>(adds.filter(include).map((file) => [file, null]));
	if (!quests.size) return quests;
	const name = (file: string) => {
		const parts = file.split("/");
		return parts.at(-1) === "README.md" ? parts.slice(-2).join("/") : parts.at(-1)!;
	};
	const deleted = new Set(list("D"));
	// Each rename's status, source, and destination; paired first, so a rename's source never pairs by name too.
	const renames = diff(["--find-renames", "--diff-filter=R", "--name-status"]);
	for (let index = 0; index + 2 < renames.length; index += 3) {
		const [, from, to] = renames.slice(index, index + 3);
		if (quests.has(to) && deleted.delete(from)) quests.set(to, from);
	}
	const byName = new Map<string, string[]>();
	for (const file of deleted) {
		const key = name(file);
		const paths = byName.get(key) ?? [];
		paths.push(file);
		byName.set(key, paths);
	}
	for (const [file, from] of quests) {
		if (from === null) quests.set(file, byName.get(name(file))?.pop() ?? null);
	}
	return quests;
}

/** A git command's NUL-separated output, failing loudly. */
function lines(root: string, args: string[]): string[] {
	const result = git(root, args, { allowFailure: true });
	if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
	return result.stdout.split("\0").filter(Boolean);
}

/** The PR head `quest pr land` is about to land, and where to fetch it and its base. */
export interface LandingHead {
	signal?: AbortSignal;
	/** The base repository's Git URL, which serves the head's commits even from a fork. */
	remote: string;
	/** The base branch's name; the check reads its tip from `remote`, since GitHub's `base.sha` for a PR can lag it. */
	base: string;
	branch: string;
	sha: string;
	token: string;
	/** The GitHub repository for unqualified issue references and the issues the PR body closes. */
	repository: string;
	closing: ReadonlySet<string>;
	/** Simulate deleting this repository-relative quest on the default branch before opening its PR. */
	retire?: string;
}

/** Checks a head before `quest pr land` queues it; resolves to its findings, empty when it may land. */
export type LandingCheck = (head: LandingHead) => Promise<Finding[]>;

/** The inputs needed to validate closing keywords before a PR body write. */
export interface ClosingHead {
	signal?: AbortSignal;
	remote: string;
	headRemote?: string;
	base: string;
	branch: string;
	sha?: string;
	token: string;
	repository: string;
	closing: ReadonlySet<string>;
}

/** Checks only whether closing keywords would leave a quest alive after this branch merges. */
export type ClosingCheck = (head: ClosingHead) => Promise<Finding[]>;

type TreeChecker = typeof treeCheck;

interface FetchedObjects {
	dir: string;
	base: string;
	tip: string;
	run: (args: string[]) => string;
	tidy: (text: string) => string;
	cleanup(): void;
}

async function fetchedObjects(root: string, head: ClosingHead): Promise<FetchedObjects> {
	head.signal?.throwIfAborted();
	const local = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--is-shallow-repository"], {
		allowFailure: true,
	});
	const [common, shallow] = local.stdout.trim().split("\n");
	const borrowed = local.status === 0 && shallow === "false" && writable(common);
	const dir = borrowed ? common : mkdtempSync(join(tmpdir(), "quest-merge-"));
	const run = (args: string[]) => git(dir, args, { hooks: false });
	try {
		if (!borrowed) run(["init", "--quiet", "--bare"]);
		const count = Number(process.env.GIT_CONFIG_COUNT ?? 0) || 0;
		const basic = Buffer.from(`x-access-token:${head.token}`).toString("base64");
		const auth = {
			GIT_CONFIG_COUNT: String(count + 2),
			// An empty value drops any header the checkout already sends, such as actions/checkout's, which GitHub would reject as a duplicate.
			[`GIT_CONFIG_KEY_${count}`]: "http.https://github.com/.extraheader",
			[`GIT_CONFIG_VALUE_${count}`]: "",
			[`GIT_CONFIG_KEY_${count + 1}`]: "http.https://github.com/.extraheader",
			[`GIT_CONFIG_VALUE_${count + 1}`]: `Authorization: basic ${basic}`,
		};
		const network = async (args: string[]) => {
			const { stdout, stderr, status } = await gitAsync(dir, args, { hooks: false, env: auth, signal: head.signal });
			if (status !== 0) throw new GitError(args[0]!, status, stdout, stderr);
			return stdout;
		};
		const resolve = async (remote: string, branch: string, kind: string) => {
			const ref = `refs/heads/${branch}`;
			const found = (await network(["ls-remote", remote, ref]))
				.split("\n")
				.find((line) => line.endsWith(`\t${ref}`))
				?.split("\t")[0];
			if (found === undefined) throw new Error(`${kind} branch ${branch} no longer exists`);
			return found;
		};
		const base = await resolve(head.remote, head.base, "base");
		const remote = head.sha === undefined ? (head.headRemote ?? head.remote) : head.remote;
		const tip = head.sha ?? (await resolve(remote, head.branch, "head"));
		const fetch = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance"];
		await network([...fetch, head.remote, base]);
		await network([...fetch, remote, tip]);
		return {
			dir,
			base,
			tip,
			run: (args) => run(args),
			tidy: (text) => text.replaceAll(`${dir}/`, "").replaceAll(base, `origin/${head.base}`),
			cleanup: () => {
				if (!borrowed) rmSync(dir, { recursive: true, force: true });
			},
		};
	} catch (error) {
		if (!borrowed) rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

/**
 * What `quest check --no-stubs --base <base> --branch <branch>` reports on `head.sha`, against a
 * freshly fetched base. The head is untrusted, so nothing from it runs or is checked out: the
 * check reads git objects. It fetches both commits by SHA into the repository of the checkout at
 * `root`, writing no ref, so Git sends only what that repository lacks and an interrupted run leaves
 * nothing behind. A checkout it cannot write, or a shallow one whose history could hide the merge
 * base, gives way to a temporary bare repository, as does no checkout.
 * A finding the head's merge base or the base already has, in an entry or line the head left
 * unchanged, is not the head's, so being behind the base adds none; an entry the head edits owns
 * its findings. A head with no quest documents skips the check when the base or its merge base
 * has none either.
 */
export function landingCheck(root: string, check: TreeChecker = treeCheck): LandingCheck {
	const baseTrees = new Map<string, Keyed[]>();
	const checked = (dir: string, commit: string): Keyed[] => {
		let found = baseTrees.get(commit);
		if (found === undefined) {
			found = check(dir, commit);
			baseTrees.set(commit, found);
		}
		return found;
	};
	return async (head) => {
		const fetched = await fetchedObjects(root, head);
		const { dir, base, tip, run, tidy } = fetched;
		const tidied = (finding: Finding): Finding => ({ ...finding, message: tidy(finding.message) });
		try {
			if (head.retire !== undefined) {
				const path = branchQuest(head.branch);
				const prefix = head.retire.slice(0, -path.length);
				const tree = prefix ? run(["rev-parse", `${tip}:${prefix.slice(0, -1)}`]) : tip;
				const known = new Set(check(dir, tree).map(({ key }) => key));
				return check(dir, tree, path)
					.filter(({ key }) => !known.has(key))
					.map(({ finding }) => ({ ...finding, path: prefix + finding.path }));
			}
			const [based, headed] = [hasQuests(dir, base), hasQuests(dir, tip)];
			if (!based && !headed) return [];
			let fork: string;
			let accurate: Finding[];
			try {
				fork = forkPoint(dir, base, tip);
				accurate = landed(dir, base, { branch: head.branch, head: tip });
				if (head.closing.size > 0 || head.branch.startsWith("quest/")) {
					const candidate = landingTree(dir, base, tip, fork);
					accurate.push(...closingFindings(dir, base, candidate, fork, head));
				}
			} catch (error) {
				throw new Error(tidy(error instanceof Error ? error.message : String(error)), { cause: error });
			}
			const forked = fork === base ? based : fork === tip ? headed : hasQuests(dir, fork);
			// A head that branched before the base adopted quests and adds none leaves them to the merge.
			if (!headed && !forked) return accurate.map(tidied);
			let tree: Keyed[];
			try {
				tree = check(dir, tip);
			} catch (error) {
				// An unreadable head hides what else it adds, so it is the head's to fix.
				return [{ path: "quest", line: null, message: String((error as Error).message) }, ...accurate].map(tidied);
			}
			// A finding the head branched with is not this PR's, such as a dangling link or an old format the
			// base fixed since, whose fix the merge takes; nor is one the base tip has, as when the head
			// carries a base commit it did not merge, such as a squash-landed branch it was stacked on. One
			// more of the same in the head is.
			const refs = tree.length ? [...new Set([fork, base])] : [];
			const { introduced } = split(
				tree,
				refs.map((ref) => readable(() => (ref === base ? checked(dir, base) : check(dir, ref)))),
			);
			const importWaits =
				headed && IMPORT_BRANCH.test(head.branch)
					? (() => {
							const headWaits = committedImportWaits(dir, tip, head.branch);
							if (headWaits.length === 0) return [];
							const baselines = [...new Set([fork, base])].map((ref) =>
								readable(() => committedImportWaits(dir, ref, head.branch)),
							);
							return split(headWaits, baselines).introduced.map(({ finding }) => finding);
						})()
					: [];
			return [...introduced.map(({ finding }) => finding), ...importWaits, ...accurate].map(tidied);
		} finally {
			fetched.cleanup();
		}
	};
}

/**
 * Validate a body before writing it. This deliberately omits the full landing checks because drafts and
 * intermediate body edits may be incomplete. It fetches objects read-only and never checks out untrusted code.
 */
export function closingCheck(root: string): ClosingCheck {
	return async (head) => {
		if (head.closing.size === 0) return [];
		const fetched = await fetchedObjects(root, head);
		const { dir, base, tip, tidy } = fetched;
		try {
			const [based, headed] = [hasQuests(dir, base), hasQuests(dir, tip)];
			if (!based && !headed) return [];
			try {
				const fork = forkPoint(dir, base, tip);
				const candidate = landingTree(dir, base, tip, fork);
				return closingFindings(
					dir,
					base,
					candidate,
					fork,
					{
						remote: head.remote,
						base: head.base,
						branch: head.branch,
						sha: tip,
						token: head.token,
						repository: head.repository,
						closing: head.closing,
					},
					true,
				).map((finding) => ({ ...finding, message: tidy(finding.message) }));
			} catch (error) {
				throw new Error(tidy(error instanceof Error ? error.message : String(error)), { cause: error });
			}
		} finally {
			fetched.cleanup();
		}
	};
}

/** The quest files the PR would leave on the fetched base. */
function landingTree(dir: string, base: string, tip: string, fork: string): string {
	const unchanged = (ref: string) => {
		if (ref === fork) return true;
		const diff = git(dir, ["diff", "--quiet", "--no-ext-diff", "--no-renames", fork, ref, "--", "quest/"], {
			allowFailure: true,
		});
		if (diff.status === 0 || diff.status === 1) return diff.status === 0;
		throw new Error(`git diff ${fork} ${ref}: ${diff.stderr.trim()}`);
	};
	if (unchanged(tip)) return base;
	if (unchanged(base)) return tip;
	// The queue can resolve conflicts. Inspect the candidate tree Git writes before resolution.
	return conflicted(dir, base, tip);
}

type QuestSource = { doc: Doc; source: CommittedSource };

/**
 * Findings when the PR body closes an issue whose quest survives the merge, or when a quest's own branch finishes that
 * quest without closing an issue it owned, which would leave the issue open with no quest.
 */
function closingFindings(
	dir: string,
	base: string,
	candidate: string,
	fork: string,
	head: LandingHead,
	survivingOnly = false,
): Finding[] {
	const load = (ref: string) =>
		new Map<string, QuestSource>(
			hasQuests(dir, ref)
				? committedSources(dir, ref, null).sources.map((source) => [
						source.path,
						{ doc: parseCommitted(source), source },
					])
				: [],
		);
	const before = load(base);
	const after = candidate === base ? before : load(candidate);
	const findings = new Map<string, Finding>();
	const blocks = (issue: string, path: string, line: number | null) => {
		if (findings.has(issue)) return;
		findings.set(issue, {
			path,
			line,
			message:
				`the PR body closes ${issue}, but this quest survives the merge. Remove the closing keyword until the quest is deleted; ` +
				`rephrase it or wrap a literal reference like \`close #N\` in inline backticks. If this is a post-write race in ` +
				`## Decisions, a maintainer can repair it with QUEST_USER_ASKED=1 quest pr edit`,
		});
	};
	for (const [path, { doc }] of after) {
		for (const { issue, line } of issueOwners(doc)) {
			if (head.closing.has(issue)) blocks(issue, path, line);
		}
	}
	const owed = survivingOnly ? new Set<string>() : owedIssues(dir, before, after, fork, head);
	const removed = new Map<QuestSource, string[]>();
	for (const [path, quest] of before) {
		const issues = issueOwners(quest.doc)
			.map(({ issue }) => issue)
			.filter((issue) => (head.closing.has(issue) && !findings.has(issue)) || owed.has(issue));
		if (!issues.length) continue;
		if (after.has(path)) {
			for (const issue of issues) blocks(issue, path, null);
		} else {
			removed.set(quest, issues);
		}
	}
	if (!removed.size) return [...findings.values()];

	const additions = questAdditions(dir, base, [candidate], "", (file) => after.has(file) && !before.has(file));
	const moved = new Map<string, string>();
	const references = new Map<string, string>();
	const identity = new Map<string, string>();
	for (const [path, quest] of after) {
		if (before.has(path)) continue;
		const from = additions.get(path);
		if (from != null) {
			moved.set(from, path);
			continue;
		}
		for (const issue of issueReferences(quest.source.text, head.repository)) {
			if (head.closing.has(issue) || owed.has(issue)) references.set(issue, path);
		}
		for (const key of questIdentity(quest)) identity.set(key, path);
	}
	for (const [quest, issues] of removed) {
		const replacement =
			moved.get(quest.doc.path) ??
			questIdentity(quest)
				.map((key) => identity.get(key))
				.find(Boolean);
		for (const issue of issues) {
			const path = replacement ?? references.get(issue);
			if (!owed.has(issue)) {
				if (path !== undefined) blocks(issue, path, null);
			} else if (path === undefined)
				findings.set(issue, {
					path: quest.doc.path,
					line: null,
					message: `the PR finishes this quest but leaves its issue open. Add \`Closes ${issue}\` to the PR body, or move the issue to the \`## Closes\` of a quest that remains`,
				});
		}
	}
	return [...findings.values()];
}

/**
 * The issues of the quest `head`'s branch claims that its body must close: those it owns when the merge deletes it and
 * no quest left owns them. A PR that changes only quests abandons the quest instead, so it owes nothing.
 */
function owedIssues(
	dir: string,
	before: Map<string, QuestSource>,
	after: Map<string, QuestSource>,
	fork: string,
	head: LandingHead,
): Set<string> {
	const path = branchQuest(head.branch);
	const claimed = head.branch.startsWith("quest/") && !after.has(path) ? before.get(path) : undefined;
	if (claimed === undefined) return new Set();
	const owed = new Set(issueOwners(claimed.doc).map(({ issue }) => issue));
	for (const issue of head.closing) owed.delete(issue);
	for (const { doc } of after.values()) for (const { issue } of issueOwners(doc)) owed.delete(issue);
	if (owed.size === 0) return owed;
	return changesOutsideQuests(dir, fork, [head.sha]) ? owed : new Set();
}

/** A title or goal can survive a rewrite that shares too few lines for Git's rename detection. */
function questIdentity({ doc, source }: QuestSource): string[] {
	const normalize = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");
	const title = normalize(doc.title?.text.replace(/^\[(?:XS|S|M|L|XL)\]\s*/, "") ?? "");
	const goal = doc.headings.findIndex(({ text }) => text === "Goal");
	const result = title ? [`title:${title}`] : [];
	if (goal !== -1) {
		const start = doc.headings[goal].line;
		const next = doc.headings[goal + 1];
		const text = normalize(
			source.text
				.split(/\r?\n/)
				.slice(start, next && next.line - 1)
				.join("\n"),
		);
		if (text) result.push(`goal:${text}`);
	}
	return result;
}

/** Whether this process may write the objects of the Git directory `dir`. */
function writable(dir: string): boolean {
	try {
		accessSync(join(dir, "objects"), constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * A finding, keyed by its file, its message or identity, and the source it points at: the whole entry holding its
 * line, continuation lines included, or else that line, split at line endings as the parser splits
 * them. The key survives edits elsewhere and changes of line ending.
 */
interface Keyed {
	finding: Finding;
	key: string;
}

/** `findings` in none of `baselines`, and the rest; one more of a finding than any baseline holds is introduced. */
function split<T extends { key: string }>(
	findings: T[],
	baselines: { key: string }[][],
): { introduced: T[]; existing: T[] } {
	const known = new Map<string, number>();
	for (const baseline of baselines) {
		const counts = new Map<string, number>();
		for (const { key } of baseline) counts.set(key, (counts.get(key) ?? 0) + 1);
		for (const [key, count] of counts) known.set(key, Math.max(known.get(key) ?? 0, count));
	}
	const introduced: T[] = [];
	const existing: T[] = [];
	for (const finding of findings) {
		const left = known.get(finding.key) ?? 0;
		known.set(finding.key, left - 1);
		(left > 0 ? existing : introduced).push(finding);
	}
	return { introduced, existing };
}

/** Opens each finding `quest check --base` prints without failing, so a job's log tells it from one that failed. */
export const PREEXISTING = "warning: already at the merge base with";

/** What `quest check` reports on a working tree, each finding as it prints. */
export interface Checked {
	introduced: string[];
	/** Findings the merge base already had, which are not the branch's. */
	existing: string[];
}

/**
 * Check the working tree at `root`: its quests and, with `repository`, the findings that reads from the
 * repository's own files. With `base`, a finding the merge base already had is existing, keyed as `landingCheck`
 * keys it, and `landed`'s findings, all introduced, are added.
 */
export function checkTree(
	root: string,
	note: Note,
	repository: (files: RepositoryFiles) => string[],
	options: { base?: string; branch?: string } = {},
): Checked {
	const { base, branch } = options;
	const tree = checkout(root, note);
	const quests = keyed(tree.sources, tree.docs, check(tree.docs, tree.exists)).map(line);
	const problems = repository({ checkout: installed(root), read: workingTree(root) }).map(problemLine);
	const text = ({ text }: Line) => text;
	if (base === undefined) return { introduced: [...quests, ...problems].map(text), existing: [] };
	const fork = forkPoint(root, base, "HEAD");
	const name = branch ?? currentBranch(root);
	const accurate = [
		...landed(root, base, { branch: name }),
		...introducedImportWaits(root, tree.sources, tree.docs, fork, name),
	].map(formatFinding);
	// The working tree's check already noted any submodule it skips.
	const before = quests.length ? readable(() => questCheck(root, fork, () => {}, undefined, "follow")) : [];
	const old = split(quests, [before]);
	const known = problems.length
		? repository({
				checkout: committedCheckout(root, fork),
				read: commitReader((args) => git(root, args), fork),
			}).map(problemLine)
		: [];
	const kept = split(problems, [known]);
	return {
		introduced: [...old.introduced.map(text), ...accurate, ...kept.introduced.map(text)],
		existing: [...old.existing, ...kept.existing].map(text),
	};
}

/** A repository's own files, on disk or at a commit. */
export interface RepositoryFiles {
	checkout: Checkout;
	read: ReadFile;
}

/** A finding as `quest check` prints it, and its key. */
interface Line {
	text: string;
	key: string;
}

const line = ({ finding, key }: Keyed): Line => ({ text: formatFinding(finding), key });

/** A repository problem, keyed without the position a TOML error opens with or the tasks a missing toolchain file names. */
const problemLine = (text: string): Line => ({
	text,
	key: text
		.replace(/^([^:\s]+):\d+:\d+: /, "$1: ")
		.replace(/^([^:\s]+: Nix is needed) by .*(, but .* at its root).*$/s, "$1$2")
		.replace(/^([^:\s]+: mise is needed) by .*?(, but )/s, "$1$2"),
});

/** `quest check`'s findings on `commit`, failing on a tree it cannot read, such as one with no quests. */
export function treeCheck(dir: string, commit: string, removed?: string, links: "skip" | "follow" = "skip"): Keyed[] {
	const quests = questCheck(dir, commit, null, removed, links);
	const manifest = manifestProblems(commitReader((args) => git(dir, args), commit)).map((problem): Keyed => {
		const [, path, line, message] = /^([^:]+)(?::(\d+):\d+)?: (.*)$/s.exec(problem)!;
		const finding = { path: path!, line: line === undefined ? null : Number(line), message: message! };
		return { finding, key: problemLine(problem).key };
	});
	return [...quests, ...manifest];
}

/** The quest tree's findings on `commit`, as `committedSources` reads it, without the document at `removed`. */
function questCheck(
	dir: string,
	commit: string,
	note: Note | null,
	removed: string | undefined,
	links: "skip" | "follow",
): Keyed[] {
	const tree = committedSources(dir, commit, note, links);
	const sources = tree.sources.filter(({ path }) => path !== removed);
	const exists = (path: string) => path !== removed && tree.exists(path);
	const docs = sources.map((source) => {
		return parseCommitted(source);
	});
	return keyed(sources, docs, check(docs, exists));
}

/** Key each of `findings` on `docs`, parsed from `sources` in the same order. */
function keyed(sources: Source[], docs: Doc[], findings: Finding[]): Keyed[] {
	const files = new Map(
		sources.map((source, index) => [
			source.path,
			{ lines: source.text.split(/\r\n?|\n/), entries: docs[index].entries },
		]),
	);
	return findings.map((finding) => {
		const file = files.get(finding.path);
		const line = finding.line;
		const what = `${finding.path}\0${finding.identity ?? finding.message}\0`;
		if (line === null || file === undefined) return { finding, key: what };
		const entry = file.entries.find(({ line: start, end }) => start <= line && line <= end);
		const text = file.lines.slice((entry?.line ?? line) - 1, entry?.end ?? line).join("\n");
		return { finding, key: `${what}${text}` };
	});
}

/** `findings` on a commit the head is screened against, where an unreadable tree screens nothing. */
function readable(findings: () => Keyed[]): Keyed[] {
	try {
		return findings();
	} catch (error) {
		if (error instanceof GitInterrupted) throw error;
		return [];
	}
}

/** The quest file `branch` names, if it existed at `commit`. */
function questAt(root: string, commit: string, branch: string, relative: string): string | null {
	if (branch.endsWith("/")) return null;
	const path = branchQuest(branch);
	return git(root, ["cat-file", "-e", `${commit}:${relative}${path}`], { allowFailure: true }).status === 0
		? path
		: null;
}

/** The commit where `head` branched from `base`, failing on unrelated histories. */
function forkPoint(root: string, base: string, head: string): string {
	const result = git(root, ["merge-base", base, head], { allowFailure: true });
	if (result.status !== 0)
		throw new Error(`no merge base between ${base} and ${head}: ${result.stderr.trim() || "unrelated histories"}`);
	return result.stdout.trim();
}

/** The branch checked out at `root`, failing on a detached HEAD with a hint to pass `flag`. */
export function currentBranch(root: string, flag = "--branch"): string {
	const head = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true });
	if (head.status !== 0) throw new Error(`HEAD is not on a branch; pass ${flag} with the PR's head branch`);
	return head.stdout.trim();
}
