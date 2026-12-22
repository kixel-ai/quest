import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { nativeOs } from "../../packages/cli/src/test";
import { scratchDir } from "../../test/state";
import { mock, run } from "../shell";
import { select } from "./batch";
import type { Api } from "./github";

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
const source = { workflow: "windows.yml", run: { ...schedule, id: 50085471357 }, named: "", suites: ["x64", "arm64"] };
const callback = { ...source, run: { ...dispatch, id: source.run.id }, named: previous };
const record = (name: string, finished = 100) => ({
	name: `windows / quest-v1 ${name} ${finished}`,
	conclusion: "success",
});
function replay(...runs: [typeof schedule, string[]][]): Api {
	return (path) => {
		if (path.startsWith("actions/workflows/windows.yml/runs?")) return { workflow_runs: runs.map(([run]) => run) };
		for (const [run, jobs] of runs)
			if (path.startsWith(`actions/runs/${run.id}/attempts/1/jobs?`)) return { jobs: jobs.map((name) => record(name)) };
		throw new Error(path);
	};
}

test("each platform selects its own first-parent range and reuses named results even when another job failed", () => {
	const history = replay(
		[{ ...dispatch, conclusion: "failure" }, [`callback x64 ${previous}..${tip} green`]],
		[{ ...schedule, id: 1, head_sha: previous }, [`schedule arm64 ${base}..${previous} red`]],
	);
	expect(select(history, source, main)).toMatchObject([
		{ verdict: "green", head: tip },
		{ verdict: "pending", base: previous, head: tip },
	]);
	const checked = select(
		(path) =>
			path.includes(String(source.run.id))
				? { jobs: [record(`schedule arm64 ${previous}..${tip} red`)] }
				: history(path),
		source,
		main,
		true,
	);
	expect(checked.map((j) => j.verdict)).toEqual(["green", "red"]);
});

test("an older callback arriving last cannot hide a newer checkpoint", () => {
	expect(
		select(
			replay(
				[dispatch, [`callback x64 ${base}..${previous} green`]],
				[{ ...schedule, id: 1 }, [`schedule x64 ${previous}..${tip} red`]],
			),
			source,
			main,
		)[0].verdict,
	).toBe("red");
});

test("cancelled, manual, missing and skipped evidence never skip a suite, and API failures propagate", () => {
	for (const [run, marker] of [
		[{ ...schedule, conclusion: "cancelled" }, "schedule"],
		[dispatch, "schedule"],
		[schedule, "callback"],
	] as const)
		expect(select(replay([run, [`${marker} x64 ${previous}..${tip} green`]]), source, main)[0].verdict).toBe("pending");
	const fail = () => {
		throw new Error("HTTP 403");
	};
	expect(() => select(fail, source, main)).toThrow("403");
	expect(select(fail, { ...callback, named: "" }, main).every((j) => j.verdict === "pending")).toBeTrue();
	expect(() => select(fail, { ...callback, named: "a".repeat(40) }, main)).toThrow("first-parent");
});

test("named checks respect exact red, green, and gaps in a descendant interval", () => {
	const check = (records: string[]) => select(replay([dispatch, records]), callback, main)[0];
	expect(check([`callback x64 root..${base} green`])).toMatchObject({ base, head: previous, verdict: "pending" });
	for (const verdict of ["red", "green"])
		expect(check([`callback x64 ${base}..${previous} ${verdict}`]).verdict).toBe(verdict);
	expect(check([`callback x64 ${previous}..${tip} green`]).verdict).toBe("pending");
	expect(check([`callback x64 root..${tip} green`]).verdict).toBe("green");
	expect(check([`callback x64 root..${tip} red`]).verdict).toBe("pending");
	expect(
		select(
			replay(
				[dispatch, [`callback x64 root..${tip} green`]],
				[{ ...dispatch, id: 1 }, [`callback x64 ${base}..${previous} red`]],
			),
			callback,
			main,
		)[0].verdict,
	).toBe("red");
});

test("a later red callback beats current green while a partial retry keeps successful earlier jobs", () => {
	const retry = { ...source, run: { ...source.run, run_attempt: 3 } };
	const evidence: Api = (path) => {
		if (path.startsWith("actions/workflows/")) return { workflow_runs: [dispatch] };
		if (path.includes(String(dispatch.id))) return { jobs: [record(`callback x64 root..${tip} red`, 200)] };
		if (path.endsWith("attempts/2")) return { conclusion: "cancelled" };
		if (path.endsWith("attempts/1")) return { conclusion: "failure" };
		if (path.includes("attempts/3/jobs")) return { jobs: [record(`schedule x64 root..${tip} green`, 100)] };
		if (path.includes("attempts/1/jobs")) return { jobs: [record(`schedule arm64 root..${tip} green`, 50)] };
		throw new Error(path);
	};
	expect(select(evidence, retry, main, true).map((j) => j.verdict)).toEqual(["red", "green"]);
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
test("Windows schedules coalesce independently of callbacks, then cancel only an unchanged tested schedule", () => {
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
 *workflows/windows.yml/runs*) echo '${JSON.stringify({ workflow_runs: [schedule] })}' ;;
 *attempts/1/jobs*) echo '${JSON.stringify({ jobs: ["x64", "arm64"].map((suite) => record(`schedule ${suite} ${previous}..${tip} green`)) })}' ;;
 "api -X POST repos/kixel-ai/quest/actions/runs/11/cancel") echo cancelled ;;
 *) exit 1 ;;
esac`,
	);
	expect(run(process.execPath, [batch], env).status).toBe(0);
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
	expect(run(process.execPath, [batch, "suite"], named).status).toBe(0);
	expect(readFileSync(env.GITHUB_OUTPUT, "utf8")).toContain(`checkpoint=quest-v1 callback arm64 root..${previous}`);
	expect(named.GITHUB_SHA).toBe(tip);
	expect(
		run(process.execPath, [batch], {
			...named,
			GITHUB_REF: "refs/heads/topic",
			GITHUB_SHA: "f".repeat(40),
			HEAD: "",
		}).status,
	).toBe(0);
	const bisect = { ...named, ONLY: "windows-test", GITHUB_OUTPUT: join(dir, "bisect") };
	expect(run(process.execPath, [batch, "suite"], bisect).status).toBe(0);
	expect(readFileSync(bisect.GITHUB_OUTPUT, "utf8")).toBe(`head=${previous}\npending=["arm64"]\n`);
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
		const script = workflow("platform").jobs["platform-cache"].steps.find(
			(step: { id: string }) => step.id === "run",
		)!.run;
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
