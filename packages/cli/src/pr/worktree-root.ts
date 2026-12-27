import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { nativeRealpath } from "../sys/path";
import { configDirectory, readObject } from "../sys/user-config";

export interface WorktreeLocation {
	path: string;
	insideMain: boolean;
}

/** The stable name of a checkout under either the default or configured worktree root. */
export function branchCheckout(branch: string): string {
	// The hash tells apart branches that differ only where the name keeps nothing, such as `a/b-c` and `a-b/c`,
	// or past its cut: a filename holds 255 bytes, which a long branch would overflow.
	const readable = branch.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 100);
	return `${readable}-${createHash("sha256").update(branch).digest("hex").slice(0, 8)}`;
}

/** Resolve the worktree path and whether it needs the main checkout's local ignore entry. */
export function worktreeLocation(main: string, branch: string, env: NodeJS.ProcessEnv = process.env): WorktreeLocation {
	const canonicalMain = nativeRealpath(main);
	const configured = configuredRoot(env);
	if (configured === undefined)
		return { path: join(canonicalMain, ".worktrees", branchCheckout(branch)), insideMain: true };

	const root = validateRoot(configured);
	const namespace = join(
		root,
		`${basename(canonicalMain)}-${createHash("sha256").update(canonicalMain).digest("hex").slice(0, 8)}`,
	);
	// The configured root itself must already be mounted. Only the per-repository namespace may be created.
	try {
		mkdirSync(namespace);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const canonicalParent = nativeRealpath(namespace);
	if (!lstatSync(canonicalParent).isDirectory()) throw new Error(`worktree namespace is not a directory: ${namespace}`);
	return {
		path: join(canonicalParent, branchCheckout(branch)),
		insideMain: inside(canonicalMain, canonicalParent),
	};
}

function configuredRoot(env: NodeJS.ProcessEnv): string | undefined {
	const fromEnv = env.QUEST_WORKTREES_DIR;
	if (fromEnv !== undefined && fromEnv.trim() !== "") return fromEnv;
	const path = join(configDirectory(env), "config.json");
	const config = readObject(path);
	if (!("worktreesDir" in config)) return undefined;
	const value = config.worktreesDir;
	if (typeof value !== "string" || value.trim() === "")
		throw new Error(`${path}: worktreesDir must be a non-empty string`);
	return value;
}

function validateRoot(root: string): string {
	if (!isAbsolute(root)) throw new Error(`worktree root must be an absolute path: ${root}`);
	const resolved = nativeRealpath(root);
	const info = lstatSync(resolved, { throwIfNoEntry: false });
	if (!info) throw new Error(`worktree root does not exist: ${root}`);
	if (!info.isDirectory()) throw new Error(`worktree root is not a directory: ${root}`);
	try {
		accessSync(resolved, constants.W_OK | constants.X_OK);
	} catch {
		throw new Error(`worktree root is not writable: ${root}`);
	}
	return resolved;
}

function inside(main: string, parent: string): boolean {
	const path = relative(main, parent);
	return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}
