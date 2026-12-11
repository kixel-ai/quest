// `quest init`'s file plan: which files installing Quest writes or removes in
// a repository, computed from what the repository holds without writing any.
//
// The plan touches only skill stubs (writing missing or outdated ones and
// removing those of retired skills), one reference line in the root agent
// instructions, one `.gitattributes` line, and `quest/README.md` when missing.
// It writes no Claude Code hooks: Quest's hooks are a user-level opt-in
// (`quest setup`), since a repository's settings would force them on every
// contributor.

/** Installed skills carry this prefix so they don't collide with a repository's own. */
export const PREFIX = "quest-";

/**
 * Marks Quest's line in the root agent instructions, so a repository can
 * reword the rest of it without init adding another.
 */
export const REFERENCE_MARKER = "Quests: ";

/**
 * Appended to the root agent instructions when Quest is installed. A session
 * whose `quest setup` hook already printed the rules skips the command.
 */
export const REFERENCE_LINE =
	"Quests: before any work, run `quest context` and follow it, or read https://github.com/kixel-ai/quest/blob/main/docs/context.md where `quest` is not installed, unless this session already holds its rules.";

/**
 * The skill directories Claude Code and other agents (Codex) read, each with
 * its own stub; new installs use real directories.
 */
export const SKILL_DIRS = [".claude/skills", ".agents/skills"] as const;

/** One of `SKILL_DIRS`. */
export type SkillDir = (typeof SKILL_DIRS)[number];

/** The directory whose stub works for every agent, so a directory both read through a link gets it. */
const PORTABLE: SkillDir = ".agents/skills";

/**
 * Routes quest documents through the `quest` merge driver; uninstall removes lines starting with it. Only
 * Markdown, since a binary asset beside a quest has no link lists to resolve.
 */
export const ATTRIBUTES_LINE = "quest/**/*.md merge=quest";

/** The line older versions wrote, which also routed binary files to the driver; init narrows it, uninstall removes it. */
export const LEGACY_ATTRIBUTES_LINE = "quest/** merge=quest";

/** The quest tree's root, with the project's goal or a placeholder for it. */
export function questReadme(goal?: string): string {
	return `# Quests\n\n## Goal\n\n${goal?.trim() || "What this project is working toward."}\n`;
}

/** What sits at a path: a directory, a regular file, a symbolic link, or anything else. */
export type Kind = "dir" | "file" | "symlink" | "other";

/**
 * A repository's files as the plan reads them. Paths are relative to the
 * repository root and joined with `/`. Reads may throw an `InitRefused`
 * naming a path the caller cannot inspect.
 */
export interface Checkout {
	/** What sits at `path` without following a final symlink, or null when nothing does. */
	lstat(path: string): Kind | null;
	/** What `path` resolves to, following symlinks, or null when it, or a link's target, is missing. */
	stat(path: string): Exclude<Kind, "symlink"> | null;
	/** The text of the file at `path`, following symlinks. */
	read(path: string): string;
	/** The entry names in the directory at `path`. */
	list(path: string): string[];
	/** Where `path` resolves to, so two names for one directory compare equal; a missing path is itself. */
	real(path: string): string;
}

/** One skill as a repository installs it: its directory name and the `SKILL.md` each skill directory gets. */
export interface Stub {
	installed: string;
	stubs: Readonly<Record<SkillDir, string>>;
}

/** One file the plan sets to `content`, or, with null content, a retired stub it deletes along with its directory once empty. */
export interface InitChange {
	path: string;
	content: string | null;
}

/** Init cannot install because of what sits at `path`; the repository needs a person's judgement. */
export class InitRefused extends Error {
	constructor(
		readonly path: string,
		message: string,
	) {
		super(message);
		this.name = "InitRefused";
	}
}

function refuse(path: string, why: string): never {
	throw new InitRefused(path, `${path} ${why}; remove or rename it before running \`quest init\``);
}

/**
 * The changes installing Quest makes in `repo`, in order, with `stubs` as the
 * skills to install and `goal` as a new `quest/README.md`'s Goal. Every
 * conflict throws an `InitRefused` before any change is returned, so a
 * refused init leaves the repository as it was. An empty plan means Quest is
 * already installed.
 */
