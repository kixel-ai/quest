import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { nativeOs } from "../../packages/cli/src/ci/manifest";
import { scratchDir } from "../../packages/test-support/src/state";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "../../packages/test-support/src/stubs";
import { zip } from "../../packages/test-support/src/zip";
import { mock, run } from "../shell";
import { filters, select as selectAll } from "./batch";
import { script, served } from "./fixture";
import { type Api, download, HttpError } from "./github";

// windows.yml schedule and job fields from run 50085471356. Keep the
// authenticated run SHA distinct from the named head in the job marker.
const tip = "97d89e067c8a58f23b102e5536d2f6a2340a607b";
const previous = "ab032d9926e2db2cfd1ba2866c33f9c8d85a6968";
const base = "a9000011d26bb72f919ebdf1f400d4657872f7e3";
const main = [tip, previous, base];
const schedule = {
	id: 50085471356,
	head_sha: tip,
	head_branch: "main",
	event: "schedule",
	conclusion: "success",
	run_attempt: 1,
};
const dispatch = { ...schedule, event: "workflow_dispatch" };
const source = {
	workflow: "windows.yml",
	run: { ...schedule, id: 50085471357, conclusion: null },
	named: "",
	suites: ["x64", "arm64"],
};
const callback = { ...source, run: { ...dispatch, id: source.run.id, conclusion: null }, named: previous };
const record = (name: string, finished = 100) => ({
	name: `windows / quest-v1 ${name} ${finished}`,
	conclusion: "success",
});
const select = async (...args: Parameters<typeof selectAll>) => (await selectAll(...args)).jobs;
function replay(...runs: [typeof schedule, string[]][]): Api {
	return async (path) => {
		if (path.startsWith("actions/workflows/windows.yml/runs?")) return { workflow_runs: runs.map(([run]) => run) };
		for (const [run, jobs] of runs)
			if (path.startsWith(`actions/runs/${run.id}/attempts/1/jobs?`)) return { jobs: jobs.map((name) => record(name)) };
		throw new Error(path);
	};
}

test("each platform selects its own first-parent range and reuses named results even when another job failed", async () => {
	const history = replay(
		[{ ...dispatch, conclusion: "failure" }, [`callback x64 ${previous}..${tip} green`]],
		[{ ...schedule, id: 1, head_sha: previous }, [`schedule arm64 ${base}..${previous} red`]],
	);
	expect(await select(history, source, main)).toMatchObject([
		{ verdict: "green", head: tip },
		{ verdict: "pending", base: previous, head: tip },
	]);
	const checked = await select(
		async (path) =>
			path.includes(String(source.run.id))
				? { jobs: [record(`schedule arm64 ${previous}..${tip} red`)] }
				: await history(path),
		source,
		main,
		{ current: true },
	);
	expect(checked.map((j) => j.verdict)).toEqual(["green", "red"]);
});

test("an older callback arriving last cannot hide a newer checkpoint", async () => {
	expect(
		(
			await select(
				replay(
					[dispatch, [`callback x64 ${base}..${previous} green`]],
					[{ ...schedule, id: 1 }, [`schedule x64 ${previous}..${tip} red`]],
				),
				source,
				main,
			)
		)[0].verdict,
	).toBe("red");
});

test("cancelled, manual, missing and skipped evidence never skip a suite, and API failures propagate", async () => {
	for (const [run, marker] of [
		[{ ...schedule, conclusion: "cancelled" }, "schedule"],
		[dispatch, "schedule"],
		[schedule, "callback"],
	] as const)
		expect((await select(replay([run, [`${marker} x64 ${previous}..${tip} green`]]), source, main))[0].verdict).toBe(
			"pending",
		);
	const fail = async () => {
		throw new Error("HTTP 403");
	};
	await expect(select(fail, source, main)).rejects.toThrow("403");
	expect((await select(fail, { ...callback, named: "" }, main)).every((j) => j.verdict === "pending")).toBeTrue();
	await expect(select(fail, { ...callback, named: "a".repeat(40) }, main)).rejects.toThrow("first-parent");
});

