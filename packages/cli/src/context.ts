// On-demand context packs (`quest context <pack>`), standard path-scoped rule
// files (`.claude/rules/*.md`), and lazy once-per-session injection of both from
// `quest hook` so language and PR rules pay no startup token tax.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";

import ci from "../../../assets/context/ci.md";
import docs from "../../../assets/context/docs.md";
import nix from "../../../assets/context/nix.md";
import perf from "../../../assets/context/perf.md";
import pr from "../../../assets/context/pr.md";
import python from "../../../assets/context/python.md";
import review from "../../../assets/REVIEW.md";
import rust from "../../../assets/context/rust.md";
import shell from "../../../assets/context/shell.md";
import ts from "../../../assets/context/ts.md";
import uniffi from "../../../assets/context/uniffi.md";
import { git } from "./git";
import { originRepository } from "./github";
import { programName, questCommand } from "@kixel-ai/quest-core/core";
import { cargoSubcommand, patchHeader, shellCommands } from "./rules";
import { guideSections } from "./skills";
import { logDirectory } from "./waits";

/** Shared base review rules loaded by `quest review` before a repository's own `REVIEW.md`. */
export const REVIEW: string = review;

/** One on-demand context pack: its name, summary, and Markdown rules. */
export interface ContextPack {
	readonly name: string;
	readonly description: string;
	readonly body: string;
}

/** Every context pack Quest ships, sorted by name. */
export const CONTEXT_PACKS: readonly ContextPack[] = [
	{ name: "ci", description: "GitHub Actions workflows, quest.toml, permissions, and pinning", body: ci },
	{ name: "docs", description: "User-facing documentation style and scope", body: docs },
	{ name: "nix", description: "Nix dev shells and installing tools", body: nix },
	{ name: "perf", description: "Benchmark vetting, performance mantras, and hillclimb optimization", body: perf },
	{ name: "pr", description: "Pull request hygiene, review records, and culprit attribution", body: pr },
	{
		name: "prompting",
		description: "Writing and trimming agent instructions and skills",
		body: guideSections(["Prompting"]),
	},
	{ name: "python", description: "Python uv workspaces, ruff, pyright, and pytest", body: python },
	{ name: "review", description: "Shared adversarial code review rules", body: review },
	{ name: "rust", description: "Rust crate conventions, async polls, semver, and testing", body: rust },
	{ name: "shell", description: "Bash/POSIX shell scripting, shfmt, and shellcheck", body: shell },
	{ name: "ts", description: "TypeScript/Bun boundaries, teardown, packaging, and browser verification", body: ts },
	{ name: "uniffi", description: "UniFFI exports, cross-language wrappers, and Python bindings", body: uniffi },
];

/** The pack called `name` (case-insensitive), or throws listing the available packs. */
export function contextPack(name: string): ContextPack {
	const found = CONTEXT_PACKS.find((pack) => pack.name === name.trim().toLowerCase());
	if (!found) {
		throw new Error(`no context pack named ${name} (have: ${CONTEXT_PACKS.map((p) => p.name).join(", ")})`);
	}
	return found;
}

/** The named packs joined in canonical order, deduplicated. */
export function contextPacks(names: readonly string[]): string {
	const wanted = new Set(names.map((name) => contextPack(name).name));
	return `${CONTEXT_PACKS.filter((pack) => wanted.has(pack.name))
		.map((pack) => pack.body.trim())
		.join("\n\n")}\n`;
}

