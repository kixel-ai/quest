// The private tree of each run, and which trees a later run may remove. Every test here has a review directory of its own.

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import * as fc from "fast-check";
import { fill, reapAbandoned, removeTree, reviewDirectory, withScratch, workspace } from "../src/review/scratch";
import { currentOwner } from "../src/sys/supervise";
import { git } from "./review-fakes";

const unix = test.skipIf(process.platform === "win32");

/** A review directory no other run on this host uses. */
function directory() {
	const dir = join(realpathSync(tempDir()), "reviews");
	return { dir, env: { QUEST_REVIEW_DIR: dir } as NodeJS.ProcessEnv };
}

/** What a live run's owner file holds. */
async function liveOwner(): Promise<Record<string, unknown>> {
	const { env } = directory();
	return withScratch(env, async (scratch) => JSON.parse(readFileSync(`${scratch}.owner`, "utf8")));
}

const exited = () => spawnSync(process.execPath, ["-e", ""]).pid;

unix("a run's tree is private, owned while it runs, and gone once it settles", async () => {
	const { dir, env } = directory();
	let tree = "";
	const mode = (path: string) => statSync(path).mode & 0o777;
	await withScratch(env, async (scratch) => {
		tree = scratch;
		expect(dirname(scratch)).toBe(dir);
		expect([dir, scratch, `${scratch}.owner`].map(mode)).toEqual([0o700, 0o700, 0o600]);
		// Only Linux tells when a process started, and JSON leaves out a field that is undefined.
		const owner = JSON.parse(JSON.stringify(currentOwner()));
		expect(JSON.parse(readFileSync(`${scratch}.owner`, "utf8"))).toMatchObject(owner);
		const turn = workspace(scratch, { "a/b": "text" });
		expect(dirname(turn)).toBe(scratch);
		expect([turn, join(turn, "a"), join(turn, "a/b")].map(mode)).toEqual([0o700, 0o700, 0o600]);
		// Its own process still runs.
		reapAbandoned(env);
		expect(existsSync(scratch)).toBe(true);
		await withScratch(env, async (other) => expect(other).not.toBe(scratch));
	});
	expect(readdirSync(dir)).toEqual([]);
	await expect(
		withScratch(env, async () => {
			throw new Error("seat failed");
		}),
	).rejects.toThrow("seat failed");
	expect(readdirSync(dir)).toEqual([]);
	expect(basename(tree)).toMatch(/^review-[0-9a-f]{8}$/);
});

unix("the reaper removes exactly the trees whose process provably exited", async () => {
	const live = await liveOwner();
	const gone = { ...live, pid: exited(), start: "0" };
	const unnamed = { ...gone, pidNamespace: undefined };
	// On Linux the newer format names a PID namespace, so an earlier release's owner proves nothing there. Another
	// container's proves nothing anywhere.
	const owners: Record<string, [owner: string, reaped: boolean]> = {
		gone: [JSON.stringify(gone), true],
		"gone, with a later release's field": [JSON.stringify({ ...gone, later: 1 }), true],
		live: [JSON.stringify(live), false],
		"another host's": [JSON.stringify({ ...gone, host: `${hostname()}-other` }), false],
		"another container's": [JSON.stringify({ ...gone, pidNamespace: "pid:[1]" }), false],
		"an earlier release's": [JSON.stringify(unnamed), process.platform !== "linux"],
		"cut short": [JSON.stringify(gone).slice(0, 20), false],
		empty: ["", false],
		"no process": [JSON.stringify({ ...gone, pid: 0 }), false],
	};
	const kinds = fc.constantFrom(...Object.keys(owners));
	fc.assert(
		fc.property(fc.array(fc.tuple(kinds, fc.boolean()), { maxLength: 8 }), (trees) => {
			const { dir, env } = directory();
			reviewDirectory(env);
			for (const [i, [kind, made]] of trees.entries()) {
				// A run killed between its owner file and its tree leaves the file alone.
				if (made) fill(join(dir, `review-${i}`), { "checkout/file": "text" });
				writeFileSync(join(dir, `review-${i}.owner`), owners[kind]![0]);
			}
			reapAbandoned(env);
			const kept = trees.flatMap(([kind, made], i) =>
				owners[kind]![1] ? [] : [...(made ? [`review-${i}`] : []), `review-${i}.owner`],
			);
			expect(readdirSync(dir).sort()).toEqual(kept.sort());
		}),
		{ numRuns: 50 },
	);
});

