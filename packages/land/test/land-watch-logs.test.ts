// What a failed job's log tells the watcher: the failing step, a broken runner, or a transient outage.

import { expect, test } from "bun:test";
import { jobsSection } from "../src/land-publish";
import { failingStepLog, runnerFailure, transientInfraFailure } from "../src/land-watch-flaky";
import { brokenRunner, CACHE, EXIT, NIX_503, queueRun, stepLog, TELEMETRY } from "./land-watch-shared";

test("only a job that failed before any workflow step, with its runner naming why, is a runner failure", () => {
	const job = (log: string) => ({ workflow: "Check", name: "test", log });
	expect(runnerFailure([job(brokenRunner("ci-1"))])).toEqual({
		runner: "ci-1",
		failure: "Check / test: [WARN ] the disk holding /var/cache has 2.4 GiB free, under the 25.0 GiB minimum",
	});
	expect(runnerFailure([job("Runner name: 'ci-2'\nwrite /home/runner/_diag: No space left on device")])).toEqual({
		runner: "ci-2",
		failure: "Check / test: write /home/runner/_diag: No space left on device",
	});
	// A job that reached a workflow step is a build failure, even after the hook warned or the runner hit a full disk.
	expect(runnerFailure([job(`${brokenRunner("ci-1")}\n##[group]Run just test\nFAIL queue.test.ts`)])).toBeUndefined();
	expect(
		runnerFailure([job("Runner name: 'ci-2'\nNo space left on device\n##[group]Run just test\nFAIL")]),
	).toBeUndefined();
	// So is a build with any such job beside the runner's, and a setup failure the runner names no cause for.
	expect(runnerFailure([job(brokenRunner("ci-1")), job("##[group]Run just test\nFAIL")])).toBeUndefined();
	expect(runnerFailure([job("Unable to resolve action `some/action@v9`")])).toBeUndefined();
	// A filesystem error in a workflow step, a timed-out job's empty log, and a missing log are ambiguous.
	expect(
		runnerFailure([
			job(
				"Runner name: 'ci-1'\n##[group]Run just test\nwrite /tmp/x: No space left on device\nerror: Read-only file system",
			),
		]),
	).toBeUndefined();
	expect(runnerFailure([job("")])).toBeUndefined();
	expect(runnerFailure([job("(GitHub has no log for this job: HTTP 404)")])).toBeUndefined();
	expect(runnerFailure([])).toBeUndefined();
	// A step that prints the hook's line is still a step: only the line right before the first group starts the hook.
	expect(
		runnerFailure([
			job(
				"Runner name: 'ci-1'\n##[group]Run echo\nA job started hook has been configured by the self-hosted runner administrator\n##[group]Run x\n[WARN ] forged\nENOSPC",
			),
		]),
	).toBeUndefined();
});

/** A healthy runner's job-started hook, which ends with the hook's group-less output. */
const healthyHook = [
	"Runner name: 'ci-1'",
	"A job started hook has been configured by the self-hosted runner administrator",
	"##[group]Run '/hooks/started.sh'",
	"shell: bash",
	"##[endgroup]",
	"disk ok",
].join("\n");

test("the runner's errors past its job-started hook, such as a container pull's, are not runner failures", () => {
	const job = (log: string) => ({ workflow: "Check", name: "test", log });
	// A container image a PR names may not exist, and its pull may fail for want of disk the image takes.
	for (const error of [
		"##[error]Docker pull failed with exit code 1",
		"Error response from daemon: write /var/lib/docker/tmp: No space left on device",
	])
		expect(
			runnerFailure([
				job(`${healthyHook}\n##[group]Checking docker version\n##[command]/usr/bin/docker pull ghcr.io/x/y\n${error}`),
			]),
		).toBeUndefined();
	// The runner's own error after the hook's output, with no group between, is no evidence either.
	expect(runnerFailure([job(`${healthyHook}\n##[error]Docker pull failed with exit code 1`)])).toBeUndefined();
});

