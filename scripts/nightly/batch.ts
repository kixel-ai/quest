import { writeFileSync } from "node:fs";
import { matches, patternError } from "../../packages/core/src/paths";
import { unzip } from "../../packages/github/src/artifact";
import { type Api, api, type Download, download, git, HttpError, output, pages, sha, summary } from "./github";

type Run = {
	id: number;
	run_attempt: number;
	head_branch: string;
	head_sha: string;
	event: string;
	conclusion: string | null;
};
type Job = { name: string; conclusion: string | null };
type Verdict = "green" | "red";
type Checkpoint = { finished: number; base: string; head: string; verdict: Verdict };
type Entry = Checkpoint & { suite: string };
type Source = { workflow: string; run: Run; named: string; only?: string; suites: string[] };
type Options = {
	/** Count this attempt's own results. */
	current?: boolean;
	/** Test every suite, whatever its verdict. */
	all?: boolean;
	/** The base batch.yml already found, so only runs that may have tested the head remain to read. */
	base?: string;
	/** Reads older history from the artifact a previous schedule carried. Omit it to trust job markers alone. */
	download?: Download;
};
/** What a schedule hands the next one, so a quiet suite's old checkpoint needs no deeper scan. */
type Carried = {
	version: number;
	checkpoints: Record<string, Checkpoint>;
	/** Suites no scan found, which would otherwise scan to the cap every time. */
	unseen: string[];
	/** Older runs that may still record a checkpoint. */
	unfinished: number[];
};

const version = 1;
const carriedFile = "checkpoints.json";
const carriedName = /^quest-checkpoints-(\d+)$/;
const carriedLimit = 1024 * 1024;
/** About 6% of GITHUB_TOKEN's 1,000 requests an hour, a maintainer's choice. */
const requestLimit = 60;
class Exhausted extends Error {}

// The post job gets its name only after the test job produced a final verdict.
// The run's authenticated SHA stays intact.
const marker =
	/(?:^| \/ )quest-v1 (schedule|callback) ([\w-]+) (root|[a-f0-9]{40})\.\.([a-f0-9]{40}) (green|red) (\d+)$/;

const eligible = (run: Run) => run.head_branch === "main" && ["schedule", "workflow_dispatch"].includes(run.event);
const finished = (conclusion: string | null) => conclusion === "success" || conclusion === "failure";

/** The verdicts one run's attempts recorded, counting an unfinished latest attempt only for `current`. */
async function* markers(request: Api, run: Run, current = false): AsyncGenerator<Entry> {
	// Rerunning only failed jobs omits successful suites from the attempt.
	for (let n = run.run_attempt; n > 0; n--) {
		const attempt = `actions/runs/${run.id}/attempts/${n}`;
		const latest = n === run.run_attempt;
		if (!(latest && current) && !finished(latest ? run.conclusion : ((await request(attempt)) as Run).conclusion))
			continue;
		// GitHub times out with a 502 on larger pages of a rerun's jobs.
		for await (const job of pages<Job>(request, `${attempt}/jobs`, "jobs", run.run_attempt > 1 ? 30 : 100)) {
			const match = marker.exec(job.name);
			if (!match || job.conclusion === "skipped" || job.conclusion === "cancelled") continue;
			const [, kind, suite, base, head, verdict, time] = match;
			if (run.event === "schedule" ? kind !== "schedule" || head !== run.head_sha : kind !== "callback") continue;
			yield { suite, base, head, verdict: verdict as Verdict, finished: Number(time) };
		}
	}
}

function newer(entry: Checkpoint, prior: Checkpoint | undefined) {
	return !prior || entry.finished > prior.finished || (entry.finished === prior.finished && entry.verdict === "red");
}

