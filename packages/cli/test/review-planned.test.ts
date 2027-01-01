import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { permanent, SIZES, type Size } from "@kixel-ai/quest-core/doc";
import { unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import * as fc from "fast-check";
import { emptyTree } from "../src/review/history";
import { DEFAULT_SIZE } from "../src/review/models";
import { floorPlanned, plannedSize, reviewSize } from "../src/review/size";
import { initRepository } from "./fixture";
import { accept, fakes, git, quest, setup, write } from "./review-fakes";
import { onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

const questText = (size: string | null, goal = "Do it.", extra = "") =>
	`# ${size === null ? "" : `[${size}] `}Title\n\n## Goal\n\n${goal}\n\n## Plan\n\nSteps.\n${extra}`;

/** A repository whose main holds `base`, with a branch off it that writes `head`, a null text deleting the file. */
function planned(
	base: Record<string, string>,
	head: Record<string, string | null>,
	moved: Record<string, string> = {},
) {
	const repo = initRepository();
	write(repo, "README.md", "repo\n");
	for (const [path, text] of Object.entries(base)) write(repo, path, text);
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "base");
	const mergeBase = git(repo, "rev-parse", "HEAD");
	git(repo, "checkout", "-qb", "work");
	for (const [path, text] of Object.entries(head))
		if (text === null) rmSync(join(repo, path));
		else write(repo, path, text);
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "work", "--allow-empty");
	const head_ = git(repo, "rev-parse", "HEAD");
	// The base moving past the merge base never reads as the branch's change.
	if (Object.keys(moved).length > 0) {
		git(repo, "checkout", "-q", "main");
		for (const [path, text] of Object.entries(moved)) write(repo, path, text);
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "moved");
	}
	const change = { mergeBase, head: head_, empty: emptyTree(repo) };
	return {
		size: plannedSize(repo, change),
		floor: (size: "XS" | "M", given?: "XS" | "XL") => floorPlanned(repo, { size, from: "default" }, change, given),
	};
}

test("a change's planned size is the largest leaf quest it adds, never their sum", () => {
	for (const size of ["XS", "XL"])
		expect(planned({}, { "quest/m0/a.md": questText(size) }).size).toEqual({
			size,
			from: "planned (quest/m0/a.md)",
		});
	const four = Object.fromEntries(["a", "b", "c", "d"].map((name) => [`quest/m0/${name}.md`, questText("M")]));
	expect(planned({}, four).size).toEqual({ size: "M", from: "planned (4 quests)" });
	expect(planned({}, { "quest/m0/a.md": questText("S"), "quest/m1/b.md": questText("XL") }).size).toEqual({
		size: "XL",
		from: "planned (2 quests)",
	});
	// A code change that adds a follow-up is floored the same, and one that plans nothing is not.
	expect(planned({}, { "src/lib.ts": "x\n", "quest/m0/a.md": questText("L") }).size?.size).toBe("L");
	expect(planned({}, { "src/lib.ts": "x\n" }).size).toBeNull();
	// Agent instructions under quest/ are no quest.
	expect(planned({}, { "quest/AGENTS.md": "# [XL] Rules\n" }).size).toBeNull();
});

test("an edited quest counts only for its title, goal, or plan, at the larger of its two sizes", () => {
	const base = { "quest/m0/a.md": questText("L"), "quest/m0/b.md": questText("S") };
	// Lines added to or removed from the goal or plan count.
	expect(planned(base, { "quest/m0/a.md": questText("L", "Do it.\n\nAnd more.") }).size?.size).toBe("L");
	expect(planned(base, { "quest/m0/a.md": questText("L", "") }).size?.size).toBe("L");
	// Lowering the size header is itself an edit, which the base's size still floors.
	expect(planned(base, { "quest/m0/a.md": questText("XS") }).size).toEqual({
		size: "L",
		from: "planned (quest/m0/a.md)",
	});
	expect(planned(base, { "quest/m0/b.md": questText("L") }).size?.size).toBe("L");
	// Link and wait cleanups, as `quest check --fix` makes, and deletions plan nothing.
	const linked = questText("L", "Do it.", "\n## Required\n\n- [B](/quest/m0/b.md) - b\n");
	expect(planned({ "quest/m0/a.md": linked }, { "quest/m0/a.md": questText("L") }).size).toBeNull();
	expect(
		planned(base, { "quest/m0/a.md": questText("L", "Do it.", "\n## Waiting\n\n- Maintainer (action): x\n") }).size,
	).toBeNull();
	expect(planned(base, { "quest/m0/a.md": null }).size).toBeNull();
	// A move, as `quest mv` makes with the links it rewrites, plans nothing, and a moved quest keeps its old size.
	const linking = { ...base, "quest/m1/c.md": questText("XL", "See [a](/quest/m0/a.md).") };
	const moved = { "quest/m0/a.md": null, "quest/m1/a.md": questText("L") };
	expect(planned(linking, { ...moved, "quest/m1/c.md": questText("XL", "See [a](/quest/m1/a.md).") }).size).toBeNull();
	// So does a removal, as `quest rm` makes with the links it unlinks.
	expect(planned(linking, { "quest/m0/a.md": null, "quest/m1/c.md": questText("XL", "See a.") }).size).toBeNull();
	expect(planned(base, { "quest/m0/a.md": null, "quest/m1/a.md": questText("XS", "Do it.\n\nMore.") }).size).toEqual({
		size: "L",
		from: "planned (quest/m1/a.md)",
	});
	// A base that edits a quest past the merge base is not the branch's edit.
	expect(planned(base, { "src/lib.ts": "x\n" }, { "quest/m0/a.md": questText("XL", "New.") }).size).toBeNull();
});

