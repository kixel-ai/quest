// The merge queue watcher's record of flaky tests: each flaky verdict the fixer gives, by the test it
// names, and the commit that disables a test seen flaking twice on the merge branch, which the watcher opens as a PR.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { comparePaths, isMilestone, MANIFEST_FILE, parseQuestManifest } from "@kixel-ai/quest-core/core";
import { BOT, git, tryGit } from "./land";
import { FLAKY_INPUT, type FixResult, type KnownFlaky, signature } from "./land-fix";
import { validateFix } from "./land-fixer";
import { importFixer } from "./land-fixer-repository";
import { save } from "./land-daemon";

/** One round's flaky verdict on a test. */
export interface FlakyVerdict {
	/** The fixer job that gave it: collecting the same job again replaces its verdict rather than adding one. */
	job: string;
	number: number;
	/** When the queue dropped the PR. */
	at: string;
	/** The failing `merge_group` jobs, by URL. */
	jobs: string[];
}

/** The commit that disables a test, validated, and how far its PR has come. */
export interface Disable {
	head: string;
	/** The base the fixer committed it on. */
	base: { ref: string; sha: string };
	/** The follow-up quest it adds, `quest/<milestone>/flaky/<name>.md`. */
	quest: string;
	/** Who wrote it, for the PR's attribution and its Review record. */
	attribution: string;
	/** Its PR, once opened. */
	number?: number;
	id?: string;
	/** How it ended: queued (`enqueued` or `armed`), or why it could not be. */
	done?: string;
}

/** A test the fixer judged flaky, by the `failure` it named. */
export interface FlakyTest {
	failure: string;
	/** Its follow-up quest, `quest/<milestone>/flaky/<name>.md`, chosen at its first verdict for the skip to name. */
	quest?: string;
	verdicts: FlakyVerdict[];
	disable?: Disable;
}

/** The flaky verdicts that disable a test: one alone only re-enqueues, since it might hide a real bug. */
export const FLAKY_VERDICTS = 2;
/** The most recent verdicts of a test that a round's input or a disable's PR lists. */
export const RECENT = 10;
/**
 * The bytes of known flaky tests a round is told about, most recently seen first, well within the
 * 100 KB `quest land fix` reads.
 */
const KNOWN_BYTES = 50_000;
/** The follow-up quest a disable adds, one per test, in a `flaky` epic of the base's first milestone. */
const QUEST = /^quest\/[^/]+\/flaky\/([a-z0-9][a-z0-9._-]*)\.md$/;
/** The longest follow-up quest name, cut at a word. */
const NAME_LIMIT = 60;

/**
 * The follow-up quest's name for `failure`: its last segment after a `:` or `>`, the test itself, in
 * lowercase kebab-case.
 */
export function flakyName(failure: string): string {
	const segment =
		signature(failure)
			.split(/[:>]/)
			.map((part) => part.trim())
			.filter(Boolean)
			.pop() ?? "";
	let name = segment
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (name.length > NAME_LIMIT) {
		name = name.slice(0, NAME_LIMIT + 1);
		const cut = name.lastIndexOf("-");
		name = (cut > 0 ? name.slice(0, cut) : name.slice(0, NAME_LIMIT)).replace(/-+$/, "");
	}
	return name || "test";
}

/** The first of the milestones the tree at `commit` keeps, in path order, as `quest/m0`, or null with none. */
export function firstMilestone(root: string, commit: string): string | null {
	const files = git(root, ["ls-tree", "-r", "--name-only", "-z", commit, "--", "quest"]).split("\0");
	const milestones = files.filter(isMilestone).sort(comparePaths);
	return milestones.length > 0 ? posix.dirname(milestones[0]) : null;
}

/**
 * A follow-up quest path for `failure` in the first milestone of the base at `base`, which neither another test
 * nor the base holds, or null when the base keeps no milestone.
 */
function questFor(root: string, base: string, tests: FlakyTest[], failure: string): string | null {
	const milestone = firstMilestone(root, base);
	if (milestone === null) return null;
	const taken = new Set(tests.map((test) => test.quest ?? test.disable?.quest));
	const name = flakyName(failure);
	for (let index = 1; ; index++) {
		const path = `${milestone}/flaky/${index === 1 ? name : `${name}-${index}`}.md`;
		if (!taken.has(path) && tryGit(root, ["cat-file", "-e", `${base}:${path}`]).status !== 0) return path;
	}
}

/**
 * The branch PRs merge into, as `[repo] merge` in `quest.toml` at `commit` names it (`main` without one), or null
 * when that manifest is malformed. Only a queue on it disables a flaky test: on another, such as `stable`, a skip
 * would land a change `main` never had, so a repeated flake there goes to a person to fix or revert on `main`.
 */
export function mergeBranch(root: string, commit: string): string | null {
	const shown = tryGit(root, ["show", `${commit}:${MANIFEST_FILE}`]);
	const parsed = parseQuestManifest(shown.status === 0 ? shown.stdout : "");
	return parsed.ok ? parsed.manifest.repo.merge : null;
}