test("named checks respect exact red, green, and gaps in a descendant interval", async () => {
	const check = async (records: string[]) => (await select(replay([dispatch, records]), callback, main))[0];
	expect(await check([`callback x64 root..${base} green`])).toMatchObject({ base, head: previous, verdict: "pending" });
	for (const verdict of ["red", "green"])
		expect((await check([`callback x64 ${base}..${previous} ${verdict}`])).verdict).toBe(verdict);
	expect((await check([`callback x64 ${previous}..${tip} green`])).verdict).toBe("pending");
	expect((await check([`callback x64 root..${tip} green`])).verdict).toBe("green");
	expect((await check([`callback x64 root..${tip} red`])).verdict).toBe("pending");
	expect(
		(
			await select(
				replay(
					[dispatch, [`callback x64 root..${tip} green`]],
					[{ ...dispatch, id: 1 }, [`callback x64 ${base}..${previous} red`]],
				),
				callback,
				main,
			)
		)[0].verdict,
	).toBe("red");
});

test("a later red callback beats current green while a partial retry keeps successful earlier jobs", async () => {
	const retry = { ...source, run: { ...source.run, run_attempt: 3 } };
	const evidence: Api = async (path) => {
		if (path.startsWith("actions/workflows/")) return { workflow_runs: [dispatch] };
		if (path.includes(String(dispatch.id))) return { jobs: [record(`callback x64 root..${tip} red`, 200)] };
		if (path.endsWith("attempts/2")) return { conclusion: "cancelled" };
		if (path.endsWith("attempts/1")) return { conclusion: "failure" };
		if (path.includes("attempts/3/jobs")) return { jobs: [record(`schedule x64 root..${tip} green`, 100)] };
		if (path.includes("attempts/1/jobs")) return { jobs: [record(`schedule arm64 root..${tip} green`, 50)] };
		throw new Error(path);
	};
	expect((await select(evidence, retry, main, { current: true })).map((j) => j.verdict)).toEqual(["red", "green"]);
});

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});
// Newest first, one commit per nightly.
const line = Array.from({ length: 200 }, (_, i) => (i + 1).toString(16).padStart(40, "0"));
type Past = Partial<Omit<typeof schedule, "conclusion">> & {
	at: number;
	conclusion?: string | null;
	jobs?: string[];
	artifact?: object | Uint8Array<ArrayBuffer>;
	expired?: boolean;
	name?: string;
};
const green = (suite: string, from: number | "root", to: number) =>
	`schedule ${suite} ${from === "root" ? from : line[from]}..${line[to]} green`;
const point = (from: number | "root", to: number) => ({
	base: from === "root" ? from : line[from],
	head: line[to],
	verdict: "green",
	finished: 1,
});
const carry = (checkpoints: object, unseen: string[] = [], unfinished: number[] = []) => ({
	version: 1,
	checkpoints,
	unseen,
	unfinished,
});

/** A GitHub whose workflow ran `past`, newest first, recording every request. `hidden` runs answer only by id. */
function github(past: Past[], hidden: Past[] = []) {
	const asked: string[] = [];
	const all = [...past, ...hidden].map((each, i) => ({
		...schedule,
		...each,
		id: each.id ?? i + 1,
		head_sha: line[each.at],
		conclusion: each.conclusion === undefined ? "success" : each.conclusion,
	}));
	const slice = (path: string, items: unknown[]) => {
		const query = new URLSearchParams(path.split("?")[1]);
		const size = Number(query.get("per_page"));
		return items.slice((Number(query.get("page")) - 1) * size, Number(query.get("page")) * size);
	};
	const api: Api = async (path) => {
		asked.push(path);
		if (path.startsWith("actions/workflows/")) return { workflow_runs: slice(path, all.slice(0, past.length)) };
		const [, id, rest = ""] = /^actions\/runs\/(\d+)(.*)$/.exec(path)!;
		const each = all.find((run) => run.id === Number(id));
		if (!each) throw new HttpError(404, path);
		if (!rest || /^\/attempts\/\d+$/.test(rest)) return each;
		if (rest.startsWith("/artifacts")) {
			const name = each.name ?? "quest-checkpoints-1";
			const item = { id: each.id, name, expired: !!each.expired, size_in_bytes: 100 };
			return { artifacts: slice(path, each.artifact ? [{ ...item, name: "kixel-metrics-windows-X64" }, item] : []) };
		}
		return {
			jobs: slice(
				path,
				(each.jobs ?? []).map((name) => record(name)),
			),
		};
	};
	const get = async (path: string) => {
		asked.push(path);
		const found = all.find((run) => path === `actions/artifacts/${run.id}/zip`)!;
		if (found.artifact instanceof Uint8Array) return found.artifact;
		return zip({ "checkpoints.json": JSON.stringify(found.artifact) });
	};
	return { api, get, asked };
}
const nightly = { ...source, run: { ...source.run, id: 999, head_sha: line[0] }, suites: ["a", "b"] };
const opened = (asked: string[]) => asked.filter((path) => path.endsWith("/zip"));