unix("the reaper leaves what no owner file beside it names, and follows no link", async () => {
	const { dir, env } = directory();
	reviewDirectory(env);
	const gone = JSON.stringify({ ...(await liveOwner()), pid: exited(), start: "0" });
	const outside = join(realpathSync(tempDir()), "outside");
	fill(outside, { file: "kept" });
	// Earlier releases left these, some of them while they still run.
	for (const name of ["review-AbC123", "diff-0123456789abcdef", "other"]) fill(join(dir, name), { file: "kept" });
	// None is a name a run gives its tree.
	for (const name of ["diff-1.owner", "review-.owner", "review-a.b.owner", "review-1.owner.bak", ".owner"])
		writeFileSync(join(dir, name), gone);
	const kept = readdirSync(dir).sort();
	// A tree whose commands left a link, or which is itself one, loses the link alone.
	fill(join(dir, "review-1"), { file: "gone" });
	symlinkSync(outside, join(dir, "review-1", "link"));
	symlinkSync(outside, join(dir, "review-2"));
	for (const name of ["review-1", "review-2"]) writeFileSync(join(dir, `${name}.owner`), gone);
	reapAbandoned(env);
	expect(readdirSync(dir).sort()).toEqual(kept);
	expect(readFileSync(join(outside, "file"), "utf8")).toBe("kept");
	expect(readFileSync(join(dir, "review-AbC123", "file"), "utf8")).toBe("kept");
});

unix("a tree comes off though its commands left directories nobody can list or change", async () => {
	const { dir, env } = directory();
	const outside = join(realpathSync(tempDir()), "outside");
	fill(outside, { file: "kept" });
	chmodSync(outside, 0o500);
	await withScratch(env, async (scratch) => {
		fill(scratch, { "locked/inner/file": "text", "listed/file": "text" });
		symlinkSync(outside, join(scratch, "locked", "link"));
		chmodSync(join(scratch, "locked", "inner"), 0o000);
		chmodSync(join(scratch, "locked"), 0o000);
		chmodSync(join(scratch, "listed"), 0o500);
	});
	expect(readdirSync(dir)).toEqual([]);
	expect(statSync(outside).mode & 0o777).toBe(0o500);
	chmodSync(outside, 0o700);
	expect(() => removeTree(join(dir, "never-made"))).not.toThrow();
});

// Where no entry of the review directory can go, as an immutable file holds its own tree.
unix.skipIf(process.getuid?.() === 0)(
	"a tree that cannot be removed only warns, and a later run removes it",
	async () => {
		const { dir, env } = directory();
		const warnings: string[] = [];
		const warn = (text: string) => void warnings.push(text);
		const gone = JSON.stringify({ ...(await liveOwner()), pid: exited(), start: "0" });
		const trees: string[] = [];
		try {
			const run = (use: () => Promise<string>) =>
				withScratch(
					env,
					async (scratch) => {
						trees.push(scratch);
						chmodSync(dir, 0o500);
						return use();
					},
					{ warn },
				);
			// Neither what the run returned nor why it failed is lost.
			expect(await run(async () => "round")).toBe("round");
			chmodSync(dir, 0o700);
			await expect(run(() => Promise.reject(new Error("seat failed")))).rejects.toThrow("seat failed");
			expect(warnings).toEqual(trees.map((tree) => expect.stringContaining(`cannot remove ${tree}`)));
			// Their process has exited by the next review, which goes past both, and past an owner it cannot read.
			for (const tree of trees) writeFileSync(`${tree}.owner`, gone);
			chmodSync(dir, 0o700);
			mkdirSync(join(dir, "review-0.owner"));
			chmodSync(dir, 0o500);
			warnings.length = 0;
			reapAbandoned(env, warn);
			expect(warnings).toHaveLength(3);
			for (const each of [
				`cannot tell whose ${join(dir, "review-0")} is`,
				...trees.map((tree) => `cannot remove ${tree}`),
			])
				expect(warnings).toContainEqual(expect.stringContaining(each));
		} finally {
			chmodSync(dir, 0o700);
		}
		reapAbandoned(env, warn);
		expect(readdirSync(dir)).toEqual(["review-0.owner"]);
	},
);

unix("a run refuses a review directory another user could control, or one in a repository", async () => {
	const shared = tempDir();
	symlinkSync(tempDir(), join(shared, "link"));
	const use = (dir: string) => withScratch({ QUEST_REVIEW_DIR: dir }, async () => "ran");
	await expect(use(join(shared, "link"))).rejects.toThrow("is a symlink or not a directory");
	git(shared, "init", "-q");
	await expect(use(join(shared, "reviews"))).rejects.toThrow(`lies in the repository at ${realpathSync(shared)}`);
	expect(readdirSync(join(shared, "reviews"))).toEqual([]);
});

test.each(["", " ", "reviews", "./reviews"])("QUEST_REVIEW_DIR=%j is refused as not absolute", (dir) => {
	expect(() => reapAbandoned({ QUEST_REVIEW_DIR: dir })).toThrow("QUEST_REVIEW_DIR must be an absolute path");
});

unix("runs in one directory each keep their own tree while others start, end, and reap", async () => {
	const { dir, env } = directory();
	mkdirSync(dir, { mode: 0o700 });
	await Promise.all(
		Array.from({ length: 20 }, (_, i) =>
			withScratch(env, async (scratch) => {
				fill(scratch, { file: String(i) });
				for (let turn = 0; turn < 5; turn++) {
					await new Promise(setImmediate);
					reapAbandoned(env);
					expect(readFileSync(join(scratch, "file"), "utf8")).toBe(String(i));
				}
			}),
		),
	);
	expect(readdirSync(dir)).toEqual([]);
});
