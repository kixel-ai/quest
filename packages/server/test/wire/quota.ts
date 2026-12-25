import type { parse } from "../../src/endpoints/quota";
import { bodies, type Canonical, MINUTE, NOW } from "./shared";

type Body = ReturnType<typeof parse>;

export const canonical = [
	{
		host: "laptop",
		at: Math.floor((NOW - MINUTE) / 1000),
		samples: [{ resource: "core", limit: 5000, used: 10, reset: Math.floor(NOW / 1000) + 3600 }],
		requests: 12,
		partial: true,
	},
	{
		host: "laptop",
		at: Math.floor((NOW - MINUTE) / 1000),
		samples: [{ resource: "graphql", limit: 5000, used: 0, reset: Math.floor(NOW / 1000) + 3600 }],
	},
] satisfies Canonical<Body>;

export const payloads = bodies<Body>(canonical, { "samples.resource": { core: null, graphql: null } });
