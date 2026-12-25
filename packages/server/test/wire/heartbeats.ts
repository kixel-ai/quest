import type { parse } from "../../src/endpoints/heartbeats";
import { bodies, type Canonical, REPOSITORY } from "./shared";

type Body = ReturnType<typeof parse>;

export const canonical = [
	{ ended: [{ repository: REPOSITORY, harness: "claude", session: "s1" }] },
] satisfies Canonical<Body>;

export const payloads = bodies<Body>(canonical, {});
