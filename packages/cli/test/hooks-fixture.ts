// What the hook tests share: the settings each harness gets, checkouts that use Quest, and hook payloads.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { CLAUDE_HOOKS } from "../src/quest/hooks/claude";
import type { Target } from "../src/quest/hooks/types";
import { init } from "../src/quest/setup";
import { tempDir } from "./fixture";

/** A checkout whose root instructions hold `instructions`, with a nested working directory. */
export function checkout(instructions: string | null): string {
	const dir = tempDir();
	mkdirSync(join(dir, ".git"));
	mkdirSync(join(dir, "src", "deep"), { recursive: true });
	if (instructions !== null) {
		writeFileSync(join(dir, "AGENTS.md"), instructions);
		if (instructions.includes(REFERENCE_LINE)) init(dir);
	}
	return join(dir, "src", "deep");
}

/** Hook dependencies writing to a fresh state directory, with `cat` and `ls` on PATH. */
export function sampled() {
	// Stub programs, since a host such as NixOS keeps neither in /bin or /usr/bin; Windows launches by extension.
	const bin = tempDir();
	const stub = process.platform === "win32" ? ".cmd" : "";
	for (const program of ["cat", "ls"]) writeFileSync(join(bin, program + stub), "#!/bin/sh\n", { mode: 0o755 });
	const env = { XDG_STATE_HOME: tempDir(), XDG_CONFIG_HOME: tempDir(), PATH: bin };
	return { env };
}

/** An Antigravity PreToolUse input, shaped as agy 1.5.25 sends it. */
export function agyInput(cwd: string, name: string, args: Record<string, unknown>): string {
	return JSON.stringify({
		conversationId: "c1",
		rootConversationId: "c1",
		cwd,
		workspacePaths: [cwd],
		hookEventName: "PreToolUse",
		lastUserInput: "Do the task.",
		modelName: "gemini-4-neon-low",
		stepIdx: 2,
		toolCall: { id: "call_1", name, args },
		transcriptPath: "/home/u/.gemini/antigravity-cli/brain/c1/.system_generated/logs/transcript_full.jsonl",
		artifactDirectoryPath: "/home/u/.gemini/antigravity-cli/brain/c1",
	});
}
export const claude = (path: string): Target => ({ kind: "claude", name: "Claude Code", path, hooks: CLAUDE_HOOKS });
