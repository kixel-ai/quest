// Read and validate the manifest without loading the test runner.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Host } from "@kixel-ai/quest-core/doc";
import { loadQuestManifest } from "@kixel-ai/quest-core/manifest-parse";
import { MANIFEST_FILE, type Manifest, type ManifestTask, type ReadFile } from "@kixel-ai/quest-core/manifest-types";
import { unkeyedRun } from "@kixel-ai/quest-core/manifest-validate";
import { miseProblem } from "./mise-problem";
/** The operating system `platform` names, as a manifest's `os` writes it. */
export function nativeOs(platform: NodeJS.Platform = process.platform): Host {
	if (platform === "linux") return "linux";
	if (platform === "darwin") return "macos";
	if (platform === "win32") return "windows";
	throw new Error(`quest test supports linux, macos, and windows, not ${platform}`);
}

/** How to read a file of the working tree at `top` by its path from there, without following a symlink. */
export function workingTree(top: string): ReadFile {
	return (path) => {
		let file = top;
		const parts = path.split("/");
		for (const [index, part] of parts.entries()) {
			file = join(file, part);
			const stat = lstatSync(file, { throwIfNoEntry: false });
			if (stat === undefined) return null;
			if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return { kind: "link" };
		}
		return { kind: "file", text: readFileSync(file, "utf8") };
	};
}

/** The manifest `read` finds, and every problem with it, or null when there is none. */
export function parseRoot(read: ReadFile): { manifest: Manifest | null; problems: string[] } | null {
	if (read(MANIFEST_FILE) === null) return null;
	const parsed = loadQuestManifest(read);
	return parsed.ok ? { manifest: parsed.manifest, problems: [] } : { manifest: null, problems: parsed.problems };
}

/** What the manifest `read` finds declares that cannot do what it asks, though it stays valid. */
export function manifestWarnings(read: ReadFile): string[] {
	return (parseRoot(read)?.manifest?.tasks ?? []).flatMap((task) => {
		const unkeyed = task.cache === false ? null : unkeyedRun(task);
		return unkeyed === null ? [] : [`${MANIFEST_FILE}: warning: ${task.name} is never cached, since ${unkeyed}`];
	});
}

/** The working tree's manifest, or null when there is none, failing with every problem it has. */
export function rootManifest(top: string): Manifest | null {
	const parsed = parseRoot(workingTree(top));
	if (parsed === null) return null;
	if (parsed.manifest === null) throw new Error(parsed.problems.join("\n"));
	return parsed.manifest;
}

/** The working tree's manifest, failing when there is none or with every problem it has. */
export function readManifest(top: string): Manifest {
	const manifest = rootManifest(top);
	if (manifest === null) throw new Error(`no ${MANIFEST_FILE} at ${top}`);
	return manifest;
}

/**
 * Why `tasks` cannot run with the root flake.nix `read` finds: Nix tasks need one, as a regular file, since a commit
 * holds a symlink only as its target's path and a dangling one is no flake.
 */
const using = (tasks: ManifestTask[], toolchain: ManifestTask["toolchain"]) =>
	tasks.filter((task) => task.toolchain === toolchain).map((task) => task.name);

export function toolchainProblem(read: ReadFile, tasks: ManifestTask[]): string | null {
	const nix = using(tasks, "nix");
	if (nix.length === 0) return null;
	const flake = read("flake.nix");
	if (flake?.kind === "file") return null;
	const missing = flake === null ? "there is no flake.nix" : "flake.nix is a symlink, not a regular file";
	return `${MANIFEST_FILE}: ${nix.join(", ")} run in the Nix dev shell, but ${missing}; set nix = false on a task that runs without Nix`;
}

/** The Nix binary cache Kixel Quest serves, which a repository using its caches substitutes from. */
export const NIX_CACHE = "https://nix.kixel.quest";

/** The public key Kixel Quest signs the public cache's paths with, which a repository using its caches trusts. */
export const NIX_CACHE_KEY = "nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=";

/** A Nix token: a name, a string's literal text (interpolations left out), a path, or one punctuation character. */
type NixToken = { kind: "name" | "string" | "path" | "punct"; text: string };

/**
 * A path literal at the start of the text, such as `./in/default.nix`, `~/x`, or `<nixpkgs>`, or the part of an
 * interpolated one, such as `./profiles/${name}-in`, before its first `${`.
 */
