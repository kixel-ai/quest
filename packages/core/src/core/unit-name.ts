const CARGO = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const NPM = /^(?:@[a-z0-9_-][a-z0-9._-]*\/[a-z0-9_-]|[a-z0-9])[a-z0-9._-]*$/;

/** Whether a cache unit names a Cargo crate or an npm package. */
export const isPackageUnitName = (name: string): boolean =>
	CARGO.test(name) || (NPM.test(name) && !name.includes(".."));

/** A single report directory or object key segment for a package unit. */
export function unitNameSegment(name: string): string {
	// Escaping adds a %, which no package name contains: a scoped name's @ becomes %40, and a
	// terminal dot becomes %2E because Windows strips it from directory names.
	return name.startsWith("@") || name.endsWith(".") ? encodeURIComponent(name).replace(/\.$/, "%2E") : name;
}

/** Whether `name` is a valid npm package name: lowercase, with at most one `@scope/`. */
export const isNpmPackageName = (name: string): boolean => NPM.test(name) && !name.includes("..");
