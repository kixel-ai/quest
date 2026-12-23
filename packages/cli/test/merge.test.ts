// The core's line merge against `git merge-file --diff3`, which it ports, and against merge-ort itself.

import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { merge, render } from "@kixel-ai/quest-core";
import { gitHistory } from "@kixel-ai/quest-core/test/git-history";
import { type Change, diff } from "@kixel-ai/quest-core/xdiff";
import { spawnPiped } from "../src/sys/program";
import { tempDir } from "./fixture";
import { repository } from "./quest-repository";

/** How many `git merge-file` run at once: each spawn mostly waits on process startup, slowest on Windows. */
const MERGE_FILES = 8;

/**
 * Git's merge of each case's ours, base, and theirs texts, with the markers `render` writes by default. Each case
 * takes its own `git merge-file`, since no batch mode merges several, run a few at a time.
 */
async function gitMerges(cases: readonly (readonly [string, string, string])[], first?: number): Promise<string[]> {
	const dir = tempDir();
	const mergeFile = async (i: number) => {
		const [o, b, t] = ["ours", "base", "theirs"].map((name, at) => {
			const path = join(dir, `${i}.${name}`);
			writeFileSync(path, cases[i]![at]!);
			return path;
		});
		const args = ["merge-file", "-p", "--diff3", "-L", "ours", "-L", "base", "-L", "theirs", o!, b!, t!];
		// On macOS Bun can emit node:child_process's close before spawn returns. Its native exit
		// promise retains the result even then. Drain both pipes as well, as close would.
		const child = spawnPiped(["git", ...args], { stdin: "ignore", env: process.env, detached: false });
		const label = `git merge-file ${first === undefined ? `case ${i}` : `seed ${first + i}`} (pid ${child.pid})`;
		const started = performance.now();
		const events: Record<string, number> = {};
		const timed = async <T>(name: string, result: Promise<T>) => {
			const value = await result;
			events[name] = Math.round(performance.now() - started);
			return value;
		};
		let timer: NodeJS.Timeout | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error(`${label} timed out, completed events (ms) ${JSON.stringify(events)}`)),
				30_000,
			);
		});
		try {
			const [status, stdout, stderr] = await Promise.race([
				Promise.all([
					timed("exit", child.exited),
					timed("stdout EOF", child.stdout.text()),
					timed("stderr EOF", child.stderr.text()),
				]),
				deadline,
			]);
			// Its status counts the conflicts; above 127 it failed.
			if (status < 0 || status > 127) throw new Error(`${label} exited ${status}: ${stderr}`);
			return stdout;
		} catch (error) {
			if (child.exitCode === null) child.kill("SIGKILL");
			await child.exited;
			throw error;
		} finally {
			clearTimeout(timer);
		}
	};
	const merged: string[] = [];
	let next = 0;
	const workers = Array.from({ length: MERGE_FILES }, async () => {
		while (next < cases.length) {
			const i = next++;
			merged[i] = await mergeFile(i);
		}
	});
	try {
		await Promise.all(workers);
	} catch (error) {
		// Let in-flight children finish before teardown removes their inputs.
		next = cases.length;
		await Promise.allSettled(workers);
		throw error;
	}
	return merged;
}

/**
 * Git's merge of each case's ours, base, and theirs texts, as merge-ort runs it, all in one `git merge-tree`: each
 * clean text, or null where it conflicts. Each case is a file in three trees one `git fast-import` writes, so the
 * cases cost a few spawns, not a few each.
 */
async function ortMerges(cases: readonly (readonly [string, string, string])[]): Promise<(string | null)[]> {
	const dir = repository();
	const chunks: Buffer[] = [];
	for (const [side, at] of [
		["ours", 0],
		["base", 1],
		["theirs", 2],
	] as const) {
		chunks.push(
			Buffer.from(`commit refs/heads/${side}\ncommitter Quest test <test@example.invalid> 0 +0000\ndata 0\n`),
		);
		cases.forEach((texts, i) => {
			const body = Buffer.from(texts[at]);
			chunks.push(Buffer.from(`M 100644 inline case-${i}\ndata ${body.length}\n`), body, Buffer.from("\n"));
		});
		chunks.push(Buffer.from("\n"));
	}
	execFileSync("git", ["-C", dir, "fast-import", "--quiet"], { input: Buffer.concat(chunks) });
	// Renames off, since cases that share a text would otherwise pair up across paths.
	const args = ["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", "-X", "no-renames"];
	const merged = spawnSync("git", ["-C", dir, ...args, "--merge-base=base", "ours", "theirs"], { encoding: "utf8" });
	if (merged.status !== 0 && merged.status !== 1) throw new Error(merged.stderr);
	// The merged tree, then each conflicted path.
	const [tree, ...paths] = merged.stdout.split("\0").filter(Boolean) as [string, ...string[]];
	const conflicted = new Set(paths);
	const history = gitHistory(dir);
	const entries = await history.tree(tree);
	return Promise.all(
		cases.map(async (_, i) => {
			const path = `case-${i}`;
			if (conflicted.has(path)) return null;
			return Buffer.from(await history.blob(entries.get(path)!.oid)).toString("utf8");
		}),
	);
}

