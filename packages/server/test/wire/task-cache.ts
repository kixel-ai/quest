import type { parse } from "../../src/endpoints/task-cache";
import { bodies, type Canonical, REPOSITORY } from "./shared";

type Body = ReturnType<typeof parse>;

export const canonical = [
	{
		repository: REPOSITORY,
		authenticated: true,
		units: [
			{ task: "test", seconds: 12 },
			{ task: "tsc", seconds: null },
		],
	},
] satisfies Canonical<Body>;

export const payloads = bodies<Body>(canonical, {});
