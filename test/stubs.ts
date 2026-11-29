// Vitest's `vi.stubEnv`, `vi.stubGlobal`, `vi.waitFor`, and `vi.mocked`, which `bun:test`'s `vi` lacks. A test undoes its stubs
// with `unstubAllEnvs` and `unstubAllGlobals`, as it did under Vitest.

import type { Mock } from "bun:test";

const envs = new Map<string, string | undefined>();
const globals = new Map<string, PropertyDescriptor | undefined>();

/** Sets an environment variable until `unstubAllEnvs`. */
export function stubEnv(name: string, value: string | undefined): void {
	if (!envs.has(name)) envs.set(name, process.env[name]);
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

/** Restores every environment variable `stubEnv` changed. */
export function unstubAllEnvs(): void {
	for (const [name, value] of envs) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	envs.clear();
}

/** Replaces a global until `unstubAllGlobals`. */
export function stubGlobal(name: string, value: unknown): void {
	if (!globals.has(name)) globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: true });
}

/** Restores every global `stubGlobal` replaced. */
export function unstubAllGlobals(): void {
	for (const [name, descriptor] of globals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else delete (globalThis as Record<string, unknown>)[name];
	}
	globals.clear();
}

/** Retries `check` every `interval` ms until it stops throwing, or throws its last error after `timeout` ms. */
export async function waitFor<T>(check: () => T | Promise<T>, { timeout = 1000, interval = 10 } = {}): Promise<T> {
	const deadline = Date.now() + timeout;
	for (;;) {
		try {
			return await check();
		} catch (error) {
			if (Date.now() >= deadline) throw error;
			await new Promise((resolve) => setTimeout(resolve, interval));
		}
	}
}

/** Types a function a module mock or spy replaced as the mock it is. */
export function mocked<T extends (...args: never[]) => unknown>(fn: T): Mock<T> {
	return fn as unknown as Mock<T>;
}