/**
 * Git's histogram diff of each pair of texts, as the changes `diff` returns, read from its zero-context hunk headers.
 * One `git diff --no-index` of two directories diffs every pair, each file `a/<i>` against `b/<i>`.
 */
function gitHistograms(pairs: readonly (readonly [string, string])[]): Change[][] {
	const dir = tempDir();
	for (const side of ["a", "b"]) mkdirSync(join(dir, side));
	pairs.forEach(([a, b], i) => {
		writeFileSync(join(dir, "a", String(i)), a);
		writeFileSync(join(dir, "b", String(i)), b);
	});
	// Fixed prefixes, so a user's diff.noprefix or diff.mnemonicPrefix cannot change the headers parsed below.
	const prefixes = ["--src-prefix=a/", "--dst-prefix=b/"];
	const args = [
		"diff",
		"--no-index",
		"--no-renames",
		"--histogram",
		"--no-indent-heuristic",
		"-U0",
		...prefixes,
		"a",
		"b",
	];
	const out = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
	if (out.status !== 0 && out.status !== 1) throw new Error(out.stderr);
	// A pair with no changes has no section.
	const changes = pairs.map((): Change[] => []);
	for (const section of out.stdout.split(/^(?=diff --git )/m).filter(Boolean)) {
		const i = Number(/^diff --git a\/a\/(\d+) /.exec(section)![1]);
		changes[i] = [...section.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => {
			const [chg1, chg2] = [Number(m[2] ?? 1), Number(m[4] ?? 1)];
			// An empty side names the line before it.
			return { i1: Number(m[1]) - (chg1 === 0 ? 0 : 1), i2: Number(m[3]) - (chg2 === 0 ? 0 : 1), chg1, chg2 };
		});
	}
	return changes;
}

/** The core's merge as merge-ort's: its clean text, or null when it conflicts. */
function ort(ours: string, base: string, theirs: string): string | null {
	const chunks = merge(ours, base, theirs, "ort");
	return chunks.every((chunk) => Array.isArray(chunk)) ? render(chunks, 7, false) : null;
}

/** A deterministic generator, so a failure reproduces from its seed. */
function random(seed: number): (n: number) => number {
	let state = seed >>> 0 || 1;
	return (n) => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) % n;
	};
}

/**
 * Lines from a small vocabulary heavy in blank and repeated lines, which is
 * where diffs have ties for git's discards and sliding to break.
 */
const VOCABULARY = [
	"",
	"",
	"",
	"a",
	"b",
	"c",
	"d",
	"- [x](/quest/x.md)",
	"- [y](/quest/y.md)",
	"## Required",
	"}",
	// CRLF lines, which decide a conflict's marker endings.
	"\r",
	"a\r",
	"b\r",
];

function text(next: (n: number) => number, lines: string[]): string {
	const body = lines.join("\n");
	// Most files end with a newline; some do not, which git merges as a different last line.
	return lines.length === 0 || next(4) === 0 ? body : `${body}\n`;
}

/** `base` with a few random insertions, deletions, and replacements. */
function edit(next: (n: number) => number, base: string[]): string[] {
	const out = [...base];
	for (let edits = next(4); edits > 0; edits--) {
		const at = next(out.length + 1);
		const op = next(3);
		if (op === 0 || out.length === 0) out.splice(at, 0, ...Array.from({ length: 1 + next(3) }, () => word(next)));
		else if (op === 1) out.splice(at, 1 + next(3));
		else out.splice(at, 1, word(next));
	}
	return out;
}

function word(next: (n: number) => number): string {
	return VOCABULARY[next(VOCABULARY.length)];
}