test("only a sized epic plans final work, even with children", () => {
	const children = { "quest/m0/epic/README.md": questText(null), "quest/m0/epic/child.md": questText("S") };
	expect(planned(children, { "quest/m0/epic/README.md": questText(null, "Changed.") }).size).toBeNull();
	expect(planned({}, { "quest/m0/README.md": questText("XL") }).size).toBeNull();
	expect(planned({}, { ...children, "quest/m0/epic/README.md": questText("L") }).size).toEqual({
		size: "L",
		from: "planned (2 quests)",
	});
	expect(
		planned(children, { "quest/m0/epic/child.md": null, "quest/m0/epic/README.md": questText("L", "Rest.") }).size,
	).toEqual({ size: "L", from: "planned (quest/m0/epic/README.md)" });
});

test("a planned floor lifts an inferred size and refuses smaller explicit sizes", () => {
	const change = planned({}, { "quest/m0/a.md": questText("L") });
	expect(change.floor("XS")).toEqual({ size: "L", from: "planned (quest/m0/a.md)" });
	expect(() => change.floor("M", "XS")).toThrow("--size XS is below the review floor L from planned (quest/m0/a.md)");
	expect(change.floor("M", "XL")).toEqual({ size: "XL", from: "--size" });
	const small = planned({}, { "quest/m0/a.md": questText("S") });
	expect(small.floor("M")).toEqual({ size: "M", from: "default" });
});

interface Slot {
	before: Size | null | "absent";
	after: Size | null | "absent";
	/** What else the change does to a quest both sides hold. */
	edit: "none" | "goal" | "plan" | "other";
	moved: boolean;
}

const SLOTS = [
	"quest/README.md",
	"quest/m0/README.md",
	"quest/m0/a.md",
	"quest/m0/epic/README.md",
	"quest/m0/epic/b.md",
] as const;

/** A quest whose text no other slot's resembles, so Git pairs a moved one only with itself. */
const planText = (slot: number, size: Size | null, edit: Slot["edit"] = "none") => {
	const own = Array.from({ length: 30 }, (_, i) => `Fact ${slot * 100 + i} of ${SLOTS[slot]!}.`).join("\n");
	const [goal, plan, other] = ["goal", "plan", "other"].map((each) => (edit === each ? `\n\nNew ${each}.` : ""));
	const sections = [`## Goal\n\nDo ${slot}.${goal}`, `## Plan\n\nSteps.${plan}`, `## Role\n\ncode${other}`];
	return `# ${size === null ? "" : `[${size}] `}Title ${slot}\n\n${sections.join("\n\n")}\n\n## Related\n\n${own}\n`;
};

