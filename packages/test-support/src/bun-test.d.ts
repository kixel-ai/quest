// Bun types ``toBe`, `toEqual`, `toStrictEqual`, and `toContainEqual` to accept only the actual value's type, as Jest's do;
// Vitest's accepted any, and a test comparing a literal against a wider or narrower value relies on that.
import "bun:test";

declare module "bun:test" {
	interface Matchers<T> {
		toBe(expected: unknown): void;
		toEqual(expected: unknown): void;
		toStrictEqual(expected: unknown): void;
		toContainEqual(expected: unknown): void;
	}
}
