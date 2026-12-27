// Whether a review of one head still covers a later one that only merged the base. A merge of the base that is the
// clean merge of its parents adds nothing of the PR's own, though it changes `git diff <base>...<head>`'s text
// wherever the base touched a file the PR touches. So a review carries along the head's first-parent chain across
// such merges, each checked by redoing it in the local repository.
//
// A merge is clean when its tree is the one `git merge-tree` writes, with the conflicts `quest resolve` settles in
// files whose `merge` attribute is `quest` settled as it does, or, as on GitHub, which runs no driver, when git merges
// those files without conflict too. The attributes are the merged base commit's: the PR's own never choose a merge.
//
// A clean merge may also apply the queue's deterministic quest cleanup, replayed from the merged blobs alone.
// Where the caller allows it, a merge may also regenerate files: its tree may differ from the clean one, and git's
// merge conflict, only at paths the merged base commit's `[land.generated]` covers.
import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { isQuest } from "@kixel-ai/quest-core/doc";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { commitReader, isGenerated, loadQuestManifest } from "@kixel-ai/quest-core/manifest";
import { isLinkOnlyQuestEdit } from "@kixel-ai/quest-core/merge";
import { changesCodeowners, protectedReason } from "@kixel-ai/quest-core/paths";
import type { BaseMergeReaches, GitHubReadDependencies } from "@kixel-ai/quest-github/client";
import { gitAuthentication } from "@kixel-ai/quest-github/git-auth";
import { mergeChanges, pruneQuests, prunesEmptyEpics } from "../quest/prune";
import { resolveFile } from "../quest/resolve";
import { committedSources } from "../quest/tree";
import { discoveryEnv, GitError, GitInterrupted, git } from "../sys/git";
import { commandEnvironment } from "../sys/program";

/** Git's defaults, which GitHub's merges keep, whatever the user or checkout configures. */
const PINNED = [
	["advice.graftFileDeprecated", "false"],
	["core.hooksPath", "/dev/null"],
	["core.attributesFile", "/dev/null"],
	["diff.algorithm", "histogram"],
	["merge.conflictStyle", "merge"],
	["merge.default", "text"],
	["merge.directoryRenames", "conflict"],
	["merge.renames", "true"],
	["merge.renormalize", "false"],
	// Leaves every quest file both sides changed as a conflict, for `settled` to merge.
	["merge.quest.driver", "false"],
].flatMap(([name, value]) => ["-c", `${name}=${value}`]);

/** Brings the commits `shas` of `repository` into the local clone, without writing a ref. */
type Fetch = (repository: Repository, shas: string[]) => void | Promise<void>;

/** Paths still in conflict after the queue's deterministic repairs, or null if there is no common ancestor. */
export function mergeConflicts(root: string, head: string, base: string): string[] | null {
	const ancestor = new Clone(root, { ...discoveryEnv(), GIT_NO_LAZY_FETCH: "1" }).mergeBase(head, base);
	if (!ancestor) return null;
	if (ancestor === head || ancestor === base) return [];

	// merge-tree writes objects and can run configured drivers. Give it only the clone's objects and shallow
	// boundary, with a disposable object store and no local attributes, drivers or remotes.
	const common = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	const format = git(root, ["rev-parse", "--show-object-format"]);
	const dir = mkdtempSync(join(tmpdir(), "quest-review-merge-"));
	try {
		git(dir, ["init", "--bare", "--template=", `--object-format=${format}`], { trusted: true });
		const shallow = join(common, "shallow");
		if (existsSync(shallow)) copyFileSync(shallow, join(dir, "shallow"));
		const clone = new Clone(dir, {
			...commandEnvironment(),
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: devNull,
			GIT_ATTR_NOSYSTEM: "1",
			GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(common, "objects")),
		});
		return clone.conflicts(head, base);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * The {@link BaseMergeReaches} of the clone at `root`, which fetches the commits it lacks with `fetch`. It throws
 * where the clone cannot tell.
 */
export function baseMergeReaches(root: string, fetch: Fetch): BaseMergeReaches {
	/** Whether each merge commit is clean, which never changes, by commit and whether it may regenerate files. */
	const merges = new Map<string, boolean>();
	return async ({ repository, head, base, reviewed, allowGenerated = false }) => {
		const clone = new Clone(root);
		const ensure = async (sha: string) => {
			if (!clone.has(sha)) await fetch(repository, [sha]);
		};
		await ensure(head);
		// Most heads merge nothing, which their own commit says, even at a shallow clone's boundary.
		const [headers] = clone.read(["cat-file", "commit", head]).split("\n\n", 1);
		if (headers!.match(/^parent /gm)?.length !== 2) return false;
		// A shallow boundary can hide a common ancestor.
		if (clone.read(["rev-parse", "--is-shallow-repository"]) !== "false") throw new Error(`${root} is a shallow clone`);
		await ensure(base);
		const chain = clone
			.read(["rev-list", "--first-parent", "--parents", head, `^${base}`])
			.split("\n")
			.map((line) => line.split(" "));
		if (!chain.some(([, parent]) => parent === reviewed)) return false;
		for (const [sha, ours, theirs, ...more] of chain) {
			if (theirs === undefined || more.length > 0 || !clone.ancestor(theirs, base)) return false;
			const key = `${sha} ${allowGenerated}`;
			const clean = merges.get(key) ?? clone.clean(sha!, ours!, theirs, allowGenerated);
			merges.set(key, clean);
			if (!clean) return false;
			if (ours === reviewed) return true;
		}
		return false;
	};
}

/** Fetches from GitHub into the clone at `root` with the token that reads its API, whatever its remotes are. */
export function tokenFetch(root: string, token: GitHubReadDependencies["readToken"]): Fetch {
	return async ({ owner, repo }, shas) => {
		const env = gitAuthentication(typeof token === "string" ? token : await token());
		const remote = `https://github.com/${owner}/${repo}.git`;
		git(root, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, ...shas], { env });
	};
}

