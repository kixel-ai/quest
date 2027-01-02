// On-demand context packs (`quest context <pack>`), and the primary language
// packs `quest hook` adds once at session start for the manifests a checkout's
// root holds.

import { lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import ci from "../../assets/context/ci.md";
import nix from "../../assets/context/nix.md";
import perf from "../../assets/context/perf.md";
import python from "../../assets/context/python.md";
import rust from "../../assets/context/rust.md";
import ts from "../../assets/context/ts.md";
import uniffi from "../../assets/context/uniffi.md";
import review from "../../assets/REVIEW.md";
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
