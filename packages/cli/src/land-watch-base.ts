// Broken-base detection, parking state, and base-SHA confirmation for `quest land watch`.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LandingReceipt } from "@kixel-ai/quest-core/core";
import { array, type GitHub, object, type ObjectValue, string } from "@kixel-ai/quest-core/github/client";
import { contains, tryGit } from "./land";
import { save } from "./land-daemon";
import { signature } from "./land-fix";
import { fixerText } from "./land-fixer";
import { type FailedJob, failingJobs, listed } from "./land-watch";

/** Structured failure signature extracted from a dropped build's failing jobs and logs. */
export interface DropSignature {
	/** Sorted unique normalized failing job/step strings from `removal.jobs`. */
	jobs: string[];
	/** Extracted task-level signatures (for example `tsc`), normalized and sorted. */
	tasks: string[];
	/** Extracted test-level signatures, normalized and sorted. */
	tests: string[];
	/** Extracted non-generic GitHub Actions `::error` annotations, normalized and sorted. */
	annotations: string[];
	/** Human-readable failure label for comments and history. */
	label: string;
}

/** Likely culprit commit range on `base`, from the last green base build to the broken base SHA. */
export interface CulpritRange {
	from: string;
	to: string;
}

/** A PR parked on a broken base SHA until the base branch advances past it, stored on `Removal.parked`. */
export interface ParkedBase {
	/** The broken base SHA this PR waits for the base branch to move past. */
	baseSha: string;
	/** The base branch name. */
	baseRef: string;
	/** Human-readable failure description for comments and queue checks. */
	failure: string;
	/** Attribution for the parking comment. */
	attribution: string;
	/** Marker suffix so retries never post a second parking comment. */
	marker: string;
	/** Likely culprit commit range since the last green base build, if known. */
	culprit?: CulpritRange;
	/** Whether the parking comment has been posted on GitHub. */
	commented?: boolean;
	/** Recorded before calling `requeue` once `base` advances, so restarts find their own request. */
	requeuing?: string;
	/** How GitHub took the head back once resumed; cleared with the parking record after announcing. */
	requeued?: LandingReceipt["outcome"];
	/** Consecutive passes that failed to resume it, bounded by `COLLECTION_ATTEMPTS`. */
	failures?: number;
}

/** A confirmed broken base failure signature at `baseSha`. */
export interface BrokenBase {
	baseSha: string;
	jobs: string[];
	tasks: string[];
	tests: string[];
	annotations: string[];
	failure: string;
	confirmedBy: "fixer" | "base_check";
	culprit?: CulpritRange;
}

/** One recent `failed_checks` drop at `baseSha`, tracked for 2-consecutive-PR suspicion. */
export interface RecentDrop {
	number: number;
	event: string;
	at: string;
	head: string;
	baseSha: string;
	signature?: DropSignature;
}

/** Persistent base-parking state in `base-parking.json`. */
export interface BaseParkingState {
	broken: BrokenBase[];
	recent: RecentDrop[];
	/** Most recent base SHA observed to pass, used to bound culprit commit ranges. */
	lastGreen?: string;
}

const FAILED = ["failure", "timed_out", "startup_failure"];
const SHA = /^[0-9a-f]{40}$/;
/**
 * A coarse multi-task wrapper step, such as `Queue build / Build: Check and test` (`.github/workflows/queue-build.yml`),
 * whose step name alone can hide unrelated failures across PRs and is never treated as a shared signature by itself.
 */
const COARSE_WRAPPER = /(?:^|[:/]\s*)check and test$/i;
/** Generic runner annotations that carry no task or test identity. */
const GENERIC_ANNOTATION =
	/^(?:Process completed with exit code \d+\.?|The operation was canceled\.?|The job running on runner .+ has exceeded .+)$/i;
/** Limit retained recent drops per base SHA. */
const RECENT_LIMIT = 20;

const parkingPath = (state: string) => join(state, "base-parking.json");

