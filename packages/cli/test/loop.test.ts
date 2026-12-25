// `quest loop`: the checkpoint a coordinator hands to a fresh session, shared by a clone's worktrees and owned by one.
import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { git } from "@kixel-ai/quest-local/sys/git";
import { clearLoop, type LoopState, loopOutput, parseLoop, readLoop, saveLoop, takeLoop } from "../src/pr/loop";
import { described, initRepository, tempDir } from "./fixture";

const old = { harness: "claude", session: "old", pid: null };
const fresh = { harness: "codex", session: "fresh", pid: null };
const owner = ({ harness, session }: typeof old) => ({ harness, session, process: null });
const state: LoopState = {
	command: "/quest-run m0",
	delegates: [{ thread: "t1", environment: null, target: "https://github.com/o/r/pull/1" }],
	decisions: ["quest/m0/a.md: which?"],
	picks: ["https://github.com/o/r/pull/2"],
	afk: "2026-12-24T00:00:00Z",
	retries: { "quest/m0/b.md": 1 },
};

test("a fresh session in another worktree takes the loop, and the one it replaced can no longer change it", async () => {
	const root = initRepository();
	git(root, ["commit", "--allow-empty", "-m", "base"]);
	const linked = join(tempDir(), "linked");
	git(root, ["worktree", "add", linked]);
	expect(readLoop(root)).toBeNull();
	await expect(takeLoop(root, fresh)).rejects.toThrow("no loop checkpoint");

	await saveLoop(root, old, state, { now: 0 });
	const epoch = "1970-01-01T00:00:00.000Z";
	const kept = { ...state, owner: owner(old), savedAt: epoch, startedAt: epoch, rounds: 1 };
	expect(described(loopOutput, readLoop(linked))).toEqual(kept);
	await expect(saveLoop(linked, fresh, state)).rejects.toThrow("belongs to claude session old");
	await expect(clearLoop(linked, fresh)).rejects.toThrow("belongs to claude session old");
	expect(readLoop(root)).toEqual(kept);

	await saveLoop(root, old, state, { now: 1000 });
	const saved = { ...kept, savedAt: "1970-01-01T00:00:01.000Z", rounds: 2 };
	expect(readLoop(root)).toEqual(saved);

	// The budget is the session's, so a fresh one starts its own.
	const startedAt = "1970-01-01T00:00:02.000Z";
	expect(await takeLoop(linked, fresh, 2000)).toEqual({ ...saved, owner: owner(fresh), startedAt, rounds: 0 });
	await expect(saveLoop(root, old, state)).rejects.toThrow("belongs to codex session fresh");
	await saveLoop(linked, fresh, { ...state, picks: [] });
	expect(readLoop(root)).toMatchObject({ owner: owner(fresh), picks: [], startedAt, rounds: 1 });
	await clearLoop(linked, fresh);
	expect(readLoop(root)).toBeNull();
});

// Windows shows no process that ends with a session.
test.skipIf(process.platform === "win32")(
	"a handed-off loop waits for a take, and one whose owner's process ended is free",
	async () => {
		const root = initRepository();
		await saveLoop(root, old, state, { handOff: true });
		described(loopOutput, readLoop(root));
		await expect(saveLoop(root, fresh, state)).rejects.toThrow("was handed off");
		await takeLoop(root, old);
		await expect(saveLoop(root, fresh, state)).rejects.toThrow("claude session old");

		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
		try {
			await saveLoop(root, { ...old, pid: child.pid! }, state);
			expect(described(loopOutput, readLoop(root))?.owner?.process).toMatchObject({ pid: child.pid });
			await expect(saveLoop(root, fresh, state)).rejects.toThrow("claude session old");
		} finally {
			const exited = once(child, "exit");
			child.kill();
			await exited;
		}
		await saveLoop(root, fresh, state);
		expect(readLoop(root)!.owner).toEqual(owner(fresh));
	},
);

test("a saved state has exactly the documented fields", () => {
	expect(parseLoop(JSON.stringify(state))).toEqual(state);
	expect(parseLoop(JSON.stringify({ ...state, command: "$quest-yolo m0" })).command).toBe("$quest-yolo m0");
	const bad: [unknown, string][] = [
		[null, "exactly"],
		[{ ...state, extra: 1 }, "exactly"],
		[{ ...state, retries: undefined }, "exactly"],
		[{ ...state, command: "rm -rf /" }, "command"],
		[{ ...state, command: "/quest-yolo afk m0" }, "command"],
		[{ ...state, delegates: [{ thread: "t1", target: "x" }] }, "delegates"],
		[{ ...state, decisions: [1] }, "decisions"],
		[{ ...state, picks: "all" }, "picks"],
		[{ ...state, afk: true }, "afk"],
		[{ ...state, retries: { a: -1 } }, "retries"],
	];
	for (const [value, message] of bad) expect(() => parseLoop(JSON.stringify(value))).toThrow(message);
	expect(() => parseLoop("{")).toThrow("JSON");
});

test("quest loop keeps the calling session's state and exits 3 for any other", async () => {
	const root = initRepository();
	const loop = (session: string, input: string, ...flags: string[]) => {
		const env = {
			...process.env,
			CODEX_THREAD_ID: "",
			ANTIGRAVITY_CONVERSATION_ID: "",
			CLAUDE_CODE_SESSION_ID: session,
		};
		const bin = join(import.meta.dirname, "../src/bin.ts");
		const ran = spawnSync(process.execPath, ["--no-env-file", bin, "--root", root, "loop", ...flags], { env, input });
		const stdout = ran.stdout.toString();
		if (stdout !== "") described(loopOutput, JSON.parse(stdout));
		return [ran.status, stdout] as const;
	};
	expect(loop("", "")).toEqual([0, "null\n"]);
	expect(loop("", JSON.stringify(state), "--save")[0]).toBe(2);
	expect(loop("old", "{}", "--save")[0]).toBe(2);
	expect(loop("old", JSON.stringify(state), "--save")).toEqual([0, ""]);
	expect(loop("fresh", JSON.stringify(state), "--save")[0]).toBe(3);
	expect(loop("fresh", "", "--save", "--take")[0]).toBe(2);
	const [code, taken] = loop("fresh", "", "--take");
	expect([code, JSON.parse(taken)]).toMatchObject([0, { ...state, owner: { harness: "claude", session: "fresh" } }]);
	expect(loop("old", "", "--clear")[0]).toBe(3);
	expect(loop("fresh", "", "--clear")).toEqual([0, ""]);
	expect(loop("", "")).toEqual([0, "null\n"]);
});
