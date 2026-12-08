// `quest init` and `quest uninstall`: install skill stubs and reverse it.
//
// Init applies the core's file plans (`planInit`, then `planAudits`) to the checkout, then
// registers the clone's merge driver. Uninstall never deletes the quest tree.

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	rmSync,
	rmdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
	ATTRIBUTES_LINE,
	LEGACY_ATTRIBUTES_LINE,
	type Checkout,
	type Kind,
	REFERENCE_MARKER,
	SKILL_DIRS,
	configDriftFindings,
	installedStubs,
	lines,
	newline,
	InitRefused,
	planAudits,
	planInit,
	planManagedConfigs,
} from "@kixel-ai/quest-core/core";
import { GitError, git } from "./git";
import { DRIVER, OLD_DRIVERS } from "./resolve";
import { SKILLS } from "./skills";

export { ATTRIBUTES_LINE, REFERENCE_LINE } from "@kixel-ai/quest-core/core";

/**
 * Install Quest stubs, markers, and (when opted in or already present) auto-detected managed configs under `root`.
 * Returns the paths it changed, relative to `root`.
 * A conflict throws before anything is written, so a refused init leaves the repository as it was.
 */
export function init(root: string, options: { configs?: boolean; force?: boolean } = {}): string[] {
	const repo = checkout(root);
	const base = [...planInit(repo, SKILLS), ...planAudits(repo)];
	const staged = new Map(base.map((change) => [change.path, change.content]));
	const overlay: Checkout = {
		lstat: (path) => (staged.has(path) ? (staged.get(path) === null ? null : "file") : repo.lstat(path)),
		stat: (path) => (staged.has(path) ? (staged.get(path) === null ? null : "file") : repo.stat(path)),
		read: (path) => (staged.has(path) ? (staged.get(path) ?? "") : repo.read(path)),
		list: (path) => repo.list(path),
		real: (path) => repo.real(path),
	};
	const managed = planManagedConfigs(overlay, { enable: options.configs, force: options.force });
	const ignored = ignoredPaths(
		root,
		managed.filter((change) => change.content !== null).map((change) => change.path),
	);
	if (ignored.length > 0) {
		// A fresh clone and the flake source lack ignored files, so `quest check` would pass here and fail there.
		throw new InitRefused(
			ignored[0]!,
			`${ignored.join(", ")} ${ignored.length === 1 ? "is" : "are"} ignored by git; stop ignoring ${ignored.length === 1 ? "it" : "them"} so the managed configs are committed`,
		);
	}
	const merged = new Map<string, string | null>();
	for (const change of [...base, ...managed]) merged.set(change.path, change.content);
	for (const [path, content] of merged) {
		if (content === null) {
			rmSync(join(root, path));
			removeIfEmpty(dirname(join(root, path)));
		} else {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), content);
		}
	}
	register(root);
	return [...merged.keys()];
}

/** Which of `paths` git ignores in `root`, when `root` is a repository's top level (as `quest new --no-git`'s is not). */
function ignoredPaths(root: string, paths: string[]): string[] {
	if (paths.length === 0 || !existsSync(join(root, ".git"))) return [];
	try {
		return git(root, ["check-ignore", "-z", "--stdin"], `${paths.join("\0")}\0`)
			.split("\0")
			.filter(Boolean);
	} catch (error) {
		// Exit 1: none ignored; 128: a `.git` Git cannot open yet, as a fresh clone's placeholder.
		if (error instanceof GitError && (error.status === 1 || error.status === 128)) return [];
		throw error;
	}
}

/** Exported checkout adapter for CLI commands checking config invariants. */
export function repoCheckout(root: string): Checkout {
	return checkout(root);
}

/** The checkout under `root`, as the core's file plan reads it. */
function checkout(root: string): Checkout {
	return {
		lstat: (path) => kind(join(root, path)),
		stat: (path) => {
			try {
				const stat = statSync(join(root, path));
				return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				return null;
			}
		},
		read: (path) => read(root, path),
		list: (path) => readdirSync(join(root, path)),
		real: (path) => realpathSync(join(root, path)),
	};
}

/**
 * Register the merge driver when `root`'s `.gitattributes` names it, so fresh
 * clones and worktrees get it from any command. Never fails.
 */
export function heal(root: string): void {
	let named = false;
	try {
		named = lines(read(root, ".gitattributes")).some((line) => /(^|\s)merge=quest(\s|$)/.test(line));
	} catch {
		// No attributes, so no driver to register.
	}
	if (named) register(root);
}

/**
 * Set `merge.quest.driver` in the clone's config when no config sets it, or
 * the one in effect is a driver an older quest registered, and only inside a
 * git work tree: git ignores a driver named only in `.gitattributes`. A custom
 * driver stays. A failed write is ignored, leaving the driver as it was.
 */
function register(root: string): void {
	try {
		const current = git(root, ["config", "--get", "merge.quest.driver"]);
		if (current !== "" && !OLD_DRIVERS.includes(current)) return;
		if (git(root, ["rev-parse", "--is-inside-work-tree"]) !== "true") return;
		git(root, ["config", "--local", "merge.quest.driver", DRIVER]);
	} catch {
		// Not a repository, or its config is not writable.
	}
}

/**
 * Remove the merge driver Quest registered from the clone's config, inside a
 * git work tree. A custom driver stays, as `register` leaves it, and so does
 * any other setting in the section; the section goes only once it is empty.
 */
function unregister(root: string): void {
	try {
		if (git(root, ["rev-parse", "--is-inside-work-tree"]) !== "true") return;
		const current = git(root, ["config", "--local", "--get", "merge.quest.driver"]);
		if (current !== DRIVER && !OLD_DRIVERS.includes(current)) return;
		git(root, ["config", "--local", "--unset", "merge.quest.driver"]);
		if (git(root, ["config", "--local", "--get-regexp", "^merge\\.quest\\."]) === "")
			git(root, ["config", "--local", "--remove-section", "merge.quest"]);
	} catch {
		// Not a repository, or its config is not writable.
	}
}

