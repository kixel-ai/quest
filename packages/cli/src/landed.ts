// Whether a PR from a quest's branch leaves that quest accurate: it deletes
// the finished quest or rewrites it to what remains, so either way the diff
// from the base touches the quest's file. Nor may it add quests: new work
// found along the way goes to GitHub issues, planned on `quest-plan/*` or
// `quest-import/*`, except a release blocker, which gets its own `quest-plan/*` PR. Reading the diff needs git, so it lives here rather than
// in the core.

import { spawnSync } from "node:child_process";
import {
	accessSync,
	constants,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	AUDIT,
	AUDITS,
	type Doc,
	type Finding,
	MANIFEST_FILE,
	branchQuest,
	check,
	entries,
	isQuest,
	issueOwners,
	issueReferences,
	parse,
} from "@kixel-ai/quest-core/core";
import { discoveryEnv } from "./git";
import { conflicted } from "./land";
import { type RootFile, manifestProblems } from "./test";
import { type CommittedSource, committedSources, hasQuests } from "./tree";

/**
 * Findings when `branch` (default: the current branch) is a quest's branch and
 * `head` (default: the working tree, untracked files included) neither deletes
 * nor modifies that quest relative to its merge base with `base`, or adds any
 * quest document beyond moving existing ones.
 * Not a quest branch is no finding, and no such quest at the merge base skips
 * only the first check. With `head`, `root` is the repository's top level, as
 * in a bare repository. `stubs: false`, as `--no-stubs` passes, accepts the stub
 * of an audit this binary does not ship, since the head may ship it.
 */
