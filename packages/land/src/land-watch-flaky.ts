import type { FailedJob } from "./land-watch";
import { failedUnits, UNIT_PREFIX } from "./land-watch-red";

/** `text` within `max` characters, cut at a word and ending in `…` when it was cut, or in `end` when it was not. */
export function clip(text: string, max: number, end = ""): string {
	if (text.length <= max) return end && !text.endsWith(end) ? text + end : text;
	const cut = text.slice(0, max - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** A failure a job's runner reported before any of the workflow's steps ran, so no pull request's code caused it. */
export interface RunnerFailure {
	/** The runner's name from the job's setup, when it printed one. */
	runner?: string;
	/** The failing job and the runner's line that names the failure. */
	failure: string;
}

/** The lines the runner prints right before a self-hosted runner's job-started and job-completed hooks run. */
const STARTED = "A job started hook has been configured by the self-hosted runner administrator";
const COMPLETED = "A job completed hook has been configured by the self-hosted runner administrator";
/** A broken runner disk or mount, in the runner's own setup or job-started hook. */
const BROKEN = /No space left on device|\bENOSPC\b|Read-only file system|\bEROFS\b/;
/**
 * A warning or error the runner administrator's job-started hook printed, such as a health check's. The
 * runner's own `##[error]` lines are left out: past the hook they may be a PR's, such as its container's pull.
 */
const WARNED = /^(?:\[(?:WARN|ERROR)|##\[warning\]|(?:warning|error):)/i;

/**
 * The runner failure behind `jobs`, if every one failed before any workflow step ran, with its runner's setup
 * or job-started hook reporting a broken disk or mount, or the hook a warning or error. A job that reached a
 * workflow step gets no runner retry, whatever the runner said first: a hook may warn on every job. An
 * empty or missing log, or a workflow-caused setup failure such as an unresolvable action, names no cause.
 * The job-started hook's output ends at the runner's next group, such as its container setup, whose errors a
 * PR's workflow may cause; the job-completed hook runs after the failure, so neither counts as evidence.
 */
export function runnerFailure(jobs: { workflow: string; name: string; log: string }[]): RunnerFailure | undefined {
	const failures = jobs.map((job): RunnerFailure | undefined => {
		const lines = job.log.split("\n").map((line) => line.trimEnd());
		const setup: string[] = [];
		const hook: string[] = [];
		let region: "setup" | "started" | "after" | "completed" = "setup";
		for (const [index, line] of lines.entries()) {
			if (line.startsWith("##[group]Run ")) {
				// A hook's own group follows the runner's line naming it; any other group is a workflow step.
				const before = lines[index - 1]?.trim();
				if (before === STARTED && region === "setup") region = "started";
				else if (before === COMPLETED && region !== "completed") region = "completed";
				else return undefined;
			} else if (line.startsWith("##[group]") && region === "started") region = "after";
			if (region === "setup") setup.push(line);
			else if (region === "started") hook.push(line);
		}
		const runner = setup.map((line) => /^Runner name: '([^']+)'$/.exec(line)?.[1]).find(Boolean);
		const named =
			[...setup, ...hook].find((line) => BROKEN.test(line)) ?? hook.find((line) => WARNED.test(line.trim()));
		return named
			? { ...(runner ? { runner } : {}), failure: `${job.workflow} / ${job.name}: ${clip(named.trim(), 200)}` }
			: undefined;
	});
	return failures.length > 0 && failures.every(Boolean) ? failures[0] : undefined;
}

/**
 * What cut `jobs` off, if a runner shutdown stopped every one mid-step. A PR's code may kill its own runner, so this
 * earns the one unchanged retry but is no evidence against the runner.
 */
export function runnerShutdown(jobs: FailedJob[]): string | undefined {
	const [first] = jobs;
	return first && jobs.every((job) => job.cutOff)
		? `${first.workflow} / ${first.name}: its runner shut down during ${first.step}`
		: undefined;
}

/** Lines the runner prints once a job's steps are over, before its post-job cleanup. */
const FINISHED = ["Post job cleanup.", "Cleaning up orphan processes", COMPLETED];

/** Composite markers wrap each embedded action, including skipped ones. IDs are scoped to the
 * enclosing action, so pair them as they appear rather than matching a Run title or echoed script. */
function embeddedActions(lines: string[]) {
	const starts = new Map<string, number>();
	const actions = new Map<number, { end: number; failed: boolean }>();
	for (const [index, line] of lines.entries()) {
		const start = /^##\[start-action .*;id=([^;\]]+)\]$/.exec(line);
		if (start) {
			starts.set(start[1]!, index);
			continue;
		}
		const end = /^##\[end-action id=([^;\]]+);.*;conclusion=([^;\]]+)/.exec(line);
		if (!end) continue;
		const from = starts.get(end[1]!);
		if (from === undefined) continue;
		starts.delete(end[1]!);
		// outcome=failure can still be a success after continue-on-error.
		actions.set(from, { end: index, failed: end[2] === "failure" });
	}
	return actions;
}

/**
 * The part of `job`'s log its first failing step wrote, and whether the log told which part that is. Each step starts at
 * a `##[group]Run ` line, and the runner ends one that errs with an `##[error]` line, so later `if: always()` steps are
 * left out. The first that erred is the failing one only if GitHub counts as many failed steps, since a
 * `continue-on-error` step errs without failing. Otherwise the log is cut at its last error, or kept whole if it has none.
 */
export function failingStepLog(job: { failures?: number; log: string }): { log: string; found: boolean } {
	const lines = job.log.split("\n").map((line) => line.trimEnd());
	// Job-completed hooks and post-job cleanup run after the workflow's steps. Remove them before both the
	// step scan and the fallback, so an error from cleanup can never become the quoted failure.
	const finished = lines.findIndex((line) => FINISHED.includes(line));
	const body = finished < 0 ? lines : lines.slice(0, finished);
	const actions = embeddedActions(body);
	const errors = body.map((line) => line.startsWith("##[error]"));
	const steps: { start: number; failed?: boolean }[] = [];
	let coveredUntil = -1;
	for (const [index, line] of body.entries()) {
		if (index <= coveredUntil) continue;
		if (line.startsWith("##[group]Run ")) steps.push({ start: index });
		const action = actions.get(index);
		const step = steps.at(-1);
		if (action && step) {
			// Skip every nested Run, extending the same workflow step through each successive substep.
			coveredUntil = action.end;
			if (action.failed) step.failed = true;
			// A passing or tolerated action says nothing about errors outside its own markers.
			else errors.fill(false, index, action.end + 1);
		}
	}
	if (!steps.length) steps.push({ start: 0 });
	const erred: string[][] = [];
	const ended: string[][] = [];
	for (const [index, { start, failed }] of steps.entries()) {
		const step = body.slice(start, steps[index + 1]?.start);
		if (!step.some((_, offset) => errors[start + offset])) continue;
		// An error may span several lines, only the first marked. A passing step may print one too.
		erred.push(step);
		let last = step.length - 1;
		while (last >= 0 && (!step[last] || /^##\[(?:end-action|endgroup)\b/.test(step[last]!))) last--;
		if (failed || errors[start + last]) ended.push(step);
	}
	const failed = [erred, ended].find((some) => some.length > 0 && some.length === (job.failures ?? 1));
	if (failed !== undefined) return { log: failed[0]!.join("\n").trimEnd(), found: true };
	const last = errors.lastIndexOf(true);
	return { log: last < 0 ? body.join("\n") : body.slice(0, last + 1).join("\n"), found: false };
}

/** The line a workflow's failing step prints to vouch that infrastructure, not the code, failed it. */
const MARKER = /^QUEST_TRANSIENT_INFRA: \S/;
/**
 * Infrastructure failures, as the tools that hit them report giving up. Each starts its line, so neither a warning
 * about a request that is retried nor a test's output mentioning one matches.
 */
const TRANSIENT = [
	// A binary cache refusing or failing Nix, or Nix failing to reach it, once its own retries run out.
	/^\s*error: unable to download '[^']+(?:\.narinfo|\.nar(?:\.\w+)?|\/nix-cache-info)': (?:HTTP error (?:401|50[234])\b|(?:Could not resolve hostname|Could not connect to server|Timeout was reached|SSL connect error|Failure when receiving data from the peer|Send failure|Transferred a partial file)\b)/,
	// The connection to the Nix daemon or remote store that builds for the job.
	/^\s*error: cannot open connection to remote store '[^']+': .*(?:Connection (?:reset by peer|refused|timed out)|Broken pipe|unexpected end-of-file)/,
	/^\s*error: (?:Nix daemon disconnected unexpectedly|cannot connect to socket at '[^']*\/nix\/daemon-socket\/)/,
	// The proxy to mbx's remote build cache. mbx only warns of a request it can do without.
	/^mbx\[error\]: .*(?:HTTP status (?:client|server) error \((?:401|50[234])\b|Connection (?:reset by peer|refused))/,
	// A directory an earlier job left in the runner's temporary directory.
	/^mkdir: cannot create directory \S*\/_temp\/\S*: File exists$/,
];

/** Remove runner command headers and successful or tolerated substeps from the retry evidence. */
function stepOutput(lines: string[]): string[] {
	const output: string[] = [];
	const actions = embeddedActions(lines);
	let header = false;
	let fallbackAtShell = false;
	const hasEndGroup = (start: number): boolean => {
		for (let index = start + 1; index < lines.length; index++) {
			if (lines[index]!.startsWith("##[group]Run ")) return false;
			if (lines[index]!.startsWith("##[endgroup]")) return true;
		}
		return false;
	};
	for (let index = 0; index < lines.length; index++) {
		const action = actions.get(index);
		if (action && !action.failed) {
			index = action.end;
			continue;
		}
		const line = lines[index]!;
		if (line.startsWith("##[group]Run ")) {
			header = true;
			fallbackAtShell = !hasEndGroup(index);
			continue;
		}
		if (header && line.startsWith("##[endgroup]")) {
			header = false;
			continue;
		}
		if (header && fallbackAtShell && line.startsWith("shell: ")) {
			header = false;
			continue;
		}
		if (line.startsWith("##[end-action") || line.startsWith("##[endgroup]")) continue;
		if (!header || line.startsWith("##[error]")) output.push(line);
	}
	return output;
}

/**
 * The transient infrastructure failure behind `jobs`, if every one's failing step reports one: a workflow's
 * `QUEST_TRANSIENT_INFRA: <reason>` line, or one or a {@link TRANSIENT} failure in the output of each unit `quest test`
 * reports failed there. It earns the one unchanged retry and is no evidence against the runner.
 */
export function transientInfraFailure(jobs: (FailedJob & { log: string })[]): string | undefined {
	const failures = jobs.map((job) => {
		const step = failingStepLog(job);
		// A job past its time limit is a hang, whatever it logged first.
		if (job.conclusion !== "failure" || !step.found) return undefined;
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI color codes
		const lines = step.log.replace(/\x1b\[[0-9;]*[mK]/g, "").split("\n");
		// Every Run group echoes its script, which may hold the marker it would print. Exclude all such headers.
		const output = stepOutput(lines);
		const reports = output.map((line) => {
			const prefix = UNIT_PREFIX.exec(line);
			return { unit: prefix?.[1], text: line.slice(prefix?.[0].length ?? 0) };
		});
		const units = failedUnits(output.join("\n"));
		const signs = reports.filter(({ text }) => [MARKER, ...TRANSIENT].some((sign) => sign.test(text)));
		const sign =
			reports.find(({ unit, text }) => unit === undefined && MARKER.test(text)) ??
			(units.every((unit) => signs.some((item) => item.unit === unit)) ? signs[0] : undefined);
		return sign && `${job.workflow} / ${job.name}: ${clip(sign.text.trim(), 200)}`;
	});
	return failures.every(Boolean) ? failures[0] : undefined;
}
