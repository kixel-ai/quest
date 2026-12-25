// Git data and file contents.

import { json, notFound, type Query, type Route, trunkOf } from "./route";
import { actor, blob, defaultOf, type Repo, sha1, tipOf, treeOf, upstream } from "./world";

function tree(repo: Repo) {
	const dirs = new Set<string>();
	for (const file of repo.files) {
		const parts = file.path.split("/");
		for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
	}
	return {
		sha: treeOf(repo),
		truncated: false,
		tree: [
			...[...dirs].map((path) => ({ path, type: "tree", mode: "040000", sha: sha1(`dir ${path}`) })),
			...repo.files.map((file) => ({ path: file.path, type: "blob", mode: "100644", sha: blob(file.content) })),
		],
	};
}

/** The merge base of `tip` and `head` in the world's commits, as GitHub's compare names it. */
export function mergeBaseOf(repo: Repo, tip: string, head: string): string | undefined {
	const ancestors = (from: string, seen = new Set<string>()): Set<string> => {
		if (seen.has(from)) return seen;
		seen.add(from);
		for (const parent of repo.commits[from]?.parents ?? []) ancestors(parent, seen);
		return seen;
	};
	const common = [...ancestors(head)].filter((sha) => ancestors(tip).has(sha));
	return common.find((sha) => !common.some((other) => other !== sha && ancestors(other).has(sha)));
}

/** A tree's files and their blob IDs: `files` for the first commit's, none for any other. */
export function filesOf(repo: Repo, sha: string): Record<string, string> {
	return sha === treeOf(repo) ? Object.fromEntries(repo.files.map((f) => [f.path, blob(f.content)])) : {};
}

/** Commits, trees, refs, comparisons, and files. */
export function contentRoutes(route: Route): Response | null {
	const { repo, tail, method, url } = route;
	const listed = tail.match(/^\/commits\/([0-9a-f]{40})$/)?.[1];
	if (listed && method === "GET") {
		const found = repo.commits[listed];
		if (!found) return notFound();
		return json({
			sha: listed,
			committer: found.committer ? { login: found.committer, type: actor(found.committer).__typename } : null,
		});
	}
	const trunk = trunkOf(repo);
	if (tail === `/commits${trunk}`)
		return json({ sha: tipOf(repo), commit: { tree: { sha: repo.commits[tipOf(repo)]!.tree } } });
	if (tail.startsWith(`/git/trees/${treeOf(repo)}`) && method === "GET") return json(tree(repo));
	const git = gitData(route);
	if (git) return git;
	// A head's diff from its merge base with a base branch, as the landing review check reads it.
	const branchCompare = tail.match(/^\/compare\/([^./][^/]*?)\.\.\.([0-9a-f]{40})$/);
	if (branchCompare && !/^[0-9a-f]{40}$/.test(branchCompare[1]!) && method === "GET") {
		const tip = repo.branches[decodeURIComponent(branchCompare[1]!)];
		const head = branchCompare[2]!;
		if (!tip || !repo.commits[head]) return notFound();
		const base = mergeBaseOf(repo, tip, head);
		const tree = (sha: string | undefined) => (sha ? filesOf(repo, repo.commits[sha]?.tree ?? "") : {});
		const [before, after] = [tree(base), tree(head)];
		const files = [...new Set([...Object.keys(before), ...Object.keys(after)])]
			.filter((path) => before[path] !== after[path])
			.sort()
			.map((filename) => ({ filename }));
		return json({ merge_base_commit: base ? { sha: base } : null, files });
	}
	const compare = tail.match(/^\/compare\/([0-9a-f]{40})\.\.\.([^/]+)$/);
	if (compare && method === "GET") {
		const from = compare[1]!;
		const base = compare[2] === encodeURIComponent(defaultOf(repo)) ? tipOf(repo) : compare[2]!;
		if (!repo.commits[from] || !repo.commits[base]) return notFound();
		const ancestors = (tip: string, seen = new Set<string>()): Set<string> => {
			if (seen.has(tip)) return seen;
			seen.add(tip);
			for (const parent of repo.commits[tip]?.parents ?? []) ancestors(parent, seen);
			return seen;
		};
		const reaches = (sha: string, target: string) => ancestors(sha).has(target);
		const status =
			from === base ? "identical" : reaches(base, from) ? "ahead" : reaches(from, base) ? "behind" : "diverged";
		// The nearest common ancestor: one no other common ancestor descends from.
		const common = [...ancestors(from)].filter((sha) => ancestors(base).has(sha));
		const nearest = common.find((sha) => !common.some((other) => other !== sha && reaches(other, sha)));
		return json({ status, merge_base_commit: nearest ? { sha: nearest } : null });
	}
	// A file at a commit or branch, the default branch's by default.
	if (tail.startsWith("/contents/")) {
		const path = decodeURIComponent(tail.slice("/contents/".length));
		const ref = url.searchParams.get("ref") ?? defaultOf(repo);
		const tree = repo.commits[repo.commits[ref] ? ref : (upstream(repo, ref) ?? "")]?.tree;
		if (!tree) return json({ message: `No commit found for the ref ${ref}` }, 404);
		return path in filesOf(repo, tree) ? json({ type: "file", path }) : notFound();
	}
	return null;
}

/** Git's database API reads on one repository's `branches` and object store; null when `tail` is not one. */
function gitData({ repo, tail, method }: Route) {
	if (!tail.startsWith("/git/") || method !== "GET") return null;
	const ref = tail.match(/^\/git\/refs?\/heads\/(.+)$/)?.[1];
	if (ref) {
		const branch = decodeURIComponent(ref);
		const sha = upstream(repo, branch);
		return sha ? json({ ref: `refs/heads/${branch}`, object: { type: "commit", sha } }) : notFound();
	}
	const commit = tail.match(/^\/git\/commits\/([0-9a-f]{40})$/)?.[1];
	if (commit) {
		const found = repo.commits[commit];
		if (!found) return notFound();
		return json({
			sha: commit,
			message: found.message,
			tree: { sha: found.tree },
			parents: found.parents.map((sha) => ({ sha })),
		});
	}
	// Every tree but the default branch's first one, which the caller answers, is empty.
	const treeId = tail.match(/^\/git\/trees\/([0-9a-f]{40})$/)?.[1];
	if (treeId && Object.values(repo.commits).some((c) => c.tree === treeId))
		return json({ sha: treeId, truncated: false, tree: [] });
	return null;
}

/** A base branch's comparison with a landed commit. */
export function contentQueries(repo: Repo, { query, variables }: Query): Response | null {
	if (query.includes("query LandingBase(")) {
		const tip = repo.branches[variables.base.slice("refs/heads/".length)];
		const oid = variables.commit;
		const status = tip === oid ? "IDENTICAL" : mergeBaseOf(repo, tip, oid) === oid ? "BEHIND" : "DIVERGED";
		return json({ data: { repository: { ref: { compare: { status, headTarget: { oid } } } } } });
	}
	return null;
}
