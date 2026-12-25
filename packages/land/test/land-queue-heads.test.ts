// How the own queue tells GitHub a squash landed: head branches moved before the base, so GitHub marks the PRs merged,
// and the issues a closed PR links as closing closed on the default branch, against the shared fake GitHub
// (test/land-shared.ts), whose upstream replays ref updates in order as GitHub does.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PermissionRefused } from "../src/land-daemon";
import { RESTORE_ATTEMPTS } from "../src/land-queue";

import { git, members, questOnPath, queued, queueSetup, report } from "./land-shared";

questOnPath();

/** The upstream branches each push moved, in order, as the fake's ref log records them. */
function moves(origin: string): string[] {
	return readFileSync(join(origin, "ref-log"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split(" ")[2])
		.filter((ref) => /^refs\/heads\/(main|topic-\d+)$/.test(ref));
}

/** Run passes until the queue lands nothing more, reporting each candidate's build as passing. */
async function drain(context: ReturnType<typeof queueSetup>): Promise<void> {
	for (let pass = 0; pass < 10; pass++) {
		if (queued(context.forge)) report(context.forge, "SUCCESS");
		const lines = await context.pass();
		if (lines.length === 0 && !queued(context.forge)) return;
	}
	throw new Error("the queue did not settle");
}

describe("the own queue's landing on GitHub", () => {
	test("marks every same-repository member of a batch merged at its own landed commit", async () => {
		const context = queueSetup({ batch: 2 });
		const { forge, pass } = context;
		const one = forge.pull("One", { "one.txt": "1\n" });
		const two = forge.pull("Two", { "two.txt": "2\n" });
		await pass();
		const tip = queued(forge)!;
		const first = git(forge.origin, "rev-parse", `${tip}^`);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1", "landed 2"]);
		expect([one.merged, one.head]).toEqual([true, first]);
		expect([two.merged, two.head, forge.main()]).toEqual([true, tip, tip]);
		expect(moves(forge.origin).slice(-3)).toEqual(["refs/heads/topic-1", "refs/heads/topic-2", "refs/heads/main"]);
	});

	test("puts moved heads back on their tested commits when the base moves under the landing", async () => {
		const context = queueSetup();
		const { forge, pass, hooks } = context;
		const one = forge.pull("One", { "one.txt": "1\n" });
		const pin = one.head!;
		await pass();
		const tested = queued(forge)!;
		report(forge, "SUCCESS");
		// The base moves after the head did, as the base push's token is minted.
		let tokens = 0;
		hooks.token = () => {
			if (++tokens !== 2) return;
			expect(forge.ref("upstream/project", "refs/heads/topic-1")).toBe(tested);
			forge.advance({ "race.txt": "new\n" });
		};
		expect(await pass()).toEqual(["rebuilding 1"]);
		hooks.token = undefined;
		expect(forge.ref("upstream/project", "refs/heads/topic-1")).toBe(pin);
		expect([one.closed, one.merged]).toEqual([undefined, undefined]);
		await drain(context);
		expect(one.merged).toBe(true);
	});

	test("a restart between a head's move and the base push restores the head, then lands the candidate", async () => {
		const { forge, pass, hooks } = queueSetup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		await pass();
		const tested = queued(forge)!;
		report(forge, "SUCCESS");
		let tokens = 0;
		hooks.token = () => {
			if (++tokens === 2) throw new Error("stopped before the base push");
		};
		await expect(pass()).rejects.toThrow("stopped before the base push");
		expect(forge.ref("upstream/project", "refs/heads/topic-1")).toBe(tested);
		expect(forge.main()).not.toBe(tested);
		hooks.token = undefined;
		const moved = moves(forge.origin).length;
		expect(await pass()).toEqual(["landed 1"]);
		// The resumed pass first put the head back, then landed it again, head before base.
		expect(moves(forge.origin).slice(moved)).toEqual(["refs/heads/topic-1", "refs/heads/topic-1", "refs/heads/main"]);
		expect(git(forge.origin, "rev-parse", "refs/heads/topic-1")).toBe(tested);
		expect(one.merged).toBe(true);
	});

	test("closes a fork PR's linked issues as completed when it lands on the default branch", async () => {
		const { forge, pass } = queueSetup();
		forge.repo.issues.push(
			{ number: 50, title: "Bug", author: "friend" },
			{ number: 51, title: "Done", author: "friend", closed: true, reason: "not_planned" },
		);
		const fork = forge.pull("Fork", { "f.txt": "f\n" }, { contributor: "friend", edits: false });
		fork.closes = [50, 51];
		await pass();
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect([fork.closed, fork.merged]).toEqual([true, undefined]);
		expect(forge.repo.issues.map(({ closed, reason }) => [closed, reason])).toEqual([
			[true, "completed"],
			[true, "not_planned"],
		]);
	});

	test("closes a long-lived head's linked issues, and a merged PR's through GitHub alone", async () => {
		const { forge, pass } = queueSetup({ batch: 2 });
		forge.repo.issues.push({ number: 50, title: "A", author: "a" }, { number: 51, title: "B", author: "b" });
		const kept = forge.pull("Kept", { "k.txt": "k\n" });
		const moved = forge.pull("Moved", { "m.txt": "m\n" });
		kept.closes = [50];
		moved.closes = [51];
		forge.repo.branchRules = { "topic-1": [{ type: "non_fast_forward", ruleset_id: 2 }] };
		await pass();
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1", "landed 2"]);
		expect([kept.closed, kept.merged, moved.merged]).toEqual([true, undefined, true]);
		expect(forge.repo.issues.map(({ closed }) => closed)).toEqual([true, true]);
	});

	test("never closes linked issues for a landing on another branch than the default", async () => {
		const { forge, pass, intercept } = queueSetup();
		// The queue watches main as a release branch, while another is the default.
		intercept.push((url, real) =>
			url.endsWith("/repos/upstream/project")
				? real().then(async (response) =>
						Response.json({ ...((await response.json()) as object), default_branch: "trunk" }),
					)
				: undefined,
		);
		forge.repo.issues.push({ number: 50, title: "Bug", author: "friend" });
		const fork = forge.pull("Fork", { "f.txt": "f\n" }, { contributor: "friend", edits: false });
		fork.closes = [50];
		await pass();
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(fork.closed).toBe(true);
		expect(forge.repo.issues[0].closed).toBeUndefined();
	});

	test("names a pick's closing issues in its squash, and rebuilds when they change before the landing", async () => {
		const { forge, pass, hooks } = queueSetup();
		forge.repo.issues.push({ number: 50, title: "A", author: "a" }, { number: 51, title: "B", author: "b" });
		const fork = forge.pull("Fork", { "f.txt": "f\n" }, { contributor: "friend", edits: false });
		fork.closes = [50];
		await pass();
		expect(git(forge.origin, "log", "-1", "--format=%B", queued(forge)!)).toContain("\n\nCloses upstream/project#50");
		report(forge, "SUCCESS");
		// The author links another issue after the build.
		fork.closes = [50, 51];
		expect(await pass()).toEqual(["refused 1"]);
		expect(forge.repo.issues.map(({ closed }) => closed)).toEqual([undefined, undefined]);
		await pass();
		expect(git(forge.origin, "log", "-1", "--format=%B", queued(forge)!)).toContain(
			"Closes upstream/project#50\nCloses upstream/project#51",
		);
		report(forge, "SUCCESS");
		hooks.token = undefined;
		expect(await pass()).toEqual(["landed 1"]);
		expect(forge.repo.issues.map(({ closed }) => closed)).toEqual([true, true]);
	});

	test("a PR closed while the landing moves heads gives the candidate up, restoring the heads it moved", async () => {
		const { forge, pass, hooks } = queueSetup({ batch: 2 });
		const one = forge.pull("One", { "one.txt": "1\n" });
		const two = forge.pull("Two", { "two.txt": "2\n" });
		const pin = one.head!;
		await pass();
		const base = forge.main();
		report(forge, "SUCCESS");
		// A maintainer closes Two as One's head moves.
		hooks.token = () => {
			two.closed = true;
		};
		expect(await pass()).toEqual(["refused 2"]);
		expect(forge.main()).toBe(base);
		expect(forge.ref("upstream/project", "refs/heads/topic-1")).toBe(pin);
		expect([one.closed, one.head]).toEqual([undefined, pin]);
	});

	test("a head push GitHub took whose answer was lost is still restored when the base never moves", async () => {
		const { forge, queue, pass, hooks } = queueSetup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		const pin = one.head!;
		await pass();
		const tested = queued(forge)!;
		report(forge, "SUCCESS");
		// The head's push reports a failure, though GitHub took it, as the queue finds when it reads the branch.
		const hook = join(forge.origin, "hooks", "pre-receive");
		writeFileSync(hook, `#!/bin/sh\ngrep -q ' refs/heads/topic-1$' && exit 1\nexit 0\n`, { mode: 0o755 });
		const read = queue.read;
		queue.read = async (root, args) => {
			if (args[0] === "ls-remote" && args.includes("refs/heads/topic-1") && existsSync(hook)) {
				rmSync(hook);
				git(forge.origin, "update-ref", "refs/heads/topic-1", tested, pin);
			}
			return read(root, args);
		};
		// The base moves before its push.
		let tokens = 0;
		hooks.token = () => void (++tokens === 2 && forge.advance({ "race.txt": "new\n" }));
		expect(await pass()).toEqual(["rebuilding 1"]);
		expect(forge.ref("upstream/project", "refs/heads/topic-1")).toBe(pin);
		expect([one.closed, one.head]).toEqual([undefined, pin]);
	});

	test("a PR closed while another's moved head is still lagging gives the candidate up", async () => {
		const { forge, pass, intercept } = queueSetup({ batch: 2 });
		const one = forge.pull("One", { "one.txt": "1\n" });
		const two = forge.pull("Two", { "two.txt": "2\n" });
		const pins = [one.head!, two.head!];
		await pass();
		const base = forge.main();
		const tip = queued(forge)!;
		report(forge, "SUCCESS");
		// GitHub shows Two at its old head once after its move, as a maintainer closes One.
		let lagged = false;
		intercept.push((url, real) => {
			if (lagged || !url.endsWith("/graphql")) return;
			return real().then(async (response) => {
				const body = (await response.json()) as { data?: { node?: { number?: number; headRefOid?: string } } };
				const node = body.data?.node;
				if (node?.number === 2 && node.headRefOid === tip) {
					lagged = true;
					node.headRefOid = pins[1];
					one.closed = true;
				}
				return Response.json(body);
			});
		});
		expect(await pass()).toEqual(["refused 1"]);
		expect(lagged).toBe(true);
		expect(forge.main()).toBe(base);
		expect(["topic-1", "topic-2"].map((branch) => forge.ref("upstream/project", `refs/heads/${branch}`))).toEqual(pins);
	});
});

describe("a head branch GitHub refuses to restore", () => {
	/** A landing of two picks whose base moved after both heads did, after which `guard` keeps One's branch from moving. */
	async function stuck(guard: (origin: string) => void) {
		const context = queueSetup({ batch: 2 });
		const { forge, pass, hooks, queue } = context;
		const raised: { key: string; event: string; body: string }[] = [];
		queue.alerts = { raise: (_: unknown, alert: (typeof raised)[number]) => raised.push(alert) } as never;
		const one = forge.pull("One", { "one.txt": "1\n" });
		const two = forge.pull("Two", { "two.txt": "2\n" });
		const pins = [one.head!, two.head!];
		await pass();
		const moved = git(forge.origin, "rev-parse", `${queued(forge)!}^`);
		report(forge, "SUCCESS");
		let tokens = 0;
		hooks.token = () => {
			if (++tokens !== 3) return;
			forge.advance({ "race.txt": "new\n" });
			guard(forge.origin);
		};
		await expect(pass()).rejects.toThrow("restoring topic-1");
		hooks.token = undefined;
		const refusals = () =>
			JSON.parse(readFileSync(join(queue.state, "queue.json"), "utf8")).active.landing.heads[0].refused?.count ?? 0;
		return { ...context, one, two, pins, moved, refusals, raised };
	}

	test("is counted once a minute, then ejects its PR alone, and the others land", async () => {
		const context = await stuck((origin) =>
			writeFileSync(
				join(origin, "hooks", "pre-receive"),
				"#!/bin/sh\ngrep -q ' refs/heads/topic-1$' || exit 0\necho 'error: GH013: Repository rule violations' >&2\nexit 1\n",
				{ mode: 0o755 },
			),
		);
		const { forge, pass, one, two, pins, moved, refusals, raised } = context;
		// The other branch goes back at once, and the daemon's quick retries count nothing.
		expect(forge.ref("upstream/project", "refs/heads/topic-2")).toBe(pins[1]!);
		for (let retry = 0; retry < 4; retry++) await expect(pass()).rejects.toThrow("restoring topic-1");
		expect(refusals()).toBe(1);
		for (let minute = 1; minute < RESTORE_ATTEMPTS - 1; minute++)
			await expect(pass(minute)).rejects.toThrow("restoring topic-1");
		expect(raised).toEqual([]);
		expect(await pass(RESTORE_ATTEMPTS - 1)).toEqual(["ejected 1", "building 2"]);
		expect([one.landing, one.closed, one.head]).toEqual([false, undefined, moved]);
		const said = one.comments!.at(-1)!.body;
		for (const part of ["`topic-1`", moved, pins[0]!, "<!-- quest land: head_moved -->"]) expect(said).toContain(part);
		expect(raised).toMatchObject([{ key: "queue:upstream/project:1", event: "restore_refused" }]);
		for (const part of ["`topic-1`", moved, pins[0]!]) expect(raised[0]!.body).toContain(part);
		report(forge, "SUCCESS");
		expect(await pass(RESTORE_ATTEMPTS)).toEqual(["landed 2"]);
		expect([two.merged, one.merged, one.comments!.length]).toEqual([true, undefined, 1]);
	});

	/** A ref GitHub cannot update for now, as another writer's lock leaves it. */
	const lock = (origin: string) => join(origin, "refs", "heads", "topic-1.lock");
	const denied = () => {
		throw new PermissionRefused("GitHub App request failed: HTTP 422");
	};

	test("counts a refused token as a refusal", async () => {
		const { forge, pass, hooks, raised } = await stuck((origin) => writeFileSync(lock(origin), ""));
		rmSync(lock(forge.origin));
		hooks.token = () => void (raised.length === 0 && denied());
		for (let minute = 1; minute < RESTORE_ATTEMPTS; minute++)
			await expect(pass(minute)).rejects.toThrow("restoring topic-1");
		expect(await pass(RESTORE_ATTEMPTS)).toEqual(["ejected 1", "building 2"]);
	});

	test("lands and closes a PR whose head the App may not even move", async () => {
		const { forge, pass, hooks } = queueSetup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		const pin = one.head!;
		await pass();
		report(forge, "SUCCESS");
		let tokens = 0;
		hooks.token = () => void (++tokens === 1 && denied());
		expect(await pass()).toEqual(["landed 1"]);
		expect([one.closed, one.merged, one.head]).toEqual([true, undefined, pin]);
	});

	test("never counts a failure of GitHub's own, and restores the branch once it passes", async () => {
		const { forge, pass, pins, refusals, raised, one } = await stuck((origin) => writeFileSync(lock(origin), ""));
		for (let minute = 1; minute <= 2 * RESTORE_ATTEMPTS; minute++)
			await expect(pass(minute)).rejects.toThrow("restoring topic-1");
		expect(refusals()).toBe(0);
		rmSync(lock(forge.origin));
		expect(await pass(10)).toEqual(["rebuilding 1,2", "building 1,2"]);
		expect(forge.ref("upstream/project", "refs/heads/topic-1")).toBe(pins[0]!);
		expect([raised, one.comments]).toEqual([[], undefined]);
	});
});

describe("the own queue's release PRs", () => {
	/** Each candidate's members in turn, reporting every build as passing, until the queue lands nothing more. */
	async function candidates(context: ReturnType<typeof queueSetup>): Promise<number[][]> {
		const built: number[][] = [];
		for (let pass = 0; pass < 10; pass++) {
			if (queued(context.forge)) {
				built.push(members(context.forge));
				report(context.forge, "SUCCESS");
			}
			const lines = await context.pass();
			if (lines.length === 0 && !queued(context.forge)) return built;
		}
		throw new Error("the queue did not settle");
	}

	test("lands a release-plz PR picked first alone, then batches the ordinary picks behind it", async () => {
		const context = queueSetup({ batch: 3 });
		const { forge } = context;
		const release = forge.pull("Release", { "CHANGELOG.md": "1\n" }, { branch: "release-plz-2026-12-18" });
		const two = forge.pull("Two", { "two.txt": "2\n" });
		const three = forge.pull("Three", { "three.txt": "3\n" });
		expect(await candidates(context)).toEqual([[1], [2, 3]]);
		// The release head moved to its own squash, so GitHub ties that commit to the release PR alone.
		expect([release.merged, two.merged, three.merged]).toEqual([true, true, true]);
		expect(git(forge.origin, "log", "--format=%s", "-1", release.head!)).toBe("Release (#1)");
		expect(git(forge.origin, "rev-parse", `${two.head!}^`)).toBe(release.head!);
	});

	test("batches ordinary picks only up to a release-plz/ PR, never across it", async () => {
		const context = queueSetup({ batch: 3 });
		const { forge } = context;
		forge.pull("One", { "one.txt": "1\n" });
		forge.pull("Release", { "CHANGELOG.md": "1\n" }, { branch: "release-plz/main" });
		forge.pull("Three", { "three.txt": "3\n" });
		forge.pull("Four", { "four.txt": "4\n" });
		expect(await candidates(context)).toEqual([[1], [2], [3, 4]]);
	});

	test("batches a branch that only resembles a release branch", async () => {
		const context = queueSetup({ batch: 2 });
		context.forge.pull("One", { "one.txt": "1\n" }, { branch: "release-plz" });
		context.forge.pull("Two", { "two.txt": "2\n" }, { branch: "my-release-plz-fix" });
		expect(await candidates(context)).toEqual([[1, 2]]);
	});
});
