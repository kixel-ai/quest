// `just fast [paths...]`: the checks that finish in about a second for the files named, or those changed since HEAD:
// Biome on each, an incremental `tsc -b`, and the test file named after each. Narrower than `just check` and
// `just test`, which a hand-off still needs: it says which sources have no test of their own name, and runs nothing that
// needs Nix.

import { execFile, execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { posix, relative, resolve } from "node:path";

const SOURCE = /\.[cm]?[jt]sx?$/;
const TEST = /\.test\.[jt]s$/;

/** What `just fast` runs for some files. */
export interface Plan {
	/** Each command, as argv, none depending on another. */
	commands: string[][];
	/** The files no test here covers, each with why. */
	untested: string[];
}

/** The commands checking `changed`, paths from the repository root, where `exists` tells whether a file does. */
export function plan(changed: readonly string[], exists: (path: string) => boolean): Plan {
	const files = changed.filter(exists);
	const commands: string[][] = [];
	if (files.length > 0) commands.push(["biome", "check", "--error-on-warnings", "--no-errors-on-unmatched", ...files]);
	// A deleted source breaks the types of whatever still imports it.
	if (changed.some((path) => SOURCE.test(path) || /\.jsonc?$/.test(path))) commands.push(["bun", "run", "tsc", "-b"]);
	const tests = new Set<string>();
	const untested: string[] = [];
	for (const path of files.filter((path) => SOURCE.test(path))) {
		if (/^(packages|tests)\//.test(path)) tests.add("scripts/boundaries.test.ts");
		if (path.startsWith("test/live/")) {
			untested.push(`${path}: spends the agent CLIs' logins; run \`just review-sandbox\``);
			continue;
		}
		if (path.startsWith("packages/cache/")) {
			untested.push(`${path}: needs the Worker's own toolchain; run \`just check\` and \`just test\``);
			continue;
		}
		const name = `${posix.basename(path).replace(SOURCE, "")}.test.ts`;
		// A package keeps its tests in `test/`, and `scripts/` beside what they test.
		const dir = /^packages\/[^/]+(?=\/)/.exec(path)?.[0];
		const test = TEST.test(path) ? path : dir ? `${dir}/test/${name}` : posix.join(posix.dirname(path), name);
		if (exists(test)) tests.add(test);
		else untested.push(`${path}: no ${test}; run \`just test\``);
	}
	// These suites share the ClickHouse server their runner starts.
	const served = [...tests].filter((path) => /^(packages\/server|tests\/e2e)\//.test(path));
	const plain = [...tests].filter((path) => !served.includes(path));
	const bunTest = ["--timeout", "300000"];
	if (plain.length > 0) commands.push(["bun", "test", ...bunTest, ...plain.map((path) => `./${path}`)]);
	if (served.length > 0)
		commands.push(["bun", "packages/server/test/run.ts", ...bunTest, ...served.map((path) => `./${path}`)]);
	return { commands, untested };
}

/** Run `argv`, printing its output whole once it ends, so commands running at once never interleave. */
function run(argv: string[]): Promise<boolean> {
	return new Promise((resolve) => {
		execFile(argv[0]!, argv.slice(1), { encoding: "utf8", maxBuffer: Number.POSITIVE_INFINITY }, (error, out, err) => {
			// A command that never started, such as a missing Biome, says so only in its error.
			const failure = typeof error?.code === "string" ? `${error.message}\n` : "";
			process.stdout.write(`$ ${argv.join(" ")}\n${out}${err}${failure}`);
			resolve(error === null);
		});
	});
}

if (import.meta.main) {
	const paths = (args: string[]) => execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
	const given = process.argv.slice(2);
	for (const path of given)
		if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`${path}: expected a file`);
	const files =
		given.length > 0
			? given.map((path) => relative(process.cwd(), resolve(path)).replaceAll("\\", "/"))
			: [
					...paths(["diff", "--name-only", "--no-renames", "-z", "HEAD"]),
					...paths(["ls-files", "--others", "--exclude-standard", "-z"]),
				];
	if (files.length === 0) console.log("fast: no file changed since HEAD");
	else {
		const { commands, untested } = plan(files, existsSync);
		const passed = await Promise.all(commands.map(run));
		for (const line of untested) console.log(`fast: ${line}`);
		if (passed.includes(false)) process.exit(1);
	}
}
