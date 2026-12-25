// Checks, commit statuses, and Actions.

import { forbidden, json, notFound, type Query, type Route } from "./route";
import { actorOf, headOf, type Pull, page, type Repo, sha1, updatedAt } from "./world";

/** The fake's GitHub Actions app, which reports a run unless it names another. */
export const ACTIONS_APP = 15368;

/** One page of a head's check runs and commit statuses, as `statusCheckRollup.contexts` pages them. */
export function contextPage(repo: Repo, pull: Pick<Pull, "runs">, after: unknown) {
	const start = typeof after === "string" ? Number(after) : 0;
	const poster = (run: NonNullable<Pull["runs"]>[number]) => run.poster ?? "github-actions[bot]";
	const all = (pull.runs ?? []).map((run, index) =>
		run.context
			? {
					__typename: "StatusContext",
					context: run.name,
					state: run.conclusion,
					targetUrl: run.url,
					isRequired: (repo.required ?? []).includes(run.name),
					creator: actorOf(poster(run)),
				}
			: {
					__typename: "CheckRun",
					// GitHub numbers runs as they are created.
					databaseId: index + 1,
					name: run.name,
					status: run.status ?? "COMPLETED",
					conclusion: run.conclusion,
					completedAt:
						run.completedAt !== undefined
							? run.completedAt
							: run.status && run.status !== "COMPLETED"
								? null
								: "2026-12-19T20:00:00Z",
					detailsUrl: run.url,
					isRequired: (repo.required ?? []).includes(run.name),
					checkSuite: {
						databaseId: run.suite ?? null,
						status: run.suiteStatus ?? (run.running ? "IN_PROGRESS" : "COMPLETED"),
						app: { databaseId: run.app ?? ACTIONS_APP, slug: poster(run).replace(/\[bot\]$/, "") },
						workflowRun: run.workflow
							? { file: { path: run.workflow, repositoryName: `${repo.owner}/${repo.name}` } }
							: null,
					},
				},
	);
	const end = start + 100;
	return {
		nodes: all.slice(start, end),
		pageInfo: { hasNextPage: end < all.length, endCursor: end < all.length ? String(end) : null },
	};
}

const conditionalJson = (request: Request, payload: unknown) => {
	const encoded = JSON.stringify(payload);
	const etag = `W/"${sha1(encoded)}"`;
	if (request.headers.get("if-none-match") === etag)
		return new Response(null, { status: 304, headers: { ETag: etag } });
	return new Response(encoded, {
		status: 200,
		headers: { "Content-Type": "application/json", ETag: etag },
	});
};