test("no change that plans or claims a quest is reviewed below that quest's size", () => {
	const repo = initRepository();
	const size = fc.constantFrom(...SIZES);
	const maybe = fc.option(size, { freq: 2 });
	const side = fc.oneof(size, size, fc.constantFrom(null, "absent" as const));
	const slot = fc.record<Slot>({
		before: side,
		after: side,
		edit: fc.constantFrom("none", "goal", "plan", "other"),
		moved: fc.boolean(),
	});
	const rank = (each: Size | null) => (each === null ? -1 : SIZES.indexOf(each));
	const most = (...sizes: (Size | null)[]) => sizes.reduce((a, b) => (rank(b) > rank(a) ? b : a), null);
	let runs = 0;
	fc.assert(
		fc.property(
			fc.tuple(slot, slot, slot, slot, slot),
			fc.constantFrom("work", "quest/m0/a", "quest/m0/epic/README", "quest/m0/gone"),
			fc.record({ recorded: maybe, given: maybe, prior: size }),
			(slots, branch, { recorded, given, prior }) => {
				const place = (i: number, { moved, before }: Slot) =>
					moved && before !== "absent" && !SLOTS[i]!.endsWith("README.md") ? `quest/m9/${i}.md` : SLOTS[i]!;
				const files = (of: (slot: Slot, i: number) => [path: string, text: string] | null) =>
					slots.flatMap((each, i) => {
						const file = of(each, i);
						return file === null
							? []
							: [`M 100644 inline ${file[0]}\ndata ${Buffer.byteLength(file[1])}\n${file[1]}\n`];
					});
				const commit = (ref: string, from: string, list: string[]) =>
					`commit ${ref}\ncommitter t <t@localhost> 0 +0000\ndata 1\nx\n${from}deleteall\n${list.join("")}\n`;
				const [base, head] = [`refs/heads/base-${++runs}`, `refs/heads/head-${runs}`];
				const edited = ({ before, edit }: Slot) => (before === "absent" ? "none" : edit);
				execFileSync("git", ["-C", repo, "fast-import", "--quiet"], {
					input:
						commit(
							base,
							"",
							files(({ before }, i) => (before === "absent" ? null : [SLOTS[i]!, planText(i, before)])),
						) +
						commit(
							head,
							`from ${base}\n`,
							files((each, i) =>
								each.after === "absent" ? null : [place(i, each), planText(i, each.after, edited(each))],
							),
						),
				});
				const change = {
					mergeBase: git(repo, "rev-parse", base),
					head: git(repo, "rev-parse", head),
					empty: emptyTree(repo),
				};

				// Deleted quests, permanent READMEs, and edits outside the title, goal, and plan count for nothing.
				const planned = most(
					...slots.map(({ before, after, edit }, i) => {
						if (after === "absent" || permanent(SLOTS[i]!)) return null;
						if (before === "absent") return after;
						return before !== after || edit === "goal" || edit === "plan" ? most(before, after) : null;
					}),
				);
				const claims = slots[SLOTS.indexOf(`${branch}.md` as (typeof SLOTS)[number])]?.before ?? null;
				const explicit = most(claims === "absent" ? null : claims, recorded);
				expect(plannedSize(repo, change)?.size ?? null).toBe(planned);

				const sized = reviewSize(repo, change.mergeBase, branch, {
					sizes: recorded === null ? [] : [recorded],
					implementers: [],
				});
				expect(floorPlanned(repo, sized, change).size).toBe(most(explicit ?? DEFAULT_SIZE, planned)!);
				if (given === null) return;
				const floored = () => floorPlanned(repo, sized, change, given, prior);
				if (rank(given) < rank(most(explicit, planned, prior))) expect(floored).toThrow("below the review floor");
				else expect(floored()).toEqual({ size: given, from: "--size" });
			},
		),
		{ numRuns: 60 },
	);
});

/** The fakes' feature branch, at the default size M, with an L follow-up quest added. */
function followUp() {
	const s = setup();
	write(s.repo, "quest/m0/follow.md", questText("L"));
	git(s.repo, "add", ".");
	git(s.repo, "commit", "-qm", "follow-up");
	return s;
}

fakes("a review floors its size at the largest quest the change plans, including on --new", async () => {
	const s = followUp();
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	const result = await quest("--root", s.repo, "review");
	expect(result.code, result.stderr).toBe(0);
	expect(result.stdout).toMatch(/^size L planned \(quest\/m0\/follow.md\)\n/);
	expect(result.stdout).toContain("\nreviewer claude claude-opus-5-6 high\n");
	// Accepting reports the size its rounds were reviewed at, reading no diff.
	const accepted = await accept(s.repo, "Fine.");
	expect(accepted.code, accepted.stderr).toBe(0);
	expect(accepted.stdout).toMatch(/^size L planned \(quest\/m0\/follow.md\)\n[\s\S]*\nlevel L\n/);
	const sized = await quest("--root", s.repo, "review", "--size", "S", "--new");
	expect(sized.code).toBe(3);
	expect(sized.stderr).toContain("floor L from planned (quest/m0/follow.md)");
});
