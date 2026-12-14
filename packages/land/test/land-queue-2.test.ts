// `quest land` against the shared fake GitHub and local git repositories standing in for github.com (test/land-shared.ts).

import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { QUEUE_CHECK } from "../../core/src/github/land";
import { REPOSITORY, git, queued, report, shown, queueSetup, questOnPath } from "./land-shared";
import { GitHub } from "../../core/src/github/client";
import { landedComment, mergedPulls } from "../../core/src/github/claims";
import { readRemoval } from "../src/land-recovery";

questOnPath();

describe("the watcher's own queue", () => {
	const setup = queueSetup;

	/** A pre-receive hook on `repository` that runs `refuse` for a push to `ref` only, so queue branches still push. */
	function refuseRef(repository: string, ref: string, refuse: string): string {
		const hook = join(repository, "hooks/pre-receive");
		writeFileSync(
			hook,
			`#!/bin/sh\nwhile read old new ref; do\n[ "$ref" = '${ref}' ] || continue\n${refuse}\ndone\nexit 0\n`,
			{ mode: 0o755 },
		);
		return hook;
	}

	test("a fast-forward whose answer was lost settles on the next pass, landing nothing twice", async () => {
		const { forge, queue, pass, refuse } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		await pass();
		const tested = queued(forge)!;
		report(forge, "SUCCESS");
		// The daemon stops after the fast-forward, before its first word to the PR.
		refuse.push((url, init) => url.endsWith("/issues/1/comments") && init?.method === "POST");
		await expect(pass()).rejects.toThrow();
		expect(forge.main()).toBe(tested);
		expect(one.merged).toBeFalsy();
		expect(existsSync(join(queue.state, "queue.json"))).toBe(true);
		expect(await pass()).toEqual(["landed 1"]);
		expect(forge.main()).toBe(tested);
		expect(one.merged).toBe(true);
		expect(one.comments!.filter(({ body }) => body.includes("quest land: landed"))).toHaveLength(1);
		expect(existsSync(join(queue.state, "queue.json"))).toBe(false);
		expect(await pass()).toEqual([]);
	});

	test("a restart between recording a landing and its fast-forward lands the candidate as it stands", async () => {
		const { forge, pass, hooks } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		await pass();
		const tested = queued(forge)!;
		const base = forge.main();
		report(forge, "SUCCESS");
		hooks.token = () => {
			throw new Error("stopped before the fast-forward");
		};
		await expect(pass()).rejects.toThrow("stopped before the fast-forward");
		expect(forge.main()).toBe(base);
		hooks.token = undefined;
		expect(await pass()).toEqual(["landed 1"]);
		expect(forge.main()).toBe(tested);
		expect(one.merged).toBe(true);
	});

	test("a base that moves under the fast-forward rebuilds the candidate at no cost to it", async () => {
		const { forge, queue, pass, hooks } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		await pass();
		report(forge, "SUCCESS");
		// The base moves after the queue checked it, as its push token is minted.
		hooks.token = () => void ((hooks.token = undefined), forge.advance({ "race.txt": "new\n" }));
		expect(await pass()).toEqual(["rebuilding 1"]);
		expect(one.merged).toBeFalsy();
		expect(one.comments).toBeUndefined();
		expect(await pass()).toEqual(["building 1"]);
		expect(git(forge.origin, "rev-parse", `${queued(forge)!}^`)).toBe(forge.main());
		expect(readRemoval(queue.state, 1)).toBeUndefined();
	});

	test("a base push GitHub refuses on an unmoved base fails loud and lands nothing", async () => {
		const { forge, pass } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		await pass();
		report(forge, "SUCCESS");
		const base = forge.main();
		refuseRef(forge.origin, "refs/heads/main", "echo GH013 >&2; exit 1");
		await expect(pass()).rejects.toThrow(/fast-forwarding main to [0-9a-f]{40} failed: .*GH013/s);
		expect(forge.main()).toBe(base);
		expect(one.merged).toBeFalsy();
		expect(one.landing).toBe(true);
		expect(one.comments).toBeUndefined();
	});

	test("a base push GitHub answers Repository not found once is retried", async () => {
		const { forge, pass, pauses } = setup();
		const pull = forge.pull("Fork", { "fork.txt": "yes" }, { contributor: "friend", edits: false });
		await pass();
		report(forge, "SUCCESS");
		const hook = refuseRef(forge.origin, "refs/heads/main", `rm "$0"; echo 'Repository not found.' >&2; exit 1`);
		expect(await pass()).toEqual(["landed 1"]);
		expect(existsSync(hook)).toBe(false);
		expect(pauses[0]).toBe(1000);
		expect(pull.closed).toBe(true);
	});

	test.each(["edited", "held", "changes requested"])(
		"a member %s between the pass's checks and its landing gives the candidate up",
		async (mode) => {
			const { forge, pass, intercept } = setup();
			const body =
				"## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by reviewer Pullfrog; severity low)";
			const one = forge.pull("One", { "one.txt": "1\n" }, { pull: { body } });
			await pass();
			const tested = queued(forge)!;
			const base = forge.main();
			report(forge, "SUCCESS");
			const pick = one.autoMerge;
			// The PR changes once the pass is reading the candidate's checks, after it checked each pick.
			intercept.push((url) => {
				if (!url.includes(`/commits/${tested}/check-runs`)) return;
				if (mode === "held") one.labels = ["quest:active"];
				else if (mode === "changes requested") one.review = "CHANGES_REQUESTED";
				else one.body = body.replace(" Pullfrog", "");
				return undefined;
			});
			// The landing only gives the candidate up; the next pass's checks eject a pick that no longer qualifies.
			expect(await pass()).toEqual(["refused 1"]);
			expect(forge.main()).toBe(base);
			expect(queued(forge)).toBeNull();
			expect(one.autoMerge).toEqual(pick);
			expect(one.comments).toBeUndefined();
			if (mode === "held") return;
			expect(await pass()).toEqual(["ejected 1"]);
			expect(one.landing).toBe(false);
			expect(forge.comment(1)).toContain(
				mode === "edited" ? "<!-- quest land: caused_by -->" : "<!-- quest land: changes_requested -->",
			);
		},
	);

	test("a writer's push before the landing comment keeps the PR open with its newer work", async () => {
		const { forge, pass, intercept } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		const pin = one.head!;
		await pass();
		const tested = queued(forge)!;
		report(forge, "SUCCESS");
		intercept.push((url, real) => {
			if (!(url.endsWith("/issues/1/comments") && one.comments === undefined)) return;
			const writer = git(forge.origin, "commit-tree", `${one.head!}^{tree}`, "-p", one.head!, "-m", "writer");
			git(forge.origin, "update-ref", "refs/heads/topic-1", writer);
			return real();
		});
		expect(await pass()).toEqual(["landed 1"]);
		expect(forge.main()).toBe(tested);
		expect(one.closed).toBeFalsy();
		expect(one.head).not.toBe(tested);
		expect(forge.comment(1)).toContain(`<!-- quest land: landed ${tested} `);
		// The newer head was never tested, so the Landed check stays on the head that was.
		expect(shown(forge)[1]).toBeUndefined();
		const runs = forge.repo.checkRuns!.filter((run) => run.name === QUEUE_CHECK && run.head_sha === pin);
		expect(runs.at(-1)!.output.title).toBe("Landed");
	});

	test("a pass mid-settlement finishes it first, ejecting no landed member", async () => {
		const { forge, pass, intercept } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		await pass();
		const tested = queued(forge)!;
		report(forge, "SUCCESS");
		// GitHub has not marked the PR merged yet when the daemon stops after moving its branch.
		forge.indirect = false;
		let stopped = false;
		intercept.push((url) => {
			if (!url.endsWith("/graphql") || one.head !== tested || stopped) return;
			stopped = true;
			return Promise.resolve(Response.json({ message: "stopped mid-settlement" }, { status: 422 }));
		});
		await expect(pass()).rejects.toThrow("stopped mid-settlement");
		expect(one.closed).toBeFalsy();
		expect(one.head).toBe(tested);
		expect(one.landing).toBe(true);
		// GitHub never marks it, so the settlement closes it, with nothing ejected.
		expect(await pass()).toEqual(["landed 1"]);
		expect(one.closed).toBe(true);
		expect(one.comments!.map(({ body }) => body).join("\n")).not.toContain("removed this pull request");
	});

	test("mergedPulls counts a squash-landed PR at the head the queue tested, merged or closed", async () => {
		// The watcher runs as its own App, not Kixel Quest's: its receipts count by its queue checks on the tested heads.
		const { forge, pass } = setup();
		const own = forge.pull("Own", { "own.txt": "o\n" });
		const fork = forge.pull("Fork", { "fork.txt": "f\n" }, { contributor: "friend", edits: true });
		const pins = [own.head!, fork.head!];
		await pass();
		report(forge, "SUCCESS");
		await pass();
		expect(await pass()).toEqual(["building 2"]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2"]);
		expect([own.merged, fork.merged, fork.closed]).toEqual([true, undefined, true]);
		const github = new GitHub(await forge.deps({ checks: "read" }));
		for (const [index, pull] of [own, fork].entries()) {
			const source = { ...REPOSITORY, owner: pull.contributor ?? REPOSITORY.owner };
			const landed = await mergedPulls(github, REPOSITORY, source, pull.branch);
			expect(landed.map((row) => row.head)).toContain(pins[index]);
		}
	});

	test("a same-repository PR GitHub shows at its old head just after the branch moves still lands merged", async () => {
		const { forge, pass, hooks } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		await pass();
		const tested = queued(forge)!;
		report(forge, "SUCCESS");
		// GitHub has not caught up on the branch's move when the queue reads the PR right after it.
		hooks.token = () => {
			if (forge.main() === tested && forge.ref("upstream/project", "refs/heads/topic-1") !== tested)
				forge.lag = 1;
		};
		expect(await pass()).toEqual(["landed 1"]);
		expect([one.merged, one.head]).toEqual([true, tested]);
	});

	test("never moves a long-lived head branch, closing its PR instead", async () => {
		const { forge, pass } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		const pin = one.head!;
		// A branch whose rules forbid a force push, as `main` is when it is the head of a PR into `release`.
		forge.repo.branchRules = { "topic-1": [{ type: "non_fast_forward", ruleset_id: 2 }] };
		await pass();
		const tested = queued(forge)!;
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(forge.main()).toBe(tested);
		expect(forge.ref("upstream/project", "refs/heads/topic-1")).toBe(pin);
		expect([one.closed, one.merged]).toEqual([true, undefined]);
		expect(forge.comment(1)).toContain(`<!-- quest land: landed ${tested} ${pin} -->`);
	});

	test("posts its own landing receipt even when someone else posted its marker first", async () => {
		const { forge, pass } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" }, { contributor: "friend", edits: false });
		const pin = one.head!;
		await pass();
		const tested = queued(forge)!;
		report(forge, "SUCCESS");
		const marker = landedComment("main", tested, pin, `https://github.com/upstream/project/commit/${tested}`);
		one.comments = [{ author: "friend", body: marker, at: "2026-11-07T12:00:00Z" }];
		expect(await pass()).toEqual(["landed 1"]);
		expect(one.comments.filter(({ author, body }) => author === "gate[bot]" && body === marker)).toHaveLength(1);
	});

	test("refuses a queue state an older daemon left, naming the file to remove", async () => {
		const { forge, queue, pass } = setup();
		forge.pull("One", { "one.txt": "1\n" });
		writeFileSync(join(queue.state, "queue.json"), JSON.stringify({ entry: { number: 1 }, base: "a".repeat(40) }));
		await expect(pass()).rejects.toThrow(/queue\.json .*older quest/);
		rmSync(join(queue.state, "queue.json"));
		writeFileSync(join(queue.state, "fallback.json"), "{}");
		await expect(pass()).rejects.toThrow(/fallback\.json .*older quest/);
	});
});
