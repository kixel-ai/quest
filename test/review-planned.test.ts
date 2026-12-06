import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import { advise } from "../packages/cli/src/advise";
import {
	emptyTree,
	floorPlanned,
	plannedSize,
} from "../packages/cli/src/review";
import { tempDir } from "./fixture";
import {
	agyFakes,
	asked,
	fakes,
	git,
	quest,
	setup,
	write,
} from "./review-fakes";
import { onGitHub } from "./review-shared";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "./stubs";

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
	const repo = join(tempDir(), "repo");
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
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
		floor: (size: "XS" | "M", from: string) =>
			floorPlanned(repo, { size, from }, change),
	};
}

test("a change's planned size is the largest leaf quest it adds, never their sum", () => {
	for (const size of ["XS", "S", "M", "L", "XL"])
		expect(planned({}, { "quest/m0/a.md": questText(size) }).size).toEqual({
			size,
			from: "planned (quest/m0/a.md)",
		});
	const four = Object.fromEntries(
		["a", "b", "c", "d"].map((name) => [`quest/m0/${name}.md`, questText("M")]),
	);
	expect(planned({}, four).size).toEqual({
		size: "M",
		from: "planned (4 quests)",
	});
	expect(
		planned(
			{},
			{ "quest/m0/a.md": questText("S"), "quest/m1/b.md": questText("XL") },
		).size,
	).toEqual({
		size: "XL",
		from: "planned (2 quests)",
	});
	// A code change that adds a follow-up is floored the same, and one that plans nothing is not.
	expect(
		planned({}, { "src/lib.ts": "x\n", "quest/m0/a.md": questText("L") }).size
			?.size,
	).toBe("L");
	expect(planned({}, { "src/lib.ts": "x\n" }).size).toBeNull();
	// Agent instructions under quest/ are no quest.
	expect(planned({}, { "quest/AGENTS.md": "# [XL] Rules\n" }).size).toBeNull();
});

test("an edited quest counts only for its title, goal, or plan, at the larger of its two sizes", () => {
	const base = {
		"quest/m0/a.md": questText("L"),
		"quest/m0/b.md": questText("S"),
	};
	// Lines added to or removed from the goal or plan count.
	expect(
		planned(base, { "quest/m0/a.md": questText("L", "Do it.\n\nAnd more.") })
			.size?.size,
	).toBe("L");
	expect(
		planned(base, { "quest/m0/a.md": questText("L", "") }).size?.size,
	).toBe("L");
	// Lowering the size header is itself an edit, which the base's size still floors.
	expect(planned(base, { "quest/m0/a.md": questText("XS") }).size).toEqual({
		size: "L",
		from: "planned (quest/m0/a.md)",
	});
	expect(planned(base, { "quest/m0/b.md": questText("L") }).size?.size).toBe(
		"L",
	);
	// Link and wait cleanups, as `quest check --fix` makes, and deletions plan nothing.
	const linked = questText(
		"L",
		"Do it.",
		"\n## Required\n\n- [B](/quest/m0/b.md) - b\n",
	);
	expect(
		planned({ "quest/m0/a.md": linked }, { "quest/m0/a.md": questText("L") })
			.size,
	).toBeNull();
	expect(
		planned(base, {
			"quest/m0/a.md": questText(
				"L",
				"Do it.",
				"\n## Waiting\n\n- Maintainer (action): x\n",
			),
		}).size,
	).toBeNull();
	expect(planned(base, { "quest/m0/a.md": null }).size).toBeNull();
	// A move, as `quest mv` makes with the links it rewrites, plans nothing, and a moved quest keeps its old size.
	const linking = {
		...base,
		"quest/m1/c.md": questText("XL", "See [a](/quest/m0/a.md)."),
	};
	const moved = { "quest/m0/a.md": null, "quest/m1/a.md": questText("L") };
	expect(
		planned(linking, {
			...moved,
			"quest/m1/c.md": questText("XL", "See [a](/quest/m1/a.md)."),
		}).size,
	).toBeNull();
	expect(
		planned(base, {
			"quest/m0/a.md": null,
			"quest/m1/a.md": questText("XS", "Do it.\n\nMore."),
		}).size,
	).toEqual({
		size: "L",
		from: "planned (quest/m1/a.md)",
	});
	// A base that edits a quest past the merge base is not the branch's edit.
	expect(
		planned(
			base,
			{ "src/lib.ts": "x\n" },
			{ "quest/m0/a.md": questText("XL", "New.") },
		).size,
	).toBeNull();
});

