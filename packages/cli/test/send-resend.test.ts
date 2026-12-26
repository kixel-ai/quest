// Sessions sent again once their PRs are known.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseUpload } from "@kixel-ai/quest-core/record";
import { hook } from "../src/quest/hooks/dispatch";
import { reachBranch, saveStarted } from "../src/review/routing";
import { queue } from "../src/telemetry/queue";
import { sendPass } from "../src/telemetry/send";
import { RECORDS_INTERVAL } from "../src/telemetry/start-flush";
import {
	checkout,
	clockOf,
	flushing,
	forkOfAcme,
	home,
	later,
	opened,
	pending,
	quarantined,
	remembered,
	sender,
	session,
	stopped,
	transcript,
} from "./send-fixture";

test("a session sent before its branch's PR opened is resent with the PR on its group's next pass", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = session("s1", "fix/x", { files: [transcript()] });
	const before = sender(env, 200, [first]);
	await sendPass(before.deps);
	expect(parseUpload(before.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([["s1", []]]);
	expect(remembered(env)).toEqual(["s1"]);
	// The PR opens; nothing reads it until the repository's next session is sent, which queues s1 again.
	const s2 = later(env, root, "s2");
	const pr = opened(9, "fix/x", "2026-11-06T13:30:00Z");
	const next = sender(env, 200, [first, s2], () => {}, [pr]);
	next.clock.now = Date.parse("2026-11-06T14:00:00Z");
	await sendPass(next.deps);
	expect(parseUpload(next.uploads[0]!.body).records.map((r) => r.session)).toEqual(["s2"]);
	expect(pending(env)).toHaveLength(1);
	// Its resend widens token-max's window back to its start, once, and names the PR; nothing waits after it.
	const resend = sender(env, 200, [first, s2], () => {}, [pr]);
	await sendPass(resend.deps);
	expect(resend.windows).toEqual([new Date("2026-11-06T10:00:00Z")]);
	expect(resend.selections).toEqual([["s1"]]);
	expect(parseUpload(resend.uploads[0]!.body).records.map((r) => [r.session, r.pulls, r.role])).toEqual([
		["s1", [9], "implementing"],
	]);
	expect(pending(env)).toEqual([]);
	// s2 stays remembered, as main heads no PR either.
	expect(remembered(env)).toEqual(["s2"]);
});

test("a flush sends the resend its own pass queues, an interval later, with no other trigger", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = session("s1", "fix/x", { files: [transcript()] });
	await sendPass(sender(env, 200, [first]).deps);
	const s2 = later(env, root, "s2");
	const next = sender(env, 200, [first, s2], () => {}, [opened(9, "fix/x", "2026-11-06T13:30:00Z")]);
	next.clock.now = Date.parse("2026-11-06T14:00:00Z");
	const { run, passes } = flushing(next);
	await run();
	expect(next.uploads.map((upload) => parseUpload(upload.body).records.map((r) => [r.session, r.pulls]))).toEqual([
		[["s2", []]],
		[["s1", [9]]],
	]);
	expect(passes).toEqual([Date.parse("2026-11-06T14:00:00Z"), Date.parse("2026-11-06T14:00:00Z") + RECORDS_INTERVAL]);
	expect(pending(env)).toEqual([]);
});

