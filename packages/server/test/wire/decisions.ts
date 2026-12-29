import type { parse } from "../../src/endpoints/decisions";
import { type Canonical, HOUR, iso, NOW, REPOSITORY, seat, type Unposted } from "./shared";

type Body = ReturnType<typeof parse>;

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

export const payloads: Unposted = [];
