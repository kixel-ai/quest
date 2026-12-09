import { readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { afterEach, expect, test } from "bun:test";

import { readRemoteState, saveRouting } from "../packages/cli/src/routing";
import type { Routing } from "../packages/core/src/core";
import { tempDir } from "./fixture";
import { stubEnv, unstubAllEnvs } from "./stubs";

afterEach(() => unstubAllEnvs());

const ROUTING: Routing = {
	size: "M",
	picked: { harness: "claude", model: "claude-opus-5-5", effort: "medium" },
	arm: "B",
	cohort: "m-writer-effort",
	passed: [],
};

test("a remote host's unparseable routing is skipped, not fatal to the report", () => {
	const remote = tempDir();
	const env = { XDG_STATE_HOME: remote };
	const dir = join(remote, "quest", "routing");
	// Save each session's routing, then corrupt the file it just wrote.
	const corrupt = (session: string, text: string) => {
		const before = new Set(readdirSync(dir));
		saveRouting(env, "claude", session, ROUTING);
		const file = readdirSync(dir).find((name) => !before.has(name))!;
		writeFileSync(join(dir, file), text);
	};
	saveRouting(env, "claude", "good", ROUTING);
	// A host on another quest version may keep a shape this one rejects, or a torn write.
	corrupt("future", JSON.stringify({ ...ROUTING, arm: "Z" }));
	corrupt("torn", "{");
	const bin = tempDir();
	writeFileSync(
		join(bin, "ssh"),
		`#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
shift 2
export XDG_STATE_HOME="$TEST_REMOTE_STATE"
exec sh -c "$*"
`,
		{ mode: 0o755 },
	);
	stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
	stubEnv("TEST_REMOTE_STATE", remote);
	const state = readRemoteState("box", [
		{ harness: "claude", id: "good" },
		{ harness: "claude", id: "future" },
		{ harness: "claude", id: "torn" },
	]);
	expect(state.routing("claude", "good")).toEqual(ROUTING);
	expect(state.routing("claude", "future")).toBeNull();
	expect(state.routing("claude", "torn")).toBeNull();
});