/** GitHub's own job URLs, the only links a quest takes from the fixer's round. */
const GITHUB_URL = /^https:\/\/github\.com\/[^\s()<>[\]]+$/;

/** The follow-up quest a disable adds: a fixed template, sized `[S]` for a coordinator to correct. */
export function flakyQuest(failure: string, jobs: string[]): string {
	const name = failure.replace(/`/g, "").replace(/\s+/g, " ").trim();
	const links = [...new Set(jobs)]
		.filter((url) => GITHUB_URL.test(url))
		.map((url, index) => `- [Job ${index + 1}](${url})`);
	return `# [S] Fix the flaky test ${flakyName(failure)}

## Goal

Fix \`${name}\` so it passes reliably, or delete it, and remove its skip.
quest land watch disabled it after the land fixer judged it flaky in
more than one \`merge_group\` build.${links.length ? `\n\nFailing jobs:\n\n${links.join("\n")}` : ""}
`;
}

/** The flaky epic's README, written when the base keeps none. */
export const FLAKY_EPIC = `# Fix disabled flaky tests

## Goal

Each disabled flaky test is fixed or deleted, with its skip removed when
fixed. Each quest here records the failures that led to its skip.
`;

const flakyPath = (state: string) => join(state, "flaky.json");

/** The repository's flaky tests, in the order first seen. */
export function readFlaky(state: string): FlakyTest[] {
	const path = flakyPath(state);
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as FlakyTest[]) : [];
}

export function saveFlaky(state: string, tests: FlakyTest[]): void {
	save(flakyPath(state), tests);
}

/**
 * Move each of `pending`'s quests, not yet disabled, whose milestone the base at `base` no longer keeps, as after `quest rm` retires
 * it, so the fixer names a path the base can hold. Returns whether any moved.
 */
function refresh(root: string, base: string, tests: FlakyTest[], pending = tests): boolean {
	let moved = false;
	for (const test of pending) {
		if (test.quest === undefined || test.disable !== undefined) continue;
		const readme = `${posix.dirname(posix.dirname(test.quest))}/README.md`;
		if (tryGit(root, ["cat-file", "-e", `${base}:${readme}`]).status === 0) continue;
		test.quest = questFor(root, base, tests, test.failure) ?? undefined;
		moved = true;
	}
	return moved;
}

/**
 * Tell a round's fixer, in its `checkout`'s `.git`, which tests flaked before and are not yet disabled,
 * by the signature it should reuse, so a second flake of one is recognized and disabled. Each quest path
 * is one the base at `base`, in the daemon's `root`, can hold.
 */
export function writeKnownFlaky(state: string, checkout: string, root: string, base: string): void {
	const latest = (test: FlakyTest) => test.verdicts.reduce((at, verdict) => (verdict.at > at ? verdict.at : at), "");
	const known: KnownFlaky[] = [];
	let bytes = 2;
	const tests = readFlaky(state);
	if (refresh(root, base, tests)) saveFlaky(state, tests);
	for (const test of tests
		.filter((test) => test.disable === undefined && test.verdicts.length > 0)
		.sort((a, b) => latest(b).localeCompare(latest(a)))) {
		if (test.quest === undefined) continue;
		const item = {
			failure: test.failure,
			quest: test.quest,
			jobs: test.verdicts.slice(-RECENT).flatMap((verdict) => verdict.jobs),
		};
		bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
		if (bytes > KNOWN_BYTES) break;
		known.push(item);
	}
	if (known.length) writeFileSync(join(checkout, ".git", FLAKY_INPUT), JSON.stringify(known), { mode: 0o600 });
}

/** A collected round that requeued a failed build unchanged, judging it flaky (`cause` is `flaky`). */
export interface FlakyRound {
	/** The fixer job's file name. */
	job: string;
	number: number;
	dropped: string;
	jobs: string[];
	base: { ref: string; sha: string };
	checkout: string;
	packs?: string[];
	failure: string;
	result: Extract<FixResult, { action: "requeue" }>;
	attribution: string;
}

/**
 * Record a flaky verdict on `round.failure`, and, once the test has `FLAKY_VERDICTS` of them, take the
 * round's disabling commit for its own PR: imported into the daemon's `root` and validated as a fix of
 * the base is, adding one follow-up quest. Off the merge branch it takes no disable (its fixer, told of no
 * known flaky test, may commit none), and a repeated flake hands the PR back with `handback`. Returns what it did, if anything worth saying.
 */