/** Read the watcher's broken-base state, or an empty record when none exists. */
export function readBaseParking(state: string): BaseParkingState {
	const path = parkingPath(state);
	if (!existsSync(path)) return { broken: [], recent: [] };
	const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<BaseParkingState>;
	return {
		broken: Array.isArray(parsed.broken) ? parsed.broken : [],
		recent: Array.isArray(parsed.recent) ? parsed.recent : [],
		...(typeof parsed.lastGreen === "string" ? { lastGreen: parsed.lastGreen } : {}),
	};
}

/** Persist the watcher's broken-base state atomically. */
export function saveBaseParking(state: string, record: BaseParkingState): void {
	save(parkingPath(state), record);
}

/** Record `sha` as a known green commit on the watched base, for culprit commit ranges. */
export function noteGreenBase(state: string, sha: string): void {
	if (!SHA.test(sha)) return;
	const record = readBaseParking(state);
	if (record.lastGreen === sha) return;
	record.lastGreen = sha;
	saveBaseParking(state, record);
}

/** Drop broken-base and recent-drop entries for older base SHAs once `base` has moved to `currentSha`. */
export function pruneBaseParking(state: string, currentSha: string): void {
	const record = readBaseParking(state);
	const broken = record.broken.filter((item) => item.baseSha === currentSha);
	const recent = record.recent.filter((item) => item.baseSha === currentSha);
	if (broken.length === record.broken.length && recent.length === record.recent.length) return;
	saveBaseParking(state, { ...record, broken, recent });
}

/** Whether `job` names a coarse wrapper step that cannot identify a shared failure without task/test detail. */
export function isCoarseWrapper(job: string): boolean {
	return COARSE_WRAPPER.test(signature(job));
}

function normalizeTask(raw: string): string {
	return signature(raw).replace(/^tests\./, "");
}

/**
 * Extract structured task, test, and error-annotation signatures from a gate failure log.
 * Stops before any appended PR-head checks section so untrusted PR checks never pollute the queue signature.
 */
