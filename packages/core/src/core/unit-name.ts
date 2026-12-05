const CARGO = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const NPM = /^(?:@[a-z0-9_-][a-z0-9._-]*\/[a-z0-9_-]|[a-z0-9])[a-z0-9._-]*$/;

/** Whether a cache unit names a Cargo crate or an npm package. */
export const isPackageUnitName = (name: string): boolean =>
	CARGO.test(name) || (NPM.test(name) && !name.includes(".."));

/** A single report directory or object key segment for a package unit. */
export function unitNameSegment(name: string): string {
	// A scoped name starts with @, which becomes a marker no bare package name can contain.
	// Escape a terminal dot too, since Windows strips it from directory names.
	return name.startsWith("@") ? encodeURIComponent(name).replace(/\.$/, "%2E") : name;
}
