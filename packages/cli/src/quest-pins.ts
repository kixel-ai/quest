// Where a repository pins quest: the flake input its flake.lock locks, and the release a workflow installs by an explicit
// `QUEST_TAG` and `QUEST_SHA256` pair, as a Windows job without Nix does. The bump keeps both on one release, and
// `quest check` fails when they disagree.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { object, type ObjectValue, string } from "@kixel-ai/quest-core/github/client";
import type { Repository } from "@kixel-ai/quest-core/core";

/** The repository quest's releases come from, whose tags a workflow pin names. */
export const QUEST_SOURCE: Repository = { owner: "kixel-ai", repo: "quest" };

/** The directory whose workflow files a pin may sit in. */
export const WORKFLOWS = ".github/workflows";

const name = (repository: Repository) => `${repository.owner}/${repository.repo}`;

/** Every root input of `lock` that locks `source` on GitHub, and its locked and URL-pinned revisions. */
export function questInputs(
	lock: ObjectValue,
	source: Repository,
): { input: string; locked: string; pinned?: string }[] {
	const nodes = object(lock.nodes);
	const inputs = object(object(nodes[string(lock.root)]).inputs ?? {});
	return Object.entries(inputs).flatMap(([input, node]) => {
		// A follows path names another node's input, not a lock of its own.
		if (typeof node !== "string") return [];
		const entry = object(nodes[node]);
		const locked = object(entry.locked ?? {});
		const original = object(entry.original ?? {});
		const same = (value: unknown, expected: string) =>
			typeof value === "string" && value.toLowerCase() === expected.toLowerCase();
		if (locked.type !== "github" || !same(locked.owner, source.owner) || !same(locked.repo, source.repo)) return [];
		return [
			{
				input,
				locked: string(locked.rev),
				// A tag or branch in the URL is recorded as `ref`, which a later `nix flake update` would resolve again.
				...(typeof original.rev === "string"
					? { pinned: original.rev }
					: typeof original.ref === "string"
						? { pinned: original.ref }
						: {}),
			},
		];
	});
}

/** The root input of `lock` that locks `source` on GitHub, and its locked and URL-pinned revisions. */
export function questInput(lock: ObjectValue, source: Repository): { input: string; locked: string; pinned?: string } {
	const matches = questInputs(lock, source);
	if (matches.length !== 1)
		throw new Error(
			`flake.lock has ${matches.length} root inputs locking github:${name(source)}, where a bump needs exactly one`,
		);
	return matches[0];
}

/** One `QUEST_TAG` and `QUEST_SHA256` pair in a workflow file. */
export interface Pin {
	/** The workflow's path from the repository root. */
	file: string;
	/** The 1-based line of the pair's first key. */
	line: number;
	tag: string;
	sha256: string;
}

/** The pins of one workflow file, and each key line that is not part of a pin as the bump can rewrite it. */
export interface PinScan {
	pins: Pin[];
	problems: string[];
}

