import { expect, test } from "bun:test";
import { requireUserAsked } from "../src/commands/arguments";
import { UsageError } from "../src/commands/cli";

test("human-only attestation is needed only inside an agent session", () => {
	expect(() => requireUserAsked({}, "quest pr land --pick")).not.toThrow();
	expect(() => requireUserAsked({ CODEX_THREAD_ID: "thread" }, "quest pr land --pick")).toThrow(UsageError);
	expect(() =>
		requireUserAsked({ CODEX_THREAD_ID: "thread", QUEST_USER_ASKED: "1" }, "quest pr land --pick"),
	).not.toThrow();
});

test("PowerShell attestation names its environment syntax", () => {
	expect(() =>
		requireUserAsked({ CLAUDE_CODE_SESSION_ID: "session" }, "quest review accept --user-asked", "win32"),
	).toThrow(/\$env:QUEST_USER_ASKED = '1'/);
});
