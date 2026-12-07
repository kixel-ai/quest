// Workflow quest pins: how the bump reads and rewrites them, and how `quest check` compares them with flake.lock.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { parseSums, pinProblems, rewritePin, scanPins } from "../packages/cli/src/quest-pins";
import { tempDir } from "./fixture";

const A = "a".repeat(64);
const B = "b".repeat(64);
const LOCKED = "5".repeat(40);

const step = (lines: string[]) => `jobs:\n  windows:\n    env:\n${lines.map((line) => `      ${line}`).join("\n")}\n`;

describe("scanPins", () => {
	test("reads a pair in either order, quoted or with a comment", () => {
		expect(scanPins(step(["QUEST_TAG: v1.0.0", `QUEST_SHA256: ${A}`]), "w.yml")).toEqual({
			pins: [{ file: "w.yml", line: 4, tag: "v1.0.0", sha256: A }],
			problems: [],
		});
		expect(scanPins(step([`QUEST_SHA256: '${A}' # digest`, `QUEST_TAG: "v1.0.0"`]), "w.yml").pins).toEqual([
			{ file: "w.yml", line: 4, tag: "v1.0.0", sha256: A },
		]);
	});

	test("refuses a key alone, a pair split across indentations, and a value from an expression", () => {
		expect(scanPins(step(["QUEST_TAG: v1.0.0"]), "w.yml").problems).toEqual([
			"w.yml:4: QUEST_TAG has no QUEST_SHA256 on the next line at its indentation, which a quest pin pairs it with",
		]);
		expect(scanPins(step(["QUEST_TAG: v1.0.0", `  QUEST_SHA256: ${A}`]), "w.yml").problems).toHaveLength(2);
		expect(
			scanPins(step(["QUEST_TAG: ${{ vars.QUEST_TAG }}", `QUEST_SHA256: ${A}`]), "w.yml").problems[0],
		).toContain("QUEST_TAG is not a literal value");
		expect(scanPins(step(["QUEST_TAG: v1.0.0", `QUEST_SHA256: ${A.toUpperCase()}`]), "w.yml").problems).toEqual([
			`w.yml:4: QUEST_SHA256 ${A.toUpperCase()} is not a lowercase SHA-256 digest`,
		]);
	});

	test("refuses keys in a flow mapping or quoted, which the line rewriter cannot edit", () => {
		expect(scanPins(`env: { QUEST_TAG: v1.0.0, QUEST_SHA256: ${A} }\n`, "w.yml").problems).toHaveLength(1);
		expect(scanPins(step(['"QUEST_TAG": v1.0.0', `"QUEST_SHA256": ${A}`]), "w.yml").problems).toHaveLength(2);
	});

	test("ignores the variables a script reads", () => {
		expect(scanPins('run: echo "$QUEST_TAG $QUEST_SHA256"\n', "w.yml")).toEqual({ pins: [], problems: [] });
	});
});

test("rewritePin keeps the pair's quotes and comments", () => {
	const text = step([`QUEST_SHA256: '${A}' # digest`, `QUEST_TAG: "v1.0.0"`]);
	const [pin] = scanPins(text, "w.yml").pins;
	expect(rewritePin(text, pin, "v2.0.0", B)).toBe(step([`QUEST_SHA256: '${B}' # digest`, `QUEST_TAG: "v2.0.0"`]));
});

test("rewritePin keeps CRLF line endings", () => {
	const text = step(["QUEST_TAG: v1.0.0", `QUEST_SHA256: ${A}`]).replaceAll("\n", "\r\n");
	const [pin] = scanPins(text, "w.yml").pins;
	expect(rewritePin(text, pin, "v2.0.0", B)).toBe(
		step(["QUEST_TAG: v2.0.0", `QUEST_SHA256: ${B}`]).replaceAll("\n", "\r\n"),
	);
});

test("parseSums reads sha256sum's text and binary lines", () => {
	expect(parseSums(`${A}  quest.zip\n${B} *quest.tar.gz\nnot a line\n`)).toEqual(
		new Map([
			["quest.zip", A],
			["quest.tar.gz", B],
		]),
	);
});

describe("pinProblems", () => {
	/** A repository whose flake.lock locks kixel-ai/quest at `LOCKED`, with `workflow` as its one workflow. */
	function repository(workflow: string, owner = "kixel-ai"): string {
		const root = tempDir();
		mkdirSync(join(root, ".github", "workflows"), { recursive: true });
		writeFileSync(join(root, ".github", "workflows", "nightly.yml"), workflow);
		const lock = {
			nodes: {
				quest: { locked: { type: "github", owner, repo: "quest", rev: LOCKED }, original: {} },
				root: { inputs: { quest: "quest" } },
			},
			root: "root",
			version: 7,
		};
		writeFileSync(join(root, "flake.lock"), JSON.stringify(lock));
		return root;
	}
	const tags: Record<string, string> = { "v1.0.0": LOCKED, "v0.9.0": "4".repeat(40) };
	const resolve = (tag: string) => tags[tag];

	test("passes a pin whose tag names the commit flake.lock locks", () => {
		expect(pinProblems(repository(step(["QUEST_TAG: v1.0.0", `QUEST_SHA256: ${A}`])), resolve)).toEqual([]);
	});

	test("fails a pin whose tag names another commit, or no commit at all", () => {
		expect(pinProblems(repository(step(["QUEST_TAG: v0.9.0", `QUEST_SHA256: ${A}`])), resolve)).toEqual([
			`.github/workflows/nightly.yml:4: QUEST_TAG v0.9.0 names ${"4".repeat(40)}, but flake.lock locks quest at ${LOCKED}; pin the release flake.lock locks, with its asset's SHA256SUMS digest`,
		]);
		expect(pinProblems(repository(step(["QUEST_TAG: v9.9.9", `QUEST_SHA256: ${A}`])), resolve)).toEqual([
			".github/workflows/nightly.yml:4: QUEST_TAG v9.9.9 is not a tag of github:kixel-ai/quest",
		]);
	});

	test("fails a pin with no flake input to compare it with, and a key the bump cannot rewrite", () => {
		expect(
			pinProblems(repository(step(["QUEST_TAG: v1.0.0", `QUEST_SHA256: ${A}`]), "other"), resolve)[0],
		).toContain("flake.lock has 0 root inputs locking github:kixel-ai/quest");
		expect(pinProblems(repository(step(["QUEST_TAG: v1.0.0"])), resolve)[0]).toContain("has no QUEST_SHA256");
	});

	test("reports a tag it cannot resolve, as offline, as a finding rather than crashing", () => {
		const offline = () => {
			throw new Error("could not resolve host: github.com");
		};
		expect(pinProblems(repository(step(["QUEST_TAG: v1.0.0", `QUEST_SHA256: ${A}`])), offline)).toEqual([
			".github/workflows/nightly.yml:4: QUEST_TAG v1.0.0 could not be resolved: could not resolve host: github.com",
		]);
	});

	test("resolves nothing in a repository without pins", () => {
		expect(
			pinProblems(repository("on: push\n"), () => {
				throw new Error("resolved a tag");
			}),
		).toEqual([]);
	});
});