export function landed(
	root: string,
	base: string,
	options: { branch?: string; head?: string; stubs?: boolean } = {},
): Finding[] {
	const name = options.branch ?? currentBranch(root);
	if (!name.startsWith("quest/")) return [];
	const commit = forkPoint(root, base, options.head ?? "HEAD");
	// Without a head, the pathspec and `<rev>:./path` are relative to the root,
	// which may sit below the repository's top level; a bare repository has no
	// work tree to be relative to.
	const relative = options.head === undefined ? "./" : "";
	const heads = options.head === undefined ? [] : [options.head];
	const path = questAt(root, commit, name, relative);
	const findings = added(
		root,
		base,
		commit,
		heads,
		relative,
		options.stubs ?? true,
	).map(
		(file): Finding => ({
			path: file,
			line: null,
			message:
				`branch ${name} adds a quest since ${base}; do the work in this PR, file a GitHub issue for it, ` +
				"or add a release blocker in its own PR; add quests only on quest-plan/* or quest-import/* branches",
		}),
	);
	if (path === null) return findings;
	const diff = git(root, [
		"diff",
		"--quiet",
		"--no-ext-diff",
		commit,
		...heads,
		"--",
		`${relative}${path}`,
	]);
	if (diff.status === 1) return findings;
	if (diff.status !== 0)
		throw new Error(`git diff ${commit} -- ${path}: ${diff.stderr.trim()}`);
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

/**
 * The quest documents `heads` (none: the working tree) adds since `commit` that `base` lacks, less
 * what moves an existing quest rather than adding one: each add Git pairs with a deleted quest as a
 * rename, as `quest mv` to a new name does, or else with a deleted quest of the same name (a README
 * by its directory's name), whatever its content, as `quest mv` or a recurring quest's rm-and-recreate
 * in the next milestone does; an audit's stub, as `quest init` plants one, whose `## Audit` names the
 * audit its file is named for, one this binary ships unless `stubs` is false; and a README in a directory new since `commit` holding one of those.
 */
function added(
	root: string,
	base: string,
	commit: string,
	heads: string[],
	relative: string,
	stubs: boolean,
): string[] {
	const at = (ref: string, path: string) =>
		git(root, ["cat-file", "-e", `${ref}:${relative}${path}`]).status === 0;
	// The base already has a quest a head carries without merging it, such as a squash-landed plan it was stacked on.
	const additions = questAdditions(
		root,
		commit,
		heads,
		relative,
		(file) => !at(base, file),
	);
	const allowed = new Set<string>();
	const text = (file: string) => {
		if (!heads.length) return readFileSync(join(root, file), "utf8");
		const blob = git(root, [
			"cat-file",
			"blob",
			`${heads[0]}:${relative}${file}`,
		]);
		if (blob.status !== 0)
			throw new Error(
				`git cat-file ${heads[0]}:${file}: ${blob.stderr.trim()}`,
			);
		return blob.stdout;
	};
	// A stub is named for the audit its `## Audit` section names, as `quest init` plants it.
	const stub = (file: string) => {
		const audit = /^quest\/[^/]+\/audit-([^/]+)\.md$/.exec(file)?.[1];
		if (
			audit === undefined ||
			(stubs && !AUDITS.some((known) => known.name === audit))
		)
			return false;
		return entries(parse(file, text(file)), AUDIT).some(
			(entry) => entry.text === audit,
		);
	};
	for (const [file, from] of additions) {
		if (from !== null || stub(file)) allowed.add(file);
	}
	const anchors = [...allowed];
	for (const file of additions.keys()) {
		if (allowed.has(file) || !file.endsWith("/README.md")) continue;
		const dir = file.slice(0, -"README.md".length);
		if (
			!at(commit, dir.slice(0, -1)) &&
			anchors.some((anchor) => anchor !== file && anchor.startsWith(dir))
		)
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
		return lines(root, [
			"diff",
			...args,
			"--no-ext-diff",
			"-z",
			...scope,
			commit,
			...heads,
			"--",
			`${relative}quest/`,
		]);
	};
	const list = (filter: string) =>
		diff(["--no-renames", `--diff-filter=${filter}`, "--name-only"]).filter(
			(file) => file.startsWith("quest/") && isQuest(file),
		);
	const adds = list("A");
	if (!heads.length)
		adds.push(
			...lines(root, [
				"ls-files",
				"--others",
				"--exclude-standard",
				"-z",
				"--",
				`${relative}quest/`,
			]).filter((file) => file.startsWith("quest/") && isQuest(file)),
		);
	const quests = new Map<string, string | null>(
		adds.filter(include).map((file) => [file, null]),
	);
	if (!quests.size) return quests;
	const name = (file: string) => {
		const parts = file.split("/");
		return parts.at(-1) === "README.md"
			? parts.slice(-2).join("/")
			: parts.at(-1)!;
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
	const result = git(root, args);
	if (result.status !== 0)
		throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
	return result.stdout.split("\0").filter(Boolean);
}

/** The PR head `quest merge` is about to land, and where to fetch it and its base. */
export interface LandingHead {
	/** The base repository's Git URL, which serves the head's commits even from a fork. */
	remote: string;
	/** The base branch's name, and the commit it points at. */
	base: string;
	baseSha: string;
	branch: string;
	sha: string;
	token: string;
	/** The GitHub repository for unqualified issue references and the issues the PR body closes. */
	repository: string;
	closing: ReadonlySet<string>;
}

/** Checks a head before `quest merge` queues it; resolves to its findings, empty when it may land. */
export type LandingCheck = (head: LandingHead) => Promise<Finding[]>;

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
export function landingCheck(root: string): LandingCheck {
	return async (head) => {
		const local = git(root, [
			"rev-parse",
			"--path-format=absolute",
			"--git-common-dir",
			"--is-shallow-repository",
		]);
		const [common, shallow] = local.stdout.trim().split("\n");
		const borrowed =
			local.status === 0 && shallow === "false" && writable(common);
		const dir = borrowed ? common : mkdtempSync(join(tmpdir(), "quest-merge-"));
		const { baseSha: base, sha: tip } = head;
		const run = (args: string[], env: Record<string, string> = {}) => {
			const result = spawnSync(
				"git",
				["-c", "core.hooksPath=/dev/null", "-C", dir, ...args],
				{
					encoding: "utf8",
					env: { ...discoveryEnv(), GIT_TERMINAL_PROMPT: "0", ...env },
					maxBuffer: 1 << 30,
				},
			);
			if (result.error) throw result.error;
			if (result.status !== 0)
				throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
			return result.stdout.trim();
		};
		// Findings and errors name the scratch directory and the base's SHA, which the refusal need not show.
		const tidy = (text: string) =>
			text.replaceAll(`${dir}/`, "").replaceAll(base, `origin/${head.base}`);
		const tidied = (finding: Finding): Finding => ({
			...finding,
			message: tidy(finding.message),
		});
		try {
			if (!borrowed) run(["init", "--quiet", "--bare"]);
			// The token rides in the environment, after any configuration the user's environment already passes.
			const count = Number(process.env.GIT_CONFIG_COUNT ?? 0) || 0;
			const basic = Buffer.from(`x-access-token:${head.token}`).toString(
				"base64",
			);
			run(
				[
					"fetch",
					"--quiet",
					"--no-tags",
					"--no-write-fetch-head",
					head.remote,
					base,
					tip,
				],
				{
					GIT_CONFIG_COUNT: String(count + 2),
					// An empty value drops any header the checkout already sends, such as actions/checkout's, which GitHub would reject as a duplicate.
					[`GIT_CONFIG_KEY_${count}`]: "http.https://github.com/.extraheader",
					[`GIT_CONFIG_VALUE_${count}`]: "",
					[`GIT_CONFIG_KEY_${count + 1}`]:
						"http.https://github.com/.extraheader",
					[`GIT_CONFIG_VALUE_${count + 1}`]: `Authorization: basic ${basic}`,
				},
			);
			const [based, headed] = [hasQuests(dir, base), hasQuests(dir, tip)];
			if (!based && !headed) return [];
			let fork: string;
			let accurate: Finding[];
			try {
				fork = forkPoint(dir, base, tip);
				accurate = landed(dir, base, {
					branch: head.branch,
					head: tip,
					stubs: false,
				});
				if (head.closing.size > 0) {
					const candidate = landingTree(dir, base, tip, fork);
					accurate.push(...closingFindings(dir, base, candidate, head));
				}
			} catch (error) {
				throw new Error(
					tidy(error instanceof Error ? error.message : String(error)),
					{ cause: error },
				);
			}
			const forked =
				fork === base ? based : fork === tip ? headed : hasQuests(dir, fork);
			// A head that branched before the base adopted quests and adds none leaves them to the merge.
			if (!headed && !forked) return accurate.map(tidied);
			let tree: Keyed[];
			try {
				tree = treeCheck(dir, tip);
			} catch (error) {
				// An unreadable head hides what else it adds, so it is the head's to fix.
				return [
					{
						path: "quest",
						line: null,
						message: String((error as Error).message),
					},
					...accurate,
				].map(tidied);
			}
			// A finding the head branched with is not this PR's, such as a dangling link or an old format the
			// base fixed since, whose fix the merge takes; nor is one the base tip has, as when the head
			// carries a base commit it did not merge, such as a squash-landed branch it was stacked on. One
			// more of the same in the head is.
			const known = new Map<string, number>();
			for (const ref of tree.length ? new Set([fork, base]) : []) {
				const counts = new Map<string, number>();
				for (const { key } of readable(dir, ref))
					counts.set(key, (counts.get(key) ?? 0) + 1);
				for (const [key, count] of counts)
					known.set(key, Math.max(known.get(key) ?? 0, count));
			}
			const findings = tree
				.filter(({ key }) => {
					const left = known.get(key) ?? 0;
					known.set(key, left - 1);
					return left <= 0;
				})
				.map(({ finding }) => finding);
			return [...findings, ...accurate].map(tidied);
		} finally {
			if (!borrowed) rmSync(dir, { recursive: true, force: true });
		}
	};
}

/** The quest files the PR would leave on the fetched base. */
function landingTree(
	dir: string,
	base: string,
	tip: string,
	fork: string,
): string {
	const unchanged = (ref: string) => {
		if (ref === fork) return true;
		const diff = git(dir, [
			"diff",
			"--quiet",
			"--no-ext-diff",
			"--no-renames",
			fork,
			ref,
			"--",
			"quest/",
		]);
		if (diff.status === 0 || diff.status === 1) return diff.status === 0;
		throw new Error(`git diff ${fork} ${ref}: ${diff.stderr.trim()}`);
	};
	if (unchanged(tip)) return base;
	if (unchanged(base)) return tip;
	// The queue can resolve conflicts. Inspect the candidate tree Git writes before resolution.
	return conflicted(dir, base, tip);
}

type QuestSource = { doc: Doc; source: CommittedSource };

function closingFindings(
	dir: string,
	base: string,
	candidate: string,
	head: LandingHead,
): Finding[] {
	const load = (ref: string) =>
		new Map<string, QuestSource>(
			hasQuests(dir, ref)
				? committedSources(dir, ref, null).sources.map((source) => [
						source.path,
						{ doc: parse(source.path, source.text), source },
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
			message: `the PR body closes ${issue}, but this quest survives the merge. Remove the closing keyword until the quest is deleted`,
		});
	};
	for (const [path, { doc }] of after) {
		for (const { issue, line } of issueOwners(doc)) {
			if (head.closing.has(issue)) blocks(issue, path, line);
		}
	}

	const removed = new Map<QuestSource, string[]>();
	for (const [path, quest] of before) {
		const issues = issueOwners(quest.doc)
			.map(({ issue }) => issue)
			.filter((issue) => head.closing.has(issue) && !findings.has(issue));
		if (!issues.length) continue;
		if (after.has(path)) {
			for (const issue of issues) blocks(issue, path, null);
		} else {
			removed.set(quest, issues);
		}
	}
	if (!removed.size) return [...findings.values()];

	const additions = questAdditions(
		dir,
		base,
		[candidate],
		"",
		(file) => after.has(file) && !before.has(file),
	);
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
			if (head.closing.has(issue)) references.set(issue, path);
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
			if (path !== undefined) blocks(issue, path, null);
		}
	}
	return [...findings.values()];
}