test("a quiet suite's base comes from the newest completed schedule's artifact, after every newer job marker", async () => {
	const artifact = carry({ a: point(50, 40), b: point(90, 80) });
	const hub = github([
		// Neither the red select nor the cancelled run carries history to use.
		{ at: 1, conclusion: "failure" },
		{ at: 2, conclusion: "cancelled", artifact: carry({ b: point(9, 8) }) },
		{ at: 3, event: "workflow_dispatch", jobs: [`callback b ${line[80]}..${line[70]} green`] },
		{ at: 4, jobs: [green("a", 40, 4)], artifact },
		{ at: 5, jobs: [green("b", 80, 5)] },
	]);
	const { jobs, carried } = await selectAll(hub.api, nightly, line, { download: hub.get });
	expect(jobs).toMatchObject([
		{ base: line[4], verdict: "pending" },
		{ base: line[70], verdict: "pending" },
	]);
	expect(opened(hub.asked)).toEqual(["actions/artifacts/4/zip"]);
	expect(hub.asked.some((path) => path.startsWith("actions/runs/5/"))).toBeFalse();
	expect(carried).toMatchObject({ checkpoints: { a: { head: line[4] }, b: { head: line[70] } }, unseen: [] });
});

test("an artifact never proves the head, nor stands in for another run at it", async () => {
	const check = (a: object) => {
		const hub = github([
			{ at: 0, artifact: carry({ a, b: point(9, 5) }) },
			{ at: 0, event: "workflow_dispatch", jobs: [`callback b ${line[5]}..${line[0]} green`] },
			{ at: 1 },
			{ at: 2, jobs: [green("a", 9, 2)] },
		]);
		return select(hub.api, nightly, line, { download: hub.get });
	};
	const tested = { verdict: "green", base: line[5] };
	expect(await check(point(9, 0))).toMatchObject([{ verdict: "pending", base: line[2] }, tested]);
	expect(await check(point(9, 5))).toMatchObject([{ verdict: "pending", base: line[5] }, tested]);
});

test("a schedule whose job markers settle every suite opens no artifact", async () => {
	const hub = github([{ at: 1, jobs: [green("a", 2, 1), green("b", 2, 1)], artifact: carry({}) }, { at: 2 }]);
	await select(hub.api, nightly, line, { download: hub.get });
	expect(hub.asked.some((path) => path.includes("artifacts"))).toBeFalse();
});

test("a suite the artifact never saw needs no rescan, but one it doesn't name does", async () => {
	const past = (unseen: string[]) => [
		{ at: 1, artifact: carry({ a: point(9, 8) }, unseen) },
		{ at: 2 },
		{ at: 3, jobs: [green("b", 9, 3)] },
	];
	const known = github(past(["b"]));
	const { jobs, carried } = await selectAll(known.api, nightly, line, { download: known.get });
	expect(jobs[1].base).toBe("root");
	expect(carried.unseen).toEqual(["b"]);
	const added = github(past([]));
	expect((await select(added.api, nightly, line, { download: added.get }))[1].base).toBe(line[3]);
});

