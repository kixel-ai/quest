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

/** Compiled artifact extensions that should never be committed unless explicitly allowlisted. */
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

/** Parse a `large-files.allow` file (`<path> <reason>`, `#` comments), reporting malformed entries. */
function readAllowlist(root: string, findings: LintFinding[]): { path: string | null; allowed: Map<string, number> } {
	const allowPath = ALLOWLIST_PATHS.find((candidate) => existsSync(join(root, candidate))) ?? null;
	const allowed = new Map<string, number>();
	if (allowPath === null) return { path: null, allowed };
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
		const binary = compiled || isBinary(buffer);

		if (binary) {
			const oversized = buffer.length > LARGE_BINARY_LIMIT;
			if (compiled || oversized) {
				if (allowed.has(rel)) {
					matchedAllowed.add(rel);
				} else if (compiled) {
					findings.push({
						path: rel,
						message: `compiled binary artifact (${ext}) should not be committed; remove it or allowlist it with a reason in ${allowPath ?? ALLOWLIST_PATHS[0]}`,
					});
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
			fileLines.forEach((line, index) => {
				if (/\bdoc\s*\([^)]*hidden/.test(line)) {
					findings.push({
						path: rel,
						line: index + 1,
						message: "#[doc(hidden)] is forbidden; make the item private, delete it, or document it",
					});
				}
				if (/env!\s*\(\s*"CARGO_MANIFEST_DIR"/.test(line) && !line.includes("include!")) {
					findings.push({
						path: rel,
						line: index + 1,
						message:
							'env!("CARGO_MANIFEST_DIR") bakes the checkout path into the build and busts shared caches; read std::env::var_os("CARGO_MANIFEST_DIR") at run time',
					});
				}
				if (/(^|[^A-Za-z0-9_])(set_var|remove_var)\s*\(/.test(line)) {
					findings.push({
						path: rel,
						line: index + 1,
						message:
							"do not mutate the process environment (set_var/remove_var); pass values down or spawn a child process",
					});
				}
			});
		}
	}

	if (allowPath !== null) {
		for (const [entry, line] of allowed) {
			if (!matchedAllowed.has(entry)) {
				findings.push({
					path: allowPath,
					line,
					message: `${entry} is not an oversized binary or compiled artifact, so remove this stale entry`,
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
