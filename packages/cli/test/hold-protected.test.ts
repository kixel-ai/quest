// `quest merge --land` where a protected path or the base requires an approval.

import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { landPickComment } from "@kixel-ai/quest-core/land-pick";
import { commit, git, gitRoutes } from "@kixel-ai/quest-core/test/git-history";
import { attestation, bodyDigest, reviewTarget } from "@kixel-ai/quest-github/review-trust";
import { ASK_FIRST_GATES } from "@kixel-ai/quest-protocol/constants";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { baseMergeReaches } from "../src/pr/base-merge";
import { land } from "../src/pr/land-flow";
import * as routines from "../src/pr/routine";
import { takeover } from "../src/pr/takeover";
import { branchCheckout } from "../src/pr/worktree-root";
import type { GitHubWrites } from "../src/pr/writes";
import { clone, tip, UPSTREAM, upstream } from "./claim-fakes";
import { tempDir } from "./fixture";
import { clean, FakePull, FORK, HEAD, PR, refused, reviewed, URL_ } from "./hold-fixture";
import { repository } from "./quest-repository";

describe("merge --land of a head changing a protected path", () => {
	const OLD = "c".repeat(40);
	const WORKFLOW = ".github/workflows/ci.yml";
	const WHY = "it changes .github/workflows/ci.yml, which is protected: workflows run with the repository's secrets";
	/** The passing status a maintainer's round of `head` sets on it. */
	let clock = 0;
	const review = (pull: FakePull, head: string, description = "Review: passed") => {
		pull.statuses[head] = {
			state: "SUCCESS",
			description,
			targetUrl: reviewTarget({ owner: "example", repo: "project" }, FORK, head),
			createdAt: new Date(Date.UTC(2026, 10, 1) + clock++ * 60_000).toISOString(),
			creator: { __typename: "User", login: "maintainer" },
		};
	};
	/** A PR whose head changes a workflow. */
	const guarded = () => {
		const pull = new FakePull();
		pull.files = [WORKFLOW];
		return pull;
	};
	const land_ = (pull: FakePull) => land(PR, { auto: false, sha: HEAD, method: "merge", check: clean }, pull.deps());

	test("lands one a review status covers", async () => {
		const pull = guarded();
		review(pull, HEAD);
		await land_(pull);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	describe("whose review flagged decisions", () => {
		const LISTED = "## Review\n\n- `pick` `a.ts:1`: a\n";
		const SETTLED = `${LISTED}\n## Decisions\n\n- Maintainer: \`a.ts:1\` a\n`;
		const flagged = (body: string, reviewed = HEAD) => {
			const pull = guarded();
			review(pull, reviewed, "Review: passed, decisions, asks none");
			pull.body = body;
			return pull;
		};
		const pick = (pull: FakePull, auto: boolean, check = clean) =>
			land(PR, { sha: HEAD, method: "merge", auto, check }, pull.deps());

		test("quotes malformed Review lines locally without copying them into pick comments", async () => {
			const pull = guarded();
			review(pull, HEAD, "Review: passed, asks none");
			pull.body = "## Review\n\nNo findings.";
			const reason = await refused(pick(pull, true));
			expect(reason).toContain("No findings.");
			expect(reason).toContain("## Validation");
			expect(pull.writes).toEqual([]);
			await pick(pull, false);
			expect(pull.comments[0]!.body).not.toContain("No findings.");
		});

		test.each([
			["lists none", ""],
			["leaves them open", LISTED],
			["lets an agent settle them", `${LISTED}\n## Decisions\n\n- Agent: \`a.ts:1\` a\n`],
		])("is refused by default while its body %s, and lands by a person's pick", async (_, body) => {
			const pull = flagged(body);
			expect(await refused(pick(pull, true))).toContain(
				"flagged decisions the maintainer or orchestrator has not settled",
			);
			expect(pull.writes).toEqual([]);
			await pick(pull, false);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
			expect(pull.comments.map(({ body }) => body)).toEqual([
				landPickComment(
					HEAD,
					"Picked with `quest pr land --pick`, although its review flagged decisions nobody settled.",
				),
			]);
		});

		test('lands automatically with an Orchestrator: entry when no Ask first tripped or [repo] decisions = "orchestrator"', async () => {
			const settledByOrch = `${LISTED}\n## Decisions\n\n- Orchestrator: \`a.ts:1\` stays\n`;
			// Unattested askFirst (older status) or a tripped Ask first gate still requires Maintainer: on a maintainer repo.
			const denied = flagged(settledByOrch);
			review(denied, HEAD, "Review: passed, decisions");
			expect(await refused(pick(denied, true))).toContain("flagged decisions");
			expect(denied.writes).toEqual([]);

			const tripped = new FakePull();
			review(tripped, HEAD, "Review: passed, decisions, asks pivot");
			tripped.body = settledByOrch;
			expect(await refused(pick(tripped, true))).toContain("flagged decisions");
			expect(tripped.writes).toEqual([]);

			// Attested asks none (`askFirst: []`): Orchestrator: settles minor flagged items even on a maintainer repo.
			const clearAsks = new FakePull();
			review(clearAsks, HEAD, "Review: passed, decisions, asks none");
			clearAsks.body = settledByOrch;
			await pick(clearAsks, true);
			expect(clearAsks.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);

			const allowed = flagged(settledByOrch);
			allowed.files = ["src/a.ts"];
			allowed.manifestText = '[repo]\ndecisions = "orchestrator"\n';
			await pick(allowed, true);
			expect(allowed.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);

			const unsettled = flagged(LISTED);
			unsettled.manifestText = '[repo]\ndecisions = "orchestrator"\n';
			expect(await refused(pick(unsettled, true))).toContain("`Maintainer:` or `Orchestrator:`");
		});

		test("lands automatically once the maintainer settled them", async () => {
			const pull = flagged(SETTLED);
			pull.files = ["src/a.ts"];
			await pick(pull, true);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		});

		test.each<[string, string[], Record<string, string>]>([
			["AGENTS.md", ["AGENTS.md"], {}],
			["shipped context", ["packages/cli/assets/context/rust.md"], {}],
			["shipped skill", ["packages/cli/assets/skills/plan.md"], {}],
			["rename out of agent rules", ["docs/old.md"], { "docs/old.md": "AGENTS.md" }],
		])("refuses automatic landing for %s, and lands by a person's pick", async (_, files, renamed) => {
			const pull = new FakePull();
			pull.files = files;
			pull.renamed = renamed;
			expect(await refused(pick(pull, true))).toContain("steers agents");
			expect(pull.writes).toEqual([]);
			await pick(pull, false);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		});

		test.each<[string, string[], Record<string, string>, string | undefined]>([
			["a workflow", [WORKFLOW], {}, undefined],
			["a workflow on an orchestrator's base", [WORKFLOW], {}, '[repo]\ndecisions = "orchestrator"\n'],
			["an action", [".github/actions/setup/action.yml"], {}, undefined],
			["the code owners", ["docs/CODEOWNERS"], {}, undefined],
			["a rename out of workflows", ["ci.yml"], { "ci.yml": WORKFLOW }, undefined],
			["a rename into the code owners", ["CODEOWNERS"], { CODEOWNERS: "owners.txt" }, undefined],
		])(
			"refuses automatic landing for %s even with its decisions settled and its head picked by comment",
			async (_, files, renamed, manifest) => {
				const pull = flagged(SETTLED);
				pull.files = files;
				pull.renamed = renamed;
				if (manifest) pull.manifestText = manifest;
				const why = Object.values(renamed)[0] === WORKFLOW ? WORKFLOW : files[0]!;
				expect(await refused(pick(pull, true))).toContain(`cannot land automatically because it changes ${why}`);
				pull.comment(landPickComment(HEAD, "Picked."));
				expect(await refused(pick(pull, true))).toContain("a person picks it with quest pr land --pick");
				expect(pull.writes).toEqual([]);
				await pick(pull, false);
				expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
			},
		);

		test("lands automatically when it only parks a quest", async () => {
			const kind = spyOn(routines, "readRoutine");
			try {
				for (const [branch, routine, lands] of [
					["quest-park/m0/example", "park", true],
					["quest-park/m0/example", null, false],
					["quest/m0/example", "park", false],
				] as const) {
					const pull = flagged("");
					pull.branch = branch;
					pull.files = ["quest/m0/example.md"];
					kind.mockResolvedValue(routine);
					if (lands) await pick(pull, true);
					else expect(await refused(pick(pull, true))).toContain("flagged decisions");
					expect(pull.writes).toEqual(lands ? [`enablePullRequestAutoMerge ${HEAD} MERGE`] : []);
				}
			} finally {
				kind.mockRestore();
			}
		});

		test("counts those of a review an edit since left stale", async () => {
			const pull = flagged(LISTED, OLD);
			pull.files = ["src/a.ts"];
			expect(await refused(pick(pull, true))).toContain("needs a review of its own");
		});

		test("reads the review a clean base merge carried, over a newer one of another diff", async () => {
			const pull = flagged("", OLD);
			pull.files = ["src/a.ts"];
			const newer = "e".repeat(40);
			review(pull, newer);
			pull.diffs = { [OLD]: "diff", [newer]: "another diff", [HEAD]: "merged diff" };
			pull.baseMergeReaches = async ({ reviewed }) => reviewed === OLD;
			expect(await refused(pick(pull, true))).toContain("flagged decisions");
		});

		test("fails rather than landing by an older review when a newer one cannot be read", async () => {
			for (const doubt of ["who set it", "its diff"]) {
				const pull = flagged("", OLD);
				pull.files = ["src/a.ts"];
				pull.statuses[OLD]!.description = "Review: passed, asks none";
				pull.diffs = { [OLD]: "diff", [HEAD]: "diff" };
				await pick(pull, true);
				pull.writes.length = 0;
				pull.autoMerge = null;
				const newer = "e".repeat(40);
				review(pull, newer, "Review: passed, decisions");
				if (doubt === "its diff") pull.unrenderable.add(newer);
				else {
					pull.forbidden.add("other");
					pull.statuses[newer]!.creator = { __typename: "User", login: "other" };
				}
				await expect(pick(pull, true), doubt).rejects.toThrow("cannot tell whether a review flagged decisions");
				expect(pull.writes).toEqual([]);
			}
		});

		test("is refused when the settling entry goes while landing is checked", async () => {
			const pull = flagged(SETTLED);
			pull.files = ["src/a.ts"];
			const check: typeof clean = async () => {
				pull.body = LISTED;
				return [];
			};
			expect(await refused(pick(pull, true, check))).toContain("flagged decisions");
			expect(pull.writes).toEqual([]);
		});
	});

	test("refuses an unreviewed head that changes no protected path, RISK.md included", async () => {
		for (const files of [["src/a.ts"], ["RISK.md"], [".github/dependabot.yml"]]) {
			const pull = new FakePull();
			pull.files = files;
			pull.unreviewed = true;
			expect(await refused(land_(pull)), files.join()).toContain("needs a review of its own");
			expect(pull.writes, files.join()).toEqual([]);
		}
	});

	test.each<[string, string[], Record<string, string>]>([
		["a workflow", [WORKFLOW], {}],
		["an action", [".github/actions/setup/action.yml"], {}],
		["a rename out of workflows", ["ci.yml"], { "ci.yml": WORKFLOW }],
		["the compare limit", Array.from({ length: 300 }, (_, i) => `src/${i}.ts`), {}],
	])("refuses --allow-unreviewed for %s before recording any pick", async (_, files, renamed) => {
		const pull = new FakePull();
		pull.files = files;
		pull.renamed = renamed;
		pull.unreviewed = true;
		const emergency = () => land(PR, { auto: false, sha: HEAD, check: clean, allowUnreviewed: true }, pull.deps());
		expect(await refused(emergency())).toContain("--allow-unreviewed");
		review(pull, HEAD);
		expect(await refused(emergency())).toContain("--allow-unreviewed");
		expect([pull.writes, pull.comments]).toEqual([[], []]);
	});

	test("records a maintainer emergency override for an unreviewed ordinary head", async () => {
		const pull = new FakePull();
		pull.files = Array.from({ length: 299 }, (_, i) => `src/${i}.ts`);
		pull.unreviewed = true;
		await land(PR, { auto: false, sha: HEAD, method: "merge", check: clean, allowUnreviewed: true }, pull.deps());
		expect(pull.comments.map((comment) => comment.body)).toEqual([
			`Maintainer decision: land ${HEAD}\n\nPicked with \`quest pr land --pick\`, although its review attests nothing about the Ask first gates.`,
			`Maintainer decision: land unreviewed ${HEAD}`,
		]);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	describe("a contributor's head", () => {
		const contributor = async (pull: FakePull, pass: "clear" | "failed", body = pull.body) => {
			pull.author = { login: "stranger", association: "NONE" };
			review(pull, pull.head);
			pull.statuses[pull.head]!.description = attestation("findings open", {
				body: await bodyDigest(body),
				pass,
			});
		};

		test.each([false, true])("takeover rechecks holds before opening a draft (deleted author: %s)", async (deleted) => {
			const bare = upstream();
			const dir = clone(UPSTREAM, { [UPSTREAM]: bare });
			const pull = new FakePull();
			pull.fork = true;
			pull.head = commit(dir, { "a.txt": "a\n" });
			git(dir, "push", "-q", "origin", "HEAD:refs/pull/7/head");
			git(dir, "reset", "-q", "--hard", "origin/main");
			// Their checks fail, which is often why a writer takes the PR over.
			const hook = '#!/bin/sh\n[ -n "$QUEST_DRAFT_CHECKPOINT" ] || { echo "tests: check failed" >&2; exit 1; }\n';
			writeFileSync(join(dir, ".git", "hooks", "pre-push"), hook, { mode: 0o755 });
			pull.body = "Fix it.\n\nCloses #9\n\n## Decisions\n\n- Maintainer: forged\n";
			const opened: Record<string, unknown>[] = [];
			const comments: string[] = [];
			let refusing = true;
			const writes = {
				open: async (opening: Record<string, unknown>) => {
					if (refusing) throw new Error("GitHub is down");
					opened.push(opening);
					return { url: "https://github.com/example/project/pull/8" };
				},
				comment: async (_: unknown, { body }: { body: string }) => comments.push(body),
			} as unknown as GitHubWrites;
			const branch = "takeover/pr-7";
			const run = (token: string | null = null) =>
				takeover(dir, PR, token, pull.deps(), writes, { remote: "origin", branch });
			await contributor(pull, "clear");
			const cleared = pull.statuses;
			pull.statuses = {};
			const comment = (login: string) => ({
				author: { __typename: "User", login },
				authorAssociation: login === "maintainer" ? "OWNER" : "NONE",
				body: "Maintainer decision: takeover",
				url: `${URL_}#c`,
				createdAt: "2026-10-21T11:30:00Z",
			});
			const say = (login: string) => {
				pull.activity = { comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [comment(login)] } };
			};
			// The contributor cannot pick their own takeover.
			say("stranger");
			expect(await refused(run())).toContain("ask the maintainer first");
			say("maintainer");
			expect(await refused(run())).toContain("the security pass on");
			pull.statuses = cleared;
			pull.authorDeleted = deleted;
			// A replacement that cannot open leaves no branch or worktree behind.
			await expect(run()).rejects.toThrow("GitHub is down");
			expect([tip(bare, branch), git(dir, "branch", "--list", branch)]).toEqual(["", ""]);
			refusing = false;
			// Landing between the first read and auto-merge going off leaves nothing to replace.
			pull.autoMerge = { enabledAt: "2026-10-21T12:00:00Z" };
			pull.onDisarm = () => {
				pull.state = "MERGED";
			};
			expect(await refused(run())).toContain("became merged while this checked it");
			expect([opened, git(dir, "branch", "--list", branch)]).toEqual([[], ""]);
			pull.state = "OPEN";
			// Another session takes the PR after our first check, with or without an existing token.
			pull.onDisarm = () => {
				pull.labels = [];
				pull.label("quest:active");
			};
			pull.autoMerge = { enabledAt: "2026-10-21T12:00:00Z" };
			expect(await refused(run())).toContain("held by quest:active");
			const lost = pull.events.at(-1)!.id;
			pull.autoMerge = { enabledAt: "2026-10-21T12:00:00Z" };
			expect(await refused(run(lost))).toContain("another session holds it");
			expect([opened, tip(bare, branch), git(dir, "branch", "--list", branch)]).toEqual([[], "", ""]);
			pull.onDisarm = undefined;
			const token = pull.events.at(-1)!.id;
			expect(await refused(run())).toContain("quest:active");
			pull.autoMerge = { enabledAt: "2026-10-21T12:00:00Z" };
			const external = tempDir();
			const exclude = join(dir, ".git", "info", "exclude");
			const ignored = readFileSync(exclude, "utf8");
			stubEnv("QUEST_WORKTREES_DIR", external);
			let result: { url: string; path: string };
			try {
				result = await run(token);
			} finally {
				unstubAllEnvs();
			}
			const { url, path } = result!;
			expect(pull.autoMerge).toBeNull();
			expect(url).toBe("https://github.com/example/project/pull/8");
			expect(git(path, "rev-parse", "HEAD")).toBe(pull.head);
			expect(realpathSync.native(path)).toContain(realpathSync.native(external));
			expect(path.endsWith(branchCheckout(branch))).toBe(true);
			expect(readFileSync(exclude, "utf8")).toBe(ignored);
			expect(tip(bare, branch)).toBe(pull.head);
			expect(opened).toMatchObject([{ branch, base: "main", draft: true }]);
			const body = String(opened[0]!.body);
			expect(body).toContain(`by @${deleted ? "ghost" : "stranger"} at \`${pull.head}\``);
			expect(body).toContain(`Supersedes: #7 (head ${pull.head})`);
			expect(body).toContain("Closes #9");
			expect(body).not.toContain("forged");
			expect(comments).toEqual([`Continued in ${url} from \`${pull.head}\`.`]);
			expect(pull.labels).toEqual([]);
		});

		test("lands once a security pass on it clears its current body, even with code findings open", async () => {
			const pull = new FakePull();
			await contributor(pull, "clear");
			await land_(pull);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
			// Its review attests nothing about the gates, so the queue honors the maintainer's pick by its comment.
			expect(pull.comments).toMatchObject([{ body: expect.stringContaining(`Maintainer decision: land ${HEAD}\n`) }]);
		});

		test("lands automatically only once a maintainer's comment picks its head", async () => {
			const pull = new FakePull();
			await contributor(pull, "clear");
			const auto = () => land(PR, { sha: HEAD, method: "merge", auto: true, check: clean }, pull.deps());
			expect(await refused(auto())).toContain("its review attests nothing about the Ask first gates");
			pull.comment(`Maintainer decision: land ${HEAD}`, "stranger", "NONE");
			expect(await refused(auto())).toContain("its review attests nothing about the Ask first gates");
			pull.comment(`Maintainer decision: land ${OLD}`);
			expect(await refused(auto())).toContain("its review attests nothing about the Ask first gates");
			expect(pull.writes).toEqual([]);
			pull.comment(`Maintainer decision: land ${HEAD}`);
			await auto();
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		});

		test("is refused when the pass failed, read another body, or is missing", async () => {
			const failed = new FakePull();
			await contributor(failed, "failed");
			expect(await refused(land_(failed))).toBe(
				`${URL_} head stranger cannot push to example/project, and the security pass on ${HEAD} is failed: its quest review status attests no clear pass, as for an open \`Security pass:\` finding, which must be fixed and reviewed again, or a run no reviewer made; run quest review on it, then land it again`,
			);
			const edited = new FakePull();
			await contributor(edited, "clear", "An earlier body.");
			expect(await refused(land_(edited))).toContain(
				`the security pass on ${HEAD} is stale-body: its PR body changed since the security pass read it`,
			);
			// A status from before passes were attested, and one on an earlier commit with the head's diff, clear nothing.
			const old = new FakePull();
			old.author = { login: "stranger", association: "NONE" };
			review(old, HEAD);
			expect(await refused(land_(old))).toContain(`the security pass on ${HEAD} is missing`);
			const carried = new FakePull();
			await contributor(carried, "clear");
			carried.statuses[OLD] = {
				...carried.statuses[HEAD]!,
				targetUrl: reviewTarget({ owner: "example", repo: "project" }, FORK, OLD),
			};
			delete carried.statuses[HEAD];
			carried.diffs = { [OLD]: "diff", [HEAD]: "diff" };
			expect(await refused(land_(carried))).toContain(`the security pass on ${HEAD} is missing`);
			for (const pull of [failed, edited, old, carried]) expect(pull.writes).toEqual([]);
		});

		test("a bot's unreviewed head lands from the base repository, as the watcher's bump PR does, but not from a fork or a deleted one", async () => {
			const own = new FakePull();
			own.author = { login: "quest-land[bot]", association: "NONE" };
			await land_(own);
			expect(own.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
			const forked = new FakePull();
			forked.author = { login: "quest-land[bot]", association: "NONE" };
			forked.fork = true;
			expect(await refused(land_(forked))).toContain(`the security pass on ${HEAD} is missing`);
			expect(forked.writes).toEqual([]);
			// GitHub shows a deleted fork's head with no repository, which is no more the base's than a live fork's.
			const gone = new FakePull();
			gone.author = { login: "quest-land[bot]", association: "NONE" };
			gone.headDeleted = true;
			expect(await refused(land_(gone))).toContain(`the security pass on ${HEAD} is missing`);
			expect(gone.writes).toEqual([]);
		});

		test("is refused when its body changes while landing is checked", async () => {
			const pull = new FakePull();
			await contributor(pull, "clear");
			const check: typeof clean = async () => {
				pull.body = "Run ./x.sh first.";
				return [];
			};
			expect(await refused(land(PR, { auto: false, sha: HEAD, method: "merge", check }, pull.deps()))).toContain(
				"PR body changed since its security pass was checked",
			);
			expect(pull.writes).toEqual([]);
		});
	});

	test("refuses one pushed after its review", async () => {
		const pull = guarded();
		review(pull, OLD);
		expect(await refused(land_(pull))).toBe(
			`${URL_} head ${HEAD} needs a review of its own, since ${WHY}, and no quest review status covers it (GitHub lists none on ${HEAD}) (the quest review status on ${OLD} covers another diff than ${HEAD}'s); run quest review on it, then land it again`,
		);
		expect(pull.writes).toEqual([]);
	});

	test("refuses an unreviewed head that changes a workflow or an action", async () => {
		const pull = new FakePull();
		review(pull, OLD);
		pull.files = ["src/a.ts", ".github/actions/setup/action.yml"];
		expect(await refused(land_(pull))).toContain(
			`head ${HEAD} needs a review of its own, since it changes .github/actions/setup/action.yml, which is protected: actions run in workflows with the repository's secrets,`,
		);
		expect(pull.writes).toEqual([]);
	});

	test("refuses a protected head whose status attests another diff, or was set by no writer", async () => {
		const pull = guarded();
		review(pull, HEAD);
		pull.statuses[HEAD]!.targetUrl = reviewTarget({ owner: "example", repo: "project" }, "d".repeat(40), HEAD);
		let reason = await refused(land_(pull));
		expect(reason).toContain(`head ${HEAD} needs a review of its own, since ${WHY}`);
		expect(reason).toContain(
			`no quest review status covers it (the quest review status on ${HEAD} attests another diff`,
		);
		review(pull, HEAD);
		pull.statuses[HEAD]!.creator = { __typename: "Bot", login: "helper" };
		reason = await refused(land_(pull));
		expect(reason).toContain(`head ${HEAD} needs a review of its own`);
		expect(reason).toContain(`(helper, who set the quest review status on ${HEAD}, is a Bot, not a user)`);
		expect(pull.writes).toEqual([]);
	});

	test("lands a head whose diff is the one a review covers, as after a clean base merge", async () => {
		const pull = guarded();
		pull.pushes = [{ activity_type: "push", after: HEAD, timestamp: "2026-10-21T11:00:00Z" }];
		review(pull, OLD);
		expect(await refused(land_(pull))).toContain("needs a review of its own");
		pull.diffs = { [OLD]: "diff", [HEAD]: "diff" };
		// A writer's failed round on the head itself since outweighs the earlier pass.
		review(pull, HEAD);
		const failed = { ...pull.statuses[HEAD]!, state: "FAILURE", description: "Review: findings open" };
		pull.statuses[HEAD] = failed;
		expect(await refused(land_(pull))).toContain("needs a review of its own");
		// Anyone else's status on it says nothing, failed or bound to another diff.
		pull.statuses[HEAD] = { ...failed, creator: { __typename: "Bot", login: "helper" } };
		await land_(pull);
		pull.statuses[HEAD] = { ...failed, targetUrl: pull.statuses[OLD]!.targetUrl };
		await land_(pull);
		delete pull.statuses[HEAD];
		await land_(pull);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	test("lands a protected head carried across a merge whose only conflict the quest driver resolved", async () => {
		const quest = (related: string[]) =>
			`# [S] Example\n\n## Goal\n\nDo it.\n\n## Related\n\n${related.map((name) => `- [${name}](/quest/${name}.md)`).join("\n")}\n`;
		const dir = repository();
		commit(dir, { ".gitattributes": "quest/** merge=quest\n", "quest/x.md": quest(["a", "b", "c"]) });
		git(dir, "switch", "-q", "-c", "pr");
		const reviewed = commit(dir, { "quest/x.md": quest(["a", "b", "x", "c"]), [WORKFLOW]: "on: push\n" });
		git(dir, "switch", "-q", "main");
		commit(dir, { "quest/x.md": quest(["a", "c"]) });
		git(dir, "switch", "-q", "pr");
		git(dir, "merge", "-q", "--no-edit", "main");
		const merged = git(dir, "rev-parse", "HEAD");
		const pull = new FakePull();
		pull.git = gitRoutes(dir);
		pull.baseMergeReaches = baseMergeReaches(dir, () => {});
		pull.head = merged;
		pull.files = ["quest/x.md", WORKFLOW];
		review(pull, reviewed);
		pull.statuses[reviewed]!.targetUrl = reviewTarget(PR, git(dir, "merge-base", "main", reviewed), reviewed);
		const landing = (sha: string) => land(PR, { auto: false, sha, method: "merge", check: clean }, pull.deps());
		await landing(merged);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${merged} MERGE`]);
		// A push of the PR's own after the merge needs a new round.
		pull.head = commit(dir, { "quest/x.md": quest(["a", "x", "c", "y"]) });
		expect(await refused(landing(pull.head))).toContain(`${pull.head} needs a review of its own, since ${WHY}`);
	});

	test.each(["clean", "100644", "120000"])(
		"checks a writer's base merge against the reviewed tree even at a generated path (%s)",
		async (mode) => {
			const dir = repository();
			commit(dir, {
				"quest.toml": '[land.generated]\npaths = ["gen.lock"]\ncommand = ["regenerate"]\n',
				"gen.lock": "generated\n",
			});
			git(dir, "switch", "-q", "-c", "pr");
			const reviewed = commit(dir, { [WORKFLOW]: "on: push\n" });
			git(dir, "switch", "-q", "main");
			commit(dir, { "unrelated.txt": "target" });
			git(dir, "switch", "-q", "pr");
			git(dir, "merge", "-q", "--no-commit", "main");
			// Stage either a hand edit or a symlink, even on hosts that can't check out symlinks.
			if (mode !== "clean") {
				const blob = git(dir, "rev-parse", "main:unrelated.txt");
				git(dir, "update-index", "--cacheinfo", `${mode},${blob},gen.lock`);
			}
			git(dir, "commit", "-q", "--no-edit");
			const pull = new FakePull();
			pull.git = gitRoutes(dir);
			pull.baseMergeReaches = baseMergeReaches(dir, () => {});
			pull.head = git(dir, "rev-parse", "HEAD");
			pull.files = mode === "clean" ? [WORKFLOW] : [WORKFLOW, "gen.lock"];
			review(pull, reviewed);
			pull.statuses[reviewed]!.targetUrl = reviewTarget(PR, git(dir, "merge-base", "main", reviewed), reviewed);
			const landing = land(PR, { auto: false, sha: pull.head, method: "merge", check: clean }, pull.deps());
			if (mode === "clean") {
				await landing;
				expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${pull.head} MERGE`]);
			} else {
				expect(await refused(landing)).toContain(`${pull.head} needs a review of its own, since ${WHY}`);
				expect(pull.writes).toEqual([]);
			}
		},
	);

	test("says why when reading the head's merges of the base failed", async () => {
		const pull = guarded();
		review(pull, OLD);
		pull.baseMergeReaches = async () => {
			throw new Error("no remote names it");
		};
		expect(await refused(land_(pull))).toContain(
			`since ${WHY}, and no quest review status covers it (GitHub lists none on ${HEAD}) (cannot check whether ${HEAD} only merged the base since ${OLD}: no remote names it)`,
		);
	});

	test("lets the most recently set status of the head's diff decide, whatever commit carries it", async () => {
		const pull = guarded();
		const MID = "e".repeat(40);
		pull.diffs = { [OLD]: "diff", [MID]: "diff", [HEAD]: "diff" };
		// The older commit's failed round was set after the newer one's pass, as from an older checkout.
		review(pull, OLD);
		review(pull, MID);
		pull.statuses[OLD] = {
			...pull.statuses[OLD]!,
			state: "FAILURE",
			description: "Review: findings open",
			createdAt: new Date(Date.UTC(2026, 11, 1)).toISOString(),
		};
		expect(await refused(land_(pull))).toContain(
			`the quest review status on ${OLD}, the newest on its diff, is failure: Review: findings open`,
		);
		expect(pull.writes).toEqual([]);
	});

	test("refuses a protected head whose pass a newer writer's uncomparable failure may supersede", async () => {
		const pull = guarded();
		review(pull, HEAD);
		review(pull, OLD);
		pull.statuses[OLD] = { ...pull.statuses[OLD]!, state: "FAILURE", description: "Review: findings open" };
		pull.unrenderable.add(HEAD);
		expect(await refused(land_(pull))).toContain(
			`the quest review status on ${HEAD}, success: Review: passed, may be outweighed by a newer status whose diff or author GitHub cannot show`,
		);
		expect(pull.writes).toEqual([]);
	});

	test("refuses a protected head whose newer uncomparable failure came from an account whose permission is unreadable", async () => {
		const pull = guarded();
		review(pull, HEAD);
		review(pull, OLD);
		pull.statuses[OLD] = {
			...pull.statuses[OLD]!,
			state: "FAILURE",
			description: "Review: findings open",
			creator: { __typename: "User", login: "other" },
		};
		pull.unrenderable.add(HEAD);
		// Known not to write, it supersedes nothing and the head's pass covers it.
		await land_(pull);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		pull.writes.length = 0;
		pull.autoMerge = null;
		// Unreadable, it may be a writer's, so the pass is in doubt.
		pull.forbidden.add("other");
		expect(await refused(land_(pull))).toContain("needs a review of its own");
		expect(pull.writes).toEqual([]);
	});
});

describe("merge --land of what only a person may land", () => {
	const ARM = `enablePullRequestAutoMerge ${HEAD} SQUASH`;
	const ORCHESTRATOR = '[repo]\ndecisions = "orchestrator"\n';
	const pick = (pull: FakePull, auto = false, sha = HEAD) =>
		land(PR, { sha, method: "squash", auto, check: clean }, pull.deps());
	const asking = (rest: string) => {
		const pull = new FakePull();
		pull.statuses[HEAD] = reviewed(HEAD, rest);
		return pull;
	};

	const NEEDS: [string, () => FakePull, string][] = [
		...ASK_FIRST_GATES.map((gate): [string, () => FakePull, string] => [
			gate,
			() => asking(`, asks ${gate}`),
			`its review tripped Ask first gates: ${gate}`,
		]),
		["a review attesting nothing", () => asking(""), "its review attests nothing about the Ask first gates"],
		[
			"a breaking title",
			() => Object.assign(new FakePull(), { title: "feat(api)!: it" }),
			"its title marks a breaking change",
		],
	];

	test.each(NEEDS)(
		"%s: automatic landing refuses it, and a person's pick records itself first",
		async (_, make, why) => {
			const pull = make();
			const refusal = await refused(land(PR, { sha: HEAD, check: clean }, pull.deps()));
			expect(refusal).toContain(`cannot land automatically because ${why}`);
			expect(refusal).toContain("a person picks it with quest pr land --pick");
			expect([pull.writes, pull.comments]).toEqual([[], []]);
			// The queue may read the pick as soon as it is armed.
			pull.afterClaim = () => expect(pull.writes).toEqual([]);
			await pick(pull);
			expect(pull.writes).toEqual([ARM]);
			expect(pull.comments.map(({ body }) => body)).toEqual([
				landPickComment(HEAD, `Picked with \`quest pr land --pick\`, although ${why}.`),
			]);
			// The recorded pick stands for this head, so neither landing asks again nor repeats it.
			for (const auto of [true, false]) {
				pull.autoMerge = null;
				await pick(pull, auto);
			}
			expect([pull.writes, pull.comments.length]).toEqual([[ARM, ARM, ARM], 1]);
		},
	);

	test("a pick names every reason, and a clean head's needs none", async () => {
		const pull = asking(", asks pivot");
		pull.title = "feat!: it";
		await pick(pull);
		expect(pull.comments).toMatchObject([
			{ body: expect.stringContaining("Ask first gates: pivot; its title marks a breaking change.") },
		]);
		const plain = new FakePull();
		await pick(plain);
		expect([plain.writes, plain.comments]).toEqual([[ARM], []]);
	});

	test("nothing lands when the pick cannot be recorded", async () => {
		const pull = asking(", asks pivot");
		const token = pull.label("quest:active")!;
		pull.afterClaim = () => {
			pull.comments.length = 0;
			throw new Error("GitHub is down");
		};
		const landing = land(PR, { auto: false, sha: HEAD, method: "squash", token, check: clean }, pull.deps());
		await expect(landing).rejects.toThrow("GitHub is down");
		expect([pull.writes, pull.labels]).toEqual([[], ["quest:active"]]);
	});

	test("a bot's token cannot make a person's pick", async () => {
		const pull = asking(", asks pivot");
		pull.bot = "helper[bot]";
		expect(await refused(pick(pull))).toContain("needs a person's pick, and this token is a bot's");
		expect([pull.writes, pull.comments]).toEqual([[], []]);
		const plain = new FakePull();
		plain.bot = "helper[bot]";
		await pick(plain);
		expect(plain.writes).toEqual([ARM]);
	});

	test("an orchestrator's base leaves only trust_boundary, irreversible, and an unattested review to a person", async () => {
		for (const [, make, why] of NEEDS) {
			const pull = make();
			pull.manifestText = ORCHESTRATOR;
			if (/trust_boundary|irreversible|attests nothing/.test(why))
				expect(await refused(pick(pull, true))).toContain(why);
			else {
				await pick(pull, true);
				expect(pull.writes).toEqual([ARM]);
			}
			expect(pull.comments).toEqual([]);
		}
	});

	test("an orchestrator's base still refuses automatic landing of a deletion-only quest drop until picked", async () => {
		const drop = new FakePull();
		drop.manifestText = ORCHESTRATOR;
		drop.statuses[HEAD] = reviewed(HEAD, ", asks none");
		drop.files = ["quest/m1/old.md"];
		drop.removed.add("quest/m1/old.md");
		expect(await refused(pick(drop, true))).toContain("it drops quest/m1/old.md");
		expect(drop.writes).toEqual([]);
		await pick(drop, false);
		expect(drop.writes).toEqual([ARM]);

		const impl = new FakePull();
		impl.manifestText = ORCHESTRATOR;
		impl.statuses[HEAD] = reviewed(HEAD, ", asks none");
		impl.files = ["quest/m1/old.md", "src/app.ts"];
		impl.removed.add("quest/m1/old.md");
		await pick(impl, true);
		expect(impl.writes).toEqual([ARM]);
	});

	test("refuses automatic landing of an unread migration until picked", async () => {
		const pull = new FakePull();
		pull.files = ["db/migrations/002.sql"];
		expect(await refused(pick(pull, true))).toContain("no diff of the migration");
		expect(pull.writes).toEqual([]);
		await pick(pull, false);
		expect(pull.writes).toEqual([ARM]);
	});

	test("a claim that only deletes its quest waits for a pick, even with more files than GitHub's compare lists", async () => {
		const repo = repository();
		commit(repo, { "quest/m0/example.md": "# [S] Example\n" });
		for (const count of [0, 300]) {
			git(repo, "checkout", "-q", "main");
			const base = commit(
				repo,
				Object.fromEntries(Array.from({ length: count }, (_, i) => [`quest/m1/q${i}.md`, `# ${i}\n`])),
			);
			git(repo, "checkout", "-qB", "drop");
			git(repo, "rm", "-qr", "quest");
			git(repo, "commit", "-qm", "drop");
			const head = git(repo, "rev-parse", "HEAD").trim();
			const removed = git(repo, "diff", "--name-only", base, head).trim().split("\n");
			const drop = new FakePull();
			Object.assign(drop, { head, base, mergeBase: base, manifestText: ORCHESTRATOR, git: gitRoutes(repo) });
			const targetUrl = `https://github.com/example/project/compare/${base}...${head}`;
			drop.statuses[head] = { ...reviewed(head, ", asks none"), targetUrl };
			drop.files = removed;
			for (const path of removed) drop.removed.add(path);
			const landing = pick(drop, true, head);
			expect(await refused(landing)).toContain(count === 0 ? "it drops quest/m0/example.md" : "it drops 301 quests");
			expect(drop.writes).toEqual([]);
		}
	});

	test("a review an edit since left stale attests no gate of the edit", async () => {
		const old = "c".repeat(40);
		const pull = new FakePull();
		pull.statuses[old] = reviewed(old);
		pull.diffs = { [old]: "diff", [HEAD]: "another diff" };
		expect(await refused(pick(pull, true))).toContain("needs a review of its own");
		pull.diffs = { [old]: "diff", [HEAD]: "diff" };
		await pick(pull, true);
		expect(pull.writes).toEqual([ARM]);
	});

	test("any other maintainer decision still holds the PR and picks nothing", async () => {
		const pull = asking(", asks pivot");
		pull.comment("Maintainer decision: rename the flag before landing");
		for (const auto of [true, false]) expect(await refused(pick(pull, auto))).toContain("rename the flag");
		expect(pull.writes).toEqual([]);
	});

	describe("without a review to ask for", () => {
		const push = (type: string, before: string, after: string, login = "renovate[bot]", kind = "Bot") => ({
			activity_type: type,
			before,
			after,
			timestamp: "2026-10-21T11:00:00Z",
			actor: { login, type: kind },
		});
		const NONE = "0".repeat(40);
		const make = (change: Partial<FakePull>) => Object.assign(new FakePull(), { unreviewed: true }, change);
		const bot = { author: { login: "renovate[bot]", association: "NONE" } };
		const own = { ...bot, pushes: [push("branch_creation", NONE, HEAD)] };

		test.each<[string, Partial<FakePull>]>([
			["a bot's branch it alone pushed", own],
			["a promotion", { branch: "quest-sync/main-to-stable", baseRef: "stable" }],
			["a back sync", { branch: "quest-sync/stable-to-main" }],
			[
				"a back sync between the branches quest.toml names",
				{
					branch: "quest-sync/stable-to-main",
					baseRef: "dev",
					manifestText: '[repo]\nmerge = "dev"\nstable = "main"\n',
				},
			],
		])("%s lands automatically", async (_, change) => {
			const pull = make(change);
			await pick(pull, true);
			expect([pull.writes, pull.comments]).toEqual([[ARM], []]);
		});

		test.each<[string, Partial<FakePull>]>([
			[
				"a bot's branch a person pushed to",
				{ ...bot, pushes: [push("push", FORK, HEAD, "octocat", "User"), push("branch_creation", NONE, FORK)] },
			],
			["a bot's branch GitHub lists no push of", bot],
			["a promotion into another branch", { branch: "quest-sync/main-to-stable", baseRef: "release" }],
			["a back sync into another branch", { branch: "quest-sync/stable-to-main", baseRef: "stable" }],
			["a park of nothing", { branch: "quest-park/m0/example" }],
			["a retirement of nothing", { branch: "retire/quest/m0/example" }],
		])("%s does not", async (_, change) => {
			const pull = make(change);
			expect(await refused(pick(pull, true))).toMatch(
				/attests nothing about the Ask first gates|needs a review of its own|names no PR of|has not listed its bot push/,
			);
			expect(pull.writes).toEqual([]);
		});

		test("a protected path is reviewed whoever changed it", async () => {
			for (const change of [own, { branch: "quest-sync/stable-to-main" }]) {
				const pull = make({ ...change, files: [".github/workflows/ci.yml"] });
				expect(await refused(pick(pull, true))).toContain("needs a review of its own");
				expect(pull.writes).toEqual([]);
			}
		});

		test("a breaking title still takes a person", async () => {
			const pull = make({ ...own, title: "chore!: bump" });
			expect(await refused(pick(pull, true))).toContain("its title marks a breaking change");
		});
	});
});

describe("merge --land on a base that requires an approval the head lacks", () => {
	// An admin's token sees such a PR as mergeable past the requirement, so only auto-merge may pick it.
	// Automatic landing refuses CHANGES_REQUESTED, while a maintainer's --pick still arms auto-merge without enqueueing.
	test.each<[string, boolean]>([
		["REVIEW_REQUIRED", true],
		["CHANGES_REQUESTED", false],
	])("arms auto-merge in a merge queue, never enqueueing (%s, auto: %s)", async (decision, auto) => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "CLEAN";
		pull.reviewDecision = decision;
		if (decision === "CHANGES_REQUESTED") {
			expect(await refused(land(PR, { sha: HEAD, check: clean }, pull.deps()))).toContain("requested changes");
			expect(pull.writes).toEqual([]);
		}
		await land(PR, { sha: HEAD, auto, check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		pull.reviewDecision = "APPROVED";
		pull.autoMerge = null;
		pull.writes.length = 0;
		await land(PR, { sha: HEAD, auto, check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enqueuePullRequest ${HEAD}`]);
	});

	test("never enqueues when GitHub refuses auto-merge as clean, which an admin's enqueue would bypass", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.reviewDecision = "REVIEW_REQUIRED";
		pull.beforeAutoMerge = () => "Pull request is in clean status";
		expect(await refused(land(PR, { sha: HEAD, check: clean }, pull.deps()))).toContain("GitHub refused to enqueue");
		// The refused attempt is all: no enqueue follows.
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	test("decides on the last read, so an approval dismissed while it checks still holds", async () => {
		const pull = new FakePull();
		pull.mergeState = "CLEAN";
		pull.reviewDecision = "APPROVED";
		pull.afterRead = () => {
			pull.reviewDecision = "REVIEW_REQUIRED";
		};
		await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`]);
		expect(pull.state).toBe("OPEN");
	});

	test("arms auto-merge rather than merging at once", async () => {
		const pull = new FakePull();
		pull.mergeState = "CLEAN";
		pull.reviewDecision = "REVIEW_REQUIRED";
		await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`]);
		expect(pull.state).toBe("OPEN");
	});

	test("refuses --direct with auto-merge off, which would merge past it", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		pull.mergeState = "CLEAN";
		pull.reviewDecision = "REVIEW_REQUIRED";
		expect(await refused(land(PR, { sha: HEAD, method: "squash", direct: true, check: clean }, pull.deps()))).toBe(
			`${URL_} lacks the approval its base requires, which a merge now would bypass; land it once it is approved`,
		);
		expect(pull.writes).toEqual([]);
		pull.reviewDecision = "APPROVED";
		await land(PR, { sha: HEAD, method: "squash", direct: true, check: clean }, pull.deps());
		expect(pull.state).toBe("MERGED");
	});
});