/** A title or goal can survive a rewrite that shares too few lines for Git's rename detection. */
function questIdentity({ doc, source }: QuestSource): string[] {
	const normalize = (text: string) =>
		text.trim().toLowerCase().replace(/\s+/g, " ");
	const title = normalize(
		doc.title?.text.replace(/^\[(?:XS|S|M|L|XL)\]\s*/, "") ?? "",
	);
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
 * A finding, keyed by its file, its message, and the source it points at: the whole entry holding its
 * line, continuation lines included, or else that line, split at line endings as the parser splits
 * them. The key survives edits elsewhere and changes of line ending.
 */
interface Keyed {
	finding: Finding;
	key: string;
}

/** `quest check`'s findings on `commit`, failing on a tree it cannot read, such as one with no quests. */
function treeCheck(dir: string, commit: string): Keyed[] {
	const { sources, exists } = committedSources(dir, commit, null);
	const docs = sources.map((source) => parse(source.path, source.text));
	const files = new Map(
		sources.map((source, index) => [
			source.path,
			{ lines: source.text.split(/\r\n?|\n/), entries: docs[index].entries },
		]),
	);
	// The repository's quest.toml and flake.nix, as `quest check` reads them from the working tree.
	const blob = (path: string): RootFile => {
		const entry = git(dir, ["ls-tree", commit, "--", path]);
		if (entry.status !== 0)
			throw new Error(
				`git ls-tree ${commit} -- ${path}: ${entry.stderr.trim()}`,
			);
		if (entry.stdout === "") return null;
		// A link, as `quest check` reads it, is the link and not its target.
		if (entry.stdout.startsWith("120000 ")) return { kind: "link" };
		const read = git(dir, ["cat-file", "blob", `${commit}:${path}`]);
		if (read.status !== 0)
			throw new Error(`git cat-file ${commit}:${path}: ${read.stderr.trim()}`);
		return { kind: "file", text: read.stdout };
	};
	const manifest = manifestProblems(blob).map((problem): Keyed => {
		const [, line, message] = /^[^:]+(?::(\d+):\d+)?: (.*)$/s.exec(problem)!;
		const finding = {
			path: MANIFEST_FILE,
			line: line === undefined ? null : Number(line),
			message: message!,
		};
		return { finding, key: `${MANIFEST_FILE}\0${message}\0` };
	});
	// As `--no-stubs` does: a head may ship an audit this binary does not, with its stub.
	const quests = check(docs, exists, { auditNames: false }).map((finding) => {
		const file = files.get(finding.path);
		const line = finding.line;
		if (line === null || file === undefined)
			return { finding, key: `${finding.path}\0${finding.message}\0` };
		const entry = file.entries.find(
			({ line: start, end }) => start <= line && line <= end,
		);
		const text = file.lines
			.slice((entry?.line ?? line) - 1, entry?.end ?? line)
			.join("\n");
		return { finding, key: `${finding.path}\0${finding.message}\0${text}` };
	});
	return [...quests, ...manifest];
}

/** `treeCheck` on a commit the head is screened against, where an unreadable tree screens nothing. */
function readable(dir: string, commit: string): Keyed[] {
	try {
		return treeCheck(dir, commit);
	} catch {
		return [];
	}
}

/** The quest file `branch` names, if it existed at `commit`. */
function questAt(
	root: string,
	commit: string,
	branch: string,
	relative: string,
): string | null {
	if (branch.endsWith("/")) return null;
	const path = branchQuest(branch);
	return git(root, ["cat-file", "-e", `${commit}:${relative}${path}`])
		.status === 0
		? path
		: null;
}

/** The commit where `head` branched from `base`, failing on unrelated histories. */
function forkPoint(root: string, base: string, head: string): string {
	const result = git(root, ["merge-base", base, head]);
	if (result.status !== 0)
		throw new Error(
			`no merge base between ${base} and ${head}: ${result.stderr.trim() || "unrelated histories"}`,
		);
	return result.stdout.trim();
}

/** The branch checked out at `root`, failing on a detached HEAD with a hint to pass `flag`. */
export function currentBranch(root: string, flag = "--branch"): string {
	const head = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	if (head.status !== 0)
		throw new Error(
			`HEAD is not on a branch; pass ${flag} with the PR's head branch`,
		);
	return head.stdout.trim();
}

function git(
	root: string,
	args: string[],
): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync("git", ["-C", root, ...args], {
		encoding: "utf8",
		env: discoveryEnv(),
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.error) throw new Error(`running git: ${result.error.message}`);
	return result;
}