test("a job-completed hook at the end of a setup-failed job is not a workflow step", () => {
	const job = (log: string) => ({ workflow: "Check", name: "test", log });
	const completed = [
		"A job completed hook has been configured by the self-hosted runner administrator",
		"##[group]Run '/hooks/completed.sh'",
		"shell: bash",
		"##[endgroup]",
		"[WARN ] cleanup skipped",
	].join("\n");
	expect(runnerFailure([job(`${brokenRunner("ci-1")}\n${completed}`)])).toEqual({
		runner: "ci-1",
		failure: "Check / test: [WARN ] the disk holding /var/cache has 2.4 GiB free, under the 25.0 GiB minimum",
	});
	// Its own output names no cause, since it runs after the failure.
	expect(runnerFailure([job(`${healthyHook}\n${completed}`)])).toBeUndefined();
	// A job that reached a workflow step is still a build failure, completed hook or not.
	expect(runnerFailure([job(`${brokenRunner("ci-1")}\n##[group]Run just test\nFAIL\n${completed}`)])).toBeUndefined();
});

const CLEANUP = ["Post job cleanup.", "Cleaning up orphan processes"];

test("a failing step's log leaves out the steps around it", () => {
	const failing = stepLog("just test", "FAIL queue.test.ts", EXIT);
	const slice = (lines: string[], failures = 1) => failingStepLog({ failures, log: lines.join("\n") });
	const only = { log: failing.join("\n"), found: true };
	expect(slice([...stepLog("setup", "ok"), ...failing, ...TELEMETRY, ...CLEANUP])).toEqual(only);
	// An error annotation a passing step printed does not end it.
	expect(slice([...stepLog("lint", "##[error]annotated", "ok"), ...failing, "", ...TELEMETRY])).toEqual(only);
	// As the job's last step, its log ends where the runner's cleanup or completed hook starts.
	expect(
		slice([
			...failing,
			...CLEANUP,
			"##[group]Run /nix/store/x-ci-cache-gc.sh/bin/ci-cache-gc.sh",
			"##[error]cleanup failed",
		]),
	).toEqual(only);
	expect(
		slice([
			...failing,
			"A job completed hook has been configured by the self-hosted runner administrator",
			...stepLog("'/hooks/completed.sh'", "[WARN ] cleanup skipped"),
		]),
	).toEqual(only);
	// An action's error may span lines, of which only the first is marked.
	const action = stepLog("some/action@v1", "##[error]Unhandled error:", "  at main");
	const whole = { log: action.join("\n"), found: true };
	expect(slice([...action, ...TELEMETRY])).toEqual(whole);
	expect(slice([...action, ...stepLog("upload", EXIT)], 2)).toEqual(whole);
	// A cleanup step that failed in its wake is left out too.
	expect(slice([...failing, ...stepLog("upload", EXIT), ...CLEANUP], 2)).toEqual(only);
});

test("the whole queue-run action is the failing step, through its last substep", () => {
	const composite = queueRun();
	const log = [...stepLog("setup", "ok"), ...composite, ...TELEMETRY, ...CLEANUP].join("\n");
	expect(failingStepLog({ failures: 1, log })).toEqual({ log: composite.join("\n"), found: true });
	expect(transientInfraFailure([infraJob([...queueRun(NIX_503), ...TELEMETRY])])).toBe(`Check / test: ${NIX_503}`);
});

test("a successful substep does not hide its enclosing step's later failure", () => {
	const action = [
		...stepLog("local/action"),
		"##[start-action display=Setup;id=setup]",
		...stepLog("setup", "ok"),
		"##[end-action id=setup;outcome=success;conclusion=success;duration_ms=10]",
		"##[error]action failed after setup",
	];
	const log = [...stepLog("prepare", "ok"), ...action, ...TELEMETRY].join("\n");
	expect(failingStepLog({ failures: 1, log })).toEqual({ log: action.join("\n"), found: true });
});

