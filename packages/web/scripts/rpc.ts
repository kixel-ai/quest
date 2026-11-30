// The Durable Object RPC skew a change would cause, which scripts/skew.ts checks for scripts/check.ts; apart from it so
// its test loads it without Node's types.
//
// A deploy moves the stateless Worker to the new version at once, but each Durable Object only as the runtime restarts
// it, over about five minutes, as Workers Logs shows by version. Meanwhile new code calls objects still on the old
// version, and old code calls objects already on the new one, and a call the other side's class does not accept fails.
// So the check typechecks each side's code against the other side's Durable Object classes: the new tree with every
// binding typed by the base's class, then the base tree with every binding typed by the new class, a class the new
// tree removed typed as having no methods. Any type error in the calling tree is a call one side cannot serve: a new
// method a caller already uses, a method removed while the base still calls it, or a changed signature.

// Wrangler types a binding by its class when it finds the class exported, else names it in a comment.
const BINDING = /DurableObjectNamespace(?:<import\("\.\/src\/index"\)\.(\w+)>| \/\* (\w+) \*\/)/g;

/** The Durable Object classes a generated worker-configuration.d.ts binds, which are the ones its tree serves. */
export function bound(env: string): Set<string> {
	return new Set([...env.matchAll(BINDING)].map((m) => (m[1] ?? m[2]) as string));
}

/**
 * `env`, the callers' generated worker-configuration.d.ts, with each Durable Object binding typed by the class of the
 * same name in `objects`. A class `objects` lacks is the callers' own when it is new to them, so no older object runs
 * it, and has no methods when it is gone from `objects`. The rest of `env`, such as its main module, stays the callers'.
 */
export function rebind(
	env: string,
	trees: { callers: string; objects: string },
	has: Set<string>,
	missing: "own" | "none",
): string {
	const module = (tree: string) => `import(${JSON.stringify(`${tree}/src/index`)})`;
	return env
		.replace(BINDING, (_, typed: string | undefined, named: string | undefined) => {
			const name = (typed ?? named) as string;
			if (has.has(name)) return `DurableObjectNamespace<${module(trees.objects)}.${name}>`;
			if (missing === "none") return "DurableObjectNamespace<undefined>";
			return `DurableObjectNamespace<${module(trees.callers)}.${name}>`;
		})
		.replaceAll('import("./src/index")', module(trees.callers));
}