export function recordFlaky(root: string, state: string, round: FlakyRound): { output: string[]; handback?: string } {
	const tests = readFlaky(state);
	const quest = round.result.quest;
	let test =
		quest === undefined
			? tests.find((item) => signature(item.failure) === signature(round.failure))
			: tests.find((item) => item.quest === quest);
	if (!test && quest !== undefined) return { output: [`flaky ignored ${round.number}: no record of ${quest}`] };
	if (!test) {
		test = { failure: round.failure, verdicts: [] };
		tests.push(test);
	}
	const output: string[] = [];
	refresh(root, round.base.sha, tests, [test]);
	// With no milestone to hold its follow-up quest, the test is never listed as known, so nothing disables it.
	test.quest ??= questFor(root, round.base.sha, tests, round.failure) ?? undefined;
	if (test.quest === undefined)
		output.push(`flaky unfiled ${round.number}: the base keeps no milestone under quest/`);
	test.verdicts = [
		...test.verdicts.filter((verdict) => verdict.job !== round.job),
		{ job: round.job, number: round.number, at: round.dropped, jobs: round.jobs },
	];
	const merge = mergeBranch(root, round.base.sha);
	if (merge !== round.base.ref) {
		saveFlaky(state, tests);
		const branch = merge === null ? `the merge branch (${MANIFEST_FILE} at ${round.base.sha} is malformed)` : merge;
		if (test.verdicts.length < FLAKY_VERDICTS) return { output };
		return {
			output,
			handback: `the land fixer judged ${test.failure} flaky ${test.verdicts.length} times, and ${round.base.ref} takes no automatic disable, unlike ${branch}: fix the test or revert its cause on ${branch}, then port the change to ${round.base.ref}`,
		};
	}
	const head = round.result.disable;
	if (head !== undefined && test.disable === undefined && test.quest !== undefined) {
		if (test.verdicts.length < FLAKY_VERDICTS) output.push(`disable ignored ${round.number}: first flaky verdict`);
		// Its skip names the old path; a later flake disables it under the new one.
		else if (test.quest !== quest) output.push(`disable refused ${round.number}: its quest moved to ${test.quest}`);
		else
			try {
				const quest = test.quest;
				const added = disabling(
					root,
					state,
					round,
					head,
					quest,
					flakyQuest(
						test.failure,
						test.verdicts.flatMap((verdict) => verdict.jobs),
					),
				);
				test.disable = { head: added, base: round.base, quest, attribution: round.attribution };
				output.push(`disable ${round.number} ${added}`);
			} catch (error) {
				// A later flake of the same test tries again.
				output.push(`disable refused ${round.number}: ${String(error)}`);
			}
	}
	saveFlaky(state, tests);
	return { output };
}

/**
 * Import the fixer's `disable` branch at `head` and check it: new commits on the base it was given,
 * leaving every protected path and the quest tree as the base has them. Then commit the follow-up
 * `quest` on top, with the flaky epic's README when the base keeps none. Returns that commit.
 */
function disabling(root: string, state: string, round: FlakyRound, head: string, quest: string, body: string): string {
	importFixer(root, state, round.checkout, "disable", head, round.packs);
	validateFix(root, { head: round.base.sha }, head, round.base.sha);
	const quests = git(root, ["diff", "--name-only", "--no-renames", round.base.sha, head, "--", "quest"]);
	if (quests) throw new Error("a disable must leave quest/ as the base has it; quest land watch adds its quest");
	const milestone = posix.dirname(posix.dirname(quest));
	if (tryGit(root, ["cat-file", "-e", `${head}:${milestone}/README.md`]).status !== 0)
		throw new Error(`the base keeps no ${milestone}/ for the follow-up quest`);
	if (tryGit(root, ["cat-file", "-e", `${head}:${quest}`]).status === 0) throw new Error(`${quest} already exists`);
	const index = resolve(root, git(root, ["rev-parse", "--git-path", `quest-land-flaky-${process.pid}.index`]));
	const env = { GIT_INDEX_FILE: index };
	try {
		git(root, ["read-tree", head], { env });
		const add = (path: string, text: string) => {
			const blob = git(root, ["hash-object", "-w", "--stdin"], { input: text });
			git(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { env });
		};
		add(quest, body);
		const epic = `${posix.dirname(quest)}/README.md`;
		if (tryGit(root, ["cat-file", "-e", `${head}:${epic}`]).status !== 0) add(epic, FLAKY_EPIC);
		const tree = git(root, ["write-tree"], { env });
		return git(root, ["commit-tree", tree, "-p", head], {
			input: `quest: add ${quest} for the disabled flaky test\n\nquest land watch writes the follow-up quest for the test the land fixer skipped.\n`,
			env: BOT,
		});
	} finally {
		rmSync(index, { force: true });
	}
}

/**
 * Where `disable`'s cycle stands on the base at `base`, in `root`: `landed` while the base keeps its follow-up quest,
 * `fixed` once that quest was added after the base the disable was committed on and is gone again, or `unlanded`.
 */
export function disableStage(root: string, base: string, disable: Disable): "unlanded" | "landed" | "fixed" {
	if (tryGit(root, ["cat-file", "-e", `${base}:${disable.quest}`]).status === 0) return "landed";
	const range = `${disable.base.sha}..${base}`;
	const added = git(root, ["log", "--format=%H", "--diff-filter=A", "--no-renames", range, "--", disable.quest]);
	return added ? "fixed" : "unlanded";
}

/** The follow-up quest's name, as a disable's branch and title name it. */
export const questName = (quest: string) => QUEST.exec(quest)?.[1] ?? quest;