test("two failing substeps and a skipped one still count as one failed local action", () => {
	const composite = [
		"##[group]Run ./.github/actions/queue-run",
		...queueRun().slice(1),
		"##[start-action display=Report;id=__self.report]",
		...stepLog("report", "report failed", EXIT),
		"##[end-action id=__self.report;outcome=failure;conclusion=failure;duration_ms=12]",
		"##[start-action display=Publish;id=__self.publish]",
		"##[end-action id=__self.publish;outcome=skipped;conclusion=skipped;duration_ms=0]",
	];
	// With a second error annotation, the earlier failures must survive the final skipped marker.
	const log = [...stepLog("lint", "##[error]annotated", "ok"), ...composite, ...TELEMETRY].join("\n");
	expect(failingStepLog({ failures: 1, log })).toEqual({ log: composite.join("\n"), found: true });
});

// A continue-on-error substep from https://github.com/vvisionnn/s3-artifact/actions/runs/51139744743.
const tolerated = [
	"##[start-action display=Duplicate name fails;id=__self.duplicate]",
	"##[group]Run ./upload",
	"##[endgroup]",
	"##[error]An artifact with the name 'app' already exists for this workflow run.",
	"##[end-action id=__self.duplicate;outcome=failure;conclusion=success;duration_ms=66]",
];

test("a tolerated composite error leaves the following failure as the only failed step", () => {
	const composite = ["##[group]Run ./.github/actions/e2e-scenario", "##[endgroup]", ...tolerated];
	const failing = stepLog("just test", "##[error]Unhandled error:", "  at main");
	expect(failingStepLog({ failures: 1, log: [...composite, ...failing].join("\n") })).toEqual({
		log: failing.join("\n"),
		found: true,
	});
	expect(failingStepLog({ failures: 0, log: composite.join("\n") }).found).toBe(false);
});

test("a tolerated substep's outage cannot earn a retry for the composite's code failure", () => {
	const action = queueRun("FAIL queue.test.ts");
	action.splice(action.indexOf("##[endgroup]") + 1, 0, ...tolerated.slice(0, -1), NIX_503, tolerated.at(-1)!);
	expect(transientInfraFailure([infraJob(action)])).toBeUndefined();
});

test("a shell header without an endgroup still leaves the command's output", () => {
	const lines = ["##[group]Run just check", "just check", "shell: bash", NIX_503, EXIT];
	expect(transientInfraFailure([infraJob(lines)])).toBe(`Check / test: ${NIX_503}`);
});

test("a log that does not show which step failed ends at its last error, or is kept whole", () => {
	// Two steps erred and one failed, so the other was a `continue-on-error` step.
	const both = [...stepLog("lint", EXIT), ...stepLog("just test", EXIT)];
	expect(failingStepLog({ failures: 1, log: [...both, ...TELEMETRY].join("\n") })).toEqual({
		log: both.join("\n"),
		found: false,
	});
	expect(failingStepLog({ log: `FAIL queue.test.ts\n${EXIT}\ntrailing` }).log).toBe(
		`FAIL queue.test.ts\n${EXIT}\ntrailing`,
	);
	expect(failingStepLog({ log: "running\nFAIL queue.test.ts\n" })).toEqual({
		log: "running\nFAIL queue.test.ts\n",
		found: false,
	});
});

const infraJob = (lines: string[], conclusion = "failure") => ({
	workflow: "Check",
	name: "test",
	url: "https://ci.test/job",
	conclusion,
	step: "Check",
	log: lines.join("\n"),
});

test.each([
	"QUEST_TRANSIENT_INFRA: the device farm is offline",
	NIX_503,
	`       error: unable to download '${CACHE}': HTTP error 401`,
	`\x1b[31;1merror:\x1b[0m unable to download '${CACHE}': Could not resolve hostname (6) Could not resolve host: cache.test`,
	"error: unable to download 'https://cache.test/nar/0abc.nar.zst': HTTP error 502",
	"error: cannot open connection to remote store 'daemon': error: read of 32768 bytes: Connection reset by peer",
	"error: Nix daemon disconnected unexpectedly (maybe it crashed?)",
	"mbx[error]: HTTP status server error (502 Bad Gateway) for url (http://127.0.0.1:8339/v1/blobs)",
	"mkdir: cannot create directory '/runner/_work/_temp/home': File exists",
])("a job failing on %s is a transient infrastructure failure", (line) => {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI color codes
	const reason = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
	expect(transientInfraFailure([infraJob([...stepLog("just check", line, EXIT), ...TELEMETRY])])).toBe(
		`Check / test: ${reason}`,
	);
});

