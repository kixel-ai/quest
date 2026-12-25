// Compare the installed CLI and build-tool resolutions without installing the
// workspace. Lock keys use Bun's nested package names, as nix/lock.nix does.
// release-plan.ts asks it when a range changes only bun.lock.
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

interface Dependencies {
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
}

interface Lock {
	workspaces: Record<string, Dependencies & { name: string }>;
	packages: Record<string, [string, string, Dependencies?, string?]>;
}

// Loading Bun's global declarations would also replace Node's fetch types in this workspace.
const { Bun } = globalThis as typeof globalThis & { Bun: { JSONC: { parse(source: string): unknown } } };

const parent = (key: string) => key.replace(/(?:^|\/)(?:@[^/]+\/)?[^/]+$/, "");

function resolve(packages: Lock["packages"], scope: string, name: string): string | null {
	for (;;) {
		const key = scope === "" ? name : `${scope}/${name}`;
		if (Object.hasOwn(packages, key)) return key;
		if (scope === "") return null;
		scope = parent(scope);
	}
}

function snapshot(rev: string, cwd: string): Map<string, Lock["packages"][string]> | null {
	const shown = spawnSync("git", ["show", `${rev}:bun.lock`], {
		cwd,
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	if (shown.error) throw shown.error;
	if (shown.status !== 0) {
		// A revision may predate the text lockfile or remove it altogether.
		const listed = spawnSync("git", ["ls-tree", rev, "--", "bun.lock"], { cwd, encoding: "utf8" });
		if (listed.status === 0 && listed.stdout === "") return null;
		throw new Error(`cannot read bun.lock at ${rev}: ${shown.stderr}`);
	}
	const { workspaces, packages } = Bun.JSONC.parse(shown.stdout) as Lock;
	const roots = [
		"",
		"packages/cli",
		"packages/core",
		"packages/protocol",
		"packages/github",
		"packages/local",
		"packages/manifest",
	];
	const keys = new Set<string>();
	for (const path of roots) {
		const workspace = workspaces[path];
		if (workspace === undefined) continue;
		for (const [name, version] of Object.entries({ ...workspace.dependencies, ...workspace.devDependencies })) {
			if (version.startsWith("workspace:") && roots.some((root) => workspaces[root]?.name === name)) continue;
			const key = resolve(packages, path === "" ? "" : workspace.name, name);
			if (key === null) throw new Error(`cannot resolve ${name} from ${path || "."} in bun.lock at ${rev}`);
			keys.add(key);
		}
	}
	const selected = new Map<string, Lock["packages"][string]>();
	for (const key of keys) {
		const entry = packages[key]!;
		selected.set(key, entry);
		const metadata = entry[2];
		for (const name of Object.keys({
			...metadata?.dependencies,
			...metadata?.optionalDependencies,
			...metadata?.peerDependencies,
		})) {
			const child = resolve(packages, key, name);
			if (child !== null) keys.add(child);
		}
	}
	return selected;
}

/** Whether bun.lock resolves the CLI's or its build's packages differently at `head` than at `released`. */
export function lockChanged(released: string, head: string, cwd = process.cwd()): boolean {
	return !isDeepStrictEqual(snapshot(released, cwd), snapshot(head, cwd));
}
