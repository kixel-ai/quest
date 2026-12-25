import type { parse } from "../../src/endpoints/pr-state";
import { bodies, type Canonical, REPOSITORY_ID, sha } from "./shared";

type Body = ReturnType<typeof parse>;

export const canonical = [
	{
		holds: [{ repositoryId: REPOSITORY_ID, number: 7, key: "LE_1" }],
		pulls: [{ repositoryId: REPOSITORY_ID, number: 7 }],
	},
	// A review asks of its PR alone, and a hold lookup of holds alone.
	{ pulls: [{ repositoryId: REPOSITORY_ID, number: 7 }] },
	{ holds: [{ repositoryId: REPOSITORY_ID, number: 7, key: sha(9) }] },
] satisfies Canonical<Body>;

export const payloads = bodies<Body>(canonical, {});
