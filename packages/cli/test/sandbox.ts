// The CLIs `quest run review-sandbox` covers, and the summary it ends with, so a host timer's alert names the CLI and
// release that broke. scripts/test.ts runs each CLI's live tests on its own, so one CLI's failure never hides
// another's result.

import { spawnSync } from "node:child_process";

/** Every CLI the live suite tests, each one's tests named from it (`codex ...`, `agy ...`). */
export const SANDBOX_CLIS = ["claude", "codex", "agy"] as const;
export type SandboxCli = (typeof SANDBOX_CLIS)[number];

/** Names the CLIs a host expects signed in, comma-separated, narrowing a host timer's run from all of them. */
export const SANDBOX_CLIS_VAR = "QUEST_SANDBOX_CLIS";

/** The CLIs `value` (from `QUEST_SANDBOX_CLIS`) names, or every one when it is unset. */
export function expectedClis(value: string | undefined): SandboxCli[] {
	if (value === undefined) return [...SANDBOX_CLIS];
	const names = value
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);
	if (names.length === 0)
		throw new Error(`${SANDBOX_CLIS_VAR} names no CLI; unset it to test ${SANDBOX_CLIS.join(", ")}`);
	for (const name of names)
		if (!(SANDBOX_CLIS as readonly string[]).includes(name))
			throw new Error(`${SANDBOX_CLIS_VAR} names ${name}, not one of ${SANDBOX_CLIS.join(", ")}`);
	return SANDBOX_CLIS.filter((cli) => names.includes(cli));
}

/** The first line `<cli> --version` prints, or undefined when the CLI is missing or fails. */
export function cliVersion(cli: SandboxCli, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const run = spawnSync(cli, ["--version"], { env, encoding: "utf8", timeout: 60_000 });
	if (run.status !== 0) return undefined;
	return run.stdout
		.split("\n")
		.find((line) => line.trim())
		?.trim();
}

/** One CLI's result: `missing` when `--version` failed, so none of its tests ran. */
export type Outcome =
	| { cli: SandboxCli; status: "missing" }
	| { cli: SandboxCli; status: "pass" | "fail"; version: string };

/** The run's summary: the host's OS and architecture, then each CLI's status and exact version. */
export function summary(outcomes: Outcome[], platform: string = process.platform, arch: string = process.arch) {
	const lines = outcomes.map((outcome) =>
		outcome.status === "missing"
			? `${outcome.cli}: missing (\`${outcome.cli} --version\` failed)`
			: `${outcome.cli}: ${outcome.status} ${outcome.version}`,
	);
	return [`review-sandbox ${platform}-${arch}`, ...lines].join("\n");
}

/** Run the live tests of each of `clis` that `version` finds with `run`, which resolves their exit code. */
export async function sandbox(
	clis: SandboxCli[],
	run: (cli: SandboxCli) => Promise<number>,
	version: (cli: SandboxCli) => string | undefined = cliVersion,
): Promise<Outcome[]> {
	const outcomes: Outcome[] = [];
	for (const cli of clis) {
		const found = version(cli);
		if (found === undefined) outcomes.push({ cli, status: "missing" });
		else outcomes.push({ cli, status: (await run(cli)) === 0 ? "pass" : "fail", version: found });
	}
	return outcomes;
}
