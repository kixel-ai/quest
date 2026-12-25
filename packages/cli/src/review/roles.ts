// The roles and entries command-line options name. Apart from the ranked lists and the routing store that act on them,
// so building the command tree loads neither.

import type { Role } from "@kixel-ai/quest-core/record";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { HARNESSES } from "./harness";

/** The ranked model lists `quest` ships: `code` writers, which `advice` quests run too, and `review` seats. */
export const MODEL_ROLES = ["code", "review"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

export const model = s.object({
	harness: s.enum(HARNESSES),
	model: s.string(),
	effort: s.string(),
});

/** One harness running one model at one effort. */
export type Model = Infer<typeof model>;

/** The roles a session can record as its own. `quest review` pins the others on the sessions it starts. */
export const SESSION_ROLES = [
	"implementing",
	"iterating",
	"reviewing",
	"planning",
	"coordinating",
] as const satisfies readonly Role[];
export type SessionRole = (typeof SESSION_ROLES)[number];