test("a run unfinished when its successor scanned still counts once done, and carries on until then", async () => {
	const past: Past[] = [
		{ at: 1, conclusion: null },
		{ at: 2, artifact: carry({ a: point(9, 8) }, ["b"], [70, 71, 72]) },
	];
	const hub = github(past, [
		{ id: 70, at: 3, jobs: [green("b", "root", 3)] },
		{ id: 71, at: 4, conclusion: null },
	]);
	const { jobs, carried } = await selectAll(hub.api, nightly, line, { download: hub.get });
	expect(jobs[1].base).toBe(line[3]);
	expect(carried.unfinished).toEqual([1, 71]);
});

test("an expired or older artifact falls back to scanning, and a corrupt one fails", async () => {
	const check = (artifact: object | Uint8Array<ArrayBuffer>, expired = false, gone = false) => {
		const hub = github([
			{ at: 1, artifact, expired },
			{ at: 2, jobs: [green("a", 9, 2), green("b", 9, 2)] },
		]);
		return select(hub.api, nightly, line, { download: gone ? async () => null : hub.get });
	};
	const good = carry({ a: point(9, 8), b: point(9, 8) });
	expect((await check(good))[0].base).toBe(line[8]);
	for (const jobs of [await check(good, true), await check(good, false, true), await check({ version: 0 })])
		expect(jobs.map((job) => job.base)).toEqual([line[2], line[2]]);
	for (const bad of [
		new Uint8Array([1, 2, 3]),
		zip({ "checkpoints.json": "{" }),
		zip({ other: "{}" }),
		{},
		{ version: 1 },
		carry({ a: { ...point(9, 8), verdict: "blue" } }),
		carry({ a: point(8, 9) }),
		carry({ a: { ...point(9, 8), head: "f".repeat(40) } }),
		carry({ a: point(9, 8) }, ["a"]),
		carry({}, [], [-1]),
	])
		await expect(check(bad)).rejects.toThrow();
});

test("history stops at 60 requests, whether spent on runs, artifacts or carried runs", async () => {
	const deep = Array.from({ length: 150 }, (_, i) => ({ at: i + 1, jobs: i === 2 ? [green("a", 9, 3)] : [] }));
	for (const get of [undefined, github([]).get]) {
		const hub = github(deep);
		const { jobs, carried } = await selectAll(hub.api, nightly, line, { download: get });
		expect(jobs.map((job) => job.base)).toEqual([line[3], "root"]);
		expect(carried.unseen).toEqual([]);
		expect(hub.asked).toHaveLength(60);
		// The next schedule can reach the quiet suite's older marker once the intervening runs expire.
		const next = github([
			{ at: 1, artifact: carried },
			{ at: 70, jobs: [green("b", 90, 70)] },
		]);
		expect((await select(next.api, nightly, line, { download: next.get }))[1].base).toBe(line[70]);
		const older = github([
			{ at: 1, artifact: carried },
			{ at: 2, artifact: carry({ b: point(90, 70) }) },
			...deep.slice(2),
		]);
		expect((await select(older.api, nightly, line, { download: older.get }))[1].base).toBe(line[70]);
		expect(opened(older.asked)).toEqual(["actions/artifacts/1/zip", "actions/artifacts/2/zip"]);
	}
	const ids = Array.from({ length: 100 }, (_, i) => 1000 + i);
	const hub = github(
		[{ at: 1, artifact: carry({}, ["a", "b"], ids) }],
		ids.map((id) => ({ id, at: 2 })),
	);
	const { carried } = await selectAll(hub.api, nightly, line, { download: hub.get });
	expect(hub.asked).toHaveLength(60);
	// 4 to reach the artifact, then 2 for each carried run.
	expect(carried.unfinished).toEqual(ids.slice(28));
});

test("a named head whose scan hit the limit trusts no later interval over a red it never reached", async () => {
	const named = { ...nightly, run: { ...nightly.run, event: "workflow_dispatch" }, named: line[100], suites: ["a"] };
	const check = (runs: number) => {
		const later: Past[] = Array.from({ length: runs }, (_, i) => ({ at: i + 1 }));
		later[0] = { at: 1, event: "workflow_dispatch", jobs: [`callback a root..${line[1]} green`] };
		const red = { at: 99, event: "workflow_dispatch", jobs: [`callback a ${line[150]}..${line[100]} red`] };
		return select(github([...later, red]).api, named, line);
	};
	expect((await check(5))[0].verdict).toBe("red");
	expect((await check(70))[0].verdict).toBe("pending");
});

