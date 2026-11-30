// What the Node tests load for `cloudflare:workers`, which only workerd serves: modules the tests import reach the
// Durable Object classes, and a test here never runs one, so using any of it fails.

const absent = (name: string) => () => {
	throw new Error(`${name} needs workerd: move the test out of test/unit/`);
};

/** A Durable Object base class nothing here may construct. */
export class DurableObject {
	constructor() {
		absent("a Durable Object")();
	}
}

/** The Worker's bindings, which only workerd holds. */
export const env = new Proxy({}, { get: (_, key) => absent(`env.${String(key)}`)() });

/** Extends a request past its response, which only workerd does. */
export const waitUntil = absent("waitUntil");
