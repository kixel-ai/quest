import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { logDirectory } from "../../pr/waits";
import { lockedSync, saveText } from "../../sys/state-io";
import { CONTEXT_LIMIT } from "./shared";

const MAX_DEPTH = 32;
const MAX_FILE_BYTES = 16_384;
const MAX_CONTEXT_BYTES = Math.floor(CONTEXT_LIMIT * 0.7);
const MAX_WARNING_BYTES = CONTEXT_LIMIT - MAX_CONTEXT_BYTES - 500;
const STATE_AGE = 90 * 24 * 3_600_000;
const SWEEP = 24 * 3_600_000;

const TOOL_PATHS: Readonly<Record<string, readonly string[]>> = {
	Edit: ["file_path", "path"],
	Write: ["file_path", "path"],
	MultiEdit: ["file_path", "path"],
	NotebookEdit: ["notebook_path", "file_path", "path"],
};

const stateFile = (env: NodeJS.ProcessEnv, harness: string, session: string) =>
	join(
		logDirectory("nested-agents", env),
		`${createHash("sha256").update(`${harness}\0${session}`).digest("hex").slice(0, 32)}.json`,
	);

const inside = (root: string, value: string): boolean => {
	const rel = relative(root, value);
	return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
};

function warning(text: string): string {
	return `quest: nested AGENTS.md ${text}`;
}

function parseSeen(file: string): Set<string> {
	if (!existsSync(file)) return new Set();
	const value: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (!Array.isArray(value) || !value.every((path) => typeof path === "string"))
		throw new Error(`malformed nested AGENTS.md state: ${file}`);
	return new Set(value);
}

function sweepState(env: NodeJS.ProcessEnv, now: number): void {
	const dir = logDirectory("nested-agents", env);
	if (!existsSync(dir)) return;
	const marker = join(dir, ".swept");
	if (now - (statSync(marker, { throwIfNoEntry: false })?.mtimeMs ?? 0) <= SWEEP) return;
	lockedSync(`${marker}.lock`, "nested AGENTS.md state sweep", () => {
		const current = statSync(marker, { throwIfNoEntry: false });
		if (current && now - current.mtimeMs <= SWEEP) return;
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			const file = join(dir, name);
			const kept = statSync(file, { throwIfNoEntry: false });
			if (kept && now - kept.mtimeMs > STATE_AGE) rmSync(file, { force: true });
		}
		writeMarker(marker, now);
	});
}

function writeMarker(file: string, now: number): void {
	writeFileSync(file, "", { mode: 0o600 });
	utimesSync(file, now / 1000, now / 1000);
}

function withSeen<T>(env: NodeJS.ProcessEnv, harness: string, session: string, update: (seen: Set<string>) => T): T {
	sweepState(env, Date.now());
	const file = stateFile(env, harness, session);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	return lockedSync(`${file}.lock`, "nested AGENTS.md session state", () => {
		const seen = parseSeen(file);
		const result = update(seen);
		saveText(file, `${JSON.stringify([...seen])}\n`);
		return result;
	});
}

/** Clear a Claude session's nested instruction state after `/clear` or compaction. */
export function resetNestedAgents(env: NodeJS.ProcessEnv, harness: string, session: string): void {
	sweepState(env, Date.now());
	const file = stateFile(env, harness, session);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	lockedSync(`${file}.lock`, "nested AGENTS.md session state", () => rmSync(file, { force: true }));
}

function inputPath(tool: string, input: Record<string, unknown>): string | null {
	for (const key of TOOL_PATHS[tool] ?? [])
		if (typeof input[key] === "string" && input[key] !== "") return input[key] as string;
	return null;
}

function canonicalTarget(
	root: string,
	cwd: string,
	raw: string,
): { root: string; target: string } | { skip: true } | { warning: string } {
	let realRoot: string;
	try {
		realRoot = realpathSync(root);
	} catch {
		return { warning: warning("could not resolve the Quest checkout root") };
	}
	const lexical = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
	let existing = lexical;
	while (!existsSync(existing)) {
		const link = lstatSync(existing, { throwIfNoEntry: false });
		if (link?.isSymbolicLink())
			return { warning: warning(`target ${JSON.stringify(raw)} cannot safely resolve a symlink`) };
		const parent = dirname(existing);
		if (parent === existing) return { warning: warning(`could not resolve target ${JSON.stringify(raw)}`) };
		existing = parent;
	}
	try {
		const realExisting = realpathSync(existing);
		const target = resolve(realExisting, relative(existing, lexical));
		const realTarget = existsSync(lexical) ? realpathSync(lexical) : target;
		if (!inside(realRoot, realTarget) || !inside(realRoot, dirname(realTarget))) return { skip: true };
		return { root: realRoot, target: realTarget };
	} catch (error) {
		if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? ""))
			return { warning: warning(`could not resolve target ${JSON.stringify(raw)}`) };
		throw error;
	}
}