test("named heads and promotion read job markers alone, in small pages for a rerun", async () => {
	const hub = github([{ at: 1, run_attempt: 2, jobs: [green("a", 9, 1)], artifact: carry({ b: point(9, 8) }) }]);
	expect((await select(hub.api, nightly, line))[1].base).toBe("root");
	expect(hub.asked.filter((path) => path.includes("/jobs?")).every((path) => path.includes("per_page=30&"))).toBeTrue();
	expect(hub.asked.some((path) => path.includes("artifacts"))).toBeFalse();
});

test("a base from the batch stops the recheck behind the head, but not before a result at it", async () => {
	const past: Past[] = [
		{ at: 0, event: "workflow_dispatch", jobs: [`callback a ${line[5]}..${line[0]} red`] },
		{ at: 1 },
		{ at: 2 },
	];
	for (const base of [line[7], "root"]) {
		const hub = github(past);
		const jobs = await select(hub.api, nightly, line, { base });
		expect(jobs).toMatchObject([
			{ verdict: "red", base: line[5] },
			{ verdict: "pending", base },
		]);
		expect(hub.asked).toHaveLength(3);
	}
	for (const base of [line[0], "f".repeat(40), "main"])
		await expect(select(github([]).api, nightly, line, { base })).rejects.toThrow();
});

test("all retests a green or red head over the interval its verdict covered", async () => {
	const hub = github([{ at: 0, jobs: [green("a", 6, 0), `schedule b ${line[4]}..${line[0]} red`] }]);
	expect(await select(hub.api, nightly, line, { all: true })).toMatchObject([
		{ verdict: "pending", base: line[6], head: line[0] },
		{ verdict: "pending", base: line[4], head: line[0] },
	]);
});

test("path filters reject anything but known suites with valid patterns", () => {
	const both = filters('{"a":["src/"],"b":{"exclude":["quest/"]}}', ["a", "b", "c"]);
	expect(["src/x", "quest/x"].map((path) => [both.get("a")!(path), both.get("b")!(path)])).toEqual([
		[true, true],
		[false, false],
	]);
	for (const bad of [
		"",
		"[]",
		"null",
		'{"z":["src/"]}',
		'{"a":[]}',
		'{"a":"src/"}',
		'{"a":[1]}',
		'{"a":["/src"]}',
		'{"a":{"include":[]}}',
		'{"a":{"exclude":["!x"]}}',
		'{"a":{"only":["x"]}}',
	])
		expect(() => filters(bad, ["a"])).toThrow();
});

test("storage never sees the token, and a deleted artifact reads as expired", async () => {
	stubEnv("GH_TOKEN", "secret");
	const answer = (status: number, headers = {}) => new Response(null, { status, headers });
	const calls: [string, RequestInit][] = [];
	let first = answer(302, { location: "https://storage.example/zip" });
	stubGlobal("fetch", async (url: string, init: RequestInit) => {
		calls.push([url, init]);
		return calls.length % 2 ? first : new Response("zip");
	});
	expect(new TextDecoder().decode((await download("actions/artifacts/1/zip"))!)).toBe("zip");
	expect(calls[0][1]).toMatchObject({ redirect: "manual", headers: { Authorization: "Bearer secret" } });
	expect(calls[1][0]).toBe("https://storage.example/zip");
	expect(JSON.stringify(calls[1][1])).not.toContain("secret");
	first = answer(410);
	expect(await download("actions/artifacts/1/zip")).toBeNull();
	calls.length = 0;
	first = answer(500);
	await expect(download("actions/artifacts/1/zip")).rejects.toThrow("500");
});