const RUST_EXTS = new Set([".rs"]);
const TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".svelte", ".js", ".jsx", ".mjs", ".cjs"]);
const PYTHON_EXTS = new Set([".py", ".pyi"]);
const SHELL_EXTS = new Set([".sh", ".bash", ".zsh"]);
const UNIFFI_PATH = /(^|[/_-])(uniffi|ffi)([/_.-]|$)|\.udl$/i;
const NIX_EXTS = new Set([".nix", ".just"]);
const JUSTFILES = new Set(["justfile", ".justfile"]);
const CI_PATH = /(^|\/)\.github\/(workflows|actions)\//;
const CI_FILES = new Set([
	"quest.toml",
	"dependabot.yml",
	"actionlint.yaml",
	"actionlint.yml",
	"zizmor.yml",
	"zizmor.yaml",
]);
const DOCS_DIR = /(^|\/)(?:doc|docs)\//;
const DOCS_EXTS = new Set([".md", ".mdx"]);
const HOOKS_DIR = /(^|\/)\.githooks\//;
const PERF_PATH = /(^|\/)(benches|benchmarks)\/|[^/][._-]bench\.[^/]+$/i;
const PERF_COMMANDS = new Set(["hyperfine", "perf", "flamegraph"]);
const PROMPTING_FILES = new Set([
	"AGENTS.md",
	"AGENTS.override.md",
	"CLAUDE.md",
	"REVIEW.md",
	"CONTRIBUTING.md",
	"CONTEXT.md",
	"SKILL.md",
]);
const PROMPTING_DIR =
	/(^|\/)(\.(claude|agents)\/(rules|repo-rules|skills|agents|commands)|assets\/(skills|context|audits))\//;

/** The context packs relevant to a file path being read, created, or edited. */
function packsForPath(path: string, found: Set<string>, writing: boolean, cwd?: string, root?: string): void {
	const abs = cwd ? resolve(cwd, path) : path;
	const normAbs = abs.replaceAll("\\", "/");
	const rel = root && inside(abs, root) ? relative(root, abs).replaceAll("\\", "/") : null;
	const scoped = rel ?? path.replaceAll("\\", "/");
	const base = basename(normAbs);
	const ext = extname(base).toLowerCase();
	if (RUST_EXTS.has(ext) || base === "Cargo.toml") found.add("rust");
	if (TS_EXTS.has(ext) || base === "package.json" || base === "tsconfig.json") found.add("ts");
	if (PYTHON_EXTS.has(ext) || base === "pyproject.toml" || base === "uv.lock") found.add("python");
	if (SHELL_EXTS.has(ext) || base === ".envrc" || HOOKS_DIR.test(scoped)) found.add("shell");
	if (UNIFFI_PATH.test(scoped)) found.add("uniffi");
	if (NIX_EXTS.has(ext) || JUSTFILES.has(base.toLowerCase())) found.add("nix");
	if (CI_PATH.test(scoped) || CI_FILES.has(base)) found.add("ci");
	if (DOCS_EXTS.has(ext) && rel !== null && DOCS_DIR.test(rel)) found.add("docs");
	const perfPath = root ? rel : path.replaceAll("\\", "/");
	if (perfPath !== null && PERF_PATH.test(perfPath)) found.add("perf");
	if (writing && (PROMPTING_FILES.has(base) || (ext === ".md" && PROMPTING_DIR.test(rel ?? normAbs))))
		found.add("prompting");
}

/** The file paths a Read, Write, Edit, MultiEdit, or Codex `apply_patch` call touches, as given. */
export function toolPaths(tool: string, input: Record<string, unknown>): string[] {
	const text = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : undefined);
	switch (tool) {
		case "Read":
		case "Write":
		case "Edit":
		case "MultiEdit": {
			const path = text("file_path");
			return path === undefined ? [] : [path];
		}
		case "apply_patch": {
			const patch = text("command");
			return patch === undefined ? [] : patchPaths(patch);
		}
		default:
			return [];
	}
}

/** File paths targeted by Codex's `apply_patch` command text, deletions included. */
function patchPaths(patch: string): string[] {
	return patch.split("\n").flatMap((line) => patchHeader(line) ?? []);
}

