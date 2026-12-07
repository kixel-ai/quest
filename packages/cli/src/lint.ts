// Static repository hygiene and config invariant checks (`quest lint`).
// Auto-detects language checks from root manifests so repositories enforce shared
// invariants without copying shell scripts across checkouts.

import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";

import { configDriftFindings, configInvariantFindings, detectRepo } from "@kixel-ai/quest-core/core";
import { git } from "./git";
import { repoCheckout } from "./setup";

const EM_DASH = String.fromCharCode(0x2014);

/** Maximum binary fixture size (500 KiB) allowed without an allowlist entry. */
export const LARGE_BINARY_LIMIT = 500 * 1024;

/** Compiled artifact extensions that are never allowed in git. */
const COMPILED_EXTENSIONS = new Set([".a", ".so", ".dylib", ".dll", ".whl", ".exe"]);

/** Conventional allowlist paths (first existing one wins; `.quest/large-files.allow` is preferred). */
const ALLOWLIST_PATHS = [".quest/large-files.allow", "sh/large-files.allow"] as const;

const SKIP_DIRS = new Set([".git", "node_modules", "target", "dist", ".direnv", ".worktrees", ".tmp", ".venv"]);

/** A single static hygiene finding. */
export interface LintFinding {
	readonly path: string;
	readonly line?: number;
	readonly message: string;
}

/** Format a finding as `path:line: message` or `path: message`. */
export function formatLintFinding(finding: LintFinding): string {
	return finding.line !== undefined
		? `${finding.path}:${finding.line}: ${finding.message}`
		: `${finding.path}: ${finding.message}`;
}

/** List tracked and untracked-unignored regular files relative to `root`, using git when available. */
function listFiles(root: string): string[] {
	try {
		const raw = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
		return raw
			.split("\0")
			.filter(Boolean)
			.filter((rel) => {
				try {
					const stat = lstatSync(join(root, rel));
					return stat.isFile() && !stat.isSymbolicLink();
				} catch {
					return false;
				}
			})
			.sort();
	} catch {
		const out: string[] = [];
		const walk = (dir: string, prefix: string) => {
			for (const entry of readdirSync(dir).sort()) {
				if (SKIP_DIRS.has(entry)) continue;
				const full = join(dir, entry);
				const rel = prefix ? `${prefix}/${entry}` : entry;
				const stat = lstatSync(full);
				if (stat.isSymbolicLink()) continue;
				if (stat.isDirectory()) walk(full, rel);
				else if (stat.isFile()) out.push(rel);
			}
		};
		walk(root, "");
		return out;
	}
}

/** Match git's binary heuristic: a NUL byte in the first 8 KiB marks a binary file. */
function isBinary(buffer: Buffer): boolean {
	const end = Math.min(buffer.length, 8192);
	for (let i = 0; i < end; i++) if (buffer[i] === 0) return true;
	return false;
}

/** Whether `rel` is a regular file under `root` whose every parent is a real directory, so reading it never leaves the checkout. */
function isPlainPath(root: string, rel: string): boolean {
	const parts = rel.split("/");
	for (let i = 1; i <= parts.length; i++) {
		const stat = lstatSync(join(root, ...parts.slice(0, i)));
		if (i < parts.length ? !stat.isDirectory() : !stat.isFile()) return false;
	}
	return true;
}

/** Parse a `large-files.allow` file (`<path> <reason>`, `#` comments), reporting malformed entries. */
function readAllowlist(root: string, findings: LintFinding[]): { path: string | null; allowed: Map<string, number> } {
	const allowPath = ALLOWLIST_PATHS.find((candidate) => existsSync(join(root, candidate))) ?? null;
	const allowed = new Map<string, number>();
	if (allowPath === null) return { path: null, allowed };
	// Never follow a symlink out of the checkout: malformed-entry diagnostics echo the file's text into gate logs.
	if (!isPlainPath(root, allowPath)) {
		findings.push({
			path: allowPath,
			message: "must be a regular file reached through real directories (no symlinks)",
		});
		return { path: allowPath, allowed };
	}
	const raw = readFileSync(join(root, allowPath), "utf8");
	raw.split(/\r?\n/).forEach((line, index) => {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) return;
		const match = /^(\S+)(?:\s+(.+))?$/.exec(trimmed);
		if (!match) return;
		const [, file, reason] = match;
		if (!reason || reason.trim() === "") {
			findings.push({ path: allowPath, line: index + 1, message: `${file} needs a reason` });
			return;
		}
		allowed.set(file!, index + 1);
	});
	return { path: allowPath, allowed };
}

/**
 * Replace Rust comments (and optionally string interiors) with spaces while preserving line numbers.
 * Preserving newlines lets every regex match map directly back to its 1-based line number.
 */
