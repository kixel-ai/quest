// Helpers for the scripts' tests, which run the real shell scripts against mocked commands.
import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Write an executable `name` into `bin` holding `script`, so a PATH starting at `bin` runs it. */
export function mock(bin: string, name: string, script: string): void {
	writeFileSync(join(bin, name), script);
	chmodSync(join(bin, name), 0o755);
}

export interface Ran {
	status: number;
	stdout: string;
	stderr: string;
}

/** Run `command` to its exit in exactly `env`, failing the test only if a signal ends it. */
export function run(
	command: string,
	args: string[],
	env: Record<string, string | undefined>,
	options: { cwd?: string; input?: string } = {},
): Ran {
	const ran = spawnSync(command, args, { env, encoding: "utf8", ...options });
	if (ran.error) throw ran.error;
	if (ran.status === null) throw new Error(`${command} ended by ${ran.signal}: ${ran.stderr}`);
	return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}