export function extractLogDetails(text: string): { tasks: string[]; tests: string[]; annotations: string[] } {
	const tasks = new Set<string>();
	const tests = new Set<string>();
	const annotations = new Set<string>();
	const prChecks = text.indexOf("== The pull request's own checks on ");
	const queueText = prChecks >= 0 ? text.slice(0, prChecks) : text;
	for (const raw of queueText.split("\n")) {
		const cleaned = raw
			.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "")
			.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /, "")
			.trimEnd();
		const trimmed = cleaned.trim();
		if (!trimmed) continue;

		// `quest test` / `just gate` summary and unit lines.
		const questFailed = /^quest:\s+([a-zA-Z0-9._:@/-]+)\s+failed\b/.exec(trimmed);
		if (questFailed) {
			tasks.add(normalizeTask(questFailed[1]!));
			const junit = /junit\.xml records failed testcases:\s*(.+)$/.exec(trimmed);
			if (junit) {
				for (const quoted of junit[1]!.matchAll(/"([^"]+)"/g)) {
					const name = signature(quoted[1]!);
					if (name) tests.add(name);
				}
			}
			continue;
		}
		const questRan = /^quest:\s+ran\s+([a-zA-Z0-9._:@/-]+)\s+\([^)]*,\s*failed\)$/.exec(trimmed);
		if (questRan) {
			tasks.add(normalizeTask(questRan[1]!));
			continue;
		}

		// GitHub Actions `::error` annotations.
		const annotation = /^::error(?:\s+[^:]*)?::(.+)$/.exec(trimmed);
		if (annotation) {
			const message = annotation[1]!.trim();
			const bracketTask = /\[tests\.([a-zA-Z0-9._:@/-]+)\]/.exec(message);
			if (bracketTask) {
				tasks.add(normalizeTask(bracketTask[1]!));
			} else if (message && !GENERIC_ANNOTATION.test(message)) {
				const normalized = signature(message.slice(0, 160));
				if (normalized) annotations.add(normalized);
			}
			continue;
		}

		// Structured `[tests.<name>]` failure mentions in logs/annotations.
		const bracket = /\[tests\.([a-zA-Z0-9._:@/-]+)\]/.exec(trimmed);
		if (
			bracket &&
			(/\b(?:fail(?:ed|ure)?|error)\b/i.test(trimmed) ||
				/^\[tests\.[a-zA-Z0-9._:@/-]+\]\s*(?:failed|error|:)/i.test(trimmed))
		) {
			tasks.add(normalizeTask(bracket[1]!));
		}

		// Strip `quest test`'s `<task> | ` line prefix before matching test runner failure lines.
		const body = cleaned.replace(/^\s*[a-zA-Z0-9._:@/-]+\s+\|\s+/, "");
		const bunFail = /^\(fail\)\s+(.+?)(?:\s+\[\d+(?:\.\d+)?m?s\])?$/.exec(body.trim());
		if (bunFail) {
			const name = signature(bunFail[1]!);
			if (name) tests.add(name);
			continue;
		}
		const nextestFail = /^\s*FAIL\s+\[\s*[\d.]+s\]\s+(.+)$/.exec(body);
		if (nextestFail) {
			const name = signature(nextestFail[1]!);
			if (name) tests.add(name);
			continue;
		}
		const cargoFail = /^test\s+(\S+)\s+\.\.\.\s+FAILED$/.exec(body.trim());
		if (cargoFail) {
			const name = signature(cargoFail[1]!);
			if (name) tests.add(name);
			continue;
		}
		const pytestFail = /^FAILED\s+(\S+)/.exec(body.trim());
		if (pytestFail) {
			const name = signature(pytestFail[1]!);
			if (name) tests.add(name);
			continue;
		}
		const goFail = /^--- FAIL:\s+(\S+)/.exec(body.trim());
		if (goFail) {
			const name = signature(goFail[1]!);
			if (name) tests.add(name);
			continue;
		}
		const vitestFail = /^\s*[×✕]\s+(.+?)(?:\s+\d+\s*m?s)?$/.exec(body);
		if (vitestFail) {
			const name = signature(vitestFail[1]!);
			if (name) tests.add(name);
		}
	}
	return {
		tasks: [...tasks].sort(),
		tests: [...tests].sort(),
		annotations: [...annotations].sort(),
	};
}

/** Build a comparable failure signature from a drop's failing jobs and log text (or log file path). */
export function extractDropSignature(
	jobs: Pick<FailedJob, "workflow" | "name" | "step">[],
	log?: { path?: string; text?: string },
): DropSignature | undefined {
	if (jobs.length === 0) return undefined;
	const jobKeys = [
		...new Set(
			jobs
				.map((job) => signature(`${job.workflow} / ${job.name}${job.step ? `: ${job.step}` : ""}`))
				.filter(Boolean),
		),
	].sort();
	if (jobKeys.length === 0) return undefined;
	const text =
		log?.text !== undefined ? log.text : log?.path && existsSync(log.path) ? readFileSync(log.path, "utf8") : "";
	const details = extractLogDetails(text);
	const label =
		details.tests[0] ??
		(details.tasks[0] ? `[tests.${details.tasks[0]}]` : undefined) ??
		details.annotations[0] ??
		jobKeys[0]!;
	return { jobs: jobKeys, ...details, label };
}

/**
 * Whether `sig` carries enough comparable evidence to match across drops without conflating unrelated failures.
 * A coarse wrapper step alone (with no task, test, or annotation detail) is never sufficient.
 */