/** The newest attempt's carried history in `run`, undefined without one and null when it expired or changed format. */
async function carriedBy(request: Api, get: Download, run: number): Promise<Carried | null | undefined> {
	type Artifact = { id: number; name: string; expired: boolean; size_in_bytes: number };
	let found: Artifact | undefined;
	const attempt = (artifact: Artifact) => Number(carriedName.exec(artifact.name)?.[1] ?? 0);
	for await (const each of pages<Artifact>(request, `actions/runs/${run}/artifacts`, "artifacts"))
		if (attempt(each) > (found ? attempt(found) : 0)) found = each;
	if (!found) return undefined;
	if (found.expired) return null;
	if (found.size_in_bytes > carriedLimit) throw new Error(`Oversized checkpoint artifact in run ${run}`);
	const zip = await get(`actions/artifacts/${found.id}/zip`);
	if (!zip) return null;
	const value = JSON.parse(new TextDecoder().decode(await unzip(zip).read(carriedFile, carriedLimit)));
	if (Number.isSafeInteger(value?.version) && value.version !== version) return null;
	const { checkpoints, unseen, unfinished } = value ?? {};
	const count = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
	if (
		value?.version !== version ||
		!checkpoints ||
		typeof checkpoints !== "object" ||
		Array.isArray(checkpoints) ||
		!Object.values(checkpoints as Record<string, Checkpoint | null>).every(
			(c) => c && (c.verdict === "green" || c.verdict === "red") && count(c.finished),
		) ||
		!Array.isArray(unseen) ||
		!unseen.every((s) => typeof s === "string" && !Object.hasOwn(checkpoints, s)) ||
		!Array.isArray(unfinished) ||
		!unfinished.every((id) => count(id))
	)
		throw new Error(`Invalid checkpoint artifact in run ${run}`);
	return value;
}

/** Select uncovered intervals on main, independently for every required suite. */
export async function select(api: Api, source: Source, main: string[], options: Options = {}) {
	const { run, named, suites } = source;
	const head = sha(named || run.head_sha);
	const index = new Map(main.map((id, i) => [id, i]));
	index.set("root", main.length);
	const target = index.get(head);
	if ((named || run.event === "schedule") && (target === undefined || target < (index.get(run.head_sha) ?? Infinity)))
		throw new Error(`${head} is not on main's first-parent history`);
	if (
		!suites.length ||
		new Set(suites).size !== suites.length ||
		suites.some((s) => typeof s !== "string" || !/^[\w-]+$/.test(s))
	)
		throw new Error("Expected unique suite names");
	if (source.only && (run.event !== "workflow_dispatch" || suites.length !== 1))
		throw new Error("Bisects require a dispatch for one suite");
	const { base: seed } = options;
	if (seed !== undefined && seed !== "root" && !(index.get(sha(seed))! > (target ?? Infinity)))
		throw new Error(`${seed} is not older than ${head} on main`);
	const manual = run.event === "workflow_dispatch" && (!named || source.only);
	const checkpoints = new Map<string, Checkpoint>();
	const covering = new Map<string, Checkpoint>();
	// Suites whose older history the artifact already settled.
	const settled = new Set<string>();
	const unfinished = new Set<number>();
	if (seed !== undefined && seed !== "root")
		for (const suite of suites) checkpoints.set(suite, { base: "root", head: seed, verdict: "green", finished: 0 });

	let requests = 0;
	const spend = () => {
		if (requests++ >= requestLimit) throw new Exhausted();
	};
	const request: Api = async (...args) => {
		spend();
		return await api(...args);
	};
	const get: Download | undefined =
		options.download &&
		(async (path) => {
			spend();
			return await options.download!(path);
		});

	function fold(target: number, { suite, ...entry }: Entry, carried = false) {
		if (!suites.includes(suite)) return;
		const start = index.get(entry.base),
			end = index.get(entry.head);
		if (start === undefined || end === undefined || start <= end) throw new Error(`Invalid checkpoint for ${suite}`);
		// Only a job marker can prove the head itself.
		if (carried && end <= target) return;
		if (carried) settled.add(suite);
		if (end >= target) {
			const prior = checkpoints.get(suite);
			if (!prior || end < index.get(prior.head)! || (end === index.get(prior.head) && newer(entry, prior)))
				checkpoints.set(suite, entry);
		} else if (named && start > target && newer(entry, covering.get(suite))) covering.set(suite, entry);
	}

	async function scan(target: number) {
		// Earlier runs cannot have tested a later first-parent commit than their workflow SHA.
		const resolved = (limit: number) =>
			suites.every((s) => settled.has(s) || index.get(checkpoints.get(s)?.head ?? "root")! < limit);
		// Completed schedules already read, newest first, until the artifacts account for every suite.
		const uploaders: number[] = [];
		let covered = !get;
		async function carry() {
			while (!covered && uploaders.length) {
				const carried = await carriedBy(request, get!, uploaders.shift()!);
				if (!carried) continue;
				for (const [suite, entry] of Object.entries(carried.checkpoints))
					if (!settled.has(suite)) fold(target, { ...entry, suite }, true);
				for (const suite of carried.unseen) settled.add(suite);
				// A capped artifact can omit a suite entirely. Older uploads can still hold its checkpoint.
				covered = suites.every((suite) => settled.has(suite) || checkpoints.has(suite));
				// Hand on whatever the request limit leaves unread.
				for (const id of carried.unfinished) unfinished.add(id);
				for (const id of carried.unfinished) {
					let each: Run | undefined;
					try {
						each = (await request(`actions/runs/${id}`)) as Run;
					} catch (error) {
						// A deleted run records nothing.
						if (!(error instanceof HttpError && error.status === 404)) throw error;
					}
					if (each && !eligible(each)) throw new Error(`Invalid unfinished run ${id}`);
					if (each) for await (const entry of markers(request, each)) fold(target, entry);
					if (each?.conclusion !== null) unfinished.delete(id);
				}
			}
		}

		for await (const entry of markers(request, run, options.current)) fold(target, entry);
		// No search filters: GitHub caps filtered workflow histories at 1,000 results.
		for await (const each of pages<Run>(request, `actions/workflows/${source.workflow}/runs`, "workflow_runs")) {
			if (each.id === run.id || !eligible(each)) continue;
			if (each.conclusion === null) unfinished.add(each.id);
			for await (const entry of markers(request, each)) fold(target, entry);
			if (each.event === "schedule" && finished(each.conclusion)) uploaders.push(each.id);
			const limit = index.get(each.head_sha);
			if (limit === undefined) continue;
			if (resolved(limit) || (seed !== undefined && limit > target)) return;
			// Open the artifact only for a suite these runs left behind, and only once every run at the head is read.
			if (limit <= target || resolved(limit + 1)) continue;
			await carry();
			if (resolved(limit)) return;
		}
		if (!resolved(main.length)) await carry();
	}

	let complete = false;
	if (!manual && target !== undefined)
		try {
			await scan(target);
			complete = true;
		} catch (error) {
			// A suite still unseen counts as never tested, and unread history may contradict a descendant's green.
			if (!(error instanceof Exhausted)) throw error;
			covering.clear();
			console.log(`Stopped reading history after ${requestLimit} requests`);
		}

	const jobs = suites.map((suite) => {
		const previous = checkpoints.get(suite);
		const interval = covering.get(suite);
		// Exact evidence wins over an overlapping descendant. A gap or a red
		// interval requires an actual test at the requested SHA.
		const proof =
			previous?.head === head
				? previous
				: interval?.verdict === "green" && interval.base === (previous?.head ?? "root")
					? interval
					: undefined;
		// Retesting the head keeps its interval, since a checkpoint must cover at least one commit.
		if (proof && options.all) return { suite, head, base: proof.base, verdict: "pending" as const, through: head };
		if (proof) return { suite, head, base: proof.base, verdict: proof.verdict, through: proof.head };
		return { suite, head, base: previous?.head ?? "root", verdict: "pending" as const, through: head };
	});
	const carried: Carried = {
		version,
		checkpoints: Object.fromEntries(checkpoints),
		// A capped scan proves nothing about suites it never reached. Let the next scan look past this artifact.
		unseen: suites.filter((suite) => !checkpoints.has(suite) && (complete || settled.has(suite))),
		unfinished: [...unfinished],
	};
	return { jobs, carried };
}