export function planInit(repo: Checkout, stubs: readonly Stub[], options: { goal?: string } = {}): InitChange[] {
	const dirs = skillDirs(repo);
	const written = dirs.flatMap(({ skills, shared }) =>
		stubs.flatMap((skill): InitChange[] => {
			const dir = `${skills}/${skill.installed}`;
			const path = `${dir}/SKILL.md`;
			const stub = skill.stubs[shared || sharedSkill(repo, skill.installed) ? PORTABLE : skills];
			checkPath(repo, path, "file");
			if (repo.stat(path) === "file") {
				if (!isStub(repo, path, skill.installed)) refuse(path, "is not a Quest stub");
				// An older version's stub is rewritten in place, keeping its newlines; Quest writes no links, so it leaves linked ones.
				const content = repo.read(path);
				if (content.replaceAll("\r\n", "\n") === stub) return [];
				if (repo.lstat(dir) !== "dir" || repo.lstat(path) !== "file") return [];
				return [{ path, content: stub.replaceAll("\n", newline(content)) }];
			} else if (repo.lstat(dir) !== null) refuse(dir, "exists without SKILL.md");
			return [{ path, content: stub }];
		}),
	);
	const current = new Set(stubs.map((skill) => skill.installed));
	const retired = dirs.flatMap(({ skills }) =>
		installedStubs(repo, skills).filter((dir) => !current.has(dir.slice(dir.lastIndexOf("/") + 1))),
	);
	const readme = "quest/README.md";
	checkPath(repo, readme, "file");
	const instructions = ["AGENTS.md", "CLAUDE.md"].find((name) => repo.stat(name) === "file") ?? "AGENTS.md";
	checkPath(repo, instructions, "file");
	checkPath(repo, ".gitattributes", "file");

	const changes: InitChange[] = [...written, ...retired.map((dir) => ({ path: `${dir}/SKILL.md`, content: null }))];
	if (repo.lstat(readme) === null) changes.push({ path: readme, content: questReadme(options.goal) });
	for (const [path, marker, line] of [
		[instructions, REFERENCE_MARKER, REFERENCE_LINE],
		[".gitattributes", ATTRIBUTES_LINE, ATTRIBUTES_LINE],
	] as const) {
		const existing = repo.stat(path) === "file" ? repo.read(path) : "";
		const upgraded = path === ".gitattributes" ? upgradeAttributes(existing) : existing;
		const content = appendLine(upgraded, marker, line) ?? (upgraded === existing ? null : upgraded);
		if (content !== null) changes.push({ path, content });
	}
	return changes;
}

/** Check an install destination and its parents before any writes, following valid symlinks. */
function checkPath(repo: Checkout, path: string, expected: "dir" | "file"): void {
	const slash = path.lastIndexOf("/");
	if (slash > 0) checkPath(repo, path.slice(0, slash), "dir");
	const found = repo.stat(path);
	if (found === null ? repo.lstat(path) === null : found === expected) return;
	refuse(path, `is not a ${expected === "dir" ? "directory" : "file"}`);
}

/**
 * Validate both destinations before writing. Existing links to one tree are
 * installed once, with the stub every agent can follow, marked `shared`.
 */
function skillDirs(repo: Checkout): { skills: SkillDir; shared: boolean }[] {
	const seen = new Map<string, { skills: SkillDir; shared: boolean }>();
	for (const skills of SKILL_DIRS) {
		checkPath(repo, skills, "dir");
		const destination = repo.stat(skills) === null ? skills : repo.real(skills);
		const earlier = seen.get(destination);
		if (earlier) earlier.shared = true;
		else seen.set(destination, { skills, shared: false });
	}
	return [...seen.values()];
}

/**
 * Whether every skill directory reads the skill installed as `installed`
 * from one file, through a link to the skill or to its `SKILL.md`, so it
 * needs the stub every agent can follow.
 */
