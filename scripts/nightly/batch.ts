import { type Api, api, git, output, pages, sha, summary } from "./github";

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
type Source = { workflow: string; run: Run; named: string; only?: string; suites: string[] };

// The post job gets its name only after the test job produced a final verdict.
// No artifacts to expire or unzip, and the run's authenticated SHA stays intact.
const marker =
	/(?:^| \/ )quest-v1 (schedule|callback) ([\w-]+) (root|[a-f0-9]{40})\.\.([a-f0-9]{40}) (green|red) (\d+)$/;

function* history(request: Api, { workflow, run }: Source, current: boolean) {
	function* jobs(each: Run, includeLatest = true) {
		const path = `actions/runs/${each.id}/attempts`;
		// Rerunning only failed jobs omits successful suites from the attempt.
		for (let n = each.run_attempt - (includeLatest ? 0 : 1); n > 0; n--) {
			const attempt = `${path}/${n}`;
			const conclusion = n === each.run_attempt ? each.conclusion : (request(attempt) as Run).conclusion;
			if (!(each === run && n === each.run_attempt) && conclusion !== "success" && conclusion !== "failure")
				continue;
			for (const job of pages<Job>(request, attempt + "/jobs", "jobs")) {
				const match = marker.exec(job.name);
				if (!match || job.conclusion === "skipped" || job.conclusion === "cancelled") continue;
				const [, kind, suite, base, head, verdict, time] = match;
				if (each.event === "schedule" ? kind !== "schedule" || head !== each.head_sha : kind !== "callback")
					continue;
				yield { suite, base, head, verdict: verdict as Verdict, finished: Number(time) };
			}
		}
	}
	yield* jobs(run, current);
	// No search filters: GitHub caps filtered workflow histories at 1,000 results.
	for (const each of pages<Run>(request, `actions/workflows/${workflow}/runs`, "workflow_runs")) {
		if (
			each.id === run.id ||
			each.head_branch !== "main" ||
			!["schedule", "workflow_dispatch"].includes(each.event)
		)
			continue;
		yield* jobs(each);
		yield { boundary: each.head_sha };
	}
}

function newer(entry: Checkpoint, prior: Checkpoint | undefined) {
	return !prior || entry.finished > prior.finished || (entry.finished === prior.finished && entry.verdict === "red");
}

/** Select uncovered intervals on main, independently for every required suite. */
export function select(request: Api, source: Source, main: string[], current = false) {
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
	const manual = run.event === "workflow_dispatch" && (!named || source.only);
	const checkpoints = new Map<string, Checkpoint>();
	const covering = new Map<string, Checkpoint>();
	if (!manual && target !== undefined)
		for (const entry of history(request, source, current)) {
			// Earlier runs cannot have tested a later first-parent commit than their workflow SHA.
			if ("boundary" in entry) {
				const limit = index.get(entry.boundary);
				if (limit !== undefined && suites.every((s) => index.get(checkpoints.get(s)?.head ?? "root")! < limit))
					break;
				continue;
			}
			const { suite, base, head: tip } = entry;
			if (!suites.includes(suite)) continue;
			const start = index.get(base),
				end = index.get(tip);
			if (start === undefined || end === undefined || start <= end)
				throw new Error(`Invalid checkpoint for ${suite}`);
			if (end >= target) {
				const prior = checkpoints.get(suite);
				if (!prior || end < index.get(prior.head)! || (end === index.get(prior.head) && newer(entry, prior)))
					checkpoints.set(suite, entry);
			} else if (named && start > target && newer(entry, covering.get(suite))) covering.set(suite, entry);
		}
	return suites.map((suite) => {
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
		if (proof) return { suite, head, base: proof.base, verdict: proof.verdict, through: proof.head };
		return { suite, head, base: previous?.head ?? "root", verdict: "pending" as const, through: head };
	});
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
	const jobs = select(api, inputs, inputs.run.event === "workflow_dispatch" && !inputs.named ? [] : ancestry());
	const pending = jobs.filter((job) => job.verdict === "pending" || (inputs.named && job.verdict === "red"));
	const { head } = jobs[0];
	output("head", head);
	output("pending", JSON.stringify(pending.map((job) => job.suite)));
	for (const job of jobs) {
		const { base, through, suite, verdict } = job;
		const range = `${base}..${through}`;
		const prs =
			base === "root" ? [] : (git("log", "--first-parent", "--format=%s", range).match(/#\d+(?=\)$)/gm) ?? []);
		summary(`- ${suite} · \`${base}..${through}\` · ${verdict} ${prs.join(" ")}`);
	}
	if (process.argv[2] === "suite") {
		if (
			git("rev-parse", "HEAD") !== head ||
			JSON.parse(process.env.SYSTEMS!).length !== 1 ||
			jobs.length !== 1 ||
			process.env.TIER !== "nightly" ||
			process.env.BASE
		)
			throw new Error("Expected one nightly --all suite on the selected head");
		if (jobs[0].verdict === "red") throw new Error("Suite covered by a red verdict");
		if (!inputs.only && pending.length && (inputs.named || inputs.run.event === "schedule"))
			output(
				"checkpoint",
				`quest-v1 ${inputs.named ? "callback" : "schedule"} ${jobs[0].suite} ${jobs[0].base}..${head}`,
			);
	}
}
