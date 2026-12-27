// `quest merge --land` where a protected path or the base requires an approval.

import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commit, git, gitRoutes } from "@kixel-ai/quest-core/test/git-history";
import { attestation, bodyDigest, reviewTarget } from "@kixel-ai/quest-github/review-trust";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { baseMergeReaches } from "../src/pr/base-merge";
import { land } from "../src/pr/hold";
import * as routines from "../src/pr/routine";
import { takeover } from "../src/pr/takeover";
import { branchCheckout } from "../src/pr/worktree-root";
import type { GitHubWrites } from "../src/pr/writes";
import { clone, tip, UPSTREAM, upstream } from "./claim-fakes";
import { tempDir } from "./fixture";
import { clean, FakePull, FORK, HEAD, PR, refused, URL_ } from "./hold-fixture";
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
	const land_ = (pull: FakePull) => land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());

	test("lands one a review status covers", async () => {
		const pull = guarded();
		review(pull, HEAD);
		await land_(pull);
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	describe("whose review flagged decisions", () => {
		const LISTED = "## Review\n\n- pick: a\n";
		const SETTLED = `${LISTED}\n## Decisions\n\n- Maintainer: a\n`;
		const flagged = (body: string, reviewed = HEAD) => {
			const pull = guarded();
			review(pull, reviewed, "Review: passed, decisions");
			pull.body = body;
			return pull;
		};
		const pick = (pull: FakePull, auto: boolean, check = clean) =>
			land(PR, { sha: HEAD, method: "merge", auto, check }, pull.deps());

		test.each([
			["lists none", ""],
			["leaves them open", LISTED],
			["lets an agent settle them", `${LISTED}\n## Decisions\n\n- Agent: a\n`],
		])("is refused to --auto while its body %s, and lands by a person's pick", async (_, body) => {
			const pull = flagged(body);
			expect(await refused(pick(pull, true))).toContain("flagged decisions the maintainer has not settled");
			expect(pull.writes).toEqual([]);
			await pick(pull, false);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		});

		test('lands by --auto with an Orchestrator: entry when no Ask first tripped or [repo] decisions = "orchestrator"', async () => {
			const settledByOrch = `${LISTED}\n## Decisions\n\n- Orchestrator: pick stays\n`;
			// Unattested askFirst (older status) or a tripped Ask first gate still requires Maintainer: on a maintainer repo.
			const denied = flagged(settledByOrch);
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
			allowed.manifestText = '[repo]\ndecisions = "orchestrator"\n';
			await pick(allowed, true);
			expect(allowed.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);

			const unsettled = flagged(LISTED);
			unsettled.manifestText = '[repo]\ndecisions = "orchestrator"\n';
			expect(await refused(pick(unsettled, true))).toContain("`Maintainer:` or `Orchestrator:`");
		});

		test("lands by --auto once the maintainer settled them", async () => {
			const pull = flagged(SETTLED);
			await pick(pull, true);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		});

		test.each<[string, string[], Record<string, string>]>([
			["AGENTS.md", ["AGENTS.md"], {}],
			["shipped context", ["packages/cli/assets/context/rust.md"], {}],
			["shipped skill", ["packages/cli/assets/skills/plan.md"], {}],
			["rename out of agent rules", ["docs/old.md"], { "docs/old.md": "AGENTS.md" }],
		])("refuses --auto for %s, and lands by a person's pick", async (_, files, renamed) => {
			const pull = new FakePull();
			pull.files = files;
			pull.renamed = renamed;
			expect(await refused(pick(pull, true))).toContain("steers agents");
			expect(pull.writes).toEqual([]);
			await pick(pull, false);
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		});

		test("lands by --auto when it only parks a quest", async () => {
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
			expect(await refused(pick(pull, true))).toContain("flagged decisions");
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
				pull.statuses[OLD]!.description = "Review: passed";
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
			const check: typeof clean = async () => {
				pull.body = LISTED;
				return [];
			};
			expect(await refused(pick(pull, true, check))).toContain("flagged decisions");
			expect(pull.writes).toEqual([]);
		});
	});

	test("lands an unreviewed head that changes no protected path, RISK.md included", async () => {
		for (const files of [["src/a.ts"], ["RISK.md"], [".github/dependabot.yml"]]) {
			const pull = new FakePull();
			pull.files = files;
			await land_(pull);
			expect(pull.writes, files.join()).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		}
	});

	describe("a contributor's head", () => {
		const contributor = async (pull: FakePull, pass: "clear" | "failed", body = pull.body) => {
			pull.author = { login: "stranger", association: "NONE" };
			review(pull, pull.head);
			pull.statuses[pull.head]!.state = "FAILURE";
			pull.statuses[pull.head]!.description = attestation("findings open", {
				body: await bodyDigest(body),
				pass,
			});
		};

		test("takeover continues only a picked, cleared head, in a worktree and a draft that supersedes it", async () => {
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
			pull.onDisarm = undefined;
			pull.state = "OPEN";
			const token = pull.label("quest:active")!;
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
			expect(body).toContain(`by @stranger at \`${pull.head}\``);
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
			expect(await refused(land(PR, { sha: HEAD, method: "merge", check }, pull.deps()))).toContain(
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

	test.each(["passed", "passed with no local reviewer", "findings accepted"])(
		"holds a head whose review is unrecorded (%s)",
		async (outcome) => {
			const pull = guarded();
			review(pull, HEAD);
			pull.statuses[HEAD] = {
				...pull.statuses[HEAD]!,
				state: "FAILURE",
				description: `Review: ${outcome}, unrecorded`,
			};
			expect(await refused(land_(pull))).toContain(
				`since ${WHY}, and the quest review status on ${HEAD}, the newest on its diff, is failure: Review: ${outcome}, unrecorded`,
			);
			pull.checks = [{ ...pull.statuses[HEAD], __typename: "StatusContext", context: "quest review" }];
			const refusal = await refused(land_(pull));
			expect(refusal).toContain("a failing quest review needs another quest review round");
			expect(pull.writes).toEqual([]);
		},
	);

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
		const landing = (sha: string) => land(PR, { sha, method: "merge", check: clean }, pull.deps());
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
			const landing = land(PR, { sha: pull.head, method: "merge", check: clean }, pull.deps());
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
			`the quest review status on ${HEAD}, success: Review: passed, may be outweighed by a newer status on a diff GitHub cannot compare`,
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

describe("merge --land on a base that requires an approval the head lacks", () => {
	// An admin's token sees such a PR as mergeable past the requirement, so only auto-merge may pick it.
	test.each(["REVIEW_REQUIRED", "CHANGES_REQUESTED"])(
		"arms auto-merge in a merge queue, never enqueueing (%s)",
		async (decision) => {
			const pull = new FakePull();
			pull.queue = true;
			pull.mergeState = "CLEAN";
			pull.reviewDecision = decision;
			await land(PR, { sha: HEAD, check: clean }, pull.deps());
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
			pull.reviewDecision = "APPROVED";
			pull.autoMerge = null;
			pull.writes.length = 0;
			await land(PR, { sha: HEAD, check: clean }, pull.deps());
			expect(pull.writes).toEqual([`enqueuePullRequest ${HEAD}`]);
		},
	);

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
