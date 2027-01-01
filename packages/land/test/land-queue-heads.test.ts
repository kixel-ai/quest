// How the own queue tells GitHub a squash landed: head branches moved before the base, so GitHub marks the PRs merged,
// and the issues a closed PR links as closing closed on the default branch, against the shared fake GitHub
// (test/land-shared.ts), whose upstream replays ref updates in order as GitHub does.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pipeReceipt } from "@kixel-ai/quest-cli/test/fixture";
import { pin } from "@kixel-ai/quest-github/land";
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
async function landAll(context: ReturnType<typeof queueSetup>): Promise<void> {
	for (let pass = 0; pass < 10; pass++) {
		if (queued(context.forge)) report(context.forge, "SUCCESS");
		const lines = await context.pass();
		if (lines.length === 0 && !queued(context.forge)) return;
	}
	throw new Error("the queue did not settle");
}

test("the Dependabot step runs before the queue is read, so a request it replaced is never ejected as head_moved", async () => {
	const { forge, queue, pass } = queueSetup();
	const pull = forge.pull("Bump", { "one.txt": "1\n" });
	const pushed = forge.push(pull, { "one.txt": "2\n" });
	queue.dependabot = {
		pass: async () => {
			pull.autoMerge = { ...pull.autoMerge!, commitBody: pin(pushed) };
			return ["dependabot 1"];
		},
	};
	expect(await pass()).toEqual(["dependabot 1", "building 1"]);
	expect(pull.comments ?? []).toEqual([]);
});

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
		// The heads move at once, in either order, and always before the base.
		const last = moves(forge.origin).slice(-3);
		expect([last.slice(0, 2).sort(), last[2]]).toEqual([
			["refs/heads/topic-1", "refs/heads/topic-2"],
			"refs/heads/main",
		]);
	});

	/** Run `script` on upstream before it takes each push, with the pushed branch's name in `$branch`. */
	const onPush = (origin: string, script: string) =>
		writeFileSync(
			join(origin, "hooks", "pre-receive"),
			`#!/bin/sh\nread -r _ _ ref\nbranch=\${ref#refs/heads/}\n${script}\nexit 0\n`,
			{ mode: 0o755 },
		);

	test("pushes a batch's heads concurrently", async () => {
		const { forge, pass } = queueSetup({ batch: 2 });
		forge.pull("One", { "one.txt": "1\n" });
		forge.pull("Two", { "two.txt": "2\n" });
		await pass();
		report(forge, "SUCCESS");
		// Upstream takes neither head until both pushes have arrived, and refuses them if one never does.
		const arrived = (name: string) => `[ -e '${join(forge.origin, "arrived-")}${name}' ]`;
		onPush(
			forge.origin,
			`case $branch in topic-*) : > '${join(forge.origin, "arrived-")}'$branch
tries=0
until ${arrived("topic-1")} && ${arrived("topic-2")}; do tries=$((tries + 1)); [ $tries -lt 200 ] || exit 1; sleep 0.02; done;; esac`,
		);
		expect(await pass()).toEqual(["landed 1", "landed 2"]);
		expect(forge.repo.pulls.map(({ merged }) => merged)).toEqual([true, true]);
	});

	test("rolls every head back only once no move is in flight, when a writer's push refuses one", async () => {
		const { forge, pass, hooks } = queueSetup({ batch: 3 });
		const pulls = ["One", "Two", "Three"].map((title) => forge.pull(title, { [`${title}.txt`]: "x\n" }));
		const pins = pulls.map(({ head }) => head!);
		await pass();
		const base = forge.main();
		report(forge, "SUCCESS");
		// Two's move is refused at once, as a writer pushed, while the others' are still on their way.
		let written: string | undefined;
		hooks.token = () => {
			if (written) return;
			written = forge.push(pulls[1]!, { "more.txt": "m\n" });
			onPush(forge.origin, "case $branch in topic-1|topic-3) sleep 0.3;; esac");
		};
		expect(await pass()).toEqual(["refused 2"]);
		const at = [1, 2, 3].map((number) => forge.ref("upstream/project", `refs/heads/topic-${number}`));
		expect(at).toEqual([pins[0]!, written!, pins[2]!]);
		expect(forge.main()).toBe(base);
	});

	test("a move that throws leaves the others recorded, for the next pass to put back and land", async () => {
		const { forge, queue, pass, hooks } = queueSetup({ batch: 2 });
		forge.pull("One", { "one.txt": "1\n" });
		forge.pull("Two", { "two.txt": "2\n" });
		await pass();
		const tip = queued(forge)!;
		report(forge, "SUCCESS");
		onPush(forge.origin, "case $branch in topic-*) sleep 0.3;; esac");
		let tokens = 0;
		hooks.token = () => {
			if (++tokens === 2) throw new Error("no token");
		};
		await expect(pass()).rejects.toThrow("no token");
		// The pass ended after both moves did, with the one GitHub took on record.
		const heads = JSON.parse(readFileSync(join(queue.state, "queue.json"), "utf8")).active.landing.heads;
		const moved = heads.filter(
			({ ref, to }: { ref: string; to: string }) => forge.ref("upstream/project", `refs/heads/${ref}`) === to,
		);
		expect([heads.length, moved.length]).toEqual([2, 1]);
		hooks.token = undefined;
		expect(await pass()).toEqual(["landed 1", "landed 2"]);
		expect(forge.main()).toBe(tip);
	});

	const CLAIM = "quest/m0/a";
	const branches = (origin: string) => git(origin, "for-each-ref", "--format=%(refname:short)", "refs/heads/quest");

	test.each([
		["its landed commit", undefined],
		["its tested head, which a rule kept from moving", [{ type: "non_fast_forward", ruleset_id: 2 }]],
	])("deletes a landed claim branch still at %s", async (_, rules) => {
		const { forge, pass } = queueSetup();
		forge.pull("Finish A", { "a.txt": "a\n" }, { branch: CLAIM });
		if (rules) forge.repo.branchRules = { [CLAIM]: rules };
		await pass();
		report(forge, "SUCCESS");
		expect(branches(forge.origin)).toBe(CLAIM);
		expect(await pass()).toEqual(["landed 1"]);
		expect(branches(forge.origin)).toBe("");
	});

	test("keeps a landed claim branch pushed to since, even as its deletion is on its way", async () => {
		for (const late of [false, true]) {
			const { forge, queue, pass, intercept, warnings } = queueSetup();
			forge.pull("Finish A", { "a.txt": "a\n" }, { branch: CLAIM });
			await pass();
			const tested = queued(forge)!;
			report(forge, "SUCCESS");
			let pushed: string | undefined;
			const follow = () => {
				if (pushed || forge.main() !== tested) return;
				const who = ["-c", "user.name=a", "-c", "user.email=a@example.test"];
				pushed = git(forge.origin, ...who, "commit-tree", `${tested}^{tree}`, "-p", tested, "-m", "follow-up");
				git(forge.origin, "update-ref", `refs/heads/${CLAIM}`, pushed);
			};
			if (late) {
				// After the queue read the branch, only the lease can keep the push.
				const read = queue.read;
				queue.read = async (root, args) => {
					const answer = await read(root, args);
					if (args.includes(`refs/heads/${CLAIM}`)) follow();
					return answer;
				};
			} else
				intercept.push((url) => {
					if (url.includes("/issues/1/comments")) follow();
					return undefined;
				});
			expect(await pass()).toEqual(["landed 1"]);
			expect(pushed).toBeDefined();
			expect(forge.ref("upstream/project", `refs/heads/${CLAIM}`)).toBe(pushed!);
			expect(warnings.some((line) => line.includes(`deleting refs/heads/${CLAIM} failed`))).toBe(late);
		}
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
		await landAll(context);
		expect(one.merged).toBe(true);
	});

	test.each(["topic-1", "main"])(
		"a stop after the remote accepted %s reconciles the ambiguous push on restart",
		async (branch) => {
			const stop = new AbortController();
			const { forge, queue, pass } = queueSetup({ stop: stop.signal });
			const one = forge.pull("One", { "one.txt": "1\n" });
			await pass();
			const tested = queued(forge)!;
			report(forge, "SUCCESS");
			const ready = join(queue.state, "pushed");
			const pushed = pipeReceipt(ready);
			const hook = join(forge.origin, "hooks", "post-receive");
			writeFileSync(
				hook,
				`#!/bin/sh
read old new ref
[ "$ref" = "refs/heads/${branch}" ] || exit 0
echo "$new" > '${ready}'
exec sleep 300
`,
				{ mode: 0o755 },
			);
			const landing = pass();
			expect((await pushed).trim()).toBe(tested);
			stop.abort();
			await expect(landing).rejects.toMatchObject({ name: "AbortError" });
			rmSync(hook);
			queue.stop = undefined;
			const moved = moves(forge.origin).length;
			expect(await pass()).toEqual(["landed 1"]);
			expect(await pass()).toEqual([]);
			expect(moves(forge.origin).slice(moved)).toEqual(
				branch === "main" ? [] : ["refs/heads/topic-1", "refs/heads/topic-1", "refs/heads/main"],
			);
			expect(forge.main()).toBe(tested);
			expect(one.comments!.filter(({ body }) => body.includes("quest land: landed"))).toHaveLength(1);
		},
	);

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
