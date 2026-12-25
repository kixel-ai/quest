import type { parse } from "../../src/endpoints/holds";
import { bodies, type Canonical, iso, NOW, REPOSITORY_ID } from "./shared";

type Body = ReturnType<typeof parse>;

export const canonical = [
	{
		repositoryId: REPOSITORY_ID,
		holds: [
			{ number: 7, key: "LE_1", harness: "claude", session: "s1", at: iso(NOW), goneAt: null },
			{ number: 8, key: "a".repeat(40), harness: "codex", session: "s2", at: iso(NOW), goneAt: iso(NOW) },
		],
	},
] satisfies Canonical<Body>;

export const payloads = bodies<Body>(canonical, {});