export function hasComparableEvidence(sig: DropSignature | undefined): sig is DropSignature {
	if (!sig || sig.jobs.length === 0) return false;
	return (
		sig.tests.length > 0 || sig.tasks.length > 0 || sig.annotations.length > 0 || !sig.jobs.every(isCoarseWrapper)
	);
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((item, index) => item === b[index]);
const overlaps = (a: string[], b: string[]) => a.some((item) => b.includes(item));

/** Whether a dropped PR's signature matches a confirmed `BrokenBase` entry at the same `baseSha`. */
export function matchesBrokenBase(broken: BrokenBase, sig: DropSignature | undefined): boolean {
	if (!hasComparableEvidence(sig)) return false;
	if (!overlaps(broken.jobs, sig.jobs)) return false;
	if (broken.tests.length > 0) return sig.tests.length > 0 && sig.tests.every((test) => broken.tests.includes(test));
	if (broken.tasks.length > 0) return sig.tasks.length > 0 && sig.tasks.every((task) => broken.tasks.includes(task));
	if (broken.annotations.length > 0)
		return sig.annotations.length > 0 && sig.annotations.every((note) => broken.annotations.includes(note));
	if (broken.jobs.every(isCoarseWrapper)) return false;
	return (
		sig.tests.length === 0 &&
		sig.tasks.length === 0 &&
		sig.annotations.length === 0 &&
		sameSet(broken.jobs, sig.jobs)
	);
}

/** Find a confirmed `BrokenBase` entry matching `(baseSha, sig)`, if any. */
export function findBrokenBase(state: string, baseSha: string, sig: DropSignature | undefined): BrokenBase | undefined {
	if (!hasComparableEvidence(sig)) return undefined;
	return readBaseParking(state).broken.find((entry) => entry.baseSha === baseSha && matchesBrokenBase(entry, sig));
}

/** Record a confirmed broken base signature for `baseSha`, replacing any identical entry. */
export function recordBrokenBase(
	state: string,
	entry: {
		baseSha: string;
		signature: DropSignature;
		failure: string;
		confirmedBy: "fixer" | "base_check";
		culprit?: CulpritRange;
	},
): BrokenBase | undefined {
	if (!hasComparableEvidence(entry.signature)) return undefined;
	const record = readBaseParking(state);
	const broken: BrokenBase = {
		baseSha: entry.baseSha,
		jobs: entry.signature.jobs,
		tasks: entry.signature.tasks,
		tests: entry.signature.tests,
		annotations: entry.signature.annotations,
		failure: entry.failure,
		confirmedBy: entry.confirmedBy,
		...(entry.culprit ? { culprit: entry.culprit } : {}),
	};
	const existing = record.broken.findIndex(
		(item) =>
			item.baseSha === broken.baseSha &&
			sameSet(item.jobs, broken.jobs) &&
			sameSet(item.tasks, broken.tasks) &&
			sameSet(item.tests, broken.tests) &&
			sameSet(item.annotations, broken.annotations),
	);
	if (existing >= 0) record.broken[existing] = { ...record.broken[existing]!, ...broken };
	else record.broken.push(broken);
	saveBaseParking(state, record);
	return broken;
}

/**
 * The shared failure target of two consecutive unrelated PR drops, used solely to target what to check on `baseSha`.
 * Never returns a coarse wrapper step alone.
 */
export function sharedTarget(a: DropSignature | undefined, b: DropSignature | undefined): DropSignature | undefined {
	if (!hasComparableEvidence(a) || !hasComparableEvidence(b)) return undefined;
	const jobs = a.jobs.filter((job) => b.jobs.includes(job));
	if (jobs.length === 0) return undefined;
	if (a.tests.length > 0 && b.tests.length > 0) {
		const tests = a.tests.filter((test) => b.tests.includes(test));
		if (tests.length === 0) return undefined;
		const tasks = a.tasks.filter((task) => b.tasks.includes(task));
		return { jobs, tasks, tests, annotations: [], label: tests[0]! };
	}
	if (a.tasks.length > 0 && b.tasks.length > 0) {
		const tasks = a.tasks.filter((task) => b.tasks.includes(task));
		if (tasks.length === 0) return undefined;
		return { jobs, tasks, tests: [], annotations: [], label: `[tests.${tasks[0]!}]` };
	}
	if (a.annotations.length > 0 && b.annotations.length > 0) {
		const annotations = a.annotations.filter((note) => b.annotations.includes(note));
		if (annotations.length === 0) return undefined;
		return { jobs, tasks: [], tests: [], annotations, label: annotations[0]! };
	}
	const specific = jobs.filter((job) => !isCoarseWrapper(job));
	if (specific.length === 0) return undefined;
	return { jobs: specific, tasks: [], tests: [], annotations: [], label: specific[0]! };
}

/**
 * Record a `failed_checks` drop at `baseSha` and return the shared target with the immediately preceding drop
 * if it was from a different PR at the same `baseSha` with a comparable shared signature.
 */
export function noteRecentDrop(state: string, drop: RecentDrop): DropSignature | undefined {
	const record = readBaseParking(state);
	const recent = record.recent.filter((item) => item.baseSha === drop.baseSha);
	if (recent.some((item) => item.event === drop.event)) {
		// Already recorded; check the pair ending at this event in case an earlier pass crashed before probing.
		const index = recent.findIndex((item) => item.event === drop.event);
		const prev = index > 0 ? recent[index - 1] : undefined;
		return prev && prev.number !== drop.number ? sharedTarget(prev.signature, drop.signature) : undefined;
	}
	const last = recent.at(-1);
	let target: DropSignature | undefined;
	if (last && last.number === drop.number) {
		// Same PR dropped again consecutively: replace the trailing entry rather than counting it as two PRs.
		recent[recent.length - 1] = drop;
	} else {
		if (last && last.number !== drop.number) target = sharedTarget(last.signature, drop.signature);
		recent.push(drop);
	}
	record.recent = recent.slice(-RECENT_LIMIT);
	saveBaseParking(state, record);
	return target;
}

/** Compare two workflow runs so a newer attempt/run supersedes an earlier one. */
function isNewerRun(candidate: ObjectValue, existing: ObjectValue): boolean {
	const aAttempt = Number(candidate.run_attempt ?? 1);
	const bAttempt = Number(existing.run_attempt ?? 1);
	const aAt = typeof candidate.created_at === "string" ? candidate.created_at : "";
	const bAt = typeof existing.created_at === "string" ? existing.created_at : "";
	if (aAt !== bAt) return aAt > bAt;
	if (aAttempt !== bAttempt) return aAttempt > bAttempt;
	return Number(candidate.id ?? 0) > Number(existing.id ?? 0);
}

/** Whether a check or job name directly names `token` (such as task `tsc` or `[tests.tsc]`). */
function nameMatchesToken(name: string, token: string): boolean {
	const normName = signature(name).toLowerCase();
	const normToken = normalizeTask(token).toLowerCase();
	if (!normName || !normToken) return false;
	return (
		normName === normToken ||
		normName === `tests.${normToken}` ||
		normName === `[tests.${normToken}]` ||
		normName.endsWith(`/ ${normToken}`) ||
		normName.endsWith(`: ${normToken}`) ||
		normName.endsWith(`/ tests.${normToken}`) ||
		normName.endsWith(`: tests.${normToken}`)
	);
}

function baseJobsMatchTarget(
	target: DropSignature,
	jobs: (FailedJob & { log: string })[],
	baseSig: DropSignature | undefined,
): boolean {
	if (target.tests.length > 0)
		return target.tests.some(
			(test) =>
				(baseSig?.tests.includes(test) ?? false) ||
				jobs.some(
					(job) => nameMatchesToken(job.name, test) || (job.step ? nameMatchesToken(job.step, test) : false),
				),
		);
	if (target.tasks.length > 0)
		return target.tasks.some(
			(task) =>
				(baseSig?.tasks.includes(task) ?? false) ||
				jobs.some(
					(job) =>
						nameMatchesToken(job.name, task) ||
						nameMatchesToken(`${job.workflow} / ${job.name}`, task) ||
						(job.step ? nameMatchesToken(job.step, task) : false),
				),
		);
	if (target.annotations.length > 0)
		return target.annotations.some((note) => baseSig?.annotations.includes(note) ?? false);
	return target.jobs.some(
		(jobKey) =>
			!isCoarseWrapper(jobKey) &&
			((baseSig?.jobs.includes(jobKey) ?? false) ||
				jobs.some((job) => {
					const full = signature(`${job.workflow} / ${job.name}${job.step ? `: ${job.step}` : ""}`);
					const withoutStep = signature(`${job.workflow} / ${job.name}`);
					return full === jobKey || withoutStep === jobKey || jobKey.startsWith(`${withoutStep}:`);
				})),
	);
}

function baseCheckMatchesTarget(target: DropSignature, name: string, outputText: string): boolean {
	const details = extractLogDetails(outputText);
	if (target.tests.length > 0)
		return target.tests.some((test) => details.tests.includes(test) || nameMatchesToken(name, test));
	if (target.tasks.length > 0)
		return target.tasks.some((task) => details.tasks.includes(task) || nameMatchesToken(name, task));
	if (target.annotations.length > 0) return target.annotations.some((note) => details.annotations.includes(note));
	if (isCoarseWrapper(name)) return false;
	const normCheck = signature(name).toLowerCase();
	return target.jobs.some((jobKey) => {
		if (isCoarseWrapper(jobKey)) return false;
		const normJob = jobKey.toLowerCase();
		const jobPart = normJob.split(":")[0]!.trim();
		const shortJob = jobPart.split("/").at(-1)!.trim();
		return normCheck === normJob || normCheck === jobPart || normCheck === shortJob;
	});
}

/**
 * Confirm whether `target` actually fails on `baseSha` itself, by inspecting `baseSha`'s latest completed
 * GitHub Actions runs and commit check runs. A passing rerun supersedes an earlier failure, and missing or
 * passing base checks never confirm a break.
 */
export async function confirmBaseFailure(
	github: GitHub,
	repository: string,
	baseSha: string,
	target: DropSignature,
	warn: (text: string) => void,
): Promise<boolean> {
	if (!hasComparableEvidence(target)) return false;
	try {
		const runs = await listed(
			github,
			`/repos/${repository}/actions/runs?head_sha=${encodeURIComponent(baseSha)}&per_page=100`,
			"workflow_runs",
		);
		// Keep only the latest completed run per workflow so a passing rerun supersedes an earlier failure.
		const latest = new Map<string, ObjectValue>();
		for (const run of runs) {
			if (run.status !== "completed" || string(run.head_sha) !== baseSha) continue;
			const key = run.workflow_id !== undefined ? String(run.workflow_id) : string(run.name);
			const existing = latest.get(key);
			if (!existing || isNewerRun(run, existing)) latest.set(key, run);
		}
		for (const run of latest.values()) {
			const conclusion = typeof run.conclusion === "string" ? run.conclusion : "";
			if (!FAILED.includes(conclusion)) continue;
			const jobs = await failingJobs(github, repository, [run], false);
			const combinedLog = jobs.map((job) => job.log).join("\n");
			const baseSig = extractDropSignature(jobs, { text: combinedLog });
			if (baseJobsMatchTarget(target, jobs, baseSig)) return true;
		}
	} catch (error) {
		warn(`quest land watch: reading base runs on ${baseSha.slice(0, 12)} failed: ${String(error)}`);
	}
	try {
		const checks = await listed(
			github,
			`/repos/${repository}/commits/${encodeURIComponent(baseSha)}/check-runs?filter=latest&per_page=100`,
			"check_runs",
		);
		const latest = new Map<string, ObjectValue>();
		for (const check of checks) {
			if (check.status !== "completed") continue;
			const name = string(check.name);
			const existing = latest.get(name);
			if (!existing || Number(check.id ?? 0) > Number(existing.id ?? 0)) latest.set(name, check);
		}
		for (const check of latest.values()) {
			const conclusion = typeof check.conclusion === "string" ? check.conclusion : "";
			if (!FAILED.includes(conclusion)) continue;
			const output = check.output != null ? object(check.output) : {};
			const text = [output.title, output.summary, output.text]
				.filter((part): part is string => typeof part === "string" && part.length > 0)
				.join("\n");
			if (baseCheckMatchesTarget(target, string(check.name), text)) return true;
		}
	} catch (error) {
		warn(`quest land watch: reading base check runs on ${baseSha.slice(0, 12)} failed: ${String(error)}`);
	}
	return false;
}

/**
 * Find the likely culprit commit range on `baseRef` since the last green base build before `baseSha`.
 * Checks both locally recorded green base commits and successful GitHub Actions runs on `baseRef`.
 */
export async function findCulpritRange(
	github: GitHub,
	root: string,
	repository: string,
	baseRef: string,
	baseSha: string,
	state: string,
	warn: (text: string) => void,
): Promise<CulpritRange | undefined> {
	if (!SHA.test(baseSha)) return undefined;
	const candidates: string[] = [];
	const record = readBaseParking(state);
	if (record.lastGreen && record.lastGreen !== baseSha && SHA.test(record.lastGreen))
		candidates.push(record.lastGreen);
	try {
		const response = await github.request(
			`/repos/${repository}/actions/runs?branch=${encodeURIComponent(baseRef)}&per_page=30`,
		);
		const runs = array(object(await response.json()).workflow_runs)
			.filter(
				(run) =>
					run.status === "completed" &&
					run.conclusion === "success" &&
					typeof run.head_sha === "string" &&
					SHA.test(run.head_sha) &&
					run.head_sha !== baseSha,
			)
			.sort((a, b) =>
				(typeof b.created_at === "string" ? b.created_at : "").localeCompare(
					typeof a.created_at === "string" ? a.created_at : "",
				),
			);
		for (const run of runs) {
			const sha = string(run.head_sha);
			if (!candidates.includes(sha)) candidates.push(sha);
		}
	} catch (error) {
		warn(`quest land watch: reading last green run on ${baseRef} failed: ${String(error)}`);
	}
	if (candidates.length === 0) return undefined;
	const hasCommit = (sha: string) => tryGit(root, ["cat-file", "-e", `${sha}^{commit}`]).status === 0;
	if (!hasCommit(baseSha)) return { from: candidates[0]!, to: baseSha };
	let best: string | undefined;
	for (const candidate of candidates) {
		if (!hasCommit(candidate)) {
			best ??= candidate;
			continue;
		}
		if (!contains(root, candidate, baseSha)) continue;
		if (best === undefined || !hasCommit(best) || contains(root, best, candidate)) best = candidate;
	}
	return best ? { from: best, to: baseSha } : undefined;
}

/** The concise PR comment posted once when a PR is parked on a broken base SHA. */
export function parkingComment(repository: string, parked: ParkedBase): string {
	const sha = parked.baseSha.slice(0, 12);
	const culprit = parked.culprit
		? ` Likely culprit commits since the last green build: [\`${parked.culprit.from.slice(0, 12)}..${parked.culprit.to.slice(0, 12)}\`](https://github.com/${repository}/compare/${parked.culprit.from.slice(0, 12)}...${parked.culprit.to.slice(0, 12)}).`
		: "";
	return `quest land watch: parked this pull request without re-enqueuing it because ${fixerText(parked.failure)} fails on ${fixerText(parked.baseRef)} at ${sha}.${culprit} Waiting for ${fixerText(parked.baseRef)} to advance past ${sha} before automatically re-enqueuing it (this does not count against the requeue limit or end your pick).`;
}

/** The `quest queue` check summary shown in own-queue mode while a PR is parked on a broken base SHA. */
export function parkedQueueView(parked: ParkedBase): { status: "queued"; title: string; summary: string } {
	const sha = parked.baseSha.slice(0, 12);
	const range = parked.culprit
		? ` Likely culprit commits: ${parked.culprit.from.slice(0, 12)}..${parked.culprit.to.slice(0, 12)}.`
		: "";
	return {
		status: "queued",
		title: `Waiting for ${parked.baseRef} to move`,
		summary: `Parked because ${parked.failure} fails on ${parked.baseRef} at ${sha}.${range} Waiting for ${parked.baseRef} to advance past ${sha} before re-enqueuing.`,
	};
}
