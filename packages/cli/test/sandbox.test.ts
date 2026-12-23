import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTemp } from "@kixel-ai/quest-test-support/temp";
import { cliVersion, expectedClis, sandbox, summary } from "./sandbox";

/** A PATH holding only fake CLIs, each running its script, so no CLI installed on the host answers. */
function fakes(scripts: Record<string, string>): NodeJS.ProcessEnv {
	const bin = join(makeTemp("quest-sandbox-"), "bin");
	mkdirSync(bin);
	for (const [name, script] of Object.entries(scripts))
		writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
	return { PATH: bin };
}

test("expectedClis defaults to every CLI and narrows to the named ones in suite order", () => {
	expect(expectedClis(undefined)).toEqual(["claude", "codex", "agy"]);
	expect(expectedClis(" agy, claude ")).toEqual(["claude", "agy"]);
});

test("expectedClis refuses an unknown or empty list", () => {
	expect(() => expectedClis("claude,gemini")).toThrow("names gemini");
	expect(() => expectedClis(" , ")).toThrow("names no CLI");
});

test.skipIf(process.platform === "win32")("cliVersion reads the first printed line, and fails a broken CLI", () => {
	const env = fakes({
		claude: `echo; echo "2.1.346 (Claude Code)"; echo extra`,
		codex: `echo "codex-cli 0.177.1" >&2; exit 1`,
	});
	expect(cliVersion("claude", env)).toBe("2.1.346 (Claude Code)");
	expect(cliVersion("codex", env)).toBeUndefined();
	expect(cliVersion("agy", env)).toBeUndefined();
});

test("summary names the host, each CLI's status, and its exact version", () => {
	expect(
		summary(
			[
				{ cli: "claude", status: "pass", version: "2.1.346 (Claude Code)" },
				{ cli: "codex", status: "fail", version: "codex-cli 0.177.1" },
				{ cli: "agy", status: "missing" },
			],
			"linux",
			"x64",
		),
	).toBe(
		[
			"review-sandbox linux-x64",
			"claude: pass 2.1.346 (Claude Code)",
			"codex: fail codex-cli 0.177.1",
			"agy: missing (`agy --version` failed)",
		].join("\n"),
	);
});

test("sandbox runs only the CLIs it finds and reports each one's status", async () => {
	const ran: string[] = [];
	const outcomes = await sandbox(
		["claude", "codex", "agy"],
		async (cli) => {
			ran.push(cli);
			return cli === "codex" ? 1 : 0;
		},
		(cli) => (cli === "agy" ? undefined : `${cli} 1.0`),
	);
	expect(ran).toEqual(["claude", "codex"]);
	expect(outcomes).toEqual([
		{ cli: "claude", status: "pass", version: "claude 1.0" },
		{ cli: "codex", status: "fail", version: "codex 1.0" },
		{ cli: "agy", status: "missing" },
	]);
});