/** Git in one local repository, reading history as GitHub does: without replacement objects or grafts. */
class Clone {
	readonly #root: string;
	readonly #env: NodeJS.ProcessEnv;

	constructor(root: string, env = discoveryEnv()) {
		this.#root = root;
		this.#env = { ...env, GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: devNull, GIT_TERMINAL_PROMPT: "0" };
	}

	/** Runs git, which must exit with one of `statuses`. */
	#run(args: string[], statuses = [0], input?: string): { status: number; stdout: Buffer } {
		const result = spawnSync("git", ["-C", this.#root, ...PINNED, ...args], {
			env: this.#env,
			maxBuffer: 1 << 30,
			input,
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
		if (result.error) throw result.error;
		if (result.signal) throw new GitInterrupted(args[0]!, result.signal);
		if (result.status === null || !statuses.includes(result.status))
			throw new GitError(
				args.find((arg) => !arg.startsWith("-"))!,
				result.status,
				result.stdout.toString(),
				result.stderr.toString(),
			);
		return { status: result.status, stdout: result.stdout };
	}

	read(args: string[]): string {
		return this.#run(args).stdout.toString().trim();
	}

	has(sha: string): boolean {
		return this.#run(["cat-file", "-e", `${sha}^{commit}`], [0, 1, 128]).status === 0;
	}

	ancestor(sha: string, of: string): boolean {
		return this.#run(["merge-base", "--is-ancestor", sha, of], [0, 1]).status === 0;
	}

	mergeBase(ours: string, theirs: string): string {
		return this.#run(["merge-base", ours, theirs], [0, 1]).stdout.toString().trim();
	}

	conflicts(ours: string, theirs: string): string[] {
		const { conflicts, unresolved } = this.#merge(theirs, ours, theirs);
		for (const [path, [base, a, b]] of conflicts) {
			if (!unresolved.has(path) && resolved(this.#blob(a!), this.#blob(base!), this.#blob(b!)) === null)
				unresolved.add(path);
		}
		return [...unresolved].sort();
	}

	/** Whether commit `sha` holds the clean merge of its parents, but for regenerated files when `allowGenerated`. */
	clean(sha: string, ours: string, theirs: string, allowGenerated: boolean): boolean {
		// Git merges several merge bases into one of its own making, through conflicts it does not report.
		const bases = this.#run(["merge-base", "--all", ours, theirs], [0, 1]).stdout.toString().trim();
		if (bases === "" || bases.includes("\n")) return false;
		const tree = this.read(["rev-parse", `${sha}^{tree}`]);
		// The queue may regenerate a protected file, but a review must never carry over a change to one.
		const generated = allowGenerated ? this.#regenerable(theirs) : () => false;
		const free = (path: string) => generated(path) && protectedReason([path]) === null && !changesCodeowners([path]);
		const merged = this.#merge(theirs, ours, theirs, free);
		if (!merged.clean) return false;
		if (this.#settled(tree, merged, free, ours, theirs)) return true;
		if (merged.conflicts.size === 0) return false;
		const plain = this.#merge(this.read(["hash-object", "-t", "tree", "--stdin"]), ours, theirs, free);
		return plain.clean && plain.conflicts.size === 0 && this.#settled(tree, plain, free, ours, theirs);
	}

	/**
	 * Which paths a merge of the base commit `theirs` may regenerate: those its own `[land.generated]` covers, never the
	 * PR's. None when it declares none or its manifest is invalid.
	 */
	#regenerable(theirs: string): Free {
		const parsed = loadQuestManifest(commitReader((args) => this.read(args), theirs));
		const generated = parsed.ok ? parsed.manifest.land.generated : null;
		return (path) => generated !== null && isGenerated(generated, path);
	}

	/**
	 * Merges two commits with the attributes of the tree `attributes`. Without a carryover policy, check only
	 * conflicts the queue cannot repair. For carryover, the merge is not `clean` when anything but the contents
	 * of a file with the quest driver, a link-only edit against a deletion, or a `free` file conflicts, or a driver of
	 * the user's merged a file not `free`;
	 * `conflicts` holds the blobs of each conflicted file not `free`: base, ours, and theirs.
	 */
	#merge(attributes: string, ours: string, theirs: string, carry?: Free): Merged {
		const source = `--attr-source=${attributes}`;
		const { stdout, status } = this.#run(
			[source, "merge-tree", "--write-tree", "--messages", "-z", ours, theirs],
			[0, 1],
		);
		// `<tree>`, each `<mode> <oid> <stage>\t<path>`, an empty field, and each message's path count, paths, type, and text.
		const fields = stdout.toString().split("\0");
		const tree = fields[0]!;
		const conflicts: Merged["conflicts"] = new Map();
		const unresolved = new Set<string>();
		const deleted = new Set<string>();
		// A conflict-free preflight needs neither driver verification nor any manifest blobs from a partial clone.
		if (!carry && status === 0) return { tree, conflicts, deleted, unresolved, clean: true };
		const free = carry ?? this.#regenerable(theirs);
		const modes = new Map<string, string>();
		let at = 1;
		for (; fields[at]; at++) {
			const [, mode, oid, stage, path] = /^(\d+) (\w+) ([123])\t(.*)$/s.exec(fields[at]!)!;
			if (free(path!)) {
				if (mode === SUBMODULE) unresolved.add(path!);
				continue;
			}
			if (!mode!.startsWith("100")) {
				unresolved.add(path!);
				continue;
			}
			modes.set(path!, modes.has(path!) && modes.get(path!) !== mode ? "" : mode!);
			const blobs = conflicts.get(path!) ?? [];
			blobs[Number(stage) - 1] = oid;
			conflicts.set(path!, blobs);
		}
		// Git names each file whose contents it merged.
		const merged = new Set(conflicts.keys());
		for (at++; fields[at]; ) {
			const count = Number(fields[at]);
			const paths = fields.slice(at + 1, at + 1 + count);
			const type = fields[at + 1 + count]!;
			if (type === "Auto-merging" && !free(paths[0]!)) merged.add(paths[0]!);
			if (type.startsWith("CONFLICT") && type !== "CONFLICT (contents)") {
				if (type === "CONFLICT (modify/delete)" && paths.length === 1 && !free(paths[0]!)) {
					const path = paths[0]!;
					const [before, left, right] = conflicts.get(path) ?? [];
					const side = left ?? right;
					if (
						before &&
						side &&
						!(left && right) &&
						modes.get(path) &&
						path.startsWith("quest/") &&
						isQuest(path) &&
						isLinkOnlyQuestEdit(path, this.#blob(before).toString(), this.#blob(side).toString())
					) {
						deleted.add(path);
						conflicts.delete(path);
						merged.delete(path);
					} else unresolved.add(path);
				} else if (!FREE_CONFLICTS.includes(type) || !paths.every(free)) {
					for (const path of paths) unresolved.add(path);
				}
			}
			at += 3 + count;
		}
		let clean = unresolved.size === 0;
		if (merged.size === 0) return { tree, conflicts, deleted, unresolved, clean };
		// `<path>`, `merge`, and its value, for each.
		const attributed = this.#run([source, "check-attr", "-z", "--stdin", "merge"], [0], `${[...merged].join("\0")}\0`)
			.stdout.toString()
			.split("\0");
		for (const [i, path] of [...merged].entries()) {
			const driver = attributed[i * 3 + 2]!;
			const blobs = conflicts.get(path);
			if (!blobs) {
				// An unverified driver disqualifies carryover even if Git reported no conflict.
				if (!["unspecified", "set", "text", "quest"].includes(driver)) clean = false;
			} else if (driver !== "quest" || !blobs[0] || !blobs[1] || !blobs[2]) {
				unresolved.add(path);
				clean = false;
			}
		}
		return { tree, conflicts, deleted, unresolved, clean };
	}

	#blob(name: string): Buffer {
		return this.#run(["cat-file", "blob", name]).stdout;
	}

	/** Check every changed path and every expected edit, including conflicts whose written blob Git already had. */
	#settled(tree: string, merged: Merged, free: Free, ours: string, theirs: string): boolean {
		// Plain clean merges still carry. Only replay pruning when the merge actually differs.
		if (!merged.conflicts.size && !merged.deleted.size && merged.tree === tree) return true;
		const raw = this.#run([
			"diff-tree",
			"-r",
			"-z",
			"--no-renames",
			"--no-ext-diff",
			"--no-textconv",
			"--ignore-submodules=none",
			merged.tree,
			tree,
		]).stdout;
		if (!isUtf8(raw)) return false;
		const fields = raw.toString().split("\0");
		const actual = new Map<string, string | null>();
		for (let i = 0; fields[i]; i += 2) {
			const [before, after, , oid] = fields[i]!.slice(1).split(" ");
			const path = fields[i + 1]!;
			if (free(path)) {
				if (before === SUBMODULE || after === SUBMODULE) return false;
				continue;
			}
			if (!before!.startsWith("100") || (before !== after && after !== "000000")) return false;
			if (!merged.conflicts.has(path) && (!path.startsWith("quest/") || !isQuest(path))) return false;
			actual.set(path, after === "000000" ? null : oid!);
		}
		const matches = (expected: Map<string, Buffer | null>) => {
			for (const path of actual.keys()) if (!expected.has(path)) return false;
			for (const [path, bytes] of expected) {
				if (free(path)) continue;
				const oid = actual.get(path);
				if (bytes === null ? oid !== null : oid === null || !bytes.equals(this.#blob(oid ?? `${merged.tree}:${path}`)))
					return false;
			}
			return true;
		};
		const files = [...merged.conflicts].map(([path, [base, a, b]]) => ({
			path,
			base: this.#blob(base!),
			a: this.#blob(a!),
			b: this.#blob(b!),
		}));
		// The watcher and the author can list inserts in opposite orders. One order must explain all files.
		const check = (reverse: boolean) => {
			const edits = new Map<string, Buffer | null>();
			for (const path of merged.deleted) edits.set(path, null);
			for (const { path, base, a, b } of files) {
				const bytes = reverse ? resolved(b, base, a) : resolved(a, base, b);
				if (bytes === null) return false;
				edits.set(path, bytes);
			}
			if (matches(edits)) return true;
			const read = (args: string[]) => this.read(args);
			const changes = mergeChanges(read, ours, theirs);
			if (!changes) return false;
			let tree: ReturnType<typeof committedSources>;
			try {
				tree = committedSources(this.#root, merged.tree, null, "paths");
			} catch (error) {
				if (error instanceof GitInterrupted) throw error;
				return false;
			}
			const sources = tree.sources
				.filter(({ path }) => !merged.deleted.has(path))
				.map((source) => {
					const bytes = edits.get(source.path);
					return bytes ? { ...source, text: bytes.toString() } : source;
				});
			const exists = (path: string) => !merged.deleted.has(path) && tree.exists(path);
			const { texts, emptied } = pruneQuests(
				{ sources, exists },
				changes,
				merged.deleted,
				prunesEmptyEpics(read, theirs),
			);
			for (const [path, text] of texts) edits.set(path, Buffer.from(text));
			for (const path of emptied) edits.set(path, null);
			return matches(edits);
		};
		return check(false) || (files.length > 0 && check(true));
	}
}

/** The mode of a submodule's entry in a tree. */
const SUBMODULE = "160000";

/** The conflicts, besides one in a file's contents, that regenerating the one file each names settles. */
const FREE_CONFLICTS = ["CONFLICT (binary)", "CONFLICT (modify/delete)"];

/** Whether a merge may hold anything but a submodule at a path. */
type Free = (path: string) => boolean;

interface Merged {
	tree: string;
	clean: boolean;
	/** Paths that cannot be settled, even before trying the quest driver on the remaining conflicts. */
	unresolved: Set<string>;
	conflicts: Map<string, (string | undefined)[]>;
	deleted: Set<string>;
}

/** What `quest resolve` writes for a file, or null when it leaves a conflict or takes no such file, such as a binary. */
function resolved(ours: Buffer, base: Buffer, theirs: Buffer): Buffer | null {
	if ([ours, base, theirs].some((bytes) => bytes.includes(0) || !isUtf8(bytes))) return null;
	const dir = mkdtempSync(join(tmpdir(), "quest-base-merge-"));
	try {
		const [o, b, t] = [ours, base, theirs].map((bytes, i) => {
			const file = join(dir, String(i));
			writeFileSync(file, bytes);
			return file;
		});
		return resolveFile(o!, b!, t!) === 0 ? readFileSync(o!) : null;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
