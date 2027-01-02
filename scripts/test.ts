// Runs the test suite as `bun run test`, forwarding its arguments to `bun test`, such as
// `--changed=origin/main`, `-t <name>`, or file paths. Bun's own `--parallel` runs each file in a
// worker process, one test at a time, so packages/test-support's per-process CPU stays exact.
//
// Bun has no global setup, so this runner marks the run and sweeps what tests leak: the scopes of
// packages/cli/test/scopes.ts and the temporary directories of packages/test-support, including when
// it is signalled.
//
// `test/live` runs the real agent CLIs on the user's logins, so it runs only with QUEST_LIVE=1, and alone
// (`just review-sandbox`). A reviewer turn takes minutes; its timeout only bounds a hung CLI. Unfiltered, it runs each
// expected CLI's tests (packages/cli/test/sandbox.ts) in their own `bun test`, failing a CLI whose `--version` fails rather than
// skipping it, and ends with each CLI's version and status, so a host timer's alert names the release that broke.

import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";

import { explicitWorkers, JS_WORKER_CAP } from "../packages/cli/src/ci/workers";
import { expectedClis, SANDBOX_CLIS_VAR, sandbox, summary } from "../packages/cli/test/sandbox";
import scopes from "../packages/cli/test/scopes";
import temp from "../packages/test-support/src/temp";

const VALUE_FLAGS = new Set([
	"-t",
	"--test-name-pattern",
	"--timeout",
	"--rerun-each",
	"--preload",
	"--path-ignore-patterns",
	"--reporter",
	"--reporter-outfile",
	"--max-concurrency",
	"--seed",
	"--root",
	"--coverage-dir",
]);

/** Whether every positional argument targets a non-server package directory, so `packages/server/test` need not be scanned. */
function scopedAwayFromServer(args: readonly string[]): boolean {
	const positionals: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") {
			positionals.push(...args.slice(i + 1));
			break;
		}
		if (arg.startsWith("-")) {
			if (VALUE_FLAGS.has(arg)) i++;
			continue;
		}
		positionals.push(arg);
	}
	if (positionals.length === 0) return false;
	return positionals.every((raw) => {
		const normalized = raw.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
		if (normalized.includes("..") || /[*?[\]{}]/.test(normalized)) return false;
		const match = /^packages\/([^/]+)(?:\/|$)/.exec(normalized);
		return match !== null && match[1] !== "server";
	});
}

/** Paths ignored by `bun test`. Scoped runs outside `packages/server` skip scanning `packages/server/test`. */
export function ignoredPaths(
	args: readonly string[],
	platform: NodeJS.Platform = process.platform,
	listServerTests: () => string[] = () => readdirSync("packages/server/test"),
): string[] {
	const windows = platform === "win32";
	const server = scopedAwayFromServer(args)
		? ["packages/server"]
		: // The server's suites need ClickHouse, except the one checking that its migrations load on every host.
			listServerTests()
				.filter((name) => name !== "server-migrations.test.ts")
				.map((name) => `packages/server/test/${name}`);
	return [
		"test/live",
		"packages/cache",
		...server,
		"packages/protocol",
		"scripts",
		"tests",
		...(windows ? ["packages/land"] : []),
	];
}

if (import.meta.main) {
	const live = process.env.QUEST_LIVE === "1";

	const given = process.argv.slice(2);

	// A live run selects only the live file: Bun treats each positional argument as one more path to run, which would
	// add unit tests to a run on the user's logins. Only a name filter can narrow it.
	const filter =
		(given.length === 2 && ["-t", "--test-name-pattern"].includes(given[0])) ||
		(given.length === 1 && given[0].startsWith("--test-name-pattern="));
	if (live && given.length > 0 && !filter)
		throw new Error("a live run takes only `-t <name>`, such as `just review-sandbox -t codex`");

	// `quest-land` ships only for Linux and macOS (nix/mk-flake.nix), and its many git processes start slowly on Windows.
	const windows = process.platform === "win32";
	const ignored = ignoredPaths(given);

	// On Windows, ten workers finish as fast as more with half the concurrent spawns (#1771).
	const budget = explicitWorkers(process.env.QUEST_WORKERS);
	const workers = budget ?? Math.min(availableParallelism(), process.platform === "linux" ? JS_WORKER_CAP : Infinity);

	const LIVE = ["--timeout", String(30 * 60_000), "test/live/"];
	const UNIT = [
		// A later `--parallel=<n>` argument overrides the default.
		`--parallel=${windows ? Math.min(10, workers) : workers}`,
		// A test's CPU budget (packages/test-support/src/budget.ts) bounds how slow it may be; this wall-clock
		// limit only catches a test awaiting what never comes, so a loaded host never reaches it.
		"--timeout",
		String(5 * 60_000),
		"--path-ignore-patterns",
		`{${ignored.join(",")}}/**`,
		...given,
	];

	/** Run `bun test` with `args`, resolving its exit code. */
	const bunTest = (args: string[]) => {
		const child = spawn(process.execPath, ["test", ...args], { stdio: "inherit" });
		return new Promise<number>((resolve, reject) => {
			child.once("error", reject);
			// A signalled child has no code: fail the run.
			child.once("close", (status) => resolve(status ?? 1));
		});
	};

	/** Each expected CLI's live tests in turn, then the summary, failing unless every CLI passed. */
	async function liveRun(): Promise<number> {
		const outcomes = await sandbox(expectedClis(process.env[SANDBOX_CLIS_VAR]), (cli) =>
			// Bun names each test after its describe blocks, which start with the CLI's name.
			bunTest([...LIVE, "-t", `^${cli} `]),
		);
		console.log(`\n${summary(outcomes)}`);
		return outcomes.every((outcome) => outcome.status === "pass") ? 0 : 1;
	}

	const teardowns = [...(live ? [] : [await scopes()]), temp()];
	// One failure must not skip the teardowns after it, nor hide another.
	const failed: unknown[] = [];
	let code = 1;
	try {
		code = !live ? await bunTest(UNIT) : filter ? await bunTest([...LIVE, ...given]) : await liveRun();
	} catch (error) {
		failed.push(error);
	}
	for (const teardown of teardowns)
		try {
			await teardown?.();
		} catch (error) {
			failed.push(error);
		}
	if (failed.length) throw new AggregateError(failed, "the test run or its teardowns failed");
	process.exit(code);
}
