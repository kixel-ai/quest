// The conflicts the watcher repairs itself: quest files, and those `[land.generated]` regenerates.

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { closeSync, openSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CACHED_FLAKE } from "@kixel-ai/quest-cli/test/fixture";
import { EJECTED, pin } from "@kixel-ai/quest-github/land";
import { bodyDigest, reviewTarget } from "@kixel-ai/quest-github/review-trust";
import { carriedBy } from "../src/land-publish";
import { watchPass } from "../src/land-watch";
import { questOnPath } from "./land-shared";
import {
	APP,
	at,
	deps,
	dropped,
	failedRun,
	git,
	headOf,
	LAUNCH,
	type Pull,
	passed,
	REPOSITORY,
	recoverySetup,
	type upstream,
	waitingRun,
	world,
} from "./land-watch-shared";

/** A base whose `nix/hash` its `[land.generated]` command derives from `lock`. */
const GENERATED = {
	"quest.toml": '[land.generated]\npaths = ["nix"]\ncommand = ["sh", "-c", "cat lock > nix/hash"]\n',
	lock: "1\n",
	"nix/hash": "1\n",
};

const ON_FAILURE = { ...GENERATED, "quest.toml": `${GENERATED["quest.toml"]}on_failure_units = ["check-hashes"]\n` };

function generatedFailureRun(built: string) {
	const run = failedRun(5, at(3), built);
	run.jobs[3].log = "quest: check-hashes failed\n";
	return run;
}

/** PR 5's passing `quest review` status on `head`, as a writer sets it. */
function reviewed(repo: ReturnType<typeof upstream>, head: string) {
	const target = reviewTarget(
		{ owner: "upstream", repo: "project" },
		git(repo.origin, "merge-base", "refs/heads/main", head),
		head,
	);
	return {
		[head]: [
			{
				state: "SUCCESS",
				description: "Review: passed, asks none",
				targetUrl: target,
				createdAt: at(0),
				creator: { __typename: "User", login: "maintainer" },
			},
		],
	};
}