/** Whether a changed path selects each suite that limits its own, from batch.yml's `paths` input. */
export function filters(text: string, suites: string[]) {
	const value = JSON.parse(text);
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected paths by suite");
	return new Map(
		Object.entries(value).map(([suite, filter]) => {
			if (!suites.includes(suite)) throw new Error(`Paths for unknown suite ${suite}`);
			if (!filter || typeof filter !== "object") throw new Error(`Invalid paths for ${suite}`);
			const {
				include = ["**"],
				exclude = [],
				...rest
			} = (Array.isArray(filter) ? { include: filter } : filter) as { include?: unknown; exclude?: unknown };
			if (Object.keys(rest).length || !Array.isArray(include) || !include.length || !Array.isArray(exclude))
				throw new Error(`Invalid paths for ${suite}`);
			for (const pattern of [...include, ...exclude]) {
				const problem = typeof pattern === "string" ? patternError(pattern) : "it is not a string";
				if (problem) throw new Error(`Invalid path pattern ${JSON.stringify(pattern)} for ${suite}: ${problem}`);
			}
			const some = (patterns: string[], path: string) => patterns.some((pattern) => matches(pattern, path));
			return [suite, (path: string) => some(include, path) && !some(exclude, path)] as const;
		}),
	);
}

/** Both sides of every rename, and submodules whatever the repository's own settings hide. */
function changed(base: string, head: string) {
	const flags = ["--name-only", "-z", "--no-renames", "--ignore-submodules=none"];
	return git("diff", ...flags, base, head, "--")
		.split("\0")
		.filter(Boolean);
}

