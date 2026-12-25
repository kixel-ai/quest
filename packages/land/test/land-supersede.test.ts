// The own queue's cleanup of the pull requests a landing supersedes, against the fake forge and real git.
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Context, drain } from "./land-queue-helpers";
import { git, questOnPath, queueSetup, report } from "./land-shared";

questOnPath();

/** A pull request nobody queued. */
const idle = (forge: Context["forge"], options: Parameters<Context["forge"]["pull"]>[2] = {}) =>
	forge.pull("Draft", { "draft.txt": "draft\n" }, { ...options, pull: { landing: false, autoMerge: undefined } });

const branches = (forge: Context["forge"]) =>
	git(forge.origin, "for-each-ref", "--format=%(refname:short)", "refs/heads/quest/").split("\n").filter(Boolean);

/** A parked draft on its claim branch, and the `quest-park/*` replacement that pins its head. */
function parked(context: Context, options: { contributor?: string } = {}) {
	const draft = idle(context.forge, { branch: "quest/m0/x" });
	const replacement = context.forge.pull(
		"Park",
		{ "park.txt": "parked\n" },
		{ ...options, branch: "quest-park/m0/x", pull: { body: `Supersedes: #${draft.number} (head ${draft.head})` } },
	);
	return { draft, replacement };
}

describe("the own queue's superseded pull requests", () => {
	test("close with one comment crediting the author, leaving their branch, and one bad entry stops nothing", async () => {
		const context = queueSetup();
		const { forge, refuse } = context;
		const original = idle(forge, { contributor: "friend" });
		const refused = idle(forge);
		forge.repo.issues.push({ number: 90, title: "An issue", author: "friend" });
		const landed = forge.pull(
			"Takeover",
			{ "new.txt": "new\n" },
			{ pull: { body: `Supersedes: #90\nSupersedes: #${refused.number}\nSupersedes: #${original.number}` } },
		);
		refuse.push((url, init) => url.endsWith(`/pulls/${refused.number}`) && init?.method === "PATCH");
		const { lines } = await drain(context, []);

		expect(lines).toContain(`landed ${landed.number}`);
		expect(landed.merged).toBe(true);
		expect(original).toMatchObject({ closed: true });
		expect(original.merged).toBeFalsy();
		expect(refused.closed).toBeFalsy();
		expect(original.comments).toHaveLength(1);
		expect(original.comments![0]!.body).toContain(
			`Superseded by https://github.com/upstream/project/pull/${landed.number}, which landed on main as [${forge.main().slice(0, 7)}](https://github.com/upstream/project/commit/${forge.main()}). Thanks to @author`,
		);
		expect(forge.ref("friend/project", `refs/heads/${original.branch}`)).toBe(original.head!);
		expect(forge.repo.issues[0]!.closed).toBeFalsy();
	});

	test("stay open when the landing's author cannot push", async () => {
		const context = queueSetup();
		const original = idle(context.forge);
		context.forge.pull(
			"Hostile",
			{ "new.txt": "new\n" },
			{ contributor: "friend", pull: { body: `Supersedes: #${original.number}` } },
		);
		expect((await drain(context, [])).lines).toContain("ignored Supersedes");
		expect(original.closed).toBeFalsy();
		expect(original.comments).toBeUndefined();
	});

	test.each([false, true])(
		"lose a parked draft's claim branch at the pinned head, already closed: %p",
		async (closed) => {
			const context = queueSetup();
			const { draft } = parked(context);
			draft.closed = closed;
			await drain(context, []);
			expect(draft.closed).toBe(true);
			expect(branches(context.forge)).toEqual([]);
			expect(draft.comments?.length ?? 0).toBe(closed ? 0 : 1);
		},
	);

	test("keep the claim branch when the replacement landed from a fork or an unparked branch", async () => {
		const context = queueSetup();
		const { draft } = parked(context, { contributor: "friend" });
		draft.closed = false;
		const other = idle(context.forge, { branch: "quest/m0/y" });
		context.forge.pull(
			"Takeover",
			{ "new.txt": "new\n" },
			{ pull: { body: `Supersedes: #${other.number} (head ${other.head})` } },
		);
		// The fork's author can push, so its draft still closes.
		context.forge.repo.pulls[1]!.association = "OWNER";
		await drain(context, []);
		expect([draft.closed, other.closed]).toEqual([true, true]);
		expect(branches(context.forge)).toEqual(["quest/m0/x", "quest/m0/y"]);
	});

	test("stay open with their branch once new commits move the pinned head", async () => {
		const context = queueSetup();
		const { draft } = parked(context);
		const old = draft.head!;
		const moved = context.forge.push(draft, { "more.txt": "more\n" });
		expect(moved).not.toBe(old);
		await drain(context, []);
		expect(draft.closed).toBeFalsy();
		expect(branches(context.forge)).toEqual(["quest/m0/x"]);
		expect(draft.comments).toHaveLength(1);
		expect(draft.comments![0]!.body).toContain(`supersedes this pull request at ${old}, but new commits arrived`);
	});

	test("reopen when a push beats the close", async () => {
		const context = queueSetup();
		const { draft } = parked(context);
		let pushed: string | undefined;
		context.refuse.push((url, init) => {
			if (pushed === undefined && url.endsWith(`/pulls/${draft.number}`) && init?.method === "PATCH")
				pushed = context.forge.push(draft, { "more.txt": "more\n" });
			return false;
		});
		await drain(context, []);
		expect(pushed).toBeDefined();
		expect(draft.closed).toBe(false);
		expect(branches(context.forge)).toEqual(["quest/m0/x"]);
		expect(draft.comments!.at(-1)!.body).toContain("new commits arrived");
	});

	/** A landing of a PR superseding `original`, whose close GitHub answers with `status` until `down` is cleared. */
	async function failing(status: number) {
		const context = queueSetup();
		const { forge, pass, intercept } = context;
		const original = idle(forge);
		forge.pull("Takeover", { "new.txt": "new\n" }, { pull: { body: `Supersedes: #${original.number}` } });
		const down = { status: status as number | undefined };
		intercept.push((url) =>
			down.status !== undefined && url.endsWith(`/pulls/${original.number}`)
				? Promise.resolve(Response.json({ message: "no" }, { status: down.status }))
				: undefined,
		);
		await pass();
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2", "will retry"]);
		return { ...context, original, down };
	}

	test("close on a later pass once an outage passes, however long, without holding the queue", async () => {
		const { pass, original, down, queue } = await failing(502);
		for (let minute = 1; minute <= 5; minute++) expect(await pass(minute)).toEqual(["will retry"]);
		// A pass within the minute asks nothing.
		expect(await pass(5)).toEqual([]);
		down.status = undefined;
		expect(await pass(6)).toEqual([`superseded ${original.number}`]);
		expect(original.closed).toBe(true);
		expect(existsSync(join(queue.state, "queue.json"))).toBe(false);
	});

	test("are given up after GitHub refuses three attempts", async () => {
		const { pass, original, queue } = await failing(422);
		expect(await pass(1)).toEqual(["will retry"]);
		expect(await pass(2)).toEqual(["skipped superseded"]);
		expect(await pass(3)).toEqual([]);
		expect(original.closed).toBeFalsy();
		expect(existsSync(join(queue.state, "queue.json"))).toBe(false);
	});
});
