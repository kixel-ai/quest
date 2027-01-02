// `quest init` and `quest uninstall`: install skill stubs and reverse it.
//
// Init applies the core's file plan (`planInit`) to the checkout, then
// registers the clone's merge driver. Uninstall never deletes the quest tree.

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
	ATTRIBUTES_LINE,
	type Checkout,
	InitRefused,
	installedStubs,
	isReference,
	type Kind,
	lines,
	newline,
	planInit,
	SKILL_DIRS,
} from "@kixel-ai/quest-core/init";
import { git } from "../sys/git";
import { DRIVER } from "./driver";
import { SKILLS } from "./skills";

export { ATTRIBUTES_LINE, REFERENCE_LINE } from "@kixel-ai/quest-core/init";

/**
 * Install Quest stubs and markers under `root`.
 * Returns the paths it changed, relative to `root`.
 * A conflict throws before anything is written, so a refused init leaves the repository as it was.
 */
export function init(root: string): string[] {
	const repo = checkout(root);
	const changes = planInit(repo, SKILLS);
	for (const { path, content } of changes) {
		if (content === null) {
			rmSync(join(root, path));
			removeIfEmpty(dirname(join(root, path)));
		} else {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), content);
		}
	}
	register(root);
	return changes.map((change) => change.path);
}

/** The checkout under `root`, as the core's file plan reads it. */
export function checkout(root: string): Checkout {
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
 * Set `merge.quest.driver` in the clone's config when no config sets it, and
 * only inside a git work tree: git ignores a driver named only in `.gitattributes`. A custom
 * driver stays. A failed write is ignored, leaving the driver as it was.
 */
function register(root: string): void {
	try {
		const current = git(root, ["config", "--get", "merge.quest.driver"]);
		if (current !== "") return;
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
		if (current !== DRIVER) return;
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
		if (isSymlink(link) && !existsSync(link) && resolve(dirname(link), readlinkSync(link)) === resolve(root, other)) {
			rmSync(link);
			changes.push(skills);
		}
		const parent = dirname(link);
		if (isRealDir(parent)) removeIfEmpty(parent);
	}

	for (const path of ["AGENTS.md", "CLAUDE.md"]) {
		if (removeLine(root, path, isReference)) changes.push(path);
	}
	if (removeLine(root, ".gitattributes", (line) => line.startsWith(ATTRIBUTES_LINE))) changes.push(".gitattributes");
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
 * Remove every line `drops` picks and the blank lines it leaves at the
 * end, deleting the file if nothing else remains.
 */
function removeLine(root: string, path: string, drops: (line: string) => boolean): boolean {
	if (!isFile(join(root, path))) return false;
	const original = read(root, path);
	const eol = newline(original);
	const content = lines(original);
	if (!content.some(drops)) return false;
	const kept = content
		.filter((line) => !drops(line))
		.join(eol)
		.trimEnd();
	if (kept === "") {
		rmSync(join(root, path));
	} else {
		writeFileSync(join(root, path), `${kept}${eol}`);
	}
	return true;
}

/** Whether the root agent instructions of `repo` hold Quest's reference line, as `referencesQuest` reads a directory's. */
export function referenced(repo: Checkout): boolean {
	return ["AGENTS.md", "CLAUDE.md"].some(
		(name) => repo.stat(name) === "file" && lines(repo.read(name)).some(isReference),
	);
}

/** A tree or manifest can remain after uninstall. Neither opts the repository into hooks. */
export function hasQuestFiles(repo: Checkout): boolean {
	return repo.lstat("quest/README.md") === "file" || repo.lstat("quest.toml") === "file";
}

const MISSING_REFERENCE =
	"AGENTS.md and CLAUDE.md: no line starts with `Quests: ` or names `quest context`, so most Quest hooks and session records skip this repository. Run `quest init` to add the reference.";

const hasStubs = (repo: Checkout) => SKILL_DIRS.some((dir) => installedStubs(repo, dir).length > 0);

/** Installed skills require a reference. Without stubs, only warn so an uninstall stays valid. */
export function referenceFindings(repo: Checkout): string[] {
	return !referenced(repo) && hasStubs(repo) ? [MISSING_REFERENCE] : [];
}

export function referenceWarning(repo: Checkout): string | null {
	return hasQuestFiles(repo) && !referenced(repo) && !hasStubs(repo) ? `warning: ${MISSING_REFERENCE}` : null;
}

/** Problems with a repository's skill stubs, one line each. */
export interface StubFindings {
	/** Invalid stubs, and every stub of a skill directory that holds none. */
	errors: string[];
	/** Stubs missing beside others in a directory: a release newer than the last `quest init` added the skill, or someone deleted it. */
	absent: string[];
}

/** Missing or invalid skill stubs. Only an explicit init refreshes valid stubs. */
export function stubFindings(repo: Checkout): StubFindings {
	const refused: InitRefused[] = [];
	let changes: ReturnType<typeof planInit> = [];
	try {
		changes = planInit(repo, SKILLS, { refused });
	} catch (error) {
		if (!(error instanceof InitRefused)) throw error;
		refused.push(error);
	}
	// Refusals elsewhere, such as on `quest/README.md`, are not about stubs.
	const invalid = refused
		.filter(({ path }) => SKILL_DIRS.some((dir) => path === dir || path.startsWith(`${dir}/`)))
		.map(({ message }) => message);
	// planInit validates existing stubs. A planned deletion may be a newer release's skill.
	const missing = (dir: string) =>
		changes
			.filter(({ path, content }) => content !== null && path.startsWith(`${dir}/`) && repo.stat(path) === null)
			.map(({ path }) => `${path}: is missing; use an up-to-date Quest to run \`quest init\` and review the changes`);
	// A skill with a stub, even an edited one, is planned as no new file.
	const empty = (dir: string) => missing(dir).length === SKILLS.length;
	return {
		errors: [...new Set([...invalid, ...SKILL_DIRS.filter(empty).flatMap(missing)])],
		absent: SKILL_DIRS.filter((dir) => !empty(dir)).flatMap(missing),
	};
}