describe("merge", () => {
	// 300 seeds in three tests, each with its own timeout, since each seed costs one `git merge-file` spawn.
	for (const first of [1, 101, 201])
		test(`matches git merge-file --diff3 on random edits, seeds ${first}-${first + 99}`, async () => {
			const cases = Array.from({ length: 100 }, (_, i) => {
				const next = random(first + i);
				const base = Array.from({ length: next(25) }, () => word(next));
				return [text(next, edit(next, base)), text(next, base), text(next, edit(next, base))] as const;
			});
			const merged = await gitMerges(cases, first);
			for (const [i, [o, b, t]] of cases.entries())
				expect(render(merge(o, b, t), 7, true), `seed ${first + i}`).toBe(merged[i]!);
		});

	test("merges as git's histogram merge does on random edits, and differs from merge-file where git does", async () => {
		const cases = Array.from({ length: 1500 }, (_, i) => {
			const next = random(i + 1);
			const base = Array.from({ length: next(25) }, () => word(next));
			return [text(next, edit(next, base)), text(next, base), text(next, edit(next, base))] as const;
		});
		const merged = await ortMerges(cases);
		let differs = 0;
		for (const [i, [o, b, t]] of cases.entries()) {
			const expected = merged[i];
			expect(ort(o, b, t), `seed ${i + 1}`).toBe(expected);
			const myers = merge(o, b, t);
			if ((myers.every((chunk) => Array.isArray(chunk)) ? render(myers, 7, false) : null) !== expected) differs++;
		}
		// The histories reach cases where the two diffs part.
		expect(differs).toBeGreaterThan(0);
	});

	test("diffs as git's histogram diff does, including the groups compaction re-diffs", () => {
		const words = ["a", "b", "c", "", "}", "x"];
		const pairs = Array.from({ length: 400 }, (_, i) => {
			const next = random(i + 1);
			const a = Array.from({ length: 3 + next(10) }, () => `${words[next(words.length)]}\n`);
			const b = [...a];
			for (let k = next(4) + 1; k > 0; k--) {
				const at = next(b.length + 1);
				if (next(2)) b.splice(at, 1);
				else b.splice(at, 0, `${words[next(words.length)]}\n`);
			}
			return [a, b] as const;
		});
		const expected = gitHistograms(pairs.map(([a, b]) => [a.join(""), b.join("")] as const));
		for (const [i, [a, b]] of pairs.entries()) expect(diff(a, b, "histogram"), `seed ${i + 1}`).toEqual(expected[i]!);
	});

	test("settles a conflict whose sides end up the same, as merge-ort does and merge-file --diff3 does not", async () => {
		// Each found by search: the sides change overlapping base lines differently into the same lines.
		const cases = [
			["x\n\nc\nc\n}\nc\n", "x\nx\n\nb\nc\n}\n}\nc\n", "x\nx\n\nb\n}\nc\n}\nc\n"],
			["b\nb\nx\n}\nb\nx\nb\n", "b\nb\n}\nb\nb\nx\nb\n", "b\n}\nb\nx\nb\n"],
			["c\nc\n}\n}\nc\nb\nc\n", "c\n\n}\nc\nc\nb\nc\n", "c\n\n}\nc\nb\nc\n"],
			["x\nb\nb\nb\n\nb\nc\n", "}\na\nb\n\n\nb\nc\n", "}\na\nb\n\nb\nc\n"],
			["c\nc\nc\n\n}\n}\n", "c\nc\n\n\n}\nx\n}\nx\n", "c\nc\nc\n\n}\nx\n}\nx\n"],
		] as const;
		expect(cases.map(([o, b, t]) => ort(o, b, t))).toEqual(await ortMerges(cases));
	});

	test("merges long, mostly rewritten files as git's histogram merge does", async () => {
		const cases = [7, 8].map((seed) => {
			const next = random(seed);
			// Few distinct lines, so many occur too often to anchor on and histogram falls back to Myers.
			const base = Array.from({ length: 3000 }, () => String(next(seed === 7 ? 40 : 4)));
			const side = () => base.map((line) => (next(3) === 0 ? String(next(40)) : line));
			const join = (lines: string[]) => `${lines.join("\n")}\n`;
			return [join(side()), join(base), join(side())] as const;
		});
		expect(cases.map(([o, b, t]) => ort(o, b, t))).toEqual(await ortMerges(cases));
	});

	test("matches git where its heuristics cut a costly diff", async () => {
		// Long files, mostly rewritten, push the edit cost past the point git stops searching for the shortest diff.
		const next = random(7);
		const base = Array.from({ length: 3000 }, () => String(next(40)));
		const side = () => base.map((line) => (next(3) === 0 ? String(next(40)) : line));
		const [o, t] = [side(), side()];
		const join = (lines: string[]) => `${lines.join("\n")}\n`;
		const texts = [join(o), join(base), join(t)] as const;
		expect(render(merge(...texts), 7, true)).toBe((await gitMerges([texts]))[0]!);
	});

	test("ends a CRLF file's conflict markers in CRLF as git does, even after a last line without one", async () => {
		const [o, b, t] = ["a\r\nours", "a\r\nbase", "a\r\ntheirs"];
		expect(merge(o, b, t)).toEqual([
			["a\r"],
			{
				ours: ["ours\r"],
				base: ["base\r"],
				theirs: ["theirs\r"],
				crlf: true,
				start: { ours: 1, base: 1, theirs: 1 },
			},
			[""],
		]);
		expect(render(merge(o, b, t), 7, true)).toBe((await gitMerges([[o, b, t]]))[0]!);
	});

	test("keeps a file both sides left alone, or changed alike", () => {
		expect(merge("a\nb\n", "a\nb\n", "a\nb\n")).toEqual([["a", "b", ""]]);
		expect(merge("a\nx\n", "a\nb\n", "a\nx\n")).toEqual([["a", "x", ""]]);
		expect(merge("", "", "")).toEqual([[""]]);
	});

	test("conflicts on edits that touch, as git does", () => {
		expect(merge("a\nB\nc\n", "a\nb\nc\n", "a\nb\nC\n")).toEqual([
			["a"],
			{
				ours: ["B", "c"],
				base: ["b", "c"],
				theirs: ["b", "C"],
				crlf: false,
				start: { ours: 1, base: 1, theirs: 1 },
			},
			[""],
		]);
	});
});