function canonicalAgent(file: string, root: string): { path: string } | { warning: string } | null {
	try {
		if (!statSync(file).isFile()) return { warning: warning(`${file} is not a regular file`) };
		const real = realpathSync(file);
		if (dirname(real) === root && basename(real) === "AGENTS.md") return null;
		if (!inside(root, real)) return { warning: warning(`${file} escapes the Quest checkout`) };
		return { path: real };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		return { warning: warning(`could not read ${file}: ${error instanceof Error ? error.message : String(error)}`) };
	}
}

/** Build additional context for a Claude write, or reset a session's state. */
export function nestedAgentsContext(
	value: {
		cwd: string;
		tool_name: string;
		tool_input: Record<string, unknown>;
		session_id?: string;
		agent_id?: string;
	},
	env: NodeJS.ProcessEnv,
	root: string,
): string | undefined {
	const raw = inputPath(value.tool_name, value.tool_input);
	if (raw === null) return undefined;
	const canonical = canonicalTarget(root, value.cwd, raw);
	if ("skip" in canonical) return undefined;
	if ("warning" in canonical) return canonical.warning;
	const { root: realRoot, target } = canonical;
	const relParent = relative(realRoot, dirname(target));
	const parts = relParent === "" ? [] : relParent.split(sep).filter(Boolean);
	const directories = parts.slice(0, MAX_DEPTH).map((_, index) => join(realRoot, ...parts.slice(0, index + 1)));
	const direct = basename(target) === "AGENTS.md";
	const session = value.agent_id || value.session_id;
	const update = (seen: Set<string>): string | undefined => {
		const contexts: string[] = [];
		let bytes = 0;
		const warnings: string[] = [];
		if (parts.length > MAX_DEPTH) warnings.push(warning(`target is deeper than the ${MAX_DEPTH}-directory limit`));
		if (direct) seen.add(relative(realRoot, target));
		for (const dir of directories) {
			const candidate = join(dir, "AGENTS.md");
			const resolved = canonicalAgent(candidate, realRoot);
			if (resolved === null) continue;
			if ("warning" in resolved) {
				warnings.push(resolved.warning);
				continue;
			}
			const rel = relative(realRoot, resolved.path);
			if (direct && resolve(target) === resolve(resolved.path)) {
				seen.add(rel);
				continue;
			}
			if (seen.has(rel)) continue;
			try {
				const size = statSync(resolved.path).size;
				if (size > MAX_FILE_BYTES) {
					warnings.push(warning(`read ${rel} before editing because it is oversized`));
					seen.add(rel);
					continue;
				}
				const text = readFileSync(resolved.path, "utf8").replaceAll("\r\n", "\n").trim();
				const context = `# ${rel}\n\n${text}`;
				const nextBytes = Buffer.byteLength(context);
				if (bytes + nextBytes > MAX_CONTEXT_BYTES) {
					warnings.push(warning(`read ${rel} before editing because it exceeds the remaining context budget`));
					if (nextBytes > MAX_CONTEXT_BYTES) seen.add(rel);
					continue;
				}
				bytes += nextBytes;
				contexts.push(context);
				seen.add(rel);
			} catch (error) {
				warnings.push(warning(`could not read ${rel}: ${error instanceof Error ? error.message : String(error)}`));
			}
		}
		const visibleWarnings: string[] = [];
		let warningBytes = 0;
		for (const item of warnings) {
			const next = Buffer.byteLength(item) + (visibleWarnings.length === 0 ? 0 : 2);
			if (warningBytes + next > MAX_WARNING_BYTES) break;
			visibleWarnings.push(item);
			warningBytes += next;
		}
		const output = [...contexts, ...visibleWarnings].join("\n\n");
		return output === "" ? undefined : output;
	};
	if (session === undefined) return update(new Set());
	try {
		return withSeen(env, "claude", session, update);
	} catch {
		// State persistence is an optimization. Keep the write-time rules available when the state directory is full or locked.
		return update(new Set());
	}
}