function sharedSkill(repo: Checkout, installed: string): boolean {
	const files = SKILL_DIRS.map((skills) => `${skills}/${installed}/SKILL.md`);
	for (const file of files) checkPath(repo, file, "file");
	if (files.some((file) => repo.stat(file) !== "file")) return false;
	return new Set(files.map((file) => repo.real(file))).size === 1;
}

/**
 * Any version's stub: frontmatter naming the skill, then either the pointer
 * to `quest skill` or Claude Code's inline call of it. Descriptions and the
 * setup link change between versions, so only these shapes identify a file
 * Quest wrote. A pointer's frontmatter has only ever held `name` and
 * `description`, and an inline stub's also exactly the one `allowed-tools`
 * line its call needs, so any other field marks an edited stub. Each capture
 * names the skill.
 */
const STUBS = [
	/^---\nname: (\S+)\n(?:(?:name|description): .*\n)*---\n\nRun `quest skill (\S+)` and follow its output\.\nIf `quest` is not installed, follow \S+ first\.\n$/,
	/^---\nname: (\S+)\n(?:(?:name|description): .*\n)*allowed-tools: Bash\(quest skill (\S+)\) PowerShell\(quest skill (\S+)\)\n---\n\n!`quest skill (\S+); echo "[^"`\n]*"`\n$/,
];

/**
 * Whether `path` holds a Quest stub of any version for the skill installed as
 * `installed`. Git may check out unchanged stubs with CRLF in an adopting repository.
 */
function isStub(repo: Checkout, path: string, installed: string): boolean {
	const content = repo.read(path).replaceAll("\r\n", "\n");
	return STUBS.some((shape) => {
		const match = shape.exec(content);
		return (
			match !== null && match[1] === installed && match.slice(2).every((name) => `${PREFIX}${name}` === installed)
		);
	});
}

/**
 * The skill directories under `skills` that hold a Quest stub of any version,
 * including skills this version no longer ships. Quest writes neither links
 * nor other files there, so it skips symlinks.
 */
export function installedStubs(repo: Checkout, skills: string): string[] {
	if (repo.lstat(skills) === null) return [];
	return repo
		.list(skills)
		.filter((name) => name.startsWith(PREFIX))
		.map((name) => `${skills}/${name}`)
		.filter(
			(dir) =>
				repo.lstat(dir) === "dir" &&
				repo.lstat(`${dir}/SKILL.md`) === "file" &&
				isStub(repo, `${dir}/SKILL.md`, dir.slice(dir.lastIndexOf("/") + 1)),
		)
		.sort();
}

/** The line ending a file already uses. */
export function newline(content: string): string {
	return content.includes("\r\n") ? "\r\n" : "\n";
}

/** Lines without their terminators, as Markdown editors on any platform wrote them. */
export function lines(content: string): string[] {
	const out = content.split(/\r?\n/);
	if (out[out.length - 1] === "") out.pop();
	return out;
}

/**
 * `.gitattributes` content with `merge=quest` moved off each older `quest/**` line onto `ATTRIBUTES_LINE` in its
 * place, so binaries leave the driver while the line's other attributes, such as `-text`, keep covering them.
 */
function upgradeAttributes(content: string): string {
	const eol = newline(content);
	return content
		.split(eol)
		.flatMap((line) => {
			const [pattern, ...attributes] = line.trim().split(/\s+/);
			if (!/^\/?quest\/\*\*$/.test(pattern!) || !attributes.includes("merge=quest")) return [line];
			const rest = attributes.filter((attribute) => attribute !== "merge=quest");
			return rest.length === 0 ? [ATTRIBUTES_LINE] : [[pattern, ...rest].join(" "), ATTRIBUTES_LINE];
		})
		.join(eol);
}

/**
 * `content` with `line` appended, separated from existing content by a blank
 * line, or null when a line already starts with `marker`.
 */
function appendLine(content: string, marker: string, line: string): string | null {
	if (lines(content).some((l) => l.startsWith(marker))) return null;
	const eol = newline(content);
	if (content !== "") {
		if (!content.endsWith("\n")) content += eol;
		content += eol;
	}
	return `${content}${line}${eol}`;
}
