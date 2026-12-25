// Whether a review of one head still covers a later one that only merged the base. A merge of the base that is the
// clean merge of its parents adds nothing of the PR's own, though it changes `git diff <base>...<head>`'s text
// wherever the base touched a file the PR touches. So a review carries along the head's first-parent chain across
// such merges, each checked by redoing it in the local repository.
//
// A merge is clean when its tree is the one `git merge-tree` writes, with the conflicts `quest resolve` settles in
// files whose `merge` attribute is `quest` settled as it does, or, as on GitHub, which runs no driver, when git merges
// those files without conflict too. The attributes are the merged base commit's: the PR's own never choose a merge.
//
// Where the caller allows it, a merge may also regenerate files: its tree may differ from the clean one, and git's
// merge conflict, only at paths the merged base commit's `[land.generated]` covers.
import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { changesCodeowners, protectedReason } from "@kixel-ai/quest-core/paths";
import type { BaseMergeReaches, GitHubReadDependencies } from "@kixel-ai/quest-github/client";
import { gitAuthentication } from "@kixel-ai/quest-github/git-auth";
import { isGenerated, MANIFEST_FILE, parseQuestManifest } from "@kixel-ai/quest-manifest/manifest";
import { resolveFile } from "../quest/resolve";
import { discoveryEnv, GitInterrupted, git } from "../sys/git";

