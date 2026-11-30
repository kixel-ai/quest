// On-demand context packs (`quest context <pack>`), standard path-scoped rule
// files (`.claude/rules/*.md`), and lazy once-per-session injection of both from
// `quest hook` so language and PR rules pay no startup token tax.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";

import nix from "../../assets/context/nix.md";
import pr from "../../assets/context/pr.md";
import review from "../../assets/REVIEW.md";
import rust from "../../assets/context/rust.md";
import ts from "../../assets/context/ts.md";
import uniffi from "../../assets/context/uniffi.md";
import { questCommand, shellCommands } from "./rules";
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
	{ name: "nix", description: "Nix dev shells and installing tools", body: nix },
	{ name: "pr", description: "Pull request hygiene, review records, and culprit attribution", body: pr },
	{ name: "review", description: "Shared adversarial code review rules", body: review },
	{ name: "rust", description: "Rust crate conventions, async polls, semver, and testing", body: rust },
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
const UNIFFI_PATH = /(^|[/_-])(uniffi|ffi)([/_.-]|$)|\.udl$/i;
const NIX_EXTS = new Set([".nix", ".just"]);
const JUSTFILES = new Set(["justfile", ".justfile"]);

/** The context packs relevant to a file path being read, created, or edited. */
function packsForPath(path: string, found: Set<string>): void {
	const base = basename(path);
	const ext = extname(base).toLowerCase();
	if (RUST_EXTS.has(ext) || base === "Cargo.toml") found.add("rust");
	if (TS_EXTS.has(ext) || base === "package.json" || base === "tsconfig.json") found.add("ts");
	if (UNIFFI_PATH.test(path)) found.add("uniffi");
	if (NIX_EXTS.has(ext) || JUSTFILES.has(base.toLowerCase())) found.add("nix");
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

/** File paths targeted by Codex's `apply_patch` command text. */
function patchPaths(patch: string): string[] {
	const paths: string[] = [];
	for (const line of patch.split("\n")) {
		const header = /^\*\*\* (?:Add File|Update File|Move to): (.+)$/.exec(line);
		if (header) paths.push(header[1]!.trim());
	}
	return paths;
}

/**
 * The context packs a shell command triggers: `pr` for pull request commands (`gh pr`,
 * `quest pr|ready|merge|review|start|iterate|status`) and `nix` for `nix` (wrapping or not), `nix-*`, or `just`.
 */
function packsForCommand(command: string, found: Set<string>): void {
	const wrappers = new Set<string>();
	for (const argv of shellCommands(command, wrappers)) {
		const [cmd, ...args] = argv;
		const name = basename(cmd!);
		if (name === "gh" && args[0] === "pr") found.add("pr");
		if (
			name === "quest" &&
			["pr", "ready", "merge", "review", "start", "iterate", "status"].includes(questCommand(args)[0] ?? "")
		)
			found.add("pr");
		if (name === "nix" || name.startsWith("nix-") || name === "just") found.add("nix");
	}
	if (wrappers.has("nix")) found.add("nix");
}

/** The context pack names triggered by a `PreToolUse` tool call, in canonical order. */
export function packsForToolCall(tool: string, input: Record<string, unknown>): string[] {
	const found = new Set<string>();
	for (const path of toolPaths(tool, input)) packsForPath(path, found);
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

/** Split a rule file into its `paths:` globs and body, or say why its frontmatter is malformed. */
export function parseRule(text: string): { paths: string[]; body: string } | { error: string } {
	if (!/^---\r?\n/.test(text)) return { paths: [], body: text };
	const match = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
	if (!match) return { error: "frontmatter has no closing `---` line" };
	let front: unknown;
	try {
		front = YAML.parse(match[1] ?? "");
	} catch (error) {
		return { error: `frontmatter is not YAML: ${error instanceof Error ? error.message : String(error)}` };
	}
	const body = text.slice(match[0].length);
	if (front === null || front === undefined) return { paths: [], body };
	if (typeof front !== "object" || Array.isArray(front)) return { error: "frontmatter is not a YAML mapping" };
	const paths = (front as Record<string, unknown>).paths;
	if (paths === undefined || paths === null) return { paths: [], body };
	if (typeof paths === "string") return { paths: [paths], body };
	if (Array.isArray(paths) && paths.every((glob) => typeof glob === "string")) return { paths, body };
	return { error: "`paths` is not a glob or a list of globs" };
}

/**
 * The rule files that apply in the checkout at `root`, or only the user's
 * without one: the user's in `$CLAUDE_CONFIG_DIR/rules` (else
 * `~/.claude/rules`) and `~/.agents/rules`, then the repository's in
 * `.claude/rules` and `.agents/rules`, each walked for `*.md` recursively in
 * name order. A file or directory reached twice, such as through an
 * `.agents/rules -> ../.claude/rules` link, counts once. The repository's
 * must resolve inside its checkout, so a committed link cannot pull in a file
 * from elsewhere on the host.
 */
export function discoverRules(root: string | null, env: NodeJS.ProcessEnv = process.env): Rule[] {
	const home = env.HOME || homedir();
	const claude = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
	const sources: { dir: string; native: boolean; confine: string | null }[] = [
		{ dir: join(claude, "rules"), native: true, confine: null },
		{ dir: join(home, ".agents", "rules"), native: false, confine: null },
	];
	if (root !== null) {
		const confine = realpathSync(root);
		sources.push(
			{ dir: join(root, ".claude", "rules"), native: true, confine },
			{ dir: join(root, ".agents", "rules"), native: false, confine },
		);
	}
	const seen = new Set<string>();
	const rules: Rule[] = [];
	for (const { dir: top, native, confine } of sources) {
		const walk = (dir: string, resolved: string) => {
			if (seen.has(resolved)) return;
			seen.add(resolved);
			for (const name of readdirSync(dir).sort()) {
				const path = join(dir, name);
				const target = real(path);
				if (target === null || seen.has(target) || (confine !== null && !inside(target, confine))) continue;
				const stat = statSync(target);
				if (stat.isDirectory()) walk(path, target);
				else if (stat.isFile() && name.endsWith(".md")) {
					seen.add(target);
					const rule = relative(top, path).slice(0, -".md".length).split(sep).join("/");
					rules.push({ name: rule, path, real: target, native, ...parseRule(readFileSync(target, "utf8")) });
				}
			}
		};
		const resolved = real(top);
		if (resolved === null || (confine !== null && !inside(resolved, confine))) continue;
		if (statSync(resolved).isDirectory()) walk(top, resolved);
	}
	return rules;
}

/** The session claim key of a rule, apart from every built-in pack name. */
export function ruleKey(rule: Rule): string {
	return `rule:${rule.real}`;
}

/**
 * The path-scoped rules among `rules` with a glob matching one of `paths`, a
 * tool call's in `cwd`, taken relative to the checkout at `root` or absolute.
 */
export function rulesForPaths(rules: readonly Rule[], paths: readonly string[], cwd: string, root: string): Rule[] {
	const touched = paths.flatMap((path) => {
		const absolute = resolve(cwd, path);
		const local = relative(root, absolute);
		const outside = local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local);
		return outside ? [absolute] : [local.split(sep).join("/"), absolute];
	});
	return rules.filter(
		(rule) => "paths" in rule && rule.paths.some((glob) => touched.some((path) => matchesGlob(path, glob))),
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
	try {
		rmSync(stateDirectory(session, agent, env), { recursive: true, force: true });
	} catch {
		// Nothing to clear when the state directory does not exist yet.
	}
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