/** Remove Quest stubs and markers under `root`. Returns the paths it changed, relative to `root`. */
export function uninstall(root: string): string[] {
	const changes: string[] = [];
	for (const skills of SKILL_DIRS) {
		if (!isRealDir(join(root, skills))) continue;
		for (const dir of installedStubs(checkout(root), skills)) changes.push(removeStub(root, dir));
		removeIfEmpty(join(root, skills));
	}
	// Remove only the conventional link from an older Quest install whose target went away.
	for (const skills of SKILL_DIRS) {
		const link = join(root, skills);
		const other = SKILL_DIRS.find((dir) => dir !== skills)!;
		if (
			isSymlink(link) &&
			!existsSync(link) &&
			resolve(dirname(link), readlinkSync(link)) === resolve(root, other)
		) {
			rmSync(link);
			changes.push(skills);
		}
		const parent = dirname(link);
		if (isRealDir(parent)) removeIfEmpty(parent);
	}

	for (const path of ["AGENTS.md", "CLAUDE.md"]) {
		if (removeLine(root, path, REFERENCE_MARKER)) changes.push(path);
	}
	const legacy = removeLine(root, ".gitattributes", LEGACY_ATTRIBUTES_LINE);
	if (removeLine(root, ".gitattributes", ATTRIBUTES_LINE) || legacy) changes.push(".gitattributes");
	unregister(root);
	return changes;
}

/** What sits at `path` without following a symlink, or `null` for nothing. */
function kind(path: string): Kind | null {
	try {
		const stat = lstatSync(path);
		if (stat.isDirectory()) return "dir";
		return stat.isFile() ? "file" : stat.isSymbolicLink() ? "symlink" : "other";
	} catch {
		return null;
	}
}

function isSymlink(path: string): boolean {
	return kind(path) === "symlink";
}

function isRealDir(path: string): boolean {
	return kind(path) === "dir";
}

/** A regular file, following symlinks. */
function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function removeIfEmpty(dir: string) {
	if (readdirSync(dir).length === 0) rmdirSync(dir);
}

function read(root: string, path: string): string {
	return readFileSync(join(root, path), "utf8");
}

/** Delete the stub in skill directory `dir`, and the directory once empty. Returns the stub's path. */
function removeStub(root: string, dir: string): string {
	const path = `${dir}/SKILL.md`;
	rmSync(join(root, path));
	removeIfEmpty(join(root, dir));
	return path;
}

/**
 * Remove every line starting with `marker` and the blank lines it leaves at the
 * end, deleting the file if nothing else remains.
 */
function removeLine(root: string, path: string, marker: string): boolean {
	if (!isFile(join(root, path))) return false;
	const original = read(root, path);
	const eol = newline(original);
	const content = lines(original);
	if (!content.some((existing) => existing.startsWith(marker))) return false;
	const kept = content
		.filter((existing) => !existing.startsWith(marker))
		.join(eol)
		.trimEnd();
	if (kept === "") {
		rmSync(join(root, path));
	} else {
		writeFileSync(join(root, path), `${kept}${eol}`);
	}
	return true;
}

/**
 * What `quest init` would change in `root`'s stubs and managed configs, one line each: a missing,
 * outdated, or retired skill stub, a shipped audit's missing stub, a drifted or stale managed config,
 * or a file in the way that init refuses to touch. Reusing init's plans keeps this from
 * drifting from what init writes.
 */
export function stubFindings(root: string): string[] {
	const repo = checkout(root);
	return [...skillFindings(repo), ...auditFindings(repo), ...configDriftFindings(repo)];
}

const FIX = "run the repository's pinned `quest init` and commit the result";

/** The skill stubs `quest init` would write or remove. */
function skillFindings(repo: Checkout): string[] {
	let changes: ReturnType<typeof planInit>;
	try {
		changes = planInit(repo, SKILLS);
	} catch (error) {
		// Refusals elsewhere, such as on `quest/README.md`, are not about stubs.
		if (error instanceof InitRefused)
			return SKILL_DIRS.some((dir) => error.path === dir || error.path.startsWith(`${dir}/`))
				? [error.message]
				: [];
		throw error;
	}
	return changes
		.filter(({ path }) => SKILL_DIRS.some((dir) => path.startsWith(`${dir}/`)))
		.map(({ path, content }) => {
			const why =
				content === null
					? "is a retired skill's stub"
					: repo.stat(path) !== null
						? "is outdated"
						: "is missing";
			return `${path}: ${why}; ${FIX}`;
		});
}

/** The stubs `quest init` would plant for shipped audits no quest names, not the milestone READMEs they sit in. */
function auditFindings(repo: Checkout): string[] {
	// Without a quest tree there are no audits to run, and init would recreate one the repository dropped.
	if (repo.stat("quest/README.md") !== "file") return [];
	let changes: ReturnType<typeof planAudits>;
	try {
		changes = planAudits(repo);
	} catch (error) {
		// Every refusal here is about a path an audit's stub or its milestone needs.
		if (error instanceof InitRefused) return [error.message];
		throw error;
	}
	return changes
		.filter(({ path }) => !path.endsWith("/README.md"))
		.map(({ path }) => {
			const name = path.slice(path.lastIndexOf("/audit-") + "/audit-".length, -".md".length);
			return `${path}: is missing; ${FIX}, or, if the maintainer declines the audit, list \`${name}\` under \`## Skipped audits\` in \`quest/README.md\``;
		});
}
