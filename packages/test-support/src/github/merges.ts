// Branch rules, merging, auto-merge, and the merge queue.

import { autoMergeRequest, mergeState } from "./pulls";
import { forbidden, json, notFound, type Query, type Route, trunkOf } from "./route";
import { commitOf, defaultOf, headOf, methodsOf, nodeId } from "./world";

/** What a base requires, and merging into it. */
export function mergeRoutes({ repo, tail, method, body, scope, writes }: Route): Response | null {
	const trunk = trunkOf(repo);
	// Read access sees whether classic protection is on and its required checks; the rest needs administration.
	if (tail === `/branches${trunk}` && method === "GET") {
		const checks = repo.protection?.required_status_checks;
		return json({
			name: defaultOf(repo),
			protection: repo.protection
				? {
						enabled: true,
						required_status_checks: {
							enforcement_level: checks ? "non_admins" : "off",
							contexts: checks?.contexts ?? [],
							checks: checks?.checks ?? [],
						},
					}
				: { enabled: false },
		});
	}
	// Any other branch has no classic protection.
	const other = /^\/branches\/([^/]+)$/.exec(tail);
	if (other && method === "GET") {
		const name = decodeURIComponent(other[1]!);
		return json({ name, protected: (repo.branchRules?.[name] ?? []).length > 0, protection: {} });
	}
	if (tail === `/branches${trunk}/protection` && method === "GET") {
		if (!scope.permissions.administration) return forbidden();
		return repo.protection ? json(repo.protection) : json({ message: "Branch not protected" }, 404);
	}
	if (tail === `/rules/branches${trunk}` && method === "GET") {
		const contexts = (repo.required ?? []).map((context) => ({ context }));
		return json([
			...(contexts.length
				? [
						{
							type: "required_status_checks",
							ruleset_id: 1,
							parameters: { required_status_checks: contexts },
						},
					]
				: []),
			...(repo.rules ?? []),
		]);
	}
	const otherRules = /^\/rules\/branches\/([^/]+)$/.exec(tail);
	if (otherRules && method === "GET") return json(repo.branchRules?.[decodeURIComponent(otherRules[1]!)] ?? []);
	const ruleset = /^\/rulesets\/(\d+)$/.exec(tail);
	if (ruleset && method === "GET") {
		const id = Number(ruleset[1]);
		return json({
			id,
			...(repo.rulesets?.[id] ?? { name: `ruleset ${id}`, current_user_can_bypass: "always" }),
		});
	}
	const merge = tail.match(/^\/pulls\/(\d+)\/merge$/);
	if (merge && method === "PUT") {
		if (!writes("contents")) return forbidden();
		const pull = repo.pulls.find((p) => String(p.number) === merge[1]);
		if (!pull) return notFound();
		if (pull.closed) return json({ message: "Pull Request is not open" }, 405);
		const refused = pull.mergeRefusals?.shift();
		if (refused) return json({ message: refused.message }, refused.status);
		if (body.sha !== headOf(repo, pull)) return json({ message: "Head branch was modified" }, 409);
		const methods = { merge: "Merge commits", squash: "Squash merges", rebase: "Rebase merges" } as const;
		const merging = (body.merge_method ?? "merge") as keyof typeof methods;
		if (!methodsOf(repo).includes(merging))
			return json({ message: `${methods[merging]} are not allowed on this repository.` }, 405);
		if (pull.merge !== "CLEAN") return json({ message: "Pull Request is not mergeable" }, 405);
		pull.closed = true;
		pull.merged = true;
		pull.landing = pull.queued = false;
		pull.autoMerge = undefined;
		if (pull.squash) repo.branches[pull.base ?? defaultOf(repo)] = pull.squash;
		pull.mergeCommit = pull.squash ?? commitOf(repo);
		return json({
			sha: pull.mergeCommit,
			merged: true,
			message: "Pull Request successfully merged",
		});
	}
	return null;
}

/** Merging, enqueueing, and turning auto-merge on or off. */
export function mergeMutations({ world, scope, writes, nextEvent, query, variables }: Query): Response | null {
	// Turning a pull request's auto-merge off.
	if (query.includes("disablePullRequestAutoMerge(")) {
		for (const repo of world.repos)
			for (const pull of repo.pulls)
				if (nodeId(repo, pull) === variables.id) {
					if (!scope.repositories.has(`${repo.owner}/${repo.name}`)) return json({ errors: [{ type: "NOT_FOUND" }] });
					if (!writes("pull_requests")) return json({ errors: [{ type: "FORBIDDEN" }] });
					// GitHub refuses a merged or closed PR's, though it still reports its auto-merge request.
					if (pull.merged || pull.closed)
						return json({
							errors: [{ message: "Can't disable auto-merge for this pull request." }],
						});
					if (!pull.landing)
						return json({
							errors: [{ message: "Auto-merge is not enabled for this pull request" }],
						});
					pull.landing = false;
					delete pull.autoMerge;
					return json({ data: { disablePullRequestAutoMerge: { clientMutationId: null } } });
				}
		return json({ errors: [{ type: "NOT_FOUND" }] });
	}
	const landing = query.match(/\b(enablePullRequestAutoMerge|mergePullRequest|enqueuePullRequest)\(/)?.[1];
	if (landing) {
		for (const repo of world.repos)
			for (const pull of repo.pulls)
				if (nodeId(repo, pull) === variables.id) {
					if (!scope.repositories.has(`${repo.owner}/${repo.name}`) || !writes("contents") || !writes("pull_requests"))
						return json({ errors: [{ type: "FORBIDDEN" }] });
					if (pull.closed) return json({ errors: [{ message: "Pull request is closed" }] });
					const headRefOid = headOf(repo, pull);
					if (variables.sha !== headRefOid)
						return json({ errors: [{ message: "Head sha didn't match expected head" }] });
					const ready = ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(mergeState(pull));
					if (landing === "enqueuePullRequest") {
						if (!repo.queue)
							return json({
								errors: [{ message: "Merge queue is not enabled for this branch" }],
							});
						if (pull.queued)
							return json({
								errors: [{ message: "Pull request is already in the merge queue" }],
							});
						if (!ready) return json({ errors: [{ message: "Pull request is not mergeable" }] });
						pull.queued = true;
					} else if (landing === "mergePullRequest") {
						if (!ready) return json({ errors: [{ message: "Pull Request is not mergeable" }] });
						pull.closed = pull.merged = true;
					} else {
						// A merge queue takes a ready pull request only through enqueueing it.
						if (repo.queue && ready) return json({ errors: [{ message: "Pull request is in clean status" }] });
						pull.landing = true;
						pull.autoMerge = {
							enabledBy: { login: world.app.slug, __typename: "Bot" },
							enabledAt: new Date().toISOString(),
							commitBody: typeof variables.body === "string" ? variables.body : "",
						};
						pull.timeline = [...(pull.timeline ?? []), { id: `AME_${nextEvent()}`, label: null }];
					}
					const mergeQueueEntry = pull.queued ? { pullRequest: { headRefOid } } : null;
					const pullRequest = {
						headRefOid,
						merged: !!pull.merged,
						mergeQueueEntry,
						autoMergeRequest: autoMergeRequest(pull),
					};
					return json({
						data: { [landing]: { clientMutationId: null, mergeQueueEntry, pullRequest } },
					});
				}
		return json({ errors: [{ type: "NOT_FOUND" }] });
	}
	return null;
}
