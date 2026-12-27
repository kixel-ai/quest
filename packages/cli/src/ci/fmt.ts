// `quest fmt`: format the repository with its quest.toml's `[fmt]`, or else with the treefmt that
// `quest.lib.mkFlake` puts in its dev shell, run directly inside that shell, which costs one cached Nix evaluation to
// confirm the entered shell's toolchain, rather than entering it again. A `[fmt]` may take its tools from mise instead.
import { spawnSync } from "node:child_process";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { InputError } from "@kixel-ai/quest-core/forge";
import { MANIFEST_FILE } from "@kixel-ai/quest-core/manifest";
import { git } from "../sys/git";
import { requireProgram, resolveBash, which } from "../sys/program";
import { nativeOs, rootManifest, workingTree } from "./manifest";
import { miseEnvironment } from "./mise";
import { miseProblem } from "./mise-problem";
import { applyShellEnvironmentDelta, DEV_SHELL, unshimmed } from "./task-cache";
import { inDevShell } from "./test";

/**
 * Format the repository holding `root`, passing `args` on, and return the formatter's exit status. treefmt has no mode
 * that writes nothing, so with `--check` it runs in a detached worktree holding the same files instead. A `[fmt]` gets
 * `--check` like any other argument, in the checkout, where its ignored files such as `node_modules/` are.
 */
export async function fmt(root: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const task = rootManifest(top)?.fmt ?? null;
	if (task === null && args.includes("--check")) {
		const isolated = mkdtempSync(join(tmpdir(), "quest-fmt-"));
		rmSync(isolated, { recursive: true, force: true });
		try {
			git(top, ["worktree", "add", "--detach", isolated, "HEAD"]);
			const paths = git(top, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
				.split("\0")
				.filter((path) => path !== "");
			const present = new Set(paths);
			// The detached worktree starts at HEAD, so remove tracked files that the index says were deleted or renamed.
			for (const path of git(top, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]).split("\0")) {
				if (path !== "" && !present.has(path)) rmSync(join(isolated, path), { recursive: true, force: true });
			}
			for (const path of paths) {
				if (path === "") continue;
				const source = join(top, path);
				const target = join(isolated, path);
				const stat = lstatSync(source, { throwIfNoEntry: false });
				// A gitlink is listed by Git but is a directory in the source checkout. The detached worktree already has the
				// link entry, and copying its initialized submodule would leave a broken relative .git file behind.
				if (stat?.isDirectory()) continue;
				rmSync(target, { recursive: true, force: true });
				if (!stat) continue;
				mkdirSync(dirname(target), { recursive: true });
				cpSync(source, target, { recursive: true, dereference: false });
			}
			git(isolated, ["add", "-A"]);
			const before = git(isolated, ["write-tree"]);
			/** Where the worktree holds the absolute `path`, which for the checkout's root is the worktree itself. */
			const mapped = (path: string): string => {
				const inside = relative(top, path);
				if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
					throw new InputError(`quest fmt --check cannot isolate a path outside ${top}: ${path}`);
				return join(isolated, inside);
			};
			const status = await fmt(
				mapped(resolve(root)),
				args.filter((arg) => arg !== "--check").map((arg) => (isAbsolute(arg) ? mapped(arg) : arg)),
				// The checkout's dev shell is the worktree's too, since both hold the same flake. Any other marker names a
				// shell the worktree is not in.
				inDevShell(env, top) ? { ...env, [DEV_SHELL]: isolated } : env,
			);
			if (status !== 0) return status;
			git(isolated, ["add", "-A"]);
			const after = git(isolated, ["write-tree"]);
			if (before !== after) {
				const changed = git(isolated, ["diff", "--name-only", before, after]);
				process.stderr.write(`quest fmt --check: formatter changed files${changed ? `\n${changed}` : ""}\n`);
				return 1;
			}
			return status;
		} finally {
			git(top, ["worktree", "remove", "--force", isolated], { allowFailure: true });
			rmSync(isolated, { recursive: true, force: true });
		}
	}
	if (task !== null && !task.os.includes(nativeOs()))
		throw new InputError(`${MANIFEST_FILE}: [fmt] runs only on ${task.os.join(", ")}`);
	// The formatter's script gets `args` as $1 onward.
	const [program, ...rest] =
		task === null ? ["treefmt", ...args] : ["bash", "-eo", "pipefail", "-c", task.run, "quest-fmt", ...args];
	const variables = Object.entries(task?.environment ?? {});
	let argv: string[];
	let childEnv = env;
	const toolchain = task?.toolchain ?? "nix";
	if (toolchain === "nix" && !inDevShell(env, top)) {
		if (!lstatSync(join(top, "flake.nix"), { throwIfNoEntry: false })?.isFile())
			throw new InputError(
				task === null
					? `quest fmt runs treefmt in the repository's Nix dev shell, but ${top} has no flake.nix; declare [fmt] in ${MANIFEST_FILE} to format without it`
					: `${MANIFEST_FILE}: [fmt] runs in the Nix dev shell, but ${top} has no flake.nix; set nix = false on it to run without Nix`,
			);
		// The environment applies inside the dev shell, as `quest test` sets a task's.
		const launch = variables.length === 0 ? [] : ["env", ...variables.map(([name, value]) => `${name}=${value}`)];
		argv = [requireProgram("nix", env), "develop", top, "--command", ...launch, program!, ...rest];
	} else {
		if (task === null && which("treefmt", env) === undefined)
			throw new InputError(
				`no treefmt on PATH in this repository's dev shell; build it with quest.lib.mkFlake, or declare [fmt] in ${MANIFEST_FILE}`,
			);
		if (toolchain === "mise") {
			const problem = miseProblem(workingTree(top), ["[fmt]"]);
			if (problem !== null) throw new InputError(problem);
			childEnv = applyShellEnvironmentDelta(unshimmed(env), (await miseEnvironment(top, env)).delta, top);
		}
		argv = [task === null ? requireProgram(program!, childEnv) : resolveBash(childEnv), ...rest];
		childEnv = { ...childEnv, ...Object.fromEntries(variables) };
	}
	// treefmt finds the root itself and resolves paths from where it runs; [fmt] runs from the root, as a task does in quest test.
	const cwd = task === null ? resolve(root) : top;
	const result = spawnSync(argv[0]!, argv.slice(1), { cwd, env: childEnv, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.signal !== null) return 128 + constants.signals[result.signal];
	return result.status ?? 1;
}
