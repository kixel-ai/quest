import {
	has,
	holds,
	isQuest,
	merge,
	parse,
	permanent,
	ROOT,
	remove,
	resolveConflicts,
} from "@kixel-ai/quest-core/core";
import { fromBase64 } from "./crypto";
import type { Api } from "./github";

/**
 * GitHub's compare lists at most this many files, silently dropping the rest, so a list this long may be missing the
 * quests the base finished.
 */
export const COMPARE_FILES = 300;

/** A file in a tree, as the trees API lists it. */
interface File {
	path: string;
	mode: string;
	type: string;
	sha: string;
}

/** How a pick's head relates to the candidate it joins. */
export interface Comparison {
	/** The commit both branched from. */
	base: string;
	/** The quests the candidate deleted since then, or null when GitHub's list of its changes may be cut short. */
	finished: Set<string> | null;
}

/** Two commits whose merge resolves a pick's quest list conflicts, and the documents they resolve. */
export interface Resolution {
	/** The candidate with the resolved documents. */
	ours: string;
	/** The pick's head with the same documents. */
	theirs: string;
	paths: string[];
}

/**
 * What a merge queue does to quest documents that GitHub's merges API, which runs no merge driver, cannot: merge the
 * link lists both sides changed, as Quest's merge driver does, and drop links to quests the base finished, as
 * `quest land` does. Reads are cached for one pass.
 */
export class Lists {
	#trees = new Map<string, Map<string, File>>();
	#commits = new Map<string, string>();
	#blobs = new Map<string, string | null>();

	constructor(
		readonly client: Api,
		readonly path: string,
	) {}

	/** Where `head` branched from `tip`, and what `tip` finished since. */
	async compare(head: string, tip: string): Promise<Comparison> {
		const { base, finished } = await this.#removals(head, tip);
		return { base, finished };
	}

