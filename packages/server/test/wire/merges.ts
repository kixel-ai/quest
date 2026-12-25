import type { parse } from "../../src/endpoints/merges";
import { bodies, type Canonical, iso, MINUTE, NOW, REPOSITORY, REPOSITORY_ID, sha } from "./shared";

type Body = ReturnType<typeof parse>;

export const canonical = [
	{
		repositoryId: REPOSITORY_ID,
		picks: [
			{
				repository: REPOSITORY,
				number: 7,
				head: sha(1),
				mode: "manual",
				at: iso(NOW - MINUTE),
				rulesVersion: "dev",
			},
		],
	},
] satisfies Canonical<Body>;

export const payloads = bodies<Body>(canonical, { "picks.mode": { auto_merge: null, manual: null } });
