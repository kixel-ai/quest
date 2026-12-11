import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { array, type GitHub, object } from "@kixel-ai/quest-core/github/client";
import { contains } from "./land";
import { save } from "./land-daemon";
import { signature } from "./land-fix";
import { fixerText } from "./land-fixer";
import type { FailedJob } from "./land-watch";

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
}

/** Likely culprit commit range on `base`, from the last green base build to the broken base SHA. */
export interface CulpritRange {
	from: string;
	to: string;
}

/** A fixer-confirmed failure at the watched base, with enough detail to match another drop. */
interface BrokenBase {
	baseSha: string;
	signature: DropSignature;
	failure: string;
	culprit?: CulpritRange;
}

interface BaseParkingState {
	broken: BrokenBase[];
	/** Workflows that passed on the verified tree of the last own-queue landing. */
	lastGreen?: { sha: string; workflows: number[] };
}

const SHA = /^[0-9a-f]{40}$/;
/**
 * A coarse multi-task wrapper step, such as `Queue build / Build: Check and test` (`.github/workflows/queue-build.yml`),
 * whose step name alone can hide unrelated failures across PRs and is never treated as a shared signature by itself.
 */
const COARSE_WRAPPER = /(?:^|[:/]\s*)check and test$/i;
/** Generic runner annotations that carry no task or test identity. */
const GENERIC_ANNOTATION =
	/^(?:Process completed with exit code \d+\.?|The operation was canceled\.?|The job running on runner .+ has exceeded .+)$/i;
const parkingPath = (state: string) => join(state, "base-parking.json");

function readBaseParking(state: string): BaseParkingState {
	const path = parkingPath(state);
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as BaseParkingState) : { broken: [] };
}

/** Record the workflows that passed on an own-queue landing's tested tree. */
export function noteGreenBase(state: string, sha: string, workflows: number[]): void {
	if (workflows.length === 0) return;
	save(parkingPath(state), { ...readBaseParking(state), lastGreen: { sha, workflows } });
}

/** Forget confirmed failures once the watched base moves. */
export function pruneBaseParking(state: string, currentSha: string): void {
	const record = readBaseParking(state);
	const broken = record.broken.filter((item) => item.baseSha === currentSha);
	if (broken.length !== record.broken.length) save(parkingPath(state), { ...record, broken });
}

/** Whether `job` names a coarse wrapper step that cannot identify a shared failure without task/test detail. */
function isCoarseWrapper(job: string): boolean {
	return COARSE_WRAPPER.test(signature(job));
}

function normalizeTask(raw: string): string {
	return signature(raw).replace(/^tests\./, "");
}

/**
 * Extract structured task, test, and error-annotation signatures from a gate failure log.
 * Stops before any appended PR-head checks section so untrusted PR checks never pollute the queue signature.
 */