const NIX_PATH = /^(?:<[\w.+/-]+>|(?:~|[\w.+-]*)(?:\/[\w.+-]+)+\/?|(?:~|[\w.+-]*)(?:\/[\w.+-]+)*\/(?=\$\{))/;

/** The tokens of Nix source outside comments; an interpolation's code yields none. */
function nixTokens(source: string): NixToken[] {
	const tokens: NixToken[] = [];
	let i = 0;
	/** Code up to the `}` that closes an interpolation, or the end; `emit` is false inside one. */
	const code = (emit: boolean, interpolation: boolean): void => {
		let depth = 0;
		while (i < source.length) {
			const c = source[i]!;
			if (/\s/.test(c)) i++;
			else if (c === "#") i = source.indexOf("\n", i) < 0 ? source.length : source.indexOf("\n", i);
			else if (source.startsWith("/*", i))
				i = source.indexOf("*/", i + 2) < 0 ? source.length : source.indexOf("*/", i + 2) + 2;
			else if (c === '"' || source.startsWith("''", i)) {
				const text = string(c === '"' ? '"' : "''");
				if (emit) tokens.push({ kind: "string", text });
			} else if (NIX_PATH.test(source.slice(i, i + 4096))) {
				const start = i;
				i += NIX_PATH.exec(source.slice(i, i + 4096))![0].length;
				// An interpolated path runs on through each `${...}` and the path characters after it.
				while (source[start] !== "<" && source.startsWith("${", i)) {
					i += 2;
					code(false, true);
					i += /^[\w.+/-]*/.exec(source.slice(i, i + 4096))![0].length;
				}
				if (emit) tokens.push({ kind: "path", text: source.slice(start, i) });
			} else if (/[A-Za-z_]/.test(c)) {
				const name = /^[A-Za-z_][\w'-]*/.exec(source.slice(i))![0];
				i += name.length;
				if (emit) tokens.push({ kind: "name", text: name });
			} else {
				i++;
				if (c === "{") depth++;
				else if (c === "}" && interpolation && depth-- === 0) return;
				if (emit) tokens.push({ kind: "punct", text: c });
			}
		}
	};
	/** A string from its opening quote, returning its literal text. */
	const string = (quote: '"' | "''"): string => {
		i += quote.length;
		let text = "";
		while (i < source.length) {
			if (quote === '"' && source[i] === "\\") {
				text += source[i + 1] ?? "";
				i += 2;
			} else if (quote === "''" && /^''['$\\]/.test(source.slice(i, i + 3))) {
				text += source[i + 2];
				i += 3;
			} else if (source.startsWith(quote, i)) {
				i += quote.length;
				return text;
			} else if (source.startsWith("${", i)) {
				i += 2;
				code(false, true);
			} else text += source[i++];
		}
		return text;
	};
	code(true, false);
	return tokens;
}

/**
 * The values flake.nix's `nixConfig` lists for `setting`, such as `substituters`, as a block or dotted keys and as lists
 * or space-separated strings, and the key Nix keeps them under. Nix applies `nixConfig` in key order, so `<setting>`,
 * when present, replaces what `extra-<setting>` added; otherwise `extra-<setting>`'s values count. Nix reads
 * `nixConfig` only at the top of the file's attribute set, so one anywhere else counts for nothing.
 */
function nixSetting(flake: string, setting: string): { key: string; values: string[] } {
	const tokens = nixTokens(flake);
	let p = 0;
	const at = (text: string) => tokens[p]?.kind === "punct" && tokens[p]!.text === text;
	/**
	 * Skip a binding's value through its `;`, over every bracket, `let` ... `in`, and each `with` or `assert` and the
	 * `;` that ends it at its own depth.
	 */
	const skip = () => {
		const pending: number[] = [];
		for (let depth = 0; p < tokens.length; p++) {
			const { kind, text } = tokens[p]!;
			if (kind === "name") {
				if (text === "let") depth++;
				else if (text === "in") depth--;
				else if (text === "with" || text === "assert") pending.push(depth);
			} else if (kind === "punct") {
				if ("{[(".includes(text)) depth++;
				else if ("}])".includes(text)) depth--;
				else if (text === ";" && pending.at(-1) === depth) pending.pop();
				else if (text === ";" && depth === 0) break;
			}
		}
		p++;
	};
	/** A binding's attribute path through its `=`, or null for anything else, such as `inherit`. */
	const path = (): string[] | null => {
		const names: string[] = [];
		while (tokens[p]?.kind === "name" || tokens[p]?.kind === "string") {
			names.push(tokens[p++]!.text);
			if (!at(".")) break;
			p++;
		}
		if (names.length === 0 || names[0] === "inherit" || !at("=")) return null;
		p++;
		return names;
	};
	let base: string[] | null = null;
	const extra: string[] = [];
	const effective = () => (base === null ? { key: `extra-${setting}`, values: extra } : { key: setting, values: base });
	/** A binding's value, if it is the setting's list, then the rest of the binding. */
	const value = (key: string | undefined) => {
		if (key === setting || key === `extra-${setting}`) {
			if (key === setting) base ??= [];
			const found = key === setting ? base! : extra;
			if (tokens[p]?.kind === "string") found.push(...tokens[p]!.text.split(/\s+/));
			else if (at("[")) {
				for (p++; p < tokens.length && !at("]"); p++) if (tokens[p]!.kind === "string") found.push(tokens[p]!.text);
				p++;
			}
		}
		skip();
	};
	if (!at("{")) return effective();
	p++;
	while (p < tokens.length && !at("}")) {
		const names = path();
		if (names === null) skip();
		else if (names[0] !== "nixConfig") skip();
		else if (names.length > 1) value(names[1]);
		else if (!at("{")) skip();
		else {
			p++;
			while (p < tokens.length && !at("}")) {
				const inner = path();
				if (inner === null) skip();
				else value(inner[0]);
			}
			p++;
			skip();
		}
	}
	return effective();
}

/** Why `flake` does not substitute from the cache `feature` uses, or null when its `nixConfig` lists it and trusts its key. */
function cacheProblem(flake: string, feature: string): string | null {
	const missing = (value: string, key: string) =>
		`${MANIFEST_FILE}: ${feature} uses Kixel Quest's Nix cache, so flake.nix's nixConfig must list ${value} in ${key}`;
	const substituters = nixSetting(flake, "substituters");
	if (!substituters.values.some((url) => url.replace(/\/$/, "") === NIX_CACHE))
		return missing(NIX_CACHE, substituters.key);
	const keys = nixSetting(flake, "trusted-public-keys");
	return keys.values.includes(NIX_CACHE_KEY) ? null : missing(NIX_CACHE_KEY, keys.key);
}

/**
 * What `quest check` and `quest pr land` report about a repository's quest.toml, if it has one, read with `read`. Only
 * the features it declares need anything of Nix: a Nix command, `[repo] shell`, or `[repo] cache` a regular root
 * flake.nix, and `[repo] cache`, or `[repo] task_cache` beside any of those, one substituting from Kixel Quest's cache.
 */
export function manifestProblems(read: ReadFile): string[] {
	const parsed = parseRoot(read);
	if (parsed === null) return [];
	if (parsed.manifest === null) return parsed.problems;
	const { repo, fmt, tasks, land } = parsed.manifest;
	const users = (toolchain: ManifestTask["toolchain"]) => [
		...using(tasks, toolchain),
		...(fmt?.toolchain === toolchain ? ["[fmt]"] : []),
	];
	const mise = miseProblem(read, users("mise"));
	const problems = mise === null ? [] : [mise];
	for (const check of land.landingChecks) {
		const path = `.github/workflows/${check.workflow}`;
		if (read(path)?.kind !== "file")
			problems.push(
				`${MANIFEST_FILE}: [land.landing_checks.${check.name}] workflow: expected a regular file at ${path}`,
			);
	}
	const nix = users("nix");
	const features = [...nix];
	if (repo.shell.length > 0) features.push("[repo] shell");
	if (repo.cache.length > 0) features.push("[repo] cache");
	if (features.length === 0) return problems;
	const flake = read("flake.nix");
	if (flake?.kind !== "file") {
		const missing = flake === null ? "there is no flake.nix" : "flake.nix is a symlink, not a regular file";
		const fix = nix.length > 0 ? `; set nix = false on ${nix.join(", ")} to run without Nix` : "";
		return [...problems, `${MANIFEST_FILE}: Nix is needed by ${features.join(", ")}, but ${missing} at its root${fix}`];
	}
	const cached = repo.cache.length > 0 ? "[repo] cache" : repo.taskCache !== null ? "[repo] task_cache" : null;
	const problem = cached === null ? null : cacheProblem(flake.text, cached);
	return problem === null ? problems : [...problems, problem];
}