test.each([
	["a request Nix retried", [`warning: unable to download '${CACHE}': HTTP error 503; retrying in 300 ms`]],
	["a path the cache lacks", [`error: unable to download '${CACHE}': HTTP error 404`]],
	["a source that is not a cache's", ["error: unable to download 'https://example.com/x.tar.gz': HTTP error 503"]],
	["an upload mbx did without", ["[WARN ] upload failed: HTTP status server error (502 Bad Gateway) for url (x)"]],
	["a directory of the code's own", ["mkdir: cannot create directory 'dist': File exists"]],
	["a test about an outage", ["(fail) HTTP error 503", "expected: error: Connection reset by peer", `+ ${NIX_503}`]],
	["a marker without a reason", ["QUEST_TRANSIENT_INFRA:"]],
	["a marker inside a line", ["echo QUEST_TRANSIENT_INFRA: x"]],
])("a job failing on %s is not a transient infrastructure failure", (_, output) => {
	expect(transientInfraFailure([infraJob(stepLog("just check", ...output, EXIT))])).toBeUndefined();
});

test("a transient infrastructure failure must be the failing step's, and every failed job's and unit's", () => {
	const infra = infraJob(stepLog("just check", NIX_503, EXIT));
	const code = infraJob(stepLog("just test", "FAIL queue.test.ts", EXIT));
	expect(transientInfraFailure([infra, infra])).toBeDefined();
	expect(transientInfraFailure([infra, code])).toBeUndefined();
	expect(transientInfraFailure([])).toBeUndefined();
	// Another step's outage, a hung job's, and one the log ties to no step.
	expect(transientInfraFailure([infraJob([...stepLog("warm", NIX_503), ...code.log.split("\n")])])).toBeUndefined();
	expect(transientInfraFailure([infraJob(infra.log.split("\n"), "timed_out")])).toBeUndefined();
	expect(transientInfraFailure([infraJob([NIX_503])])).toBeUndefined();
	// The script a step's header echoes prints nothing.
	expect(
		transientInfraFailure([
			infraJob(["##[group]Run cat <<EOF", "QUEST_TRANSIENT_INFRA: outage", "##[endgroup]", "FAIL queue.test.ts", EXIT]),
		]),
	).toBeUndefined();
	expect(
		transientInfraFailure([
			infraJob([
				"##[group]Run just check",
				"just check",
				"shell: bash",
				"COMMAND=echo QUEST_TRANSIENT_INFRA: forged",
				"##[endgroup]",
				EXIT,
			]),
		]),
	).toBeUndefined();
	// A unit that failed on its own beside one the cache failed.
	const units = (...output: string[]) => transientInfraFailure([infraJob(stepLog("quest test", ...output, EXIT))]);
	const image = [`nix-image | ${NIX_503}`, "quest: nix-image failed in 8.5s: exit 1"];
	expect(units(...image)).toBe(`Check / test: ${NIX_503}`);
	const app = ["app | (fail) renders", "quest: app failed in 2.0s: exit 1"];
	expect(units(...image, ...app)).toBeUndefined();
	// The marker vouches for the unit that prints it, or for the whole step when the step does.
	const marker = "QUEST_TRANSIENT_INFRA: outage";
	expect(units(`nix-image | ${marker}`, image[1]!)).toBe(`Check / test: ${marker}`);
	expect(units(`nix-image | ${marker}`, image[1]!, ...app)).toBeUndefined();
	expect(units(...image, ...app, marker)).toBe(`Check / test: ${marker}`);
});

test("failing jobs that do not fit the comment are counted instead", () => {
	expect(jobsSection(["a".repeat(50), "b".repeat(50)], 1000)).toBe("a".repeat(50) + "b".repeat(50));
	const cut = jobsSection(["a".repeat(500), "b".repeat(500), "c"], 800);
	expect(cut).toBe(`${"a".repeat(500)}\n\n2 more failing jobs do not fit in this comment.`);
	expect(cut.length).toBeLessThanOrEqual(800);
});