function maskRust(source: string, maskStrings: boolean): string {
	const chars = Array.from(source);
	const blank = (from: number, to: number) => {
		for (let k = from; k < to; k++) if (chars[k] !== "\n") chars[k] = " ";
	};
	let i = 0;
	while (i < chars.length) {
		const ch = chars[i]!;
		const next = chars[i + 1];
		// Line comment
		if (ch === "/" && next === "/") {
			const start = i;
			while (i < chars.length && chars[i] !== "\n") i++;
			blank(start, i);
			continue;
		}
		// Nested block comment
		if (ch === "/" && next === "*") {
			const start = i;
			i += 2;
			let depth = 1;
			while (i < chars.length && depth > 0) {
				if (chars[i] === "/" && chars[i + 1] === "*") {
					depth++;
					i += 2;
				} else if (chars[i] === "*" && chars[i + 1] === "/") {
					depth--;
					i += 2;
				} else {
					i++;
				}
			}
			blank(start, i);
			continue;
		}
		// Raw string literal: r#"..."# or br#"..."# or cr#"..."#
		if (
			(ch === "r" || ((ch === "b" || ch === "c") && next === "r")) &&
			(i === 0 || !/[A-Za-z0-9_]/.test(chars[i - 1]!))
		) {
			let j = ch === "r" ? i + 1 : i + 2;
			let hashes = 0;
			while (j < chars.length && chars[j] === "#") {
				hashes++;
				j++;
			}
			if (chars[j] === '"') {
				const bodyStart = j + 1;
				j++;
				while (j < chars.length) {
					if (chars[j] === '"') {
						let close = 0;
						while (close < hashes && chars[j + 1 + close] === "#") close++;
						if (close === hashes) {
							if (maskStrings) blank(bodyStart, j);
							j += 1 + hashes;
							break;
						}
					}
					j++;
				}
				i = j;
				continue;
			}
		}
		// Char or byte-char literal (e.g. `'"'`, `b'"'`, `'\''`, `'\u{22}'`), without misreading lifetimes like `'a`.
		if (ch === "'") {
			let j = i + 1;
			if (chars[j] === "\\") {
				j++;
				if (chars[j] === "u" && chars[j + 1] === "{") {
					j += 2;
					while (j < chars.length && /[0-9a-fA-F_]/.test(chars[j]!)) j++;
					if (chars[j] === "}") j++;
				} else if (chars[j] === "x") {
					j += 3;
				} else if (j < chars.length && chars[j] !== "\n") {
					j++;
				}
			} else if (j < chars.length && chars[j] !== "'" && chars[j] !== "\n" && chars[j] !== "\r") {
				j++;
			}
			if (chars[j] === "'") {
				if (maskStrings) blank(i + 1, j);
				i = j + 1;
				continue;
			}
		}
		// Normal string literal
		if (ch === '"') {
			const bodyStart = i + 1;
			i++;
			while (i < chars.length) {
				if (chars[i] === "\\") {
					i += 2;
					continue;
				}
				if (chars[i] === '"') {
					if (maskStrings) blank(bodyStart, i);
					i++;
					break;
				}
				i++;
			}
			continue;
		}
		i++;
	}
	return chars.join("");
}

