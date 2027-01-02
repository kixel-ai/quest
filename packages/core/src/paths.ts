// Repository path patterns, and the paths every repository protects: a head changing one lands only once a `quest review`
// of its own diff passes, which the land gate enforces.

/** A path pattern whose change a head never lands without a review of its own, and why. */
interface ProtectedPath {
	pattern: string;
	reason: string;
}

/**
 * The workflows and actions that run on a PR's own branch with the repository's secrets, which a mistake can leak before
 * any check catches it.
 */
const PROTECTED: readonly ProtectedPath[] = [
	{ pattern: ".github/workflows/", reason: "workflows run with the repository's secrets" },
	{ pattern: ".github/actions/", reason: "actions run in workflows with the repository's secrets" },
];

/** Where GitHub reads a repository's code owners. */
const CODEOWNERS: readonly string[] = ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"];

/** Whether `paths`, which must list both sides of a rename, name a file that sets the repository's code owners. */
export const changesCodeowners = (paths: readonly string[]): boolean => paths.some((path) => CODEOWNERS.includes(path));

/** Each of `paths` a {@link PROTECTED} pattern matches, with that pattern, in `paths`' order. */
export function protectedHits(paths: readonly string[]): { path: string; rule: ProtectedPath }[] {
	return paths.flatMap((path) => {
		const rule = PROTECTED.find((each) => matches(each.pattern, path));
		return rule === undefined ? [] : [{ path, rule }];
	});
}

/** Why changing `paths`, which must list both sides of a rename, needs a review of its own, or null. */
export function protectedReason(paths: readonly string[]): string | null {
	const hit = protectedHits(paths)[0];
	return hit === undefined ? null : `it changes ${hit.path}, which is protected: ${hit.rule.reason}`;
}

/**
 * Each of `paths`, which must list both sides of a rename, that only a person's pick may land, with why, in `paths`'
 * order: one {@link protectedHits} names, or one that sets the code owners. Reviews cover the first alone.
 */
export function protectedPathHits(paths: readonly string[]): { path: string; reason: string }[] {
	return paths.flatMap((path) => {
		const reason = changesCodeowners([path])
			? `it changes ${path}, which sets the repository's code owners`
			: protectedReason([path]);
		return reason === null ? [] : [{ path, reason }];
	});
}

/** Why changing `paths`, which must list both sides of a rename, waits for a person's pick of the head, or null. */
export const protectedPathReason = (paths: readonly string[]): string | null =>
	protectedPathHits(paths)[0]?.reason ?? null;

/**
 * Why `pattern` is not a path pattern, or null when it is one: a path from the repository root, `/`-separated,
 * where `*` matches within one segment, `?` one character of it, and a whole `**` segment any number of segments.
 */
export function patternError(pattern: string): string | null {
	if (pattern.trim() === "") return "it is empty";
	if (pattern.startsWith("/")) return "it starts with /, but a pattern is a path from the repository root";
	if (/[[\]{}\\!\s]/.test(pattern)) return "it holds whitespace or one of [ ] { } \\ !, which patterns do not support";
	const segments = (pattern.endsWith("/") ? pattern.slice(0, -1) : pattern).split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
		return "it has an empty, `.`, or `..` segment";
	if (segments.some((segment) => segment !== "**" && segment.includes("**"))) return "`**` must be a whole segment";
	return null;
}

const escapeRegex = (text: string) => text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
const segmentSource = (segment: string) => escapeRegex(segment).replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");

/** Each pattern's compiled expressions, by what it is matched as, since callers match one pattern against many paths. */
const compiled = { matches: new Map<string, RegExp>(), names: new Map<string, RegExp>() };

/** `pattern`'s expression in `cache`, built with `source` once; `s`, so a path holding a line break matches like any other. */
function compile(cache: Map<string, RegExp>, pattern: string, source: () => string): RegExp {
	let regex = cache.get(pattern);
	if (regex === undefined) {
		// Bounded, since a long-lived Worker matches the patterns of every repository it serves.
		if (cache.size >= 1024) cache.clear();
		regex = new RegExp(source(), "s");
		cache.set(pattern, regex);
	}
	return regex;
}

/** Whether `path` matches `pattern`, as {@link patternError} defines one, or lies under a directory it matches. */
export function matches(pattern: string, path: string): boolean {
	return compile(compiled.matches, pattern, () => `^${patternSource(pattern)}(?:/.*)?$`).test(path);
}

/**
 * Whether `pattern` names `path` itself, or, when it ends in `/` or `/**`, a directory strictly holding it: unlike
 * {@link matches}, a file pattern such as `*.md` never covers a directory whose name fits it, and a directory pattern
 * such as `*` + `/**` never a file whose name does.
 */
