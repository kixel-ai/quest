// On-demand context packs (`quest context <pack>`), and the primary language
// packs `quest hook` adds once at session start for the manifests a checkout's
// root holds.

import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

import ci from "../../assets/context/ci.md";
import nix from "../../assets/context/nix.md";
import perf from "../../assets/context/perf.md";
import python from "../../assets/context/python.md";
import rattle from "../../assets/context/rattle.md";
import rust from "../../assets/context/rust.md";
import ts from "../../assets/context/ts.md";
import uniffi from "../../assets/context/uniffi.md";
import review from "../../assets/REVIEW.md";
import { git } from "../sys/git";
import { guideSections } from "./skills";

/** Shared base review rules loaded by `quest review` before a repository's own `REVIEW.md`. */
export const REVIEW: string = review;

/** One on-demand context pack: its name, summary, and Markdown rules. */
interface ContextPack {
	readonly name: string;
	readonly description: string;
	readonly body: string;
	/** For a primary language pack, the root manifests that mark a checkout as using it. */
	readonly manifests?: readonly string[];
}

/** Every context pack Quest ships, sorted by name. */
export const CONTEXT_PACKS: readonly ContextPack[] = [
	{ name: "ci", description: "GitHub Actions workflows, quest.toml, permissions, and pinning", body: ci },
	{
		name: "nix",
		description: "Nix dev shells, builds, VM tests, and installing tools",
		body: nix,
		manifests: ["flake.nix"],
	},
	{ name: "perf", description: "Hardware-limit optimization, benchmark vetting, and hillclimbing", body: perf },
	{
		name: "pr",
		description: "Pull request hygiene, review records, and culprit attribution",
		body: guideSections(["PR hygiene"]),
	},
	{
		name: "prompting",
		description: "Writing and trimming agent instructions and skills",
		body: guideSections(["Prompting"]),
	},
	{
		name: "python",
		description: "Python uv workspaces, ruff, pyright, and pytest",
		body: python,
		manifests: ["pyproject.toml"],
	},
	{
		name: "rattle",
		description: "Rattle/Snek proving tiers, OOM atomicity, MIR freshness, and upstream filing",
		body: rattle,
		manifests: ["snek.toml"],
	},
	{ name: "review", description: "Shared adversarial code review rules", body: review },
	{
		name: "rust",
		description: "Rust crate conventions, kio, klaw/proofs, swole, and testing",
		body: rust,
		manifests: ["Cargo.toml"],
	},
	{
		name: "ts",
		description: "TypeScript/Bun packaging, teardown, and model checks",
		body: ts,
		manifests: ["package.json", "tsconfig.json"],
	},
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

/** The primary language packs whose manifests the checkout at `root` holds at its root, joined, or "" for none. */
export function languageContext(root: string): string {
	const found = CONTEXT_PACKS.filter((pack) =>
		pack.manifests?.some((file) => statSync(join(root, file), { throwIfNoEntry: false })?.isFile()),
	);
	return found.length === 0 ? "" : contextPacks(found.map((pack) => pack.name));
}

/** Hard ceiling for the SessionStart nested `AGENTS.md` index so large trees stay well under `CONTEXT_LIMIT`. */
export const NESTED_MAX_CHARS = 1_800;
const NESTED_MAX_FILES = 24;
const NESTED_SUMMARY_CHARS = 120;
const NESTED_READ_BYTES = 2_048;

/** Read at most `NESTED_READ_BYTES` from a regular file and extract a sanitized one-line scope summary. */
function nestedSummary(path: string): string {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buffer = Buffer.alloc(NESTED_READ_BYTES);
		const read = readSync(fd, buffer, 0, buffer.length, 0);
		const text = buffer
			.subarray(0, read)
			.toString("utf8")
			.replace(/^\uFEFF/, "")
			.replaceAll("\r\n", "\n");
		let body = text;
		if (text.startsWith("---\n")) {
			const end = text.indexOf("\n---", 4);
			if (end === -1) return "";
			const front = text.slice(4, end);
			const match = /^(?:description|summary):[ \t]*(.+)$/im.exec(front);
			if (match) {
				const raw = match[1]!.trim().replace(/^["']|["']$/g, "");
				if (raw !== "" && !/^[|>][-+]?$/.test(raw)) return cleanSummary(raw);
			}
			const after = text.indexOf("\n", end + 4);
			body = after === -1 ? "" : text.slice(after + 1);
		}
		// Strip HTML comments (including multi-line blocks and any unclosed comment) before scanning prose.
		body = body.replace(/<!--[\s\S]*?-->/g, "").replace(/<!--[\s\S]*$/, "");
		for (const raw of body.split("\n")) {
			const line = raw.trim();
			if (line === "" || line.startsWith("#") || line.startsWith("```") || /^(?:-{3,}|\*{3,}|_{3,})$/.test(line))
				continue;
			return cleanSummary(line.replace(/^(?:[-*+]|\d+\.)\s+/, ""));
		}
		return "";
	} catch {
		return "";
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function cleanSummary(raw: string): string {
	const text = raw
		.replace(/\p{Cc}/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	const chars = Array.from(text);
	if (chars.length <= NESTED_SUMMARY_CHARS) return text;
	return `${chars
		.slice(0, NESTED_SUMMARY_CHARS - 1)
		.join("")
		.trimEnd()}…`;
}

/**
 * Compact one-line-per-file index of nested `AGENTS.md` files under a Git checkout at `root`, delegating ignore rules,
 * submodules, and arbitrary nesting to `git ls-files` and skipping symlinks, or "" outside a checkout or when none
 * exist. Runs once at session start with zero per-edit hooks.
 */
export function nestedInstructionsContext(root: string): string {
	if (!existsSync(join(root, ".git"))) return "";
	let listed: string;
	try {
		const result = git(
			root,
			["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":(glob)**/AGENTS.md"],
			{ allowFailure: true, hooks: false },
		);
		if (result.status !== 0) return "";
		listed = result.stdout;
	} catch {
		return "";
	}
	const found: string[] = [];
	for (const rel of listed.split("\0")) {
		if (rel === "" || rel === "AGENTS.md") continue;
		try {
			if (lstatSync(join(root, rel)).isFile()) found.push(rel);
		} catch {
			// Deleted on disk or unreadable.
		}
	}
	if (found.length === 0) return "";
	found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const header = "## Nested AGENTS.md\n\nRead matching files before editing under their directory:\n";
	const lines: string[] = [];
	let used = header.length;
	const overflowReserve = 52;
	for (let i = 0; i < found.length; i++) {
		if (lines.length >= NESTED_MAX_FILES) break;
		const rel = found[i]!;
		const summary = nestedSummary(join(root, rel));
		const line = summary === "" ? `- \`${rel}\`` : `- \`${rel}\` — ${summary}`;
		const remainingAfter = found.length - (i + 1);
		const reserve = remainingAfter > 0 ? overflowReserve : 0;
		if (used + line.length + 1 + reserve > NESTED_MAX_CHARS) break;
		lines.push(line);
		used += line.length + 1;
	}
	const omitted = found.length - lines.length;
	if (omitted > 0) lines.push(`- … (+${omitted} more; search for AGENTS.md)`);
	return `${header}${lines.join("\n")}\n`;
}

// The same exceptions must reach standalone skills that don't load Merge picks.
const humanOnly = guideSections(["Merge picks"])
	.split("\n- ")
	.find((item) => item.startsWith("**Human-only decisions** "));
if (!humanOnly) throw new Error("Merge picks must list human-only decisions");

/** The one repository-specific note needed when the base delegates decisions to the orchestrator. */
export function repositoryContext(root: string): string {
	try {
		const file = lstatSync(join(root, "quest.toml"), { throwIfNoEntry: false });
		if (file === undefined || !file.isFile()) return "";
		const text = readFileSync(join(root, "quest.toml"), "utf8");
		const section = /^\s*\[repo\]\s*$/m.exec(text);
		if (section === null) return "";
		const rest = text.slice(section.index + section[0].length);
		const next = /^\s*\[[^\]]+\]\s*$/m.exec(rest)?.index ?? rest.length;
		const repo = rest.slice(0, next);
		return /^\s*decisions\s*=\s*["']orchestrator["']\s*(?:#.*)?$/m.test(repo)
			? "This repository uses orchestrator decisions. Except for human-only decisions, settle consequential choices via `quest models <size> --role advice` and record them as `Orchestrator:` instead of prompting the user. " +
					"Prefer clean refactors over permanent compatibility shims. Follow any deployed expand-contract or live-fleet rollout rules in AGENTS.md. " +
					humanOnly
			: "";
	} catch {
		return "";
	}
}
