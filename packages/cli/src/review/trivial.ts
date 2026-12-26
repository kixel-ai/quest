// Whether the commits since a passing review change nothing a reviewer reads for, so `quest next` and
// `quest review --if-needed` take that review as covering the head. It proves a few cases and leaves every other edit
// to a new review.
import { INSTRUCTIONS, matches, protectedHits } from "@kixel-ai/quest-core/paths";
import { git } from "../sys/git";

/** The parts of the `Bun` global used here; Bun's own types clash with Node's. */
declare const Bun: {
	Transpiler: new (options: { loader: "ts" | "tsx" }) => { transformSync(code: string): string };
};

/** Documentation people read; Markdown anywhere else may be a rule, skill, quest, or fixture that something runs on. */
const DOCS = /^(?:docs\/.+\.md|(?:.+\/)?(?:README|CHANGELOG)\.md)$/;
const RULES = /(?:^|\/)(?:quest|assets|\.[^/]+)\//;

const SCRIPT = /\.([cm]?[jt]s|[jt]sx)$/;
/** Directories whose files something may read as text. */
const DATA = /(?:^|\/)(?:__snapshots__|assets|examples|fixtures?|snapshots|templates?|testdata)\//i;

/** Words and marks of comments that a compiler, linter, formatter, or coverage tool reads. */
const DIRECTIVE =
	/@|\b(?:biome|c8|codegen|deno|disable|enable|eslint|expect|fall(?:s|ing)?[ -]?through|generated|ignore|istanbul|nolint|noinspection|pragma|prettier|region|skip|suppress|tslint|v8)\b/i;

/** Whether `line` is blank or a `//` comment of plain prose, at least three words of it. */
function prose(line: string): boolean {
	const text = line.trim();
	return text === "" || (/^\/\/ [`"'(]?\w[\w`"'(),.]*(?: \S+){2,}$/.test(text) && !DIRECTIVE.test(text));
}

/**
 * Whether `head` differs from `reviewed` only in documentation, or in blank lines and prose comments that leave a
 * script's compiled output as it was. Never when the PR's own diff from `base` touches a protected path, such as a workflow, or when
 * a commit is missing here.
 */
export function trivialEdits(root: string, reviewed: string, head: string, base: string): boolean {
	const present = (sha: string) =>
		git(root, ["cat-file", "-e", `${sha}^{commit}`], { allowFailure: true }).status === 0;
	if (![reviewed, head, base].every(present)) return false;
	// Configuration may otherwise hide a submodule's new commit, or every path outside `root`.
	const diff = ["diff", "--ignore-submodules=none", "--no-relative", "--no-renames", "-z"];
	const changed = git(root, [...diff, "--name-only", `${base}...${head}`], {
		allowFailure: true,
	});
	if (changed.status !== 0 || protectedHits(changed.stdout.split("\0")).length > 0) return false;
	// `:<old mode> <new mode> <old blob> <new blob> <status>`, then the path.
	const fields = git(root, [...diff, "--raw", "--no-abbrev", reviewed, head]).split("\0");
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const [from, to] = fields[i]!.slice(1).split(" ");
		const path = fields[i + 1]!;
		if (protectedHits([path]).length > 0 || INSTRUCTIONS.some((pattern) => matches(pattern, path))) return false;
		if (
			DOCS.test(path) &&
			!RULES.test(path) &&
			!DATA.test(path) &&
			[from, to].every((mode) => mode === "100644" || mode === "000000")
		)
			continue;
		if (from !== to || !from!.startsWith("100") || !commentsOnly(root, reviewed, head, path)) return false;
	}
	return true;
}

/** Whether the script at `path` changed only in prose comments and blank lines, away from any directive. */
function commentsOnly(root: string, reviewed: string, head: string, path: string): boolean {
	const loader = SCRIPT.exec(path)?.[1]?.endsWith("x") ? "tsx" : "ts";
	if (!SCRIPT.test(path) || DATA.test(path)) return false;
	const only = ["--", `:(top,literal)${path}`];
	const diff = git(root, [
		"diff",
		"--no-relative",
		"--no-color",
		"--no-ext-diff",
		"--no-textconv",
		"-U3",
		reviewed,
		head,
		...only,
	]);
	const hunks = diff.indexOf("\n@@");
	if (hunks === -1) return false;
	const lines = diff.slice(hunks).split("\n");
	for (const line of lines) {
		if (/^[+-]/.test(line) && !prose(line.slice(1))) return false;
		// A comment put between a directive and the line it governs can move what it governs.
		if (line.startsWith(" ") && DIRECTIVE.test(/\/[/*].*/.exec(line)?.[0] ?? "")) return false;
	}
	// A line that only looks like a comment, such as one inside a template literal or JSX text, changes the output.
	const compiled = (sha: string) => new Bun.Transpiler({ loader }).transformSync(git(root, ["show", `${sha}:${path}`]));
	try {
		return compiled(reviewed) === compiled(head);
	} catch {
		return false;
	}
}