const workflows = resolve(".github/workflows");
const batch = resolve("scripts/nightly/batch.ts");
const cli = resolve("packages/cli/src/bin.ts");
declare const Bun: { YAML: { parse(text: string): unknown } };
type Workflow = {
	concurrency: unknown;
	jobs: Record<
		string,
		{ uses: string; with: Record<string, string>; if: string; steps: { id: string; run: string }[] }
	>;
};
const workflow = (name: string) => Bun.YAML.parse(readFileSync(join(workflows, `${name}.yml`), "utf8")) as Workflow;
test("Windows schedules coalesce independently of callbacks, then cancel only an unchanged tested schedule", async () => {
	const windows = workflow("windows"),
		planner = workflow("batch");
	expect(windows.concurrency).toEqual({
		group:
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
			"${{ github.workflow }}-${{ inputs.only && github.run_id || inputs.head || github.event_name == 'workflow_dispatch' && github.run_id || github.ref }}",
		"cancel-in-progress": false,
	});
	expect(windows.jobs.batch.uses).toBe("./.github/workflows/batch.yml");
	expect(windows.jobs.windows.with.head).toBe(windows.jobs.batch.with.head);
	// biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
	expect(windows.jobs.windows.with["batch-base"]).toBe("${{ fromJSON(needs.batch.outputs.ranges)[matrix.arch].base }}");
	expect(planner.jobs.cancel.if).toBe(
		"github.event_name == 'schedule' && !inputs.promote && needs.select.outputs.pending == '[]'",
	);
	const dir = scratchDir("windows-");
	const env = {
		...process.env,
		PATH: `${dir}:${process.env.PATH}`,
		GITHUB_REF: "refs/heads/main",
		GITHUB_SHA: tip,
		GITHUB_RUN_ID: "11",
		GITHUB_RUN_ATTEMPT: "1",
		GITHUB_REPOSITORY: "kixel-ai/quest",
		GITHUB_WORKFLOW_REF: "kixel-ai/quest/.github/workflows/windows.yml@refs/heads/main",
		GITHUB_EVENT_NAME: "schedule",
		GITHUB_OUTPUT: join(dir, "out"),
		GITHUB_STEP_SUMMARY: join(dir, "summary"),
		SUITES: windows.jobs.batch.with.suites.match(/\|\| '(.*?)'/)![1],
	};
	mock(
		dir,
		"git",
		`#!/bin/sh
case "$1" in
 rev-list) printf '%s\\n' ${main.join(" ")} ;;
 log) echo 'feat: added (#2199)' ;;
 rev-parse) echo ${previous} ;;
 *) exit 1 ;;
esac`,
	);
	mock(
		dir,
		"gh",
		`#!/bin/sh
case "$*" in
 "api -X POST repos/kixel-ai/quest/actions/runs/11/cancel") echo cancelled ;;
 *) exit 1 ;;
esac`,
	);
	const history = replay([schedule, ["x64", "arm64"].map((suite) => `schedule ${suite} ${previous}..${tip} green`)]);
	await served(history, async (url) => {
		Object.assign(env, { GITHUB_API_URL: url });
		expect((await script(batch, env)).status).toBe(0);
		expect(readFileSync(env.GITHUB_OUTPUT, "utf8")).toContain("pending=[]");
		expect(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain(`${previous}..${tip}\` · green #2199`);
		expect(run("bash", ["-ec", planner.jobs.cancel.steps[0].run], env).stdout).toBe("cancelled\n");
		const named = {
			...env,
			GITHUB_EVENT_NAME: "workflow_dispatch",
			HEAD: previous,
			SYSTEMS: '["windows"]',
			TIER: "nightly",
			SUITES: '["arm64"]',
		};
		expect((await script(batch, named, ["suite"])).status).toBe(0);
		expect(readFileSync(env.GITHUB_OUTPUT, "utf8")).toContain(`checkpoint=quest-v1 callback arm64 root..${previous}`);
		expect(named.GITHUB_SHA).toBe(tip);
		expect(
			(
				await script(batch, {
					...named,
					GITHUB_REF: "refs/heads/topic",
					GITHUB_SHA: "f".repeat(40),
					HEAD: "",
				})
			).status,
		).toBe(0);
		const bisect = { ...named, ONLY: "windows-test", GITHUB_OUTPUT: join(dir, "bisect") };
		expect((await script(batch, bisect, ["suite"])).status).toBe(0);
		expect(readFileSync(bisect.GITHUB_OUTPUT, "utf8")).toBe(
			`head=${previous}\npending=["arm64"]\nranges={"arm64":{"base":"root","head":"${previous}"}}\n`,
		);
	});
});

test("a schedule skips suites its paths leave unchanged, whatever git hides, and all or a named head runs them", async () => {
	const cwd = scratchDir("batch-paths-");
	const out = scratchDir("batch-out-");
	const git = (...args: string[]) => {
		const { status, stdout, stderr } = run("git", args, process.env, { cwd });
		if (status) throw new Error(stderr);
		return stdout.trim();
	};
	const commit = () => {
		git("add", ".");
		git("-c", "user.name=T", "-c", "user.email=t@example.org", "commit", "-qm", "change");
		return git("rev-parse", "HEAD");
	};
	git("init", "-q", "-b", "main");
	git("config", "diff.ignoreSubmodules", "all");
	git("config", "diff.renames", "copies");
	mkdirSync(join(cwd, "old"));
	writeFileSync(join(cwd, "old/file"), "same\ncontents\n");
	git("update-index", "--add", "--cacheinfo", "160000", tip, "dep");
	const first = commit();
	mkdirSync(join(cwd, "new"));
	writeFileSync(join(cwd, "new/naïve file"), "same\ncontents\n");
	rmSync(join(cwd, "old"), { recursive: true });
	git("add", ".");
	git("update-index", "--add", "--cacheinfo", "160000", previous, "dep");
	git("-c", "user.name=T", "-c", "user.email=t@example.org", "commit", "-qm", "change");
	const head = git("rev-parse", "HEAD");
	git("update-ref", "refs/remotes/origin/main", head);
	const paths = {
		moved: ["old/"],
		accent: ["new/naïve*"],
		pin: ["dep"],
		quiet: ["other/"],
		red: ["other/"],
		excluded: { exclude: ["old/", "new/", "dep"] },
		fresh: ["other/"],
	};
	const suites = [...Object.keys(paths), "every"];
	const past = { ...schedule, id: 1, head_sha: first };
	const history = replay([
		past,
		suites
			.filter((suite) => suite !== "fresh")
			.map((suite) => `schedule ${suite} root..${first} ${suite === "red" ? "red" : "green"}`),
	]);
	await served(
		async (path) => (path.includes("/artifacts?") ? { artifacts: [] } : await history(path)),
		async (url) => {
			const attempt = async (extra: Record<string, string> = {}) => {
				rmSync(join(out, "out"), { force: true });
				const ran = await script(
					batch,
					{
						...process.env,
						GITHUB_API_URL: url,
						GITHUB_REF: "refs/heads/main",
						GITHUB_SHA: head,
						GITHUB_RUN_ID: "11",
						GITHUB_RUN_ATTEMPT: "1",
						GITHUB_REPOSITORY: "org/repo",
						GITHUB_WORKFLOW_REF: "org/repo/.github/workflows/windows.yml@refs/heads/main",
						GITHUB_EVENT_NAME: "schedule",
						GITHUB_OUTPUT: join(out, "out"),
						GITHUB_STEP_SUMMARY: join(out, "summary"),
						CHECKPOINTS: join(out, "checkpoints.json"),
						SUITES: JSON.stringify(suites),
						PATHS: JSON.stringify(paths),
						...extra,
					},
					[],
					cwd,
				);
				if (ran.status) throw new Error(ran.stderr);
				const lines = readFileSync(join(out, "out"), "utf8").trim().split("\n");
				const values = Object.fromEntries(lines.map((line) => line.split(/=(.*)/s)));
				const ranges = JSON.parse(values.ranges);
				expect(Object.keys(ranges)).toEqual(JSON.parse(values.pending));
				return ranges;
			};
			const range = { base: first, head };
			expect(await attempt()).toEqual({
				moved: range,
				accent: range,
				pin: range,
				fresh: { base: "root", head },
				every: range,
			});
			expect(JSON.parse(readFileSync(join(out, "checkpoints.json"), "utf8"))).toMatchObject({
				checkpoints: { quiet: { head: first }, red: { verdict: "red" } },
				unseen: ["fresh"],
			});
			expect(await attempt({ SUITES: '["quiet"]', PATHS: '{"quiet":["other/"]}' })).toEqual({});
			expect(Object.keys(await attempt({ ALL: "true" }))).toEqual(suites);
			const dispatched = { GITHUB_EVENT_NAME: "workflow_dispatch" };
			expect(Object.keys(await attempt({ ...dispatched, HEAD: head }))).toEqual(suites);
			expect((await attempt(dispatched)).quiet).toEqual({ base: "root", head });
			// A bisect names one suite, so the full list's paths are not its own.
			expect(await attempt({ ...dispatched, ONLY: "task", SUITES: '["x"]' })).toEqual({ x: { base: "root", head } });
			await expect(attempt({ PROMOTE: "true" })).rejects.toThrow("Promotion");
			await expect(attempt({ PATHS: "{" })).rejects.toThrow();
			expect(Object.keys(await attempt({ PATHS: "", PROMOTE: "true" }))).toEqual(suites);
		},
	);
});

function platformStep(id: string) {
	const action = Bun.YAML.parse(readFileSync(".github/actions/platform/action.yml", "utf8")) as {
		runs: { steps: { id: string; run: string }[] };
	};
	return action.runs.steps.find((step) => step.id === id)!.run;
}

test.each([
	["linux", "false", "", "--no-local-cache"],
	["macos", "false", "", "--no-local-cache"],
	["windows", "false", "", "--no-cache"],
	["macos", "true", "", "--no-cache"],
	["linux", "false", "task", "--no-cache"],
])("platform %s no-cache=%s only=%s selects %s", (OS, NO_CACHE, ONLY, expected) => {
	const result = run(
		"bash",
		[
			"-ec",
			`quest() { printf '%s\n' "$@"; }
${platformStep("run")}`,
		],
		{ PATH: process.env.PATH, OS, NO_CACHE, ONLY },
	);
	expect(result.status).toBe(0);
	expect(result.stdout.split("\n").filter((arg) => arg.includes("cache"))).toEqual([expected]);
});

test.skipIf(process.platform === "win32")(
	"real nightly runner on a clean origin/main attributes a signal failure without poisoning the gate",
	() => {
		const cwd = scratchDir("nightly-");
		const tmp = scratchDir("reports-");
		const env = {
			...process.env,
			GITHUB_OUTPUT: join(tmp, "out"),
			GITHUB_STEP_SUMMARY: join(tmp, "summary"),
			QUEST_NIGHTLY_CHECKPOINT: "test",
			OS: nativeOs(),
			TIER: "nightly",
			RUNNER_TEMP: tmp,
		};
		writeFileSync(
			join(cwd, "quest.toml"),
			`[tests.required]
tier="nightly"
nix=false
run="true"
[tests.signal]
tier="nightly"
nix=false
release_gate=false
run="false"
[tests.weekly]
tier="weekly"
nix=false
run="false"
`,
		);
		const script = platformStep("run");
		const launch = run(
			"bash",
			[
				"-ec",
				`
git init -q -b main
git add .
git -c user.name=Test -c user.email=test@example.org commit -qm initial
git update-ref refs/remotes/origin/main HEAD
quest() { "${process.execPath}" "--config=${resolve("bunfig.toml")}" "${cli}" "$@"; }
${script}`,
			],
			env,
			{ cwd },
		);
		expect(launch.status).toBe(1);
		expect(launch.stderr).toContain("ran required");
		expect(launch.stderr).not.toContain("weekly");
		expect(readFileSync(env.GITHUB_OUTPUT, "utf8")).toContain("checkpoint=test green");
		expect(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain("ran `signal` · failed");
		writeFileSync(
			join(cwd, "quest.toml"),
			`[setup.install]
nix=false
run="false"
[tests.required]
tier="nightly"
nix=false
after=["install"]
run="true"
`,
		);
		writeFileSync(env.GITHUB_OUTPUT, "");
		const blocked = run(
			process.execPath,
			[`--config=${resolve("bunfig.toml")}`, cli, "test", "--tier", "nightly", "--all"],
			env,
			{ cwd },
		);
		expect(blocked.stderr).toContain("install failed");
		expect(readFileSync(env.GITHUB_OUTPUT, "utf8")).toBe("");
	},
);