/**
 * The context packs a shell command triggers: `pr` for pull request commands (`gh pr`,
 * `quest pr|ready|merge|review|start|iterate|status`), `nix` for `nix` (wrapping or not), `nix-*`, or `just`,
 * and `perf` for `hyperfine`, `perf`, `flamegraph`, `cargo`/`mbx` `bench` and `flamegraph`, or benchmark scripts.
 */
function packsForCommand(command: string, found: Set<string>): void {
	const wrappers = new Set<string>();
	for (const argv of shellCommands(command, wrappers)) {
		const [cmd, ...args] = argv;
		const name = programName(cmd!);
		if (name === "gh" && args[0] === "pr") found.add("pr");
		if (
			name === "quest" &&
			["pr", "ready", "merge", "review", "start", "iterate", "status"].includes(questCommand(args)[0] ?? "")
		)
			found.add("pr");
		if (name === "nix" || name.startsWith("nix-") || name === "just") found.add("nix");
		if (
			PERF_COMMANDS.has(name) ||
			PERF_PATH.test(cmd!.replaceAll("\\", "/")) ||
			((name === "cargo" || name === "mbx") &&
				["bench", "flamegraph"].includes(cargoSubcommand(args)?.subcommand ?? ""))
		)
			found.add("perf");
	}
	if (wrappers.has("nix") || wrappers.has("nix-shell")) found.add("nix");
}

/** The context pack names triggered by a `PreToolUse` tool call, in canonical order. */
export function packsForToolCall(tool: string, input: Record<string, unknown>, cwd?: string, root?: string): string[] {
	const found = new Set<string>();
	const writing = tool !== "Read";
	for (const path of toolPaths(tool, input)) packsForPath(path, found, writing, cwd, root);
	if (tool === "Bash" && typeof input.command === "string") packsForCommand(input.command, found);
	return CONTEXT_PACKS.filter((pack) => found.has(pack.name)).map((pack) => pack.name);
}

/**
 * A Markdown rule file in a standard rules directory, which Claude Code loads
 * itself: at startup without `paths:` frontmatter, else on reading a file one
 * of its globs matches.
 */
export type Rule = {
	/** Its path under its rules directory, without `.md`, as `quest context <name>` takes it. */
	readonly name: string;
	/** Where it was found. */
	readonly path: string;
	/** Its resolved path, which deduplicates symlinked copies and keys its session claim. */
	readonly real: string;
	/** Whether Claude Code loads it natively, having found it under a `.claude/rules` directory. */
	readonly native: boolean;
} & (
	| {
			/** Globs matched against touched paths; none means it applies to every task. */
			readonly paths: readonly string[];
			/** The `owner/repo` or `owner/*` GitHub origins it is scoped to; none outside `~/.agents/repo-rules`. */
			readonly repos: readonly string[];
			/** The Markdown without its frontmatter. */
			readonly body: string;
	  }
	| { readonly error: string }
);

