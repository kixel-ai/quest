// A repository's commits and trees read from GitHub's REST API, for the files of a PR too large for its file lists.
import type { Repository } from "@kixel-ai/quest-core/forge";
import { array, type GitHubReader, object, repositoryPath, string } from "./client";

const SHA = /^[a-f0-9]{40}$/i;
/** A tree's entry, as git stores it. */
interface TreeEntry {
	type: "blob" | "tree" | "commit";
	/** Git's mode, such as `100644`, `100755`, `120000`, or `040000`. */
	mode: string;
	oid: string;
}

const TYPES = ["blob", "tree", "commit"];

function entries(oid: string, tree: Record<string, unknown>) {
	const rows = array(tree.tree);
	const result = new Map(
		rows.map((entry): [string, TreeEntry] => {
			const type = string(entry.type);
			if (!TYPES.includes(type)) throw new Error(`tree ${oid} holds an entry of type ${type}`);
			return [
				string(entry.path),
				{
					type: type as TreeEntry["type"],
					mode: string(entry.mode),
					oid: string(entry.sha),
				},
			];
		}),
	);
	if (result.size !== rows.length) throw new Error(`GitHub sent duplicate paths in tree ${oid}`);
	return result;
}

/** All descendants by relative path, or null when GitHub cut the recursive listing. */
export async function recursiveTree(github: GitHubReader, repository: Repository, oid: string) {
	const route = `${repositoryPath(repository)}/git/trees/${oid}?recursive=1`;
	const tree = object(await (await github.request(route, SHA.test(oid) ? { ttl: Infinity } : {})).json());
	if (tree.truncated === true) return null;
	if (tree.truncated !== false) throw new Error(`GitHub omitted completeness for tree ${oid}`);
	return entries(oid, tree);
}

/** Reads `repository`'s objects one request each. */
export function history(github: GitHubReader, repository: Repository) {
	const path = repositoryPath(repository);
	const get = async (route: string, immutable: boolean) =>
		object(await (await github.request(`${path}${route}`, immutable ? { ttl: Infinity } : {})).json());
	// `per_page=1` keeps the commits GitHub lists short; only the comparison's summary is read.
	const compare = (from: string, to: string) =>
		get(`/compare/${from}...${to}?per_page=1`, SHA.test(from) && SHA.test(to));
	return {
		/** A commit's root tree. */
		async root(sha: string) {
			const commit = await get(`/git/commits/${sha}`, SHA.test(sha));
			return string(object(commit.tree).sha);
		},
		/** A tree's entries by name. */
		async tree(oid: string) {
			const tree = await get(`/git/trees/${oid}`, SHA.test(oid));
			if (tree.truncated !== false) throw new Error(`GitHub lists only part of tree ${oid}`);
			return entries(oid, tree);
		},
		/** The merge base of two commits, or null when they have none, or several. */
		async mergeBase(a: string, b: string) {
			const compared = await compare(a, b);
			if (compared.merge_base_commit == null) return null;
			const base = string(object(compared.merge_base_commit).sha);
			if (base === a) return base;
			// GitHub names one merge base even where several exist. Its counts are git's (`git rev-list --count b..a`),
			// so it is the only one when `a` holds as many commits `b` lacks as commits it lacks: every commit both
			// reach is one it reaches.
			const lacks = (await compare(base, a)).ahead_by;
			if (typeof compared.behind_by !== "number" || typeof lacks !== "number")
				throw new Error(`GitHub sent no commit counts comparing ${a} with ${b}`);
			return lacks === compared.behind_by ? base : null;
		},
	};
}