function extractLogDetails(text: string): { tasks: string[]; tests: string[]; annotations: string[] } {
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
		const annotation = /^(?:::error(?:\s+[^:]*)?::|##\[error\])(.+)$/.exec(trimmed);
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

/** Build a comparable failure signature from a drop's failing jobs and log. */
export function extractDropSignature(jobs: FailedJob[], log: string): DropSignature | undefined {
	if (jobs.length === 0) return undefined;
	const jobKeys = [
		...new Set(
			jobs.map((job) =>
				signature(
					`${job.workflow}${job.workflowId === undefined ? "" : ` (${job.workflowId})`} / ${job.name}${job.step ? `: ${job.step}` : ""}`,
				),
			),
		),
	].sort();
	const details = extractLogDetails(readFileSync(log, "utf8"));
	return { jobs: jobKeys, ...details };
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((item, index) => b[index] === item);

function matches(a: DropSignature, b: DropSignature): boolean {
	return (
		sameSet(a.jobs, b.jobs) &&
		sameSet(a.tests, b.tests) &&
		sameSet(a.tasks, b.tasks) &&
		sameSet(a.annotations, b.annotations)
	);
}

/** Find a fixer-confirmed failure matching this drop on the same base commit. */
export function findBrokenBase(
	state: string,
	baseSha: string,
	signature: DropSignature | undefined,
): BrokenBase | undefined {
	return (
		signature &&
		readBaseParking(state).broken.find((entry) => entry.baseSha === baseSha && matches(entry.signature, signature))
	);
}

/** Record comparable evidence for a fixer-confirmed failure so matching drops can skip their fixer. */
export function recordBrokenBase(state: string, entry: BrokenBase): void {
	const sig = entry.signature;
	if (sig.jobs.every(isCoarseWrapper) && !sig.tests.length && !sig.tasks.length && !sig.annotations.length) return;
	const record = readBaseParking(state);
	if (record.broken.some((item) => item.baseSha === entry.baseSha && matches(item.signature, sig))) return;
	record.broken.push(entry);
	save(parkingPath(state), record);
}

/** Find the nearest known green ancestor with successful builds of the failing workflows. */
export async function findCulpritRange(
	github: GitHub,
	root: string,
	repository: string,
	base: { ref: string; sha: string },
	workflows: number[],
	state: string,
	warn: (text: string) => void,
): Promise<CulpritRange | undefined> {
	if (workflows.length === 0) return undefined;
	const candidates = new Map<string, Set<number>>();
	const { lastGreen } = readBaseParking(state);
	if (lastGreen) candidates.set(lastGreen.sha, new Set(lastGreen.workflows));
	// GitHub can land the tested merge group directly. Its branch name identifies the watched base;
	// ancestry below proves that this exact candidate made it onto the base.
	const queuePrefix = `gh-readonly-queue/${base.ref}/pr-`;
	await Promise.all(
		(["push", "merge_group"] as const).map(async (event) => {
			try {
				const branch = event === "push" ? `&branch=${encodeURIComponent(base.ref)}` : "";
				const response = await github.request(
					`/repos/${repository}/actions/runs?event=${event}&status=success${branch}&per_page=30`,
				);
				for (const run of array(object(await response.json()).workflow_runs)) {
					if (
						run.event !== event ||
						typeof run.head_branch !== "string" ||
						(event === "push" ? run.head_branch !== base.ref : !run.head_branch.startsWith(queuePrefix)) ||
						String(object(run.head_repository ?? {}).full_name).toLowerCase() !==
							repository.toLowerCase() ||
						run.conclusion !== "success" ||
						typeof run.head_sha !== "string" ||
						!SHA.test(run.head_sha) ||
						typeof run.workflow_id !== "number" ||
						!workflows.includes(run.workflow_id)
					)
						continue;
					const passed = candidates.get(run.head_sha) ?? new Set<number>();
					passed.add(run.workflow_id);
					candidates.set(run.head_sha, passed);
				}
			} catch (error) {
				warn(`quest land watch: reading green ${event} runs for ${base.ref} failed: ${String(error)}`);
			}
		}),
	);
	let best: string | undefined;
	for (const [sha, passed] of candidates) {
		if (sha === base.sha || !workflows.every((id) => passed.has(id))) continue;
		if (!contains(root, sha, base.sha)) continue;
		if (best === undefined || contains(root, best, sha)) best = sha;
	}
	return best ? { from: best, to: base.sha } : undefined;
}

/** The concise PR comment posted once when a PR is parked on a broken base SHA. */
export function parkingComment(
	repository: string,
	base: { ref: string; sha: string },
	failure: string,
	range?: CulpritRange,
): string {
	const sha = base.sha.slice(0, 12);
	const culprit = range
		? ` Likely culprit commits since the last passing run of the failing workflow: [\`${range.from.slice(0, 12)}..${range.to.slice(0, 12)}\`](https://github.com/${repository}/compare/${range.from.slice(0, 12)}...${range.to.slice(0, 12)}).`
		: "";
	return `quest land watch: parked this pull request without re-enqueuing it because ${fixerText(failure)} fails on ${fixerText(base.ref)} at ${sha}.${culprit} Waiting for ${fixerText(base.ref)} to advance past ${sha} before automatically re-enqueuing it (this does not count against the requeue limit or end your pick).`;
}