/** Find character spans of balanced `include!(...)`, `include_str!(...)`, and `include_bytes!(...)` invocations. */
function includeMacroSpans(code: string): [number, number][] {
	const spans: [number, number][] = [];
	const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
	const pattern = /\binclude(?:_str|_bytes)?!\s*([(\[{])/g;
	for (const match of code.matchAll(pattern)) {
		const open = match[1]!;
		const close = pairs[open]!;
		const start = match.index!;
		let i = start + match[0].length;
		let depth = 1;
		while (i < code.length && depth > 0) {
			if (code[i] === open) depth++;
			else if (code[i] === close) depth--;
			i++;
		}
		spans.push([start, i]);
	}
	return spans;
}

/** 1-based line number of character offset `offset` in `text`. */
function lineOf(text: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset; i++) if (text[i] === "\n") line++;
	return line;
}

/** An inline `// quest-lint: allow <reason>` comment, which suppresses Rust findings on its own and the next line. */
const RUST_ALLOW = /\/\/\s*quest-lint:\s*allow\b(.*)$/;

function lintRustSource(rel: string, text: string, all: LintFinding[]): void {
	const noCommentsOrStrings = maskRust(text, true);
	const noComments = maskRust(text, false);
	const sourceLines = text.split(/\r?\n/);
	const allowed = (line: number) =>
		[line, line - 1].some((at) => {
			const match = RUST_ALLOW.exec(sourceLines[at - 1] ?? "");
			return match !== null && match[1]!.trim() !== "";
		});
	const findings: LintFinding[] = [];
	sourceLines.forEach((line, index) => {
		const match = RUST_ALLOW.exec(line);
		if (match && match[1]!.trim() === "")
			all.push({ path: rel, line: index + 1, message: "`quest-lint: allow` needs a reason" });
	});

	for (const match of noCommentsOrStrings.matchAll(/\bdoc\s*\([^)]*\bhidden\b/g)) {
		findings.push({
			path: rel,
			line: lineOf(noCommentsOrStrings, match.index!),
			message:
				"#[doc(hidden)] is forbidden; make the item private, delete it, or document it (or justify it with `// quest-lint: allow <reason>`)",
		});
	}

	const includeSpans = includeMacroSpans(noCommentsOrStrings);
	for (const match of noComments.matchAll(/\benv!\s*\(\s*"CARGO_MANIFEST_DIR"\s*\)/g)) {
		const idx = match.index!;
		if (includeSpans.some(([start, end]) => idx >= start && idx < end)) continue;
		findings.push({
			path: rel,
			line: lineOf(noComments, idx),
			message:
				'env!("CARGO_MANIFEST_DIR") bakes the checkout path into the build and busts shared caches; read std::env::var_os("CARGO_MANIFEST_DIR") at run time',
		});
	}

	// Flag free or path-qualified `set_var`/`remove_var` calls (excluding `.set_var(` method calls).
	for (const match of noCommentsOrStrings.matchAll(/(^|[^A-Za-z0-9_.])(set_var|remove_var)\s*\(/g)) {
		const idx = match.index! + match[1]!.length;
		findings.push({
			path: rel,
			line: lineOf(noCommentsOrStrings, idx),
			message:
				"do not mutate the process environment (set_var/remove_var); pass values down or spawn a child process",
		});
	}
	all.push(...findings.filter((finding) => !allowed(finding.line!)));
}

/**
 * Run all static repo hygiene and config invariant checks on `root`.
 * Language-specific checks auto-enable from root manifests.
 */
export function lintRepo(root: string): LintFinding[] {
	const repo = repoCheckout(root);
	const detected = detectRepo(repo);
	const findings: LintFinding[] = [];

	for (const message of [...configDriftFindings(repo), ...configInvariantFindings(repo)]) {
		const colon = message.indexOf(": ");
		if (colon > 0) findings.push({ path: message.slice(0, colon), message: message.slice(colon + 2) });
		else findings.push({ path: ".", message });
	}

	const { path: allowPath, allowed } = readAllowlist(root, findings);
	const files = listFiles(root);
	const matchedAllowed = new Set<string>();

	for (const rel of files) {
		const full = join(root, rel);
		const buffer = readFileSync(full);
		const ext = extname(rel).toLowerCase();
		const compiled = COMPILED_EXTENSIONS.has(ext);
		if (compiled) {
			findings.push({
				path: rel,
				message: `compiled binary artifact (${ext}) must not be committed`,
			});
			continue;
		}
		const binary = isBinary(buffer);
		if (binary) {
			if (buffer.length > LARGE_BINARY_LIMIT) {
				if (allowed.has(rel)) {
					matchedAllowed.add(rel);
				} else {
					findings.push({
						path: rel,
						message: `binary file is ${buffer.length} bytes (over the ${LARGE_BINARY_LIMIT}-byte cap); recompress it or allowlist it with a reason in ${allowPath ?? ALLOWLIST_PATHS[0]}`,
					});
				}
			}
			continue;
		}

		const text = buffer.toString("utf8");
		const fileLines = text.split(/\r?\n/);

		if (!rel.endsWith(".lock")) {
			fileLines.forEach((line, index) => {
				if (line.includes(EM_DASH)) {
					findings.push({
						path: rel,
						line: index + 1,
						message: "em dash is forbidden; use a comma, colon, parentheses, or separate sentences",
					});
				}
			});
		}

		if (detected.rust && ext === ".rs") {
			lintRustSource(rel, text, findings);
		}
	}

	if (allowPath !== null) {
		for (const [entry, line] of allowed) {
			if (!matchedAllowed.has(entry)) {
				findings.push({
					path: allowPath,
					line,
					message: `${entry} is not an oversized binary fixture, so remove this stale entry`,
				});
			}
		}
	}

	if (detected.rust) {
		const cargo = repo.read("Cargo.toml");
		cargo.split(/\r?\n/).forEach((line, index) => {
			if (/^\s*\[patch(?:\.|])/.test(line)) {
				findings.push({
					path: "Cargo.toml",
					line: index + 1,
					message:
						"tracked [patch] overrides are forbidden; test unpublished dependencies with untracked `cargo --config 'patch.crates-io.<crate>.path=\"...\"'`",
				});
			}
		});
		if (repo.stat(".cargo/config.toml") === "file") {
			repo.read(".cargo/config.toml")
				.split(/\r?\n/)
				.forEach((line, index) => {
					if (/^\s*paths\s*=/.test(line)) {
						findings.push({
							path: ".cargo/config.toml",
							line: index + 1,
							message: "tracked .cargo/config.toml `paths` overrides are forbidden",
						});
					}
				});
		}
	}

	return findings;
}