/** Check runs, commit statuses, and Actions runs. */
export function checkRoutes({ world, repo, tail, method, url, request, body, scope, writes }: Route): Response | null {
	const statuses = ["queued", "in_progress", "completed"];
	if (tail === "/check-runs" && method === "POST") {
		if (!writes("checks")) return forbidden();
		const known =
			typeof body.head_sha === "string" &&
			(repo.commits[body.head_sha] || repo.pulls.some((pull) => headOf(repo, pull) === body.head_sha));
		if (!statuses.includes(body.status) || (body.status === "completed") !== !!body.conclusion || !known)
			return json({ message: "Validation Failed" }, 422);
		repo.checkRuns ??= [];
		repo.checkRuns.push({
			name: body.name,
			head_sha: body.head_sha,
			conclusion: body.conclusion,
			status: body.status === "completed" ? undefined : body.status,
			details_url: body.details_url,
			app: world.app.id,
			output: body.output,
		});
		return json({ id: repo.checkRuns.length, name: body.name, head_sha: body.head_sha }, 201);
	}
	const checkRun = tail.match(/^\/check-runs\/(\d+)$/);
	if (checkRun && method === "PATCH") {
		if (!writes("checks")) return forbidden();
		const run = repo.checkRuns?.[Number(checkRun[1]) - 1];
		if (!run) return notFound();
		if (!statuses.includes(body.status) || (body.status === "completed") !== !!body.conclusion)
			return json({ message: "Validation Failed" }, 422);
		Object.assign(run, {
			conclusion: body.conclusion,
			status: body.status === "completed" ? undefined : body.status,
			details_url: body.details_url ?? run.details_url,
			output: body.output,
		});
		return json({ id: Number(checkRun[1]), name: run.name, head_sha: run.head_sha });
	}
	if (tail === "/actions/runs" && method === "GET") {
		if (!scope.permissions.actions) return forbidden();
		const sha = url.searchParams.get("head_sha");
		const branch = url.searchParams.get("branch");
		const workflow_runs = (repo.actionRuns ?? [])
			.filter((run) => (!sha || run.head_sha === sha) && (!branch || run.head_branch === branch))
			.map(({ jobs: _, ...run }) => run);
		return json({ total_count: workflow_runs.length, workflow_runs });
	}
	const actionRun = tail.match(/^\/actions\/runs\/(\d+)\/(jobs|cancel)$/);
	if (actionRun) {
		const run = repo.actionRuns?.find((item) => item.id === Number(actionRun[1]));
		if (!run) return notFound();
		if (actionRun[2] === "jobs" && method === "GET")
			return scope.permissions.actions
				? json({ total_count: run.jobs.length, jobs: run.jobs.map(({ log: _, ...job }) => job) })
				: forbidden();
		if (actionRun[2] === "cancel" && method === "POST") {
			if (!writes("actions")) return forbidden();
			if (run.status === "completed") return json({ message: "Cannot cancel a workflow run that is completed." }, 409);
			run.status = "completed";
			run.conclusion = "cancelled";
			return json({}, 202);
		}
	}
	const jobLog = tail.match(/^\/actions\/jobs\/(\d+)\/logs$/);
	if (jobLog && method === "GET") {
		if (!scope.permissions.actions) return forbidden();
		const job = (repo.actionRuns ?? []).flatMap((run) => run.jobs).find((item) => item.id === Number(jobLog[1]));
		return job?.log === undefined ? notFound() : new Response(job.log);
	}
	const runs = tail.match(/^\/commits\/([0-9a-f]{40})\/check-runs$/);
	if (runs && method === "GET") {
		if (!scope.permissions.checks) return forbidden();
		const name = url.searchParams.get("check_name");
		const app = url.searchParams.get("app_id");
		const toRest = (run: NonNullable<Pull["runs"]>[number]) => ({
			name: run.name,
			head_sha: runs[1],
			status: run.conclusion === "PENDING" ? "in_progress" : "completed",
			conclusion: run.conclusion === "PENDING" ? null : run.conclusion.toLowerCase(),
			details_url: run.url,
			app: { id: run.app ?? ACTIONS_APP },
			check_suite: run.suite !== undefined ? { id: run.suite } : null,
		});
		const commitFound = (repo.commitRuns?.[runs[1]] ?? []).filter((run) => !run.context).map(toRest);
		const found = repo.pulls.flatMap((pull) =>
			(pull.runs ?? []).filter((run) => !run.context && (run.commit ?? headOf(repo, pull)) === runs[1]).map(toRest),
		);
		// The App's own runs, newest first as `filter=latest` keeps one per name.
		const written = (repo.checkRuns ?? [])
			.filter((run) => run.head_sha === runs[1])
			.reverse()
			.filter((run, i, all) => all.findIndex((other) => other.name === run.name) === i)
			.map((run) => ({
				...run,
				status: run.status ?? "completed",
				app: { id: run.app },
			}));
		const check_runs = [...written, ...commitFound, ...found]
			.map((run, index) => ({ ...run, id: index + 1 }))
			.filter((run) => (!name || run.name === name) && (!app || String(run.app.id) === app));
		return conditionalJson(request, { total_count: check_runs.length, check_runs });
	}
	const commitStatus = tail.match(/^\/commits\/([0-9a-f]{40})\/status$/);
	if (commitStatus && method === "GET") {
		if (!scope.permissions.statuses) return forbidden();
		const all = [
			...(repo.commitRuns?.[commitStatus[1]] ?? []),
			...repo.pulls.flatMap((pull) =>
				(pull.runs ?? []).filter((run) => (run.commit ?? headOf(repo, pull)) === commitStatus[1]),
			),
		]
			.filter((run) => run.context)
			.map((run) => ({
				context: run.name,
				state: run.conclusion.toLowerCase(),
				target_url: run.url,
				created_at: updatedAt,
			}));
		const state = all.some((item) => item.state === "failure" || item.state === "error")
			? "failure"
			: all.length === 0 || all.some((item) => item.state === "pending")
				? "pending"
				: "success";
		return conditionalJson(request, { state, statuses: all });
	}
	return null;
}

/** Checks by commit. */
export function checkQueries(repo: Repo, { world, query, variables }: Query): Response | null {
	if (query.includes("query QueueChecks(")) {
		const contexts = page(
			(repo.checkRuns ?? [])
				.filter((run) => run.head_sha === variables.oid && run.app === world.app.id)
				.map((run) => ({ name: run.name, checkSuite: { app: { slug: world.app.slug } } })),
		);
		return json({ data: { repository: { object: { statusCheckRollup: { contexts } } } } });
	}
	if (query.includes("query RequiredPostersBatch(")) {
		const entries: Record<string, unknown> = {};
		for (const match of query.matchAll(/\b(c\d+): object\(oid: \$o(\d+)\)/g)) {
			const alias = match[1]!;
			const index = match[2]!;
			const oid = variables[`o${index}`] as string;
			const runs = repo.commitRuns?.[oid];
			if (runs) {
				entries[alias] = { statusCheckRollup: { contexts: contextPage(repo, { runs }, null) } };
				continue;
			}
			const pull = repo.pulls.find(
				(p) => headOf(repo, p) === oid || p.autoMerge?.commitBody === `Quest-Land-Head: ${oid}`,
			);
			entries[alias] = pull ? { statusCheckRollup: pull.checks && { contexts: contextPage(repo, pull, null) } } : null;
		}
		return json({ data: { repository: entries } });
	}
	if (query.includes("object(oid: $oid)")) {
		const runs = repo.commitRuns?.[variables.oid as string];
		if (runs)
			return json({
				data: {
					repository: {
						object: { statusCheckRollup: { contexts: contextPage(repo, { runs }, variables.after) } },
					},
				},
			});
		const pull = repo.pulls.find(
			(p) => headOf(repo, p) === variables.oid || p.autoMerge?.commitBody === `Quest-Land-Head: ${variables.oid}`,
		);
		return json({
			data: {
				repository: {
					object: pull
						? { statusCheckRollup: pull.checks && { contexts: contextPage(repo, pull, variables.after) } }
						: null,
				},
			},
		});
	}
	return null;
}