test("a session whose checkout is deleted names the repository and PR it started on", async () => {
	// Whether the fork a sub-agent's origin pushed to is private, of this public repository.
	for (const fork of [false, true]) {
		const env = home();
		const root = checkout();
		execFileSync("git", ["-C", root, "symbolic-ref", "HEAD", "refs/heads/fix/y"]);
		// s2's start names the repository's former name, which GitHub now serves as acme/proj.
		saveStarted(env, "claude", "s2", {
			origin: "old/proj",
			repositories: ["old/proj"],
			branch: "fix/y",
			transcript: transcript(),
		});
		for (const id of ["s1"])
			hook(
				{
					hook_event_name: "SessionStart",
					cwd: root,
					session_id: id,
					source: "startup",
					transcript_path: transcript(),
				},
				{ env },
			);
		for (const id of ["s1", "s2", "s3"]) queue({ ...stopped(root), session: id }, env);
		rmSync(root, { recursive: true });
		// token-max resolves no repository for a deleted checkout.
		const gone = { cwd: root, repositories: null, files: [transcript()] };
		const sessions = [
			// Its transcript names the branch it moved to; its start names the repository.
			session("s1", "fix/x", gone),
			// Its transcript names no branch, so the one it started on heads its PR.
			session("s2", "fix/y", { ...gone, branches: [] }),
			// It started before Quest's hooks kept starts, in a folder no other session's start names.
			session("s3", "fix/x", { ...gone, cwd: join(root, "elsewhere") }),
			// Its parent's sub-agent in the same deleted folder, which no stop names, goes with it.
			session("sub", "HEAD", { ...gone, parent: "s1" }),
			// A sub-agent in a deleted checkout of its own, whose origin pushes to a fork, goes by the origin it fetched from.
			session("pushedToFork", "fix/x", { ...gone, parent: "s1", cwd: join(root, "isolated") }),
			// One there with no start of its own borrows only the origin that one fetched from, not the fork it pushed to.
			session("borrower", "fix/x", { ...gone, parent: "s1", cwd: join(root, "isolated") }),
			// One whose origin fetched from a mirror off GitHub has no origin to route by, as its live checkout had none.
			session("mirrored", "fix/x", { ...gone, parent: "s1", cwd: join(root, "mirrored") }),
		];
		saveStarted(env, "claude", "pushedToFork", {
			origin: "acme/proj",
			repositories: ["acme/proj", "me/proj"],
			branch: "fix/x",
			transcript: transcript(),
		});
		saveStarted(env, "claude", "mirrored", {
			origin: null,
			repositories: ["acme/proj"],
			branch: "fix/x",
			transcript: transcript(),
		});
		const pulls = [opened(9, "fix/x", "2026-11-06T10:20:00Z"), opened(10, "fix/y", "2026-11-06T10:20:00Z")];
		const { deps, uploads } = sender(env, 200, sessions, () => {}, pulls);
		forkOfAcme(deps, { fork, parent: false });
		await sendPass(deps);
		expect(parseUpload(uploads[0]!.body).records.map((r) => [r.session, r.pulls, r.branch])).toEqual([
			["s1", [9], "fix/x"],
			["s2", [10], "fix/y"],
			["s3", [], "fix/x"],
			["sub", [9], "fix/x"],
			// A private fork of this public repository keeps its sub-agent's session to itself.
			...(fork ? [] : [["pushedToFork", [9], "fix/x"]]),
			...(fork ? [] : [["borrower", [9], "fix/x"]]),
		]);
	}
});

