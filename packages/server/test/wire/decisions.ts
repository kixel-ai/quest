import type { parse } from "../../src/endpoints/decisions";
import { bodies, type Canonical, HOUR, iso, NOW, REPOSITORY, ROLES, seat } from "./shared";

type Body = ReturnType<typeof parse>;

// The breaker emits sessions only, never decisions.
type Unemitted = "decisions.actor.role=breaking";

export const canonical = [
	{
		decisions: [
			{
				repository: REPOSITORY,
				number: 7,
				session: "s1",
				index: 1,
				at: iso(NOW - HOUR),
				title: "Pick the wire table",
				actor: { role: "implementing", ...seat, arm: "A", cohort: "m-writer-effort" },
				category: "scope",
				surfaced: true,
				dialogId: "call_1",
				recommended: "Keep it",
				picked: "Keep it",
				answer: "agreed",
				load: { prompts: 1, waiting: 0, answerMs: 1000 },
				rulesVersion: "v0.37.0",
			},
		],
	},
	{
		decisions: [
			{
				repository: REPOSITORY,
				number: null,
				session: "s2",
				index: 1,
				at: iso(NOW - HOUR),
				title: "Name the module",
				actor: { role: "planning", ...seat, arm: null, cohort: null },
				category: "local-choice",
				surfaced: false,
				recommended: null,
				picked: null,
				answer: null,
				load: { prompts: 0, waiting: 0, answerMs: null },
				rulesVersion: "unknown",
			},
		],
	},
] satisfies Canonical<Body>;

export const payloads = bodies<Body, never, Unemitted>(canonical, {
	"decisions.actor.role": ROLES,
	"decisions.answer": { agreed: null, "other-option": null, override: null },
	"decisions.category": {
		architecture: null,
		"follow-up": null,
		"local-choice": null,
		"merge-pick": null,
		import: null,
		"maintainer-action": null,
		plan: null,
		"pr-close": null,
		"pr-decision": null,
		"public-api": null,
		"quest-drop": null,
		"quest-waiting": null,
		"review-accept": null,
		scope: null,
		takeover: null,
	},
});
