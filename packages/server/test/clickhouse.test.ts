// The fixture's cleanup when a server never becomes ready, with a stand-in `clickhouse` rather than the real one.

import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { sharedFixture } from "./clickhouse";

test("a failed shared startup retains its error and leaves no directory behind", async () => {
	const root = mkdtempSync(join(tmpdir(), "quest-clickhouse-fake-"));
	try {
		const bin = join(root, "bin");
		const temp = join(root, "tmp");
		mkdirSync(bin);
		mkdirSync(temp);
		writeFileSync(join(bin, "clickhouse"), "#!/bin/sh\necho 'cannot read config' >&2\nexit 3\n");
		chmodSync(join(bin, "clickhouse"), 0o755);
		stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
		stubEnv("TMPDIR", temp);
		const shared = sharedFixture();
		const failure = shared();
		await expect(failure).rejects.toThrow("clickhouse exited with 3 before it was ready:\ncannot read config");
		await expect(shared()).rejects.toBe(await failure.catch((error: unknown) => error));
		expect(readdirSync(temp)).toEqual([]);
	} finally {
		unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	}
});