/** Whether `path` is `root` or inside it; both resolved. */
function inside(path: string, root: string): boolean {
	return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** The resolved path, or null when nothing is there (a missing directory or a dangling link). */
function real(path: string): string | null {
	try {
		return realpathSync(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
}

/** Bun's YAML parser; the CLI runs only on Bun, whose global types stay out of the program's. */
const YAML = (globalThis as unknown as { Bun: { YAML: { parse(text: string): unknown } } }).Bun.YAML;

/** A `repos:` pattern: a GitHub `owner/repo`, or `owner/*` for every repository of the owner. */
const REPO_PATTERN = /^[A-Za-z0-9_-]+\/(?:[A-Za-z0-9._-]+|\*)$/;

/**
 * Split a rule file into its `paths:` globs, `repos:` patterns, and body, or say why its frontmatter is
 * malformed. A rule under `~/.agents/repo-rules` (`scoped`) must name its `repos:`; any other must not, since
 * a `quest` that predates `repos:` would load it in every repository.
 */
export function parseRule(
	raw: string,
	scoped = false,
): { paths: string[]; repos: string[]; body: string } | { error: string } {
	const missing = { error: "`repos` is required under ~/.agents/repo-rules" };
	// Some Windows editors start a file with a byte-order mark, which would hide its frontmatter.
	const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
	if (!/^---\r?\n/.test(text)) return scoped ? missing : { paths: [], repos: [], body: text };
	const match = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
	if (!match) return { error: "frontmatter has no closing `---` line" };
	let front: unknown;
	try {
		front = YAML.parse(match[1] ?? "");
	} catch (error) {
		return { error: `frontmatter is not YAML: ${error instanceof Error ? error.message : String(error)}` };
	}
	const body = text.slice(match[0].length);
	if (front === null || front === undefined) return scoped ? missing : { paths: [], repos: [], body };
	if (typeof front !== "object" || Array.isArray(front)) return { error: "frontmatter is not a YAML mapping" };
	const fields = front as Record<string, unknown>;
	let repos: string[] = [];
	if (!scoped) {
		if ("repos" in fields) return { error: "`repos` is read only under ~/.agents/repo-rules" };
	} else {
		const value = fields.repos;
		if (value === undefined || value === null) return missing;
		repos = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
		if (repos.length === 0 || !repos.every((repo) => typeof repo === "string" && REPO_PATTERN.test(repo)))
			return { error: "`repos` is not an `owner/repo` or `owner/*`, or a non-empty list of them" };
	}
	const paths = fields.paths;
	if (paths === undefined || paths === null) return { paths: [], repos, body };
	if (typeof paths === "string") return { paths: [paths], repos, body };
	if (Array.isArray(paths) && paths.every((glob) => typeof glob === "string")) return { paths, repos, body };
	return { error: "`paths` is not a glob or a list of globs" };
}

/** Whether a `repos:` pattern names `origin`, ignoring case. */
function matchesRepo(pattern: string, origin: { owner: string; repo: string }): boolean {
	const [owner, repo] = pattern.toLowerCase().split("/");
	return owner === origin.owner.toLowerCase() && (repo === "*" || repo === origin.repo.toLowerCase());
}

/**
 * The rule files that apply in the checkout at `root`, or only the user's
 * without one: Claude Code's in `$CLAUDE_CONFIG_DIR/rules` (else
 * `~/.claude/rules`) and the checkout's `.claude/rules`, then the user's
 * `~/.agents/rules`, `~/.agents/repo-rules` (each kept only where its `repos:`
 * names the checkout's GitHub `origin`), and the checkout's `.agents/rules`, each walked for `*.md`
 * recursively in name order. A file or directory reached twice, such as
 * through an `.agents/rules -> ../.claude/rules` link, counts once, as Claude
 * Code's when it reaches it. A checkout's rule must resolve inside the
 * checkout, and one reached through a link must be a file git tracks, so a
 * committed link cannot pull a private file into an agent's context. An entry
 * that cannot be read is a rule with an error, never a thrown one. Without
 * `native`, Claude Code's own rules are only walked, to count their copies.
 */
export function discoverRules(
	root: string | null,
	env: NodeJS.ProcessEnv = process.env,
	{ native: withNative = true } = {},
): Rule[] {
	const home = env.HOME || homedir();
	const claude = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
	const checkout = root === null ? null : realpathSync(root);
	const sources: { top: string; native: boolean; repo: boolean; scoped?: boolean }[] = [
		{ top: join(claude, "rules"), native: true, repo: false },
		...(root === null ? [] : [{ top: join(root, ".claude", "rules"), native: true, repo: true }]),
		{ top: join(home, ".agents", "rules"), native: false, repo: false },
		{ top: join(home, ".agents", "repo-rules"), native: false, repo: false, scoped: true },
		...(root === null ? [] : [{ top: join(root, ".agents", "rules"), native: false, repo: true }]),
	];
	// Every route to a rule file in discovery order, deduplicated only once the linked ones are vouched for.
	type Found = { name: string; path: string; native: boolean; scoped: boolean } & (
		{ target: string; linked: boolean } | { error: string; key: string }
	);
	const found: Found[] = [];
	for (const { top, native, repo, scoped = false } of sources) {
		const confine = repo ? checkout : null;
		const name = (path: string) => relative(top, path).replace(/\.md$/, "").split(sep).join("/") || ".";
		// `key` is where the entry resolves to as far as it can, so a mirror reports it once.
		const failed = (path: string, key: string, error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			found.push({ name: name(path), path, native, scoped, key, error: `cannot read: ${message}` });
		};
		// Directories this walk entered, so a link back up ends instead of looping.
		const visited = new Set<string>();
		let tree = "";
		const walk = (dir: string, resolved: string, viaLink: boolean) => {
			if (visited.has(resolved)) return;
			visited.add(resolved);
			let names: string[];
			try {
				names = readdirSync(resolved).sort();
			} catch (error) {
				return failed(dir, resolved, error);
			}
			for (const entry of names) {
				const path = join(dir, entry);
				try {
					const target = real(path);
					if (target === null || (confine !== null && !inside(target, confine))) continue;
					const linked = viaLink || target !== join(resolved, entry);
					const stat = statSync(target);
					// An alias into this tree adds no file the walk does not reach directly, where it needs no vouching.
					if (stat.isDirectory()) {
						if (!(target !== join(resolved, entry) && inside(target, tree))) walk(path, target, linked);
					} else if (stat.isFile() && entry.endsWith(".md"))
						found.push({
							name: name(path),
							path,
							native,
							scoped,
							target,
							linked: confine !== null && linked,
						});
				} catch (error) {
					failed(path, join(resolved, entry), error);
				}
			}
		};
		try {
			const resolved = real(top);
			if (resolved === null || (confine !== null && !inside(resolved, confine))) continue;
			const lexical = confine === null ? resolved : join(confine, relative(root!, top));
			tree = resolved;
			if (statSync(resolved).isDirectory()) walk(top, resolved, resolved !== lexical);
		} catch (error) {
			failed(top, top, error);
		}
	}
	// A file some route reaches without a link needs no vouching; git vouches for the rest.
	const direct = new Set(found.flatMap((route) => ("target" in route && !route.linked ? [route.target] : [])));
	const unvouched = [
		...new Set(
			found.flatMap((route) =>
				"target" in route && route.linked && !direct.has(route.target) ? [route.target] : [],
			),
		),
	];
	let tracked = new Set<string>();
	let untrackable: string | null = null;
	if (checkout !== null && unvouched.length > 0) {
		try {
			const listed = git(checkout, [
				"--literal-pathspecs",
				"ls-files",
				"-z",
				"--",
				...unvouched.map((target) => relative(checkout, target)),
			]);
			tracked = new Set(
				listed
					.split("\0")
					.filter(Boolean)
					.map((path) => join(checkout, path)),
			);
		} catch (error) {
			untrackable = `links to a file git cannot check: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	// The checkout's GitHub `origin`, read once and only when a `repos:` rule needs it.
	let origin: { owner: string; repo: string } | null | undefined;
	const originMatches = (repos: readonly string[]) => {
		if (origin === undefined) origin = checkout === null ? null : originRepository(checkout);
		return origin !== null && repos.some((pattern) => matchesRepo(pattern, origin!));
	};
	const seen = new Set<string>();
	const rules: Rule[] = [];
	for (const route of found) {
		const include = !route.native || withNative;
		const { name, path, native } = route;
		if ("error" in route) {
			if (seen.has(route.key)) continue;
			seen.add(route.key);
			if (include) rules.push({ name, path, real: path, native, error: route.error });
			continue;
		}
		const { target } = route;
		if (route.linked && !direct.has(target) && !tracked.has(target)) {
			if (seen.has(target)) continue;
			seen.add(target);
			if (include)
				rules.push({
					name,
					path,
					real: path,
					native,
					error: untrackable ?? "links to a file git does not track",
				});
			continue;
		}
		if (seen.has(target)) continue;
		seen.add(target);
		if (!include) continue;
		try {
			const parsed = parseRule(readFileSync(target, "utf8"), route.scoped);
			if ("repos" in parsed && route.scoped && !originMatches(parsed.repos)) continue;
			rules.push({ name, path, real: target, native, ...parsed });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			rules.push({ name, path, real: target, native, error: `cannot read: ${message}` });
		}
	}
	return rules;
}

/** The session claim key of a rule, apart from every built-in pack name. */
export function ruleKey(rule: Rule): string {
	return `rule:${rule.real}`;
}

/**
 * The path-scoped rules among `rules` with a glob matching one of `paths`, a
 * tool call's in `cwd`: a relative glob matches a path inside the checkout at
 * `root`, relative to it, and an absolute glob matches any absolute path.
 */
export function rulesForPaths(rules: readonly Rule[], paths: readonly string[], cwd: string, root: string): Rule[] {
	const absolute = paths.map((path) => resolve(cwd, path));
	const local = absolute.flatMap((path) => {
		const within = relative(root, path);
		const outside = within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within);
		return outside ? [] : [within.split(sep).join("/")];
	});
	return rules.filter(
		(rule) =>
			"paths" in rule &&
			rule.paths.some((glob) => (isAbsolute(glob) ? absolute : local).some((path) => matchesGlob(path, glob))),
	);
}

/** The bodies of `rules`, joined as `contextPacks` joins packs. */
export function ruleBodies(rules: readonly Rule[]): string {
	return `${rules.map((rule) => ("body" in rule ? rule.body.trim() : "")).join("\n\n")}\n`;
}

/** Days of per-session pack injection state retained before cleanup. */
const KEEP_MS = 7 * 86_400_000;

/** Directory for one session (or subagent) under the context state directory, named by a hash so no ID can escape it; it holds a marker file per injected pack. */
function stateDirectory(session: string, agent: string | null, env: NodeJS.ProcessEnv): string {
	const hash = createHash("sha256")
		.update(`${session}\0${agent ?? ""}`)
		.digest("hex")
		.slice(0, 32);
	return join(logDirectory("context", env), `s-${hash}`);
}

/** A claim's marker file name: a hash, since a rule's key is a path. */
function marker(key: string): string {
	return createHash("sha256").update(key).digest("hex").slice(0, 32);
}

/** Clear recorded pack injections for a session, e.g. on startup, clear, or compact. */
export function resetSessionPacks(session: string, agent: string | null, env: NodeJS.ProcessEnv = process.env): void {
	if (!session) return;
	rmSync(stateDirectory(session, agent, env), { recursive: true, force: true });
}

/**
 * Filter `packs`, pack names or `ruleKey`s, to those not yet injected for `(session, agent)`, recording
 * each by exclusively creating its marker file so that parallel hooks, such as
 * simultaneous reads, never both claim a pack, and return the newly claimed
 * pack names. Without a session ID, returns `[]` so stateless calls don't
 * spam every invocation.
 */
export function claimSessionPacks(
	session: string | undefined,
	agent: string | null,
	packs: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
	now = Date.now(),
): string[] {
	if (!session || packs.length === 0) return [];
	const dir = stateDirectory(session, agent, env);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const fresh = packs.filter((pack) => {
		try {
			writeFileSync(join(dir, marker(pack)), "", { flag: "wx", mode: 0o600 });
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw error;
		}
	});
	if (fresh.length === 0) return [];
	// Prune stale session state opportunistically.
	const root = logDirectory("context", env);
	for (const name of readdirSync(root)) {
		const path = join(root, name);
		if (path === dir) continue;
		try {
			if (now - statSync(path).mtimeMs > KEEP_MS) rmSync(path, { recursive: true, force: true });
		} catch {
			// Another hook pruned it first.
		}
	}
	return fresh;
}