test("epics and milestones plan nothing, while a README whose children merged is a leaf", () => {
	const children = {
		"quest/m0/epic/README.md": questText(null),
		"quest/m0/epic/child.md": questText("S"),
	};
	expect(
		planned(children, {
			"quest/m0/epic/README.md": questText(null, "Changed."),
		}).size,
	).toBeNull();
	expect(
		planned({}, { "quest/m0/README.md": questText("XL") }).size,
	).toBeNull();
	// A sized README whose directory holds no other quest is the epic's remaining work.
	expect(
		planned(children, {
			"quest/m0/epic/child.md": null,
			"quest/m0/epic/README.md": questText("L", "Rest."),
		}).size,
	).toEqual({ size: "L", from: "planned (quest/m0/epic/README.md)" });
});

test("the floor only lifts a size, and never one --size named", () => {
	const change = planned({}, { "quest/m0/a.md": questText("L") });
	expect(change.floor("XS", "default")).toEqual({
		size: "L",
		from: "planned (quest/m0/a.md)",
	});
	expect(change.floor("XS", "--size")).toEqual({ size: "XS", from: "--size" });
	const small = planned({}, { "quest/m0/a.md": questText("S") });
	expect(small.floor("M", "default")).toEqual({ size: "M", from: "default" });
});

/** The fakes' feature branch, at the default size M, with an L follow-up quest added. */
function followUp() {
	const s = setup();
	write(s.repo, "quest/m0/follow.md", questText("L"));
	git(s.repo, "add", ".");
	git(s.repo, "commit", "-qm", "follow-up");
	return s;
}

fakes(
	"a review floors its size at the largest quest the change plans, unless --size names one",
	async () => {
		const s = followUp();
		onGitHub(s.repo, [{ number: 7, body: "" }]);
		stubEnv(
			"FAKE_RISK",
			JSON.stringify({ tier: "medium", reason: "It plans work." }),
		);
		const result = await quest("--root", s.repo, "review");
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/^size L planned \(quest\/m0\/follow.md\)\n/);
		expect(result.stdout).toContain(
			"\nreviewer claude claude-opus-5-5 high second\n",
		);
		// Accepting reports the size its rounds were reviewed at, reading no diff.
		const accepted = await asked(
			"--root",
			s.repo,
			"review",
			"--accept",
			"Fine.",
		);
		expect(accepted.code, accepted.stderr).toBe(0);
		expect(accepted.stdout).toMatch(
			/^size L planned \(quest\/m0\/follow.md\)\n[^]*\nlevel L\n/,
		);
		const sized = await quest(
			"--root",
			s.repo,
			"review",
			"--size",
			"S",
			"--new",
		);
		expect(sized.stdout).toMatch(/^size S --size\n/);
	},
);

agyFakes(
	"pre-review advice sizes a change as its review does, planned quests included",
	async () => {
		const s = followUp();
		stubEnv(
			"FAKE_ASK",
			JSON.stringify({
				approaches: [
					{ name: "A", summary: "a", tradeoffs: "a" },
					{ name: "B", summary: "b", tradeoffs: "b" },
				],
				recommendation: "A",
				verdict: "revise",
				beyond: false,
				rationale: "a",
				steps: ["a"],
			}),
		);
		const advised = await advise(
			{ root: s.repo, question: "Stuck." },
			{
				env: process.env,
				pull: async () => null,
				queue: () => {},
				now: () => 0,
			},
		);
		expect(advised.call).toMatchObject({ level: "L" });
	},
);