/** A key anywhere on a line, quoted or in a flow mapping, so a pin the bump cannot rewrite is never missed. */
const KEY = /(?:^|[\s{,"'])(QUEST_TAG|QUEST_SHA256)["']?\s*:/;
/** A key line whose value the bump can rewrite in place: plain or quoted, with an optional trailing comment. */
const ENTRY = /^(\s*)(QUEST_TAG|QUEST_SHA256)(\s*:\s*)(["']?)([^"'\s#]+)\4(\s+#[^\r]*?)?[ \t]*(\r?)$/;
const TAG = /^[\w.+-]+$/;
const SHA256 = /^[0-9a-f]{64}$/;

/**
 * The pins in the workflow `text`: a `QUEST_TAG` key and a `QUEST_SHA256` key on adjacent lines at one indentation,
 * in either order, each with a literal value. Any other `QUEST_TAG` or `QUEST_SHA256` key, such as one alone or set
 * from an expression, is a problem, since the bump could only guess how to rewrite it.
 */
export function scanPins(text: string, file: string): PinScan {
	const lines = text.split("\n");
	const pins: Pin[] = [];
	const problems: string[] = [];
	for (let index = 0; index < lines.length; index++) {
		const key = KEY.exec(lines[index])?.[1];
		if (key === undefined) continue;
		const at = `${file}:${index + 1}`;
		const entry = ENTRY.exec(lines[index]);
		const next = index + 1 < lines.length ? ENTRY.exec(lines[index + 1]) : null;
		if (entry === null) {
			problems.push(`${at}: ${key} is not a literal value the quest bump can rewrite`);
			continue;
		}
		if (next === null || next[2] === key || next[1] !== entry[1]) {
			problems.push(
				`${at}: ${key} has no ${key === "QUEST_TAG" ? "QUEST_SHA256" : "QUEST_TAG"} on the next line at its indentation, which a quest pin pairs it with`,
			);
			continue;
		}
		const [tag, sha256] = key === "QUEST_TAG" ? [entry[5], next[5]] : [next[5], entry[5]];
		if (!TAG.test(tag)) problems.push(`${at}: QUEST_TAG ${tag} is not a release tag`);
		else if (!SHA256.test(sha256)) problems.push(`${at}: QUEST_SHA256 ${sha256} is not a lowercase SHA-256 digest`);
		else pins.push({ file, line: index + 1, tag, sha256 });
		index++;
	}
	return { pins, problems };
}

/** `text` with the pair at `pin` set to `tag` and `sha256`, keeping its quotes and comments. */
export function rewritePin(text: string, pin: Pin, tag: string, sha256: string): string {
	const lines = text.split("\n");
	for (const index of [pin.line - 1, pin.line]) {
		const entry = ENTRY.exec(lines[index]);
		if (entry === null) throw new Error(`${pin.file}:${index + 1} is no longer a quest pin`);
		const value = entry[2] === "QUEST_TAG" ? tag : sha256;
		lines[index] = `${entry[1]}${entry[2]}${entry[3]}${entry[4]}${value}${entry[4]}${entry[6] ?? ""}${entry[7]}`;
	}
	return lines.join("\n");
}

/** The workflow files under `root`, from the repository root. */
export function workflowFiles(root: string): string[] {
	const directory = join(root, WORKFLOWS);
	if (!existsSync(directory)) return [];
	return readdirSync(directory)
		.filter((file) => /\.ya?ml$/.test(file))
		.sort()
		.map((file) => `${WORKFLOWS}/${file}`);
}

/** Every pin in the workflows under `root`, and every key line the bump could not rewrite. */
export function workflowPins(root: string): PinScan {
	const scans = workflowFiles(root).map((file) => scanPins(readFileSync(join(root, file), "utf8"), file));
	return { pins: scans.flatMap((scan) => scan.pins), problems: scans.flatMap((scan) => scan.problems) };
}

/** The digest of each asset a release's `SHA256SUMS`, as `sha256sum` writes it, lists. */
export function parseSums(text: string): Map<string, string> {
	const sums = new Map<string, string>();
	for (const line of text.split("\n")) {
		const entry = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trimEnd());
		if (entry) sums.set(entry[2], entry[1]);
	}
	return sums;
}

/**
 * Why the workflow pins under `root` disagree with flake.lock, one problem each: a pin whose tag `resolve` cannot find
 * or names a commit other than the one flake.lock locks {@link QUEST_SOURCE} at, or any pin in a repository whose
 * flake.lock locks no such input. `resolve` gives the commit a tag names, or undefined for a tag that does not exist.
 */
export function pinProblems(root: string, resolve: (tag: string) => string | undefined): string[] {
	const { pins, problems } = workflowPins(root);
	if (pins.length === 0) return problems;
	const lockPath = join(root, "flake.lock");
	const inputs = existsSync(lockPath)
		? questInputs(object(JSON.parse(readFileSync(lockPath, "utf8"))), QUEST_SOURCE)
		: [];
	if (inputs.length !== 1)
		return [
			...problems,
			...pins.map(
				(pin) =>
					`${pin.file}:${pin.line}: QUEST_TAG ${pin.tag} pins quest, but flake.lock has ${inputs.length} root inputs locking github:${name(QUEST_SOURCE)} to compare it with, where it needs exactly one`,
			),
		];
	const { locked } = inputs[0];
	const resolved = new Map<string, string | Error | undefined>();
	for (const pin of pins) {
		if (!resolved.has(pin.tag)) {
			try {
				resolved.set(pin.tag, resolve(pin.tag));
			} catch (error) {
				// Offline or during an outage, the pin is unverified: one finding, not a crash.
				resolved.set(pin.tag, error instanceof Error ? error : new Error(String(error)));
			}
		}
		const rev = resolved.get(pin.tag);
		if (rev instanceof Error)
			problems.push(`${pin.file}:${pin.line}: QUEST_TAG ${pin.tag} could not be resolved: ${rev.message.trim()}`);
		else if (rev === undefined)
			problems.push(`${pin.file}:${pin.line}: QUEST_TAG ${pin.tag} is not a tag of github:${name(QUEST_SOURCE)}`);
		else if (rev.toLowerCase() !== locked.toLowerCase())
			problems.push(
				`${pin.file}:${pin.line}: QUEST_TAG ${pin.tag} names ${rev}, but flake.lock locks quest at ${locked}; pin the release flake.lock locks, with its asset's SHA256SUMS digest`,
			);
	}
	return problems;
}

/** The commit `tag` of {@link QUEST_SOURCE} names, peeled, read with `git ls-remote`; undefined when no such tag exists. */
export function remoteTag(tag: string): string | undefined {
	const output = execFileSync(
		"git",
		["ls-remote", `https://github.com/${name(QUEST_SOURCE)}`, `refs/tags/${tag}`, `refs/tags/${tag}^{}`],
		{ encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
	);
	const rows = output
		.split("\n")
		.filter(Boolean)
		.map((row) => row.split("\t"));
	// An annotated tag lists its own object and, as `^{}`, the commit it names.
	return (rows.find(([, ref]) => ref.endsWith("^{}")) ?? rows[0])?.[0];
}
