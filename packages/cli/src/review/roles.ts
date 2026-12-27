// The roles and entries command-line options name. Apart from the ranked lists and the routing store that act on them,
// so building the command tree loads neither.

import type { Role } from "@kixel-ai/quest-core/record";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { HARNESSES } from "./harness";

/** The ranked model lists `quest` ships: `code` writers, `review` seats, and `advice` quests. */
export const MODEL_ROLES = ["code", "review", "advice"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

export const model = s.object({
	harness: s.enum(HARNESSES),
	model: s.string(),
	effort: s.string(),
});

/** One harness running one model at one effort. */
export type Model = Infer<typeof model>;

/**
 * What `name` compares by, so display names and IDs match: `Opus 5.5`, `Claude Opus 5.5`, and `claude-opus-5-5` share
 * a key, as do `GPT 6.2 Sol` and `openai/gpt-6.2-sol`.
 */
export const modelKey = (name: string): string =>
	name
		.toLowerCase()
		.replace(/^.*\//, "")
		.replace(/[\s.]+/g, "-")
		.replace(/^claude-/, "");

/** The roles a session can record as its own. `quest review` pins the others on the sessions it starts. */
export const SESSION_ROLES = [
	"implementing",
	"iterating",
	"reviewing",
	"planning",
	"coordinating",
] as const satisfies readonly Role[];
export type SessionRole = (typeof SESSION_ROLES)[number];