/** Git's defaults, which GitHub's merges keep, whatever the user or checkout configures. */
const PINNED = [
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
	readonly #env = {
		...discoveryEnv(),
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_GRAFT_FILE: devNull,
		GIT_TERMINAL_PROMPT: "0",
	};

	constructor(root: string) {
		this.#root = root;
	}

	/** Runs git, which must exit with one of `statuses`. */
	#run(args: string[], statuses = [0]): { status: number; stdout: Buffer } {
		const result = spawnSync("git", ["-C", this.#root, ...PINNED, ...args], {
			env: this.#env,
			maxBuffer: 1 << 30,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.error) throw result.error;
		if (result.signal) throw new GitInterrupted(args[0]!, result.signal);
		if (result.status === null || !statuses.includes(result.status))
			throw new Error(
				`git ${args.find((arg) => !arg.startsWith("-"))} failed in ${this.#root}: ${result.stderr.toString().trim()}`,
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

	/** Whether commit `sha` holds the clean merge of its parents, but for regenerated files when `allowGenerated`. */
	clean(sha: string, ours: string, theirs: string, allowGenerated: boolean): boolean {
		// Git merges several merge bases into one of its own making, through conflicts it does not report.
		const bases = this.#run(["merge-base", "--all", ours, theirs], [0, 1]).stdout.toString().trim();
		if (bases === "" || bases.includes("\n")) return false;
		const tree = this.read(["rev-parse", `${sha}^{tree}`]);
		const free = allowGenerated ? this.#regenerable(theirs) : () => false;
		const merged = this.#merge(theirs, ours, theirs, free);
		if (!merged.clean) return false;
		if (this.#settled(tree, merged, free)) return true;
		if (merged.conflicts.size === 0) return false;
		const plain = this.#merge(this.read(["hash-object", "-t", "tree", "--stdin"]), ours, theirs, free);
		return plain.clean && plain.conflicts.size === 0 && this.#settled(tree, plain, free);
	}

	/**
	 * Which paths a merge of the base commit `theirs` may regenerate: those its own `[land.generated]` covers, never the
	 * PR's, but for workflows, actions, and code owners. None when it declares none or its manifest is invalid.
	 */
	#regenerable(theirs: string): Free {
		const entry = this.read(["ls-tree", "--full-tree", theirs, "--", MANIFEST_FILE]);
		const oid = /^100\d+ blob (\w+)\t/.exec(entry)?.[1];
		const parsed = oid === undefined ? undefined : parseQuestManifest(this.read(["cat-file", "blob", oid]));
		const generated = parsed?.ok ? parsed.manifest.land.generated : null;
		return (path) =>
			generated !== null &&
			isGenerated(generated, path) &&
			protectedReason([path]) === null &&
			!changesCodeowners([path]);
	}

	/**
	 * Merges two commits with the attributes of the tree `attributes`. It is not `clean` when anything but the contents
	 * of a file with the quest driver or a `free` file conflicts, or a driver of the user's merged a file not `free`;
	 * `conflicts` holds the blobs of each conflicted file not `free`: base, ours, and theirs.
	 */
	#merge(attributes: string, ours: string, theirs: string, free: Free): Merged {
		const source = `--attr-source=${attributes}`;
		const { stdout } = this.#run([source, "merge-tree", "--write-tree", "--messages", "-z", ours, theirs], [0, 1]);
		// `<tree>`, each `<mode> <oid> <stage>\t<path>`, an empty field, and each message's path count, paths, type, and text.
		const fields = stdout.toString().split("\0");
		const tree = fields[0]!;
		const conflicts: Merged["conflicts"] = new Map();
		let at = 1;
		for (; fields[at]; at++) {
			const [, mode, oid, stage, path] = /^(\d+) (\w+) ([123])\t(.*)$/s.exec(fields[at]!)!;
			if (free(path!)) {
				if (mode === SUBMODULE) return { tree, conflicts, clean: false };
				continue;
			}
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
				if (!FREE_CONFLICTS.includes(type) || !paths.every(free)) return { tree, conflicts, clean: false };
			}
			at += 3 + count;
		}
		if (merged.size === 0) return { tree, conflicts, clean: true };
		// `<path>`, `merge`, and its value, for each.
		const attributed = this.#run([source, "check-attr", "-z", "merge", "--", ...merged])
			.stdout.toString()
			.split("\0");
		const clean = [...merged].every((path, i) => {
			const driver = attributed[i * 3 + 2]!;
			if (!conflicts.has(path)) return ["unspecified", "set", "text", "quest"].includes(driver);
			const [base, ours, theirs] = conflicts.get(path)!;
			return driver === "quest" && base !== undefined && ours !== undefined && theirs !== undefined;
		});
		return { tree, conflicts, clean };
	}

	/** Whether `tree` is `merged` with each conflict settled as `quest resolve` does, and any `free` file changed. */
	#settled(tree: string, merged: Merged, free: Free): boolean {
		if (merged.conflicts.size === 0 && merged.tree === tree) return true;
		// `:<mode> <mode> <oid> <oid> <status>`, then the path.
		const changes = this.#run([
			"diff-tree",
			"-r",
			"-z",
			"--no-renames",
			// Whatever `.gitmodules` or the clone's settings hide.
			"--ignore-submodules=none",
			merged.tree,
			tree,
		])
			.stdout.toString()
			.split("\0");
		for (let i = 0; changes[i]; i += 2) {
			const [before, after] = changes[i]!.slice(1).split(" ");
			if (free(changes[i + 1]!)) {
				if (before === SUBMODULE || after === SUBMODULE) return false;
				continue;
			}
			if (before !== after || !merged.conflicts.has(changes[i + 1]!)) return false;
		}
		const blob = (name: string) => this.#run(["cat-file", "blob", name]).stdout;
		const files = [...merged.conflicts].map(([path, [base, ours, theirs]]) => ({
			written: blob(`${tree}:${path}`),
			base: blob(base!),
			ours: blob(ours!),
			theirs: blob(theirs!),
		}));
		// `quest land` merges the PR into the base, listing the base's links first, yet records the PR head as the first
		// parent. One direction must account for every file.
		return (
			files.every(({ written, base, ours, theirs }) => resolved(ours, base, theirs)?.equals(written)) ||
			files.every(({ written, base, ours, theirs }) => resolved(theirs, base, ours)?.equals(written))
		);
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
	conflicts: Map<string, (string | undefined)[]>;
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
