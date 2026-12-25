// The arguments and exit codes of the commands that take or release a hold.

import { describe, expect, test } from "bun:test";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import type { Output } from "../src/commands/cli";
import { main } from "../src/main";
import { FakePull, HEAD, URL_ } from "./hold-fixture";

describe("arguments", () => {
	async function cli(...args: string[]) {
		let stderr = "";
		const out: Output = {
			stdout: () => undefined,
			stderr: (text) => {
				stderr += text;
			},
		};
		return { code: await main(args, out), stderr };
	}

	test.each([
		[["ready"], "missing required argument 'pr'"],
		[["merge", URL_], "required option '--land <sha>' not specified"],
		[["merge", URL_, "--land", "abc"], "--land needs a full 40-character SHA"],
		[["merge", URL_, "token", "--land", HEAD], "too many arguments"],
		[["iterate", "https://example.com/pull/1"], "expected a GitHub pull request URL"],
	])("%j is a usage error", async (args, message) => {
		const result = await cli(...args);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain(message);
	});

	test("--squash and --rebase conflict", async () => {
		expect((await cli("merge", URL_, "--land", HEAD, "--squash", "--rebase")).code).toBe(2);
	});
});

// process.stdout.write returns a boolean; printing the token once made it the exit code.
test("iterate and release exit 0 when stdout returns a value", async () => {
	const pull = new FakePull();
	stubEnv("GH_TOKEN", "token");
	stubGlobal("fetch", pull.deps().fetch);
	try {
		let stdout = "";
		const out = {
			stdout: (text: string) => {
				stdout += text;
				return true;
			},
			stderr: () => true,
		} as Output;
		expect(await main(["iterate", URL_], out)).toBe(0);
		const token = stdout.trim();
		expect(pull.labels).toEqual(["quest:active"]);
		expect(await main(["release", URL_, token], out)).toBe(0);
		expect(pull.labels).toEqual([]);
	} finally {
		unstubAllEnvs();
		unstubAllGlobals();
	}
});