/** Inputs always come from the caller's run, including inside a called workflow. */
export function source(): Source {
	const {
		GITHUB_EVENT_NAME: event,
		GITHUB_REF: ref,
		GITHUB_SHA,
		GITHUB_RUN_ID,
		GITHUB_RUN_ATTEMPT,
		GITHUB_WORKFLOW_REF,
		SUITES,
		HEAD = "",
	} = process.env;
	if (
		(ref !== "refs/heads/main" && (event !== "workflow_dispatch" || HEAD)) ||
		!(event === "workflow_dispatch" || event === "schedule") ||
		(event === "schedule" && HEAD)
	)
		throw new Error("Expected a main schedule or dispatch");
	const workflow = GITHUB_WORKFLOW_REF!.split("@")[0].split("/").at(-1)!;
	return {
		workflow: encodeURIComponent(workflow),
		run: {
			id: Number(GITHUB_RUN_ID),
			run_attempt: Number(GITHUB_RUN_ATTEMPT),
			head_branch: "main",
			head_sha: sha(GITHUB_SHA),
			event,
			conclusion: null,
		},
		named: HEAD,
		only: process.env.ONLY,
		suites: JSON.parse(SUITES!),
	};
}

/** Latest first-parent ancestry, newest first. */
export function ancestry() {
	return git("rev-list", "--first-parent", "refs/remotes/origin/main").split("\n");
}

if (import.meta.main) {
	const inputs = source();
	const suite = process.argv[2] === "suite";
	const { PATHS, BATCH_BASE: base, CHECKPOINTS } = process.env;
	const all = process.env.ALL === "true";
	const promote = process.env.PROMOTE === "true";
	if (PATHS && !inputs.only && promote) throw new Error("Promotion needs every suite, so it takes no paths");
	const scopes = PATHS && !inputs.only ? filters(PATHS, inputs.suites) : new Map<string, (path: string) => boolean>();
	const scheduled = inputs.run.event === "schedule";
	const main = inputs.run.event === "workflow_dispatch" && !inputs.named ? [] : ancestry();
	const { jobs, carried } = await select(api, inputs, main, {
		all,
		...(suite && base && { base }),
		...(scheduled && !promote && !(suite && base) && { download }),
	});
	const diffs = new Map<string, string[]>();
	const unchanged = ({ suite, base, head }: (typeof jobs)[number]) => {
		const selects = scopes.get(suite);
		if (!selects || !scheduled || all || base === "root") return false;
		if (!diffs.has(base)) diffs.set(base, changed(base, head));
		return !diffs.get(base)!.some(selects);
	};
	const pending = jobs.filter((job) =>
		job.verdict === "pending" ? !unchanged(job) : inputs.named && job.verdict === "red",
	);
	const { head } = jobs[0];
	output("head", head);
	output("pending", JSON.stringify(pending.map((job) => job.suite)));
	output("ranges", JSON.stringify(Object.fromEntries(pending.map(({ suite, base }) => [suite, { base, head }]))));
	if (CHECKPOINTS) writeFileSync(CHECKPOINTS, JSON.stringify(carried));
	for (const job of jobs) {
		const { base, through, suite } = job;
		const verdict = job.verdict === "pending" && !pending.includes(job) ? "unchanged" : job.verdict;
		const range = `${base}..${through}`;
		const prs =
			base === "root" ? [] : (git("log", "--first-parent", "--format=%s", range).match(/#\d+(?=\)$)/gm) ?? []);
		summary(`- ${suite} · \`${base}..${through}\` · ${verdict} ${prs.join(" ")}`);
	}
	if (suite) {
		if (
			git("rev-parse", "HEAD") !== head ||
			JSON.parse(process.env.SYSTEMS!).length !== 1 ||
			jobs.length !== 1 ||
			process.env.TIER !== "nightly" ||
			process.env.BASE
		)
			throw new Error("Expected one nightly --all suite on the selected head");
		if (jobs[0].verdict === "red") throw new Error("Suite covered by a red verdict");
		if (!inputs.only && pending.length && (inputs.named || scheduled))
			output(
				"checkpoint",
				`quest-v1 ${inputs.named ? "callback" : "schedule"} ${jobs[0].suite} ${jobs[0].base}..${head}`,
			);
	}
}
