import { DurableObject } from "cloudflare:workers";

/** Kept until a Wrangler migration deletes the class: a pending alarm of the retired hosted forge expires here. */
export class Refs extends DurableObject<Env> {
	alarm() {}
}

/** Kept until a Wrangler migration deletes the class: a pending mirror alarm expires here. */
export class Mirror extends DurableObject<Env> {
	alarm() {}
}
