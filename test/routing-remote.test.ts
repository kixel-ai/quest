import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { type RunSsh, readRemoteState, saveRouting } from "../packages/cli/src/routing";
import type { Routing } from "../packages/core/src/core";
import { tempDir } from "./fixture";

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
	// Stands in for ssh on every OS, since Windows has no `sh` or `base64` to run the real command; the end-to-end
	// script is covered by the usage test on hosts that have them. It answers the way that script frames its reply.
	const runSsh: RunSsh = (args, input) => {
		expect(args.slice(-2, -1)).toEqual(["box"]);
		const frames = input
			.split("\n")
			.filter((name) => name !== "")
			.flatMap((name) =>
				["started", "routing"].map((kind) => {
					const file = join(remote, "quest", kind, name);
					return existsSync(file) ? readFileSync(file).toString("base64") : "";
				}),
			);
		return {
			status: 0,
			signal: null,
			stdout: `quest-starts\0${frames.map((frame) => `${frame}\0`).join("")}`,
			stderr: "",
		};
	};
	const state = readRemoteState(
		"box",
		[
			{ harness: "claude", id: "good" },
			{ harness: "claude", id: "future" },
			{ harness: "claude", id: "torn" },
		],
		runSsh,
	);
	expect(state.routing("claude", "good")).toEqual(ROUTING);
	expect(state.routing("claude", "future")).toBeNull();
	expect(state.routing("claude", "torn")).toBeNull();
});
