// A JS workspace on disk: a root package.json listing `packages/*`, each member's package.json, and the bun.lock
// Bun would write for them, trailing commas included.

type Deps = Record<string, string>;

/** A workspace member: its package name, and its dependencies by kind. */
export interface MemberSpec {
	name: string;
	dependencies?: Deps;
	devDependencies?: Deps;
	peerDependencies?: Deps;
	optionalDependencies?: Deps;
}

/** One lock package: its `name@version`, and the packages it depends on. */
export interface LockSpec {
	resolution: string;
	dependencies?: Deps;
}

const FIELDS = [
	"dependencies",
	"devDependencies",
	"peerDependencies",
	"optionalDependencies",
] as const;

/** JSON with a trailing comma after each last member, as Bun writes its text lockfile. */
const trailing = (value: unknown): string =>
	JSON.stringify(value, null, 2).replace(/([^\s[{,])(\n\s*[}\]])/g, "$1,$2");

/**
 * The files of a workspace whose root lists `workspaces`, with each member under its directory, and `lock`'s packages
 * by their lock key, where a nested key such as `b/left-pad` is the version `b` resolves alone.
 */
export function jsFiles(
	members: Record<string, MemberSpec>,
	lock: Record<string, LockSpec>,
	root: { workspaces?: unknown; devDependencies?: Deps } = {},
): Record<string, string> {
	const rootManifest = {
		name: "root",
		private: true,
		workspaces: root.workspaces ?? ["packages/*"],
		...pick(root),
	};
	const files: Record<string, string> = {
		"package.json": `${JSON.stringify(rootManifest, null, "\t")}\n`,
	};
	const workspaces: Record<string, unknown> = {
		"": { name: "root", ...pick(root) },
	};
	for (const [dir, spec] of Object.entries(members)) {
		files[`${dir}/package.json`] = `${JSON.stringify(spec, null, "\t")}\n`;
		workspaces[dir] = { name: spec.name, ...pick(spec) };
	}
	const packages: Record<string, unknown> = {};
	for (const [dir, spec] of Object.entries(members))
		packages[spec.name] = [`${spec.name}@workspace:${dir}`];
	for (const [key, spec] of Object.entries(lock))
		packages[key] = [
			spec.resolution,
			"",
			spec.dependencies === undefined
				? {}
				: { dependencies: spec.dependencies },
			`sha512-${spec.resolution}`,
		];
	files["bun.lock"] =
		`${trailing({ lockfileVersion: 1, workspaces, packages })}\n`;
	return files;
}

function pick(
	spec: Partial<Record<(typeof FIELDS)[number], Deps>>,
): Partial<Record<(typeof FIELDS)[number], Deps>> {
	return Object.fromEntries(
		FIELDS.flatMap((field) =>
			spec[field] === undefined ? [] : [[field, spec[field]]],
		),
	);
}