test("a session that took a fork's PR is recorded on it, never on a same-named branch's", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	saveStarted(env, "claude", "s1", {
		origin: "acme/proj",
		repositories: ["acme/proj"],
		branch: "main",
		transcript: transcript(),
	});
	const at = Date.parse("2026-11-06T10:10:00Z");
	reachBranch(env, "claude", "s1", "patch-1", at, "https://github.com/Acme/proj/pull/40");
	const own = opened(9, "patch-1", "2026-11-06T10:05:00Z");
	const fork = opened(40, "patch-1", "2026-11-06T10:06:00Z");
	fork.head.repo.full_name = "someone/proj";
	const { deps, uploads } = sender(env, 200, [session("s1", "main", { files: [transcript()] })], () => {}, [fork, own]);
	await sendPass(deps);
	expect(parseUpload(uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([["s1", [40]]]);
});

test("a session sent before a PR opened on the branch it started on is resent with that PR", async () => {
	const env = home();
	const root = checkout();
	execFileSync("git", ["-C", root, "symbolic-ref", "HEAD", "refs/heads/fix/y"]);
	const file = transcript();
	hook(
		{ hook_event_name: "SessionStart", cwd: root, session_id: "s1", source: "startup", transcript_path: file },
		{ env },
	);
	queue(stopped(root), env);
	// Its transcript names only the branch it moved to.
	const first = session("s1", "fix/x", { files: [file] });
	await sendPass(sender(env, 200, [first]).deps);
	expect(remembered(env)).toEqual(["s1"]);
	const s2 = later(env, root, "s2");
	const pr = opened(9, "fix/y", "2026-11-06T13:30:00Z");
	const next = sender(env, 200, [first, s2], () => {}, [pr]);
	next.clock.now = Date.parse("2026-11-06T14:00:00Z");
	await sendPass(next.deps);
	const resend = sender(env, 200, [first, s2], () => {}, [pr]);
	await sendPass(resend.deps);
	expect(parseUpload(resend.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([["s1", [9]]]);
});

test("a session remembered under a repository's former name is resent once a PR opens on its branch there", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = session("s1", "fix/x", { files: [transcript()] });
	await sendPass(sender(env, 200, [first]).deps);
	// The record was remembered before the repository moved, so it names the repository's former name.
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
	for (const group of readdirSync(dir))
		for (const name of readdirSync(join(dir, group))) {
			const path = join(dir, group, name);
			writeFileSync(path, readFileSync(path, "utf8").replaceAll("acme/proj", "old/proj"));
		}
	const s2 = later(env, root, "s2");
	const next = sender(env, 200, [first, s2], () => {}, [opened(9, "fix/x", "2026-11-06T13:30:00Z")]);
	next.clock.now = Date.parse("2026-11-06T14:00:00Z");
	await sendPass(next.deps);
	expect(pending(env)).toHaveLength(1);
});

test("a remembered repository GitHub fails to answer for holds the group's upload back, not repeats it", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = session("s1", "fix/x", { files: [transcript()] });
	await sendPass(sender(env, 200, [first]).deps);
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
	for (const group of readdirSync(dir))
		for (const name of readdirSync(join(dir, group))) {
			const path = join(dir, group, name);
			writeFileSync(path, readFileSync(path, "utf8").replaceAll("acme/proj", "broken/proj"));
		}
	const s2 = later(env, root, "s2");
	const next = sender(env, 200, [first, s2]);
	const github = next.deps.github;
	next.deps.github = () => ({
		...github(),
		fetch: (async (input: string | URL | Request, init?: RequestInit) =>
			new URL(String(input)).pathname === "/repos/broken/proj"
				? new Response("down", { status: 500 })
				: (github().fetch as typeof fetch)(input, init)) as typeof fetch,
	});
	await expect(sendPass(next.deps)).rejects.toThrow("broken/proj");
	expect(next.uploads).toEqual([]);
});

test("a pass that fails before its resends are queued reads their PRs again, even ones older than its sessions", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = session("s1", "fix/x", { files: [transcript()] });
	await sendPass(sender(env, 200, [first]).deps);
	expect(remembered(env)).toEqual(["s1"]);
	// The PR opens at 12:30, before s2 starts, so only the cursor's read still reaches it.
	const s2 = later(env, root, "s2");
	const pr = opened(9, "fix/x", "2026-11-06T12:30:00Z");
	const queueDir = join(env.XDG_STATE_HOME!, "quest", "records", "pending");
	// The upload succeeds, then queueing s1's resend fails: the queue's directory is a file for the rest of the pass.
	const failing = sender(
		env,
		200,
		[first, s2],
		() => {
			renameSync(queueDir, `${queueDir}.away`);
			writeFileSync(queueDir, "");
		},
		[pr],
	);
	failing.clock.now = Date.parse("2026-11-06T14:00:00Z");
	await expect(sendPass(failing.deps)).rejects.toThrow("EEXIST");
	rmSync(queueDir);
	renameSync(`${queueDir}.away`, queueDir);
	expect(pending(env)).toHaveLength(1);
	const retry = sender(env, 200, [first, s2], () => {}, [pr]);
	retry.clock.now += 120_000;
	await sendPass(retry.deps);
	expect(pending(env)).toHaveLength(1);
	const resend = sender(env, 200, [first, s2], () => {}, [pr]);
	await sendPass(resend.deps);
	expect(parseUpload(resend.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([["s1", [9]]]);
});

test("a resend names every PR its earlier upload did, even one its own window misses", async () => {
	const env = home();
	const root = checkout();
	const at = (time: string) => Date.parse(`2026-11-06T${time}:00Z`);
	// s0 starts at 10:00, so the first upload reads PR 7, last updated at 11:00; s1 starts after that update.
	queue({ ...stopped(root), session: "s0" }, env);
	writeFileSync(join(root, "s1.jsonl"), `{"type":"user","timestamp":"2026-11-06T11:30:00Z"}\n`);
	queue({ ...stopped(root), transcript: join(root, "s1.jsonl") }, env);
	const s0 = session("s0", "main", { files: [transcript()] });
	const late = { start: at("11:30"), end: at("11:50") };
	const s1 = session("s1", "quest/m0/a", {
		...late,
		files: [join(root, "s1.jsonl")],
		branches: [{ name: "quest/m0/a", first: at("11:30"), last: at("11:40") }],
	});
	const sub = session("sub", "fix/sub", {
		...late,
		parent: "s1",
		branches: [{ name: "fix/sub", first: at("11:30"), last: at("11:40") }],
	});
	const first = sender(env, 200, [s0, s1, sub]);
	await sendPass(first.deps);
	expect(parseUpload(first.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([
		["s0", []],
		["s1", [7]],
		["sub", [7]],
	]);
	// The sub-agent's PR opens, so the tree is resent, alone in its group's pass.
	const s2 = later(env, root, "s2");
	const pr = opened(11, "fix/sub", "2026-11-06T13:30:00Z");
	const next = sender(env, 200, [s0, s1, sub, s2], () => {}, [pr]);
	next.clock.now = at("14:00");
	await sendPass(next.deps);
	const resend = sender(env, 200, [s0, s1, sub, s2], () => {}, [pr]);
	await sendPass(resend.deps);
	expect(resend.windows).toEqual([new Date(late.start)]);
	expect(parseUpload(resend.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([
		["s1", [7]],
		["sub", [11]],
	]);
});

test("a moved session and a sub-agent's fresh branch wait for their own PRs; a PR on an older branch triggers nothing", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const at = (time: string) => Date.parse(`2026-11-06T${time}:00Z`);
	// s1 moved from quest/m0/a, whose PR 7 is open, to fix/y; its sub-agent works on fix/sub.
	const s1 = session("s1", "quest/m0/a", {
		files: [transcript()],
		branches: [
			{ name: "quest/m0/a", first: at("10:00"), last: at("10:10") },
			{ name: "fix/y", first: at("10:20"), last: at("10:30") },
		],
	});
	const sub = session("sub", "fix/sub", { parent: "s1" });
	const first = sender(env, 200, [s1, sub]);
	await sendPass(first.deps);
	expect(parseUpload(first.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([
		["s1", [7]],
		["sub", [7]],
	]);
	const pass = async (id: string, now: string, pulls: object[]) => {
		const s = later(env, root, id);
		const each = sender(env, 200, [s1, sub, s], () => {}, pulls);
		each.clock.now = Date.parse(`2026-11-06T${now}:00Z`);
		await sendPass(each.deps);
		const resend = sender(env, 200, [s1, sub, s], () => {}, pulls);
		await sendPass(resend.deps);
		return resend.uploads.map((u) => parseUpload(u.body).records.map((r) => [r.session, r.pulls]));
	};
	// Newest update first, as GitHub lists them.
	const pulls = [
		opened(12, "fix/y", "2026-11-06T15:30:00Z"),
		opened(11, "fix/sub", "2026-11-06T14:30:00Z"),
		opened(10, "quest/m0/a", "2026-11-06T13:30:00Z"),
	];
	// Another PR on quest/m0/a changes nothing attribution would send.
	expect(await pass("s2", "14:00", pulls.slice(2))).toEqual([]);
	// A PR on the sub-agent's branch resends the tree; s1 still waits for fix/y.
	expect(await pass("s3", "15:00", pulls.slice(1))).toEqual([
		[
			["s1", [7]],
			["sub", [11]],
		],
	]);
	expect(remembered(env)).toEqual(["s1", "s2", "s3"]);
	expect(await pass("s4", "16:00", pulls)).toEqual([
		[
			["s1", [12]],
			["sub", [11]],
		],
	]);
	expect(remembered(env)).toEqual(["s2", "s3", "s4"]);
});

test("a remembered session is forgotten once its transcript is gone or unlisted, without a notice", async () => {
	const env = home();
	const root = checkout();
	const files = [transcript(), transcript()];
	for (const id of ["gone", "unlisted"]) queue({ ...stopped(root), session: id }, env);
	const sessions = ["gone", "unlisted"].map((id, i) => session(id, `fix/${id}`, { files: [files[i]!] }));
	await sendPass(sender(env, 200, sessions).deps);
	expect(remembered(env)).toEqual(["gone", "unlisted"]);
	rmSync(files[0]!);
	const pulls = ["gone", "unlisted"].map((id, i) => opened(20 + i, `fix/${id}`, "2026-11-06T13:30:00Z"));
	const s2 = later(env, root, "s2");
	const next = sender(env, 200, [...sessions, s2], () => {}, pulls);
	next.clock.now = Date.parse("2026-11-06T14:00:00Z");
	await sendPass(next.deps);
	expect(pending(env)).toHaveLength(1);
	expect(remembered(env)).toEqual(["s2", "unlisted"]);
	// token-max no longer lists it, as once its transcript is pruned: its second pass drops it without a notice.
	const resend = sender(env, 200, [s2], () => {}, pulls);
	await sendPass(resend.deps);
	expect([pending(env).length, remembered(env)]).toEqual([1, ["s2", "unlisted"]]);
	await sendPass(resend.deps);
	expect(resend.uploads).toEqual([]);
	expect(pending(env)).toEqual([]);
	expect(remembered(env)).toEqual(["s2"]);
	expect(queue(stopped(root), env).notices).toEqual([]);
});

test("a pass whose every record is refused still remembers its sessions, reading their PRs again from where it did", async () => {
	const env = home();
	const root = checkout();
	queue({ ...stopped(root), session: "sent" }, env);
	const sent = session("sent", "fix/late", { files: [transcript()] });
	await sendPass(sender(env, 200, [sent]).deps);
	expect(remembered(env)).toEqual(["sent"]);
	const cursors = join(env.XDG_STATE_HOME!, "quest", "records", "read");
	const read = () => readdirSync(cursors).map((name) => readFileSync(join(cursors, name), "utf8"));
	const before = read();

	// The sent session's PR opens, in a pass whose own session is refused.
	queue(stopped(root), env);
	const refusedOne = session("s1", "fix/none", { files: [transcript()] });
	const late = {
		number: 9,
		html_url: "https://github.com/acme/proj/pull/9",
		title: "Late",
		head: { ref: "fix/late", repo: { full_name: "acme/proj" } },
		state: "open",
		draft: true,
		merged_at: null,
		created_at: "2026-11-06T10:10:00Z",
		updated_at: "2026-11-06T12:30:00Z",
		closed_at: null,
		body: "",
	};
	clockOf(env).now += 60 * 60_000;
	const refusing = sender(env, 400, [sent, refusedOne], undefined, [late]);
	expect(await sendPass(refusing.deps)).toEqual([]);
	expect(Object.keys(quarantined(env))).toEqual(["s1"]);
	expect(remembered(env).sort()).toEqual(["s1", "sent"]);
	expect(pending(env)).toHaveLength(1);
	expect(read()).toEqual(before);
	// The next pass resends the one whose PR opened.
	const next = sender(env, 200, [sent, refusedOne], undefined, [late]);
	await sendPass(next.deps);
	expect(parseUpload(next.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([["sent", [9]]]);
	expect(read()).not.toEqual(before);
});