	/**
	 * The merge base of `from` and `to`, and the quests `to` deleted since it, or null when GitHub's list of its changes
	 * may be cut short.
	 */
	async #removals(from: string, to: string): Promise<Comparison> {
		// A page of one commit still carries the whole comparison's file list, without up to 250 commits.
		const compare = await this.client.get<{
			merge_base_commit: { sha: string; commit: { tree: { sha: string } } };
			files?: { filename: string; status: string }[];
		}>(`${this.path}/compare/${from}...${to}?per_page=1`);
		const base = compare.merge_base_commit;
		this.#commits.set(base.sha, base.commit.tree.sha);
		// GitHub detects renames as git does, so a moved quest is `renamed`, not `removed`.
		const files = compare.files;
		const finished =
			files === undefined || files.length >= COMPARE_FILES
				? null
				: new Set(
						files
							.filter((f) => f.status === "removed" && f.filename.startsWith("quest/") && isQuest(f.filename))
							.map((f) => f.filename),
					);
		return { base: base.sha, finished };
	}

	/**
	 * Resolves the quest documents both `tip` and `head` changed, each merged by lines with only link list conflicts,
	 * which Quest's merge driver resolves. Returns commits on each side that carry the resolved documents, so GitHub
	 * merges them, and the files both changed outside them, cleanly unless something else conflicts; null when no
	 * quest document needs resolving or one cannot be.
	 */
	async resolve(comparison: Comparison, tip: string, head: string): Promise<Resolution | null> {
		const [base, ours, theirs] = await Promise.all(
			[comparison.base, tip, head].map(async (commit) => this.#quest(await this.#tree(commit))),
		);
		const same = (a: File | undefined, b: File | undefined) => a?.sha === b?.sha && a?.mode === b?.mode;
		const both = [...new Set([...ours.keys(), ...theirs.keys()])].filter((path) => {
			const [b, o, t] = [base.get(path), ours.get(path), theirs.get(path)];
			return !same(o, b) && !same(t, b) && !same(o, t);
		});
		const resolved: File[] = [];
		const texts = new Map<string, string>();
		for (const path of both) {
			// Any other file is GitHub's to merge, which drops the pick only if it truly conflicts.
			if (!isQuest(path)) continue;
			const files = [ours.get(path), base.get(path), theirs.get(path)];
			const [o] = files;
			if (files.some((f) => f === undefined || f.type !== "blob" || f.mode !== o?.mode)) return null;
			const [mine, common, other] = await Promise.all(files.map((f) => this.#blob((f as File).sha)));
			if (mine === null || common === null || other === null) return null;
			const chunks = resolveConflicts(path, merge(mine, common, other));
			if (chunks.some((chunk) => !Array.isArray(chunk))) return null;
			texts.set(path, (chunks as string[][]).flat().join("\n"));
			resolved.push(o as File);
		}
		// A conflict with no quest document in it is not this merge's to resolve.
		if (resolved.length === 0) return null;

		const entries = resolved.map((f) => ({ path: f.path, mode: f.mode, type: "blob", content: texts.get(f.path) }));
		const commit = async (parent: string) => {
			const tree = await this.client.post<{ sha: string }>(`${this.path}/git/trees`, {
				base_tree: await this.#tree(parent),
				tree: entries,
			});
			const made = await this.client.post<{ sha: string }>(`${this.path}/git/commits`, {
				message: "Kixel Quest: merge quest link lists",
				tree: tree.sha,
				parents: [parent],
			});
			return made.sha;
		};
		return { ours: await commit(tip), theirs: await commit(head), paths: resolved.map((f) => f.path) };
	}

	/**
	 * `tree`, the merge of `head` onto the candidate, without the list entries that link to quests either side finished
	 * since `head` branched, as `quest check --fix` drops them: each was written while its quest was open, and
	 * `quest check` would reject it now. A moved quest is not finished, and its links stay for `quest check`. Like
	 * `quest land`, it runs core's `remove`, which also drops `Required` links to milestones it leaves finished. A
	 * document neither side changed since the branch point lost its links to a quest when that quest's own PR deleted
	 * it, and a document only the candidate changed passed the candidate's check, so it can only hold a link to a quest
	 * `head` finished or to a milestone finished in the result but not on the candidate. So `remove` first runs on the
	 * documents the merge changed from the candidate, wherever a rename put the edit, those the candidate changed when `head` deleted a quest, and the milestone READMEs,
	 * whose text decides whether a milestone is finished, the rest counting by path alone, and again on every document
	 * only when its result finishes such a milestone. Even with no quest finished, the merge can finish a milestone when `head` changed the quest tree.
	 * Returns the new tree and the documents it changed, or null when none changed. Pruning is skipped, leaving any
	 * stale link for the repository's `quest check`, when GitHub's comparison may be cut short or a document it reads
	 * is binary or not UTF-8.
	 */
	async prune(
		comparison: Comparison,
		tip: string,
		head: string,
		tree: string,
	): Promise<{ tree: string; paths: string[] } | null> {
		try {
			return await this.#prune(comparison, tip, head, tree);
		} catch (error) {
			if (error instanceof Unreadable) return null;
			throw error;
		}
	}

	async #prune(
		comparison: Comparison,
		tip: string,
		head: string,
		tree: string,
	): Promise<{ tree: string; paths: string[] } | null> {
		if (comparison.finished === null) return null;
		const finished = new Set(comparison.finished);
		const [base, theirs] = await Promise.all([
			this.#tree(comparison.base).then((t) => this.#quest(t)),
			this.#tree(head).then((t) => this.#quest(t)),
		]);
		const changed = (path: string) => {
			const t = theirs.get(path);
			return t !== undefined && t.sha !== base.get(path)?.sha;
		};
		// The pick may finish a quest that an earlier pick on the candidate links, which `quest check --fix` drops too.
		const dropped = [...base.keys()].some((path) => isQuest(path) && !theirs.has(path));
		if (dropped) {
			const theirsFinished = (await this.#removals(tip, head)).finished;
			if (theirsFinished === null) return null;
			for (const path of theirsFinished) finished.add(path);
		}
		const touched = [...base.keys()].some((path) => !theirs.has(path)) || [...theirs.keys()].some(changed);
		if (finished.size === 0 && !touched) return null;
		const [ours, merged] = await Promise.all([this.#tree(tip).then((t) => this.#quest(t)), this.#quest(tree)]);
		// Only the candidate's own changes since the branch point can link a quest the pick finished.
		const candidate = (path: string) => {
			const o = ours.get(path);
			return dropped && o !== undefined && o.sha !== base.get(path)?.sha;
		};
		const docs = [...merged.values()].filter((f) => f.type === "blob" && isQuest(f.path));
		const deleted = (path: string) => finished.has(path) && !merged.has(path);
		const prune = async (all: boolean) => {
			const sources = await Promise.all(
				docs.map(async (f) => {
					const read = all || f.sha !== ours.get(f.path)?.sha || candidate(f.path) || permanent(f.path);
					const text = read ? await this.#text(f) : "";
					return { path: f.path, text };
				}),
			);
			return remove(sources, deleted);
		};

		let texts = await prune(false);
		const before = await this.#finishedMilestones(ours, new Map());
		const after = await this.#finishedMilestones(merged, texts);
		if ([...after].some((path) => !before.has(path))) texts = await prune(true);
		if (texts.size === 0) return null;
		const made = await this.client.post<{ sha: string }>(`${this.path}/git/trees`, {
			base_tree: tree,
			tree: [...texts].map(([path, content]) => ({ path, mode: merged.get(path)?.mode, type: "blob", content })),
		});
		return { tree: made.sha, paths: [...texts.keys()] };
	}

	/**
	 * The milestone READMEs in `files`, with `edits` applied, that a `Required` link no longer waits on, by core's rule:
	 * no `Required` of its own, and no quest left under it.
	 */
	async #finishedMilestones(files: Map<string, File>, edits: Map<string, string>): Promise<Set<string>> {
		const docs = [...files.values()].filter((f) => f.type === "blob" && isQuest(f.path));
		const out = new Set<string>();
		for (const f of docs) {
			if (f.path === ROOT || !permanent(f.path)) continue;
			const text = edits.get(f.path) ?? (await this.#text(f));
			if (!has(parse(f.path, text), "Required") && !docs.some((d) => holds(f.path, d.path))) out.add(f.path);
		}
		return out;
	}

	/** A quest document's text; `Unreadable` when it is binary or not UTF-8. */
	async #text(f: File): Promise<string> {
		const text = await this.#blob(f.sha);
		if (text === null) throw new Unreadable(f.path);
		return text;
	}

	/** A commit's tree. */
	async #tree(commit: string): Promise<string> {
		let tree = this.#commits.get(commit);
		if (tree === undefined) {
			tree = (await this.client.get<{ tree: { sha: string } }>(`${this.path}/git/commits/${commit}`)).tree.sha;
			this.#commits.set(commit, tree);
		}
		return tree;
	}

	/** Every file under `quest/` in a tree, by its path from the root. */
	async #quest(tree: string): Promise<Map<string, File>> {
		let files = this.#trees.get(tree);
		if (files === undefined) {
			files = new Map();
			const root = await this.client.get<{ tree: File[] }>(`${this.path}/git/trees/${tree}`);
			const dir = root.tree.find((entry) => entry.path === "quest" && entry.type === "tree");
			if (dir) {
				const quest = await this.client.get<{ tree: File[]; truncated: boolean }>(
					`${this.path}/git/trees/${dir.sha}?recursive=1`,
				);
				if (quest.truncated) throw new Error("the quest tree is too large to list");
				for (const entry of quest.tree) {
					if (entry.type === "tree") continue;
					const path = `quest/${entry.path}`;
					files.set(path, { ...entry, path });
				}
			}
			this.#trees.set(tree, files);
		}
		return files;
	}

	/** A blob's text, or null when it is binary or not UTF-8, which Quest's merge driver leaves to git too. */
	async #blob(sha: string): Promise<string | null> {
		if (!this.#blobs.has(sha)) {
			const blob = await this.client.get<{ content: string; encoding: string }>(`${this.path}/git/blobs/${sha}`);
			if (blob.encoding !== "base64") throw new Error(`blob ${sha}: unexpected encoding ${blob.encoding}`);
			const bytes = fromBase64(blob.content);
			let text: string | null = null;
			// Git's own test for a binary file: a NUL in its first 8000 bytes.
			if (!bytes.subarray(0, 8000).includes(0)) {
				try {
					text = UTF8.decode(bytes);
				} catch {}
			}
			this.#blobs.set(sha, text);
		}
		return this.#blobs.get(sha) ?? null;
	}
}

/** A quest document pruning would read is binary or not UTF-8, as no merge driver would merge either. */
class Unreadable extends Error {
	constructor(path: string) {
		super(`${path}: binary or not UTF-8`);
	}
}

/** Strict, and keeping a byte order mark, so the text written back is the bytes read. */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