export function names(pattern: string, path: string): boolean {
	return compile(compiled.names, pattern, () => {
		const directory = pattern.endsWith("/**")
			? pattern.slice(0, -3)
			: pattern.endsWith("/")
				? pattern.slice(0, -1)
				: null;
		return `^${directory === null ? patternSource(pattern) : `${patternSource(directory)}/.+`}$`;
	}).test(path);
}

/** A regular expression's source for the paths `pattern` matches, not counting what lies under them. */
function patternSource(pattern: string): string {
	// Adjacent `**` segments match what one does.
	const segments = (pattern.endsWith("/") ? pattern.slice(0, -1) : pattern)
		.split("/")
		.filter((segment, index, all) => segment !== "**" || all[index - 1] !== "**");
	let source = "";
	segments.forEach((segment, index) => {
		const last = index === segments.length - 1;
		if (segment === "**") source += index === 0 ? (last ? ".*" : "(?:[^/]+/)*") : last ? "(?:/.*)?" : "(?:/[^/]+)*";
		else source += (index === 0 || (index === 1 && segments[0] === "**") ? "" : "/") + segmentSource(segment);
	});
	return source;
}

/**
 * The agent-instruction, skill, and context paths every repository holds for human agreement: agents load them in
 * every later session with no person reading them, so any change, a deletion or either side of a rename included, steers
 * work no one reviews. Ordinary docs such as `README.md` stay out.
 */
export const INSTRUCTIONS: readonly string[] = [
	"**/AGENTS.md",
	"**/CLAUDE.md",
	"**/GEMINI.md",
	"**/REVIEW.md",
	"**/VISION.md",
	"**/SKILL.md",
	"**/AGENTS.override.md",
	"**/.claude/settings.json",
	"**/.claude/settings.local.json",
	...[".claude", ".agents"].flatMap((dir) =>
		["rules", "repo-rules", "skills", "agents", "commands"].map((kind) => `**/${dir}/${kind}/`),
	),
	...[".codex", ".gemini"].flatMap((dir) => ["rules", "skills", "agents"].map((kind) => `**/${dir}/${kind}/`)),
	"packages/cli/assets/CONTEXT.md",
	"packages/cli/assets/context/",
	"packages/cli/assets/skills/",
	"packages/core/src/policy/",
	"packages/github/src/policy/",
	"packages/cli/src/policy/",
	"packages/land/src/policy/",
	"packages/core/src/paths.ts",
	"packages/core/src/pr-policy.ts",
	"packages/core/src/manifest-decisions.ts",
	"packages/core/src/land-pick.ts",
	"packages/core/src/command.ts",
	"packages/core/src/wrappers.ts",
	"packages/core/src/cmd.ts",
	"packages/core/src/pr-body-policy.ts",
	"packages/core/src/pr-body.ts",
	"packages/core/src/init.ts",
	"packages/cli/src/pr/landing-gates.ts",
	"packages/cli/src/pr/body.ts",
	"packages/cli/src/commands/arguments.ts",
	"packages/cli/src/commands/hook.ts",
	"packages/cli/src/quest/github-writes.ts",
	"packages/cli/src/quest/setup.ts",
	"packages/cli/src/quest/codex-hooks.ts",
	"packages/cli/src/review/routing.ts",
	"packages/cli/src/sys/session.ts",
	"packages/cli/src/sys/user-config.ts",
	"packages/land/src/land-gates.ts",
	"packages/github/src/review-trust.ts",
	"packages/github/src/signal-gates.ts",
	"packages/github/src/permission.ts",
	"packages/cli/src/quest/context.ts",
	"packages/cli/src/quest/rules.ts",
	"packages/cli/src/quest/command-input.ts",
	"packages/cli/src/quest/directory.ts",
	"packages/cli/src/quest/skills.ts",
	"packages/cli/src/quest/hooks/",
	"packages/cli/src/review/prompt.ts",
	"docs/context.md",
	"docs/vision.md",
];

const INSTRUCTION_RE = new RegExp(`^(?:${INSTRUCTIONS.map(patternSource).join("|")})(?:/.*)?$`, "s");

/** Each of `paths`, which must list both sides of a rename, that steers agents, in `paths`' order. */
export const instructionHits = (paths: readonly string[]): string[] =>
	paths.filter((path) => INSTRUCTION_RE.test(path));

/** Why changing `paths`, which must list both sides of a rename, waits for a person's pick, or null. */
export function instructionReason(paths: readonly string[]): string | null {
	const hit = instructionHits(paths)[0];
	return hit === undefined ? null : `it changes ${hit}, which steers agents`;
}