describe("the watcher's recovery of a quest conflict", () => {
	questOnPath();

	test("a quest-file conflict is merged with the quest driver, and a code conflict is handed back", async () => {
		const { repo, state, context } = recoverySetup();
		const quests = repo.pull(3, {
			"quest/m0/launch.md": LAUNCH(["a", "c"]),
			"quest/m0/c.md": "# [S] C\n\n## Goal\n\nC.\n",
		});
		const code = repo.pull(4, { "code.txt": "one\nII\nthree\n" });
		const failing = repo.pull(6, { "feature.txt": "new\n" });
		const built = repo.main();
		const base = repo.advance({
			"quest/m0/launch.md": LAUNCH(["a", "b"]),
			"quest/m0/b.md": "# [S] B\n\n## Goal\n\nB.\n",
			"code.txt": "one\n2\nthree\n",
		});
		// Its checks run again on the merge: auto-merge waits for them.
		const conflict = (number: number, head: string): Pull => ({
			...dropped(number, head, "merge_conflict"),
			mergeState: "BLOCKED",
		});
		const github = {
			...world(
				[conflict(3, quests), conflict(4, code), dropped(6, failing, "failed_checks")],
				[failedRun(6, at(3), built)],
			),
			origin: repo.origin,
		};
		github.now = Date.parse(at(7));

		const out = await watchPass(REPOSITORY, { state }, deps(github), context);
		const merged = git(repo.origin, "rev-parse", "refs/heads/branch-3");
		expect(git(repo.origin, "show", `${merged}:quest/m0/launch.md`)).toBe(LAUNCH(["a", "b", "c"]).trim());
		expect(git(repo.origin, "rev-parse", `${merged}^1`, `${merged}^2`).split("\n")).toEqual([quests, base]);
		expect(out).toContain(`requeued 3 ${merged}`);
		expect(out).toContain("handback 4");
		expect(out).toContain("handback 6");
		expect(EJECTED.exec(github.comments[4].at(-1)!.body)?.[1]).toBe("merge_conflict");
		expect(EJECTED.exec(github.comments[6].at(-1)!.body)?.[1]).toBe("failed_checks");
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-4")).toBe(code);
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
	});
	for (const kind of ["quest", "epic with a new child", "quest before a failed build"] as const) {
		const success = kind === "quest";
		test(`a relinked ${kind} the base deleted is ${success ? "requeued deleted" : "handed back"}`, async () => {
			const { repo, state, context } = recoverySetup();
			const path = kind.startsWith("epic") ? "quest/m0/group/README.md" : "quest/m0/gone.md";
			const text = `${kind.startsWith("epic") ? "# Group" : "# [S] Gone"}\n\n## Goal\n\nGone.\n`;
			const generates = kind === "quest before a failed build";
			repo.advance({
				[path]: text,
				"flake.nix": CACHED_FLAKE,
				...(generates ? ON_FAILURE : {}),
			});
			if (generates) {
				context.generator = join(state, "generator");
				writeFileSync(context.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
			}
			const head = repo.pull(5, {
				[path]: `${text}\n## Related\n\n- [A](/quest/m0/a.md) - a\n`,
				...(kind.startsWith("epic") ? { "quest/m0/group/new.md": "# [S] New\n\n## Goal\n\nNew.\n" } : {}),
				// The generate pass settles the same merge, whose finding only checking it sees.
				...(generates ? { lock: "2\n", "quest/m0/b.md": "# [S] B\n\nNo goal.\n" } : {}),
			});
			const built = repo.advance({ [path]: null });
			const github = {
				...world(
					[dropped(5, head, generates ? "failed_checks" : "merge_conflict")],
					generates ? [generatedFailureRun(built)] : [],
				),
				origin: repo.origin,
			};
			github.now = Date.parse(at(6));
			const out = await watchPass(REPOSITORY, { state }, deps(github), context);
			const merged = git(repo.origin, "rev-parse", "refs/heads/branch-5");
			expect(context.running).toBeUndefined();
			if (success) {
				expect(out).toContain(`requeued 5 ${merged}`);
				expect(git(repo.origin, "rev-parse", `${merged}^1`, `${merged}^2`).split("\n")).toEqual([head, built]);
				expect(git(repo.origin, "ls-tree", "-r", "--name-only", merged, "--", path)).toBe("");
			} else {
				expect(out).toContain("handback 5");
				expect(merged).toBe(head);
				expect(github.comments[5].at(-1)!.body).toContain("still leaves quest check findings");
			}
		});
	}
	for (const dangling of ["finished", "mistyped", "both"] as const) {
		test(`a failed build's dangling link to a ${dangling} quest ${dangling === "finished" ? "is dropped by merging its base, without a model" : "is handed back"}`, async () => {
			const { repo, state, context } = recoverySetup();
			const target = dangling === "mistyped" ? "nope" : "a";
			const head = repo.pull(5, {
				"quest/m0/b.md": `# [S] B\n\n### Goal\n\nB, after [A](/quest/m0/${target}.md)${dangling === "both" ? " and [N](/quest/m0/nope.md)" : ""}.\n`,
			});
			const built = repo.advance({
				"quest/m0/a.md": null,
				"quest/m0/launch.md": "# [S] Launch\n\n## Goal\n\nLaunch.\n",
			});
			const run = failedRun(5, at(3), built);
			run.jobs[3].log = `2026-11-01T12:03:00.1234567Z quest check\n2026-11-01T12:04:00.1234567Z quest/m0/b.md:5: link does not resolve: /quest/m0/${target}.md\n`;
			const github = {
				...world([dropped(5, head, "failed_checks")], [run]),
				origin: repo.origin,
			};
			github.now = Date.parse(at(6));

			const out = await watchPass(REPOSITORY, { state }, deps(github), context);
			const merged = git(repo.origin, "rev-parse", "refs/heads/branch-5");
			if (dangling === "finished") {
				expect(out).toContain(`requeued 5 ${merged}`);
				expect(git(repo.origin, "show", `${merged}:quest/m0/b.md`)).toBe("# [S] B\n\n## Goal\n\nB, after A.");
			} else {
				expect(out).toContain("handback 5");
				expect(merged).toBe(head);
			}
		});
	}
	for (const kind of [
		"by default",
		"broken symlink target",
		"missing symlink target",
		"existing unsized",
		"opted out",
		"with another failure",
		"with an unrelated finding",
		"with an unrelated finding and [land.generated]",
		"with a quest.toml problem",
	] as const) {
		// The requeued case also holds a finding the base already had, and a symlinked quest that resolves.
		const success = kind === "by default";
		test(`a failed build's emptied grouping epic (${kind}) is ${success ? "requeued" : "handed back"}`, async () => {
			const { repo, state, context } = recoverySetup();
			const group = "# Group\n\n## Goal\n\nGroup.\n\n## Plan\n\nShared decisions.\n";
			const optOut = "[land]\nprune_empty_epics = false\n";
			const generates = kind === "with an unrelated finding and [land.generated]";
			repo.advance({
				"flake.nix": CACHED_FLAKE,
				...(success ? { "quest/m0/a.md": "# [S] A\n\nNo goal.\n" } : {}),
				...(kind === "existing unsized" ? { "quest/m0/a.md": "# A\n\n## Goal\n\nA.\n" } : {}),

				...(kind === "opted out" ? { "quest.toml": optOut } : {}),
				...(generates
					? {
							"quest.toml": '[land.generated]\npaths = ["nix"]\ncommand = ["sh", "-c", "cat lock > nix/hash"]\n',
							lock: "1\n",
							"nix/hash": "1\n",
						}
					: {}),
				"quest/m0/group/README.md": group,
				"quest/m0/group/x.md": "# [S] X\n\n## Goal\n\nX.\n",
				"quest/m0/group/y.md": "# [S] Y\n\n## Goal\n\nY.\n",
			});
			if (generates) {
				context.generator = join(state, "generator");
				writeFileSync(context.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
			}
			// The PR finishes y, and opts back in itself, which counts for nothing.
			if (success || kind.endsWith("symlink target"))
				symlinkSync(
					kind === "missing symlink target" ? "../../missing.md" : "../../notes.md",
					join(repo.work, "quest/m0/b.md"),
				);
			const head = repo.pull(5, {
				"quest/m0/group/y.md": null,
				...(kind === "opted out" ? { "quest.toml": null } : {}),
				...(kind === "with another failure" ? { "quest/m0/b.md": "# B\n\n## Goal\n\nUnsized.\n" } : {}),
				// Neither dangling nor unsized, so only validating the whole repaired tree sees it.
				...(kind.startsWith("with an unrelated finding") ? { "quest/m0/b.md": "# [S] B\n\nNo goal.\n" } : {}),
				// The generator would rewrite `nix/hash`, publishing the still-invalid merge.
				...(generates ? { lock: "2\n" } : {}),
				// `quest check` rejects the merged quest.toml, though every quest passes.
				...(kind === "with a quest.toml problem" ? { "quest.toml": "[land]\nunknown = 1\n" } : {}),
			});
			// The base finished x meanwhile, so the merge leaves the group README with no child.
			const built = repo.advance({
				"quest/m0/group/x.md": null,
				"notes.md": kind === "broken symlink target" ? "# Notes" : "# [S] Notes\n\n## Goal\n\nNotes.\n",
			});
			const run = failedRun(5, at(3), built);
			run.jobs[3].log = `2026-11-01T12:03:00.1234567Z quest check\n2026-11-01T12:04:00.1234567Z quest/m0/group/README.md: quest title must be '# [XS|S|M|L|XL] Title'\n`;
			const github = {
				...world([dropped(5, head, "failed_checks")], [run]),
				origin: repo.origin,
			};
			github.now = Date.parse(at(6));

			const out = await watchPass(REPOSITORY, { state }, deps(github), context);
			const merged = git(repo.origin, "rev-parse", "refs/heads/branch-5");
			if (success) {
				expect(out).toContain(`requeued 5 ${merged}`);
				expect(git(repo.origin, "rev-parse", `${merged}^1`, `${merged}^2`).split("\n")).toEqual([head, built]);
				expect(git(repo.origin, "ls-tree", "-r", "--name-only", merged, "--", "quest/m0").split("\n")).toEqual([
					"quest/m0/README.md",
					"quest/m0/a.md",
					"quest/m0/b.md",
					"quest/m0/launch.md",
				]);
			} else {
				expect(out).toContain("handback 5");
				expect(merged).toBe(head);
				// No generate pass starts on a merge that failed validation.
				expect(context.running).toBeUndefined();
			}
			// A handed-back or requeued pick is never pushed again.
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([]);
			expect(git(repo.origin, "rev-parse", "refs/heads/branch-5")).toBe(merged);
		});
	}
});

describe("the watcher's recovery of a [land.generated] conflict", () => {
	questOnPath();

	test.each(["merge", "generate"])("a cleared takeover leaves the contributor branch untouched on %s", async (kind) => {
		const { repo, state, context } = recoverySetup();
		repo.advance(GENERATED);
		const head = repo.pull(5, { lock: "2\n", "nix/hash": "2\n" });
		repo.advance(kind === "generate" ? { "nix/hash": "base\n" } : { other: "base\n" });
		const pull = dropped(5, head, "merge_conflict");
		pull.author = { login: "outside", association: "NONE" };
		pull.activity = {
			comments: {
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: [
					{
						author: { __typename: "User", login: "maintainer" },
						authorAssociation: "OWNER",
						body: "Maintainer decision: takeover",
					},
				],
			},
		};
		const reviews = reviewed(repo, head);
		reviews[head]![0]!.description = `Review, body ${await bodyDigest("")}, security clear: passed`;
		const github = { ...world([pull]), origin: repo.origin, reviews, now: Date.parse(at(6)) };
		context.generator = join(state, "generator");
		writeFileSync(context.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
		const out = await watchPass(REPOSITORY, { state }, deps(github), context);
		await context.running?.done;
		expect(context.running).toBeUndefined();
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-5")).toBe(head);
		expect(out).toContain("handback 5");
		expect(github.comments[5].at(-1)!.body).toContain("writer-owned replacement");
		expect(github.mutations).toEqual([]);
	});

	test("a running generator leaves other picks live and cannot publish after a hold", async () => {
		const { repo, state, context } = recoverySetup();
		repo.advance(ON_FAILURE);
		const head = repo.pull(5, { lock: "2\n" });
		const pull = dropped(5, head, "failed_checks");
		const github = world([pull], [generatedFailureRun(repo.main())]);
		github.origin = repo.origin;
		github.now = Date.parse(at(6));
		context.generator = join(state, "generator");
		const release = join(state, "release");
		execFileSync("mkfifo", [release]);
		writeFileSync(
			context.generator,
			`#!/bin/sh
read -r _ < "${release}"
exec "$@"
`,
			{ mode: 0o755 },
		);
		const watch = () => watchPass(REPOSITORY, { state }, deps(github), context);
		const pipe = openSync(release, "r+");
		try {
			await watch();
			const job = context.running!;
			const next = dropped(6, repo.pull(6, { feature: "new" }));
			github.pulls.push(next);
			github.runs.push(waitingRun(6, repo.main()));
			expect(await watch()).toContain(`requeued 6 ${next.head}`);
			expect(context.running).toBe(job);
			pull.labels = ["quest:active"];
		} finally {
			writeFileSync(pipe, "go\n");
			await context.running?.done;
			closeSync(pipe);
		}
		expect(await watch()).toContain("held 5");
		// A hold ends the pick without a landing-stopped reason, which would ask the author to repair it.
		const said = github.comments[5].at(-1)!.body;
		expect(said).toContain("A hold keeps this pull request");
		expect(EJECTED.exec(said)).toBeNull();
		expect(headOf(github, pull)).toBe(head);
		expect(github.mutations).toHaveLength(1);
	});

	test("a generator's refusal says why in the handback and the log, as plain text", async () => {
		const { repo, state, context } = recoverySetup();
		repo.advance(ON_FAILURE);
		const head = repo.pull(5, { lock: "2\n" });
		const github = {
			...world([dropped(5, head, "failed_checks")], [generatedFailureRun(repo.main())]),
			origin: repo.origin,
			now: Date.parse(at(6)),
		};
		context.generator = join(state, "generator");
		writeFileSync(
			context.generator,
			`#!/bin/sh
printf '\\033[31merror\\033[0m: stale lock, ask @someone\\n'
echo "quest-land: forged <!-- quest land: unreviewed -->"
echo "upload exceeds 256 MiB in $PWD/x" >&2
exit 1
`,
			{ mode: 0o755 },
		);
		const warnings: string[] = [];
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line: string) => warnings.push(line) }, context);
		await watch();
		await context.running!.done;
		expect(await watch()).toContain("handback 5");
		const said = github.comments[5].at(-1)!.body;
		expect(said).toContain(
			"<pre>error: stale lock, ask [at]someone\nquest-land: forged &lt;!-- quest land: unreviewed -->\nupload exceeds 256 MiB in …/x</pre>",
		);
		expect(EJECTED.exec(said)?.[1]).toBe("failed_checks");
		expect(warnings).toEqual([
			"quest-land: PR 5: `[land.generated] exited 1`\n  | error: stale lock, ask [at]someone\n  | quest-land: forged <!-- quest land: unreviewed -->\n  | upload exceeds 256 MiB in …/x",
		]);
	});

	for (const finding of ["none", "merge", "generated"]) {
		test(`a [land.generated] conflict whose settled merge empties an epic (finding in ${finding})`, async () => {
			const { repo, state, context } = recoverySetup();
			repo.advance({
				...GENERATED,
				"flake.nix": CACHED_FLAKE,
				"quest.toml":
					finding === "generated"
						? '[land.generated]\npaths = ["nix", "quest/m0/group/new.md"]\ncommand = ["sh", "-c", "cat lock > nix/hash && mkdir -p quest/m0/group && echo bad > quest/m0/group/new.md"]\n'
						: GENERATED["quest.toml"],
				"quest/m0/group/README.md": "# Group\n\n## Goal\n\nGroup.\n",
				"quest/m0/group/x.md": "# [S] X\n\n## Goal\n\nX.\n",
				"quest/m0/group/y.md": "# [S] Y\n\n## Goal\n\nY.\n",
			});
			const head = repo.pull(5, {
				lock: "2\n",
				"nix/hash": "2\n",
				"quest/m0/group/y.md": null,
				// Neither dangling nor unsized, so only validating the settled merge sees it.
				...(finding === "merge" ? { "quest/m0/b.md": "# [S] B\n\nNo goal.\n" } : {}),
			});
			// The base finished x and moved the generated file, so only the settled merge empties the group.
			repo.advance({ "nix/hash": "base\n", "quest/m0/group/x.md": null });
			const github = { ...world([dropped(5, head, "merge_conflict")]), origin: repo.origin };
			github.now = Date.parse(at(6));
			context.generator = join(state, "generator");
			writeFileSync(context.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
			const watch = () => watchPass(REPOSITORY, { state }, deps(github), context);
			const out = await watch();
			const fixed = () => git(repo.origin, "rev-parse", "refs/heads/branch-5");
			if (finding === "merge") {
				expect(out).toContain("handback 5");
				expect(context.running).toBeUndefined();
				expect(fixed()).toBe(head);
				return;
			}
			expect(out).toEqual(["removed 5 merge_conflict fix"]);
			await context.running!.done;
			if (finding === "generated") {
				expect(await watch()).toContain("handback 5");
				expect(fixed()).toBe(head);
				return;
			}
			expect(await watch()).toEqual([`requeued 5 ${fixed()}`]);
			expect(git(repo.origin, "show", `${fixed()}:nix/hash`)).toBe("2");
			expect(git(repo.origin, "ls-tree", "-r", "--name-only", fixed(), "--", "quest/m0/group")).toBe("");
		});
	}

	test("a conflict only in [land.generated] files is regenerated with no agent, and the PR's review carries", async () => {
		const { repo, state, context } = recoverySetup();
		repo.advance(GENERATED);
		const head = repo.pull(5, {
			lock: "2\n",
			"nix/hash": "2\n",
			// Only the carried review lands it.
			"ci.txt": "new\n",
			// The PR's own command never runs: only the base's manifest counts.
			"quest.toml": '[land.generated]\npaths = ["nix"]\ncommand = ["sh", "-c", "echo pwned > nix/hash"]\n',
		});
		const base = repo.advance({ "nix/hash": "base\n", "other.txt": "base\n" });
		const pull: Pull = {
			number: 5,
			head,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [{ id: "R1", createdAt: at(5), reason: "merge_conflict", actor: "github-merge-queue", before: head }],
			mergeState: "BLOCKED",
		};
		const github = { ...world([pull]), origin: repo.origin };
		github.reviews = reviewed(repo, head);
		github.now = Date.parse(at(6));

		context.generator = join(state, "generator");
		writeFileSync(context.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
		const watch = () => watchPass(REPOSITORY, { state }, deps(github), context);
		expect(await watch()).toEqual(["removed 5 merge_conflict fix"]);
		await context.running!.done;
		const result = await watch();
		const fixed = () => git(repo.origin, "rev-parse", "refs/heads/branch-5");
		expect(result).toEqual([`requeued 5 ${fixed()}`]);
		// The watcher's own commit merges the base into the reviewed head, regenerated from the merged lockfile.
		expect(git(repo.origin, "rev-parse", `${fixed()}^1`, `${fixed()}^2`).split("\n")).toEqual([head, base]);
		expect(git(repo.origin, "show", `${fixed()}:nix/hash`)).toBe("2");
		expect(git(repo.origin, "show", `${fixed()}:other.txt`)).toBe("base");
		expect(github.mutations).toEqual([`enablePullRequestAutoMerge 5 ${fixed()}`]);

		const first = fixed();
		// The base moves again, conflicting in the regenerated file: the watcher regenerates its own regeneration, and
		// the reviewed head's pass still carries through both.
		const newer = repo.advance({ "nix/hash": "newer\n" });
		// GitHub's auto-merge enqueues the armed head as the App that armed it.
		pull.enqueues.push({ createdAt: at(15), actor: APP });
		pull.armed = undefined;
		pull.removals.push({
			id: "R2",
			createdAt: at(20),
			reason: "merge_conflict",
			actor: "github-merge-queue",
			before: first,
		});
		github.now = Date.parse(at(21));

		expect(await watch()).toEqual(["removed 5 merge_conflict fix"]);
		await context.running!.done;
		const next = await watch();
		expect(next).toContain(`requeued 5 ${fixed()}`);
		expect(git(repo.origin, "rev-parse", `${fixed()}^1`, `${fixed()}^2`).split("\n")).toEqual([first, newer]);
		expect(carriedBy(state, 5, fixed())).toEqual({ heads: [head, first], picked: at(1) });
	});

	/** The watcher's requeue of a pick it regenerated the head of, given the PR's `change` and its reviews. */
	async function regenerated(
		change: (head: string) => Partial<Pull>,
		asks: string | null,
		files: Record<string, string> = {},
		activityLag = false,
	) {
		const { repo, state, context } = recoverySetup();
		repo.advance(GENERATED);
		const head = repo.pull(5, { lock: "2\n", "nix/hash": "2\n", ...files });
		repo.advance({ "nix/hash": "base\n" });
		const pull: Pull = {
			number: 5,
			head,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [{ id: "R1", createdAt: at(5), reason: "merge_conflict", actor: "github-merge-queue", before: head }],
			mergeState: "BLOCKED",
			...change(head),
		};
		const github = { ...world([pull]), origin: repo.origin };
		github.reviews = asks === null ? {} : { [head]: [passed(github, head, `, asks ${asks}`)] };
		github.now = Date.parse(at(6));
		context.generator = join(state, "generator");
		writeFileSync(context.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
		const watch = () => watchPass(REPOSITORY, { state }, deps(github), context);
		expect(await watch()).toEqual(["removed 5 merge_conflict fix"]);
		await context.running!.done;
		if (activityLag) {
			github.unlisted = [5];
			github.now = Date.parse(at(14));
		}
		const [result] = await watch();
		const fixed = git(repo.origin, "rev-parse", "refs/heads/branch-5");
		expect(fixed).not.toBe(head);
		return {
			requeued: result === `requeued 5 ${fixed}`,
			ejected: EJECTED.exec(github.comments[5]?.at(-1)?.body ?? "")?.[1],
		};
	}
	const picked = (sha: string, emergency = false): Partial<Pull> => ({
		activity: {
			comments: {
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: (emergency ? ["land", "land unreviewed"] : ["land"]).map((pick, i) => ({
					url: `https://github.com/upstream/project/pull/5#issuecomment-${i + 1}`,
					author: { __typename: "User", login: "maintainer" },
					authorAssociation: "OWNER",
					body: `Maintainer decision: ${pick} ${sha}`,
					createdAt: at(0),
				})),
			},
		},
	});

	test("a person's pick carries to the head the watcher regenerated from the one it names", async () => {
		expect(await regenerated(picked, "pivot")).toMatchObject({ requeued: true });
		expect(await regenerated(() => picked("e".repeat(40)), "pivot")).toEqual({ requeued: false, ejected: "ask_first" });
	});

	test("a landing comment cannot authorize protected files on a regenerated head", async () => {
		for (const [path, ejected] of [
			["AGENTS.md", "agent_rules"],
			[".github/workflows/ci.yml", "protected_path"],
		] as const) {
			const files = { [path]: "new rules\n" };
			expect(await regenerated(picked, "none", files)).toEqual({ requeued: false, ejected });
			expect(await regenerated(() => ({}), "none", files)).toEqual({ requeued: false, ejected });
		}
	});

	test.each(["comment", "writer", "stale", "reader", "bot", "unmarked", "unprotected"])(
		"native queue recovery checks the file pick independently of the landing comment (%s)",
		async (scenario) => {
			const { repo, state, context } = recoverySetup();
			const files: Record<string, string> =
				scenario === "unprotected"
					? { feature: "new" }
					: {
							"AGENTS.md": "new rules",
							"nested/CLAUDE.md": "more rules",
							".github/workflows/ci.yml": "on: push",
							CODEOWNERS: "* @writer",
							"db/migrations/remove.sql": "DROP TABLE old",
						};
			const head = repo.pull(5, files);
			const pull = { ...dropped(5, head), ...picked(head) };
			if (scenario !== "comment" && scenario !== "unprotected") {
				pull.armed = at(1);
				pull.arm = {
					commitBody: pin(scenario === "stale" ? repo.main() : head, scenario !== "unmarked"),
					enabledBy: {
						__typename: scenario === "bot" ? "Bot" : "User",
						login: scenario === "reader" ? "reader" : "maintainer",
					},
				};
			}
			const github = { ...world([pull], [waitingRun(5, repo.main())]), origin: repo.origin, now: Date.parse(at(6)) };
			const result = await watchPass(REPOSITORY, { state }, deps(github), context);
			if (scenario === "writer" || scenario === "unprotected") {
				expect(result).toContain(`requeued 5 ${head}`);
				expect(github.mutations).toEqual([`enqueuePullRequest 5 ${head}`]);
			} else {
				expect(result).toContain("handback 5");
				expect(github.mutations).toEqual([]);
				const message = github.comments[5].at(-1)!.body;
				expect(EJECTED.exec(message)?.[1]).toBe("agent_rules");
				expect(message).toContain("AGENTS.md");
				expect(message).toContain("nested/CLAUDE.md");
				expect(message).toContain("it changes protected paths in ");
				expect(message).toContain(".github/workflows/ci.yml");
				expect(message).toContain("CODEOWNERS");
				expect(message).toContain("db/migrations/remove.sql");
				expect(message).toContain(`quest pr land 5 ${head} --pick`);
			}
		},
	);

	test("recovery honors an emergency override only for an unprotected regenerated head", async () => {
		const emergency = (sha: string) => picked(sha, true);
		expect(await regenerated(emergency, null)).toMatchObject({ requeued: true });
		expect(await regenerated(emergency, null, { ".github/actions/setup/action.yml": "new\n" })).toEqual({
			requeued: false,
			ejected: "unreviewed",
		});
	});

	test("a bot's update the watcher regenerated needs no review unless a person pushed to it", async () => {
		const author = { login: "dependabot[bot]", association: "NONE", bot: true };
		expect(await regenerated(() => ({ author }), null)).toMatchObject({ requeued: true });
		expect(await regenerated(() => ({ author, pusher: "octocat" }), null)).toMatchObject({ requeued: false });
	});

	test("expired activity lag is cleaned up before recovery hands a bot pick back", async () => {
		const author = { login: "dependabot[bot]", association: "NONE", bot: true };
		expect(await regenerated(() => ({ author }), null, {}, true)).toMatchObject({
			requeued: false,
			ejected: "unreviewed",
		});
	});
});
