// Per-test teardown that test/preload.ts registers once for the whole process. A module that calls `afterEach`
// when first imported binds the hook only to the first test file importing it, so a later file sharing a
// `bun test` process would skip its cleanup. Imports nothing from `bun:test`, since scripts/test.ts imports
// test/fixers.ts, which uses `onTestEnd`, outside any test.

import { cpSync } from "node:fs";

import { unstubAllEnvs, unstubAllGlobals } from "./stubs";
import { makeTemp, remove } from "./temp";

const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
const processClosers: (() => Promise<void>)[] = [];
const templates: string[] = [];

/** Runs `close` when the test ends, before its stubs are restored and its temporary directories are removed. */
export function onTestEnd(close: () => Promise<void>): void {
	closers.push(close);
}

/** Runs `close` when the test process finishes its last file, before temporary templates are removed. */
export function onProcessEnd(close: () => Promise<void>): void {
	processClosers.push(close);
}

/** A fresh temporary directory, removed after the test, by its real path as Git and Cargo name it. */
export function tempDir(): string {
	const dir = makeTemp("quest-test-");
	dirs.push(dir);
	return dir;
}

/**
 * A repository, or any directory, that `build` makes once, on first use, in an
 * empty directory, then copied for each use into `dir` or a fresh temporary
 * directory. It lives until the process ends, since a shared module's template
 * serves every test file loading that module. Every git process is slow to start on Windows, so tests copy
 * repositories rather than spawn git to make each one.
 */
export function template(build: (dir: string) => void): (dir?: string) => string {
	let built: string | undefined;
	return (dir = tempDir()) => {
		if (built === undefined) {
			const fresh = makeTemp("quest-template-");
			templates.push(fresh);
			build(fresh);
			built = fresh;
		}
		cpSync(built, dir, { recursive: true });
		return dir;
	};
}

/**
 * Each test's teardown: runs its closers, then restores its stubs and removes its directories even when a closer
 * throws, throwing the first failure.
 */
export async function endTest(): Promise<void> {
	const failed: unknown[] = [];
	for (const close of closers.splice(0))
		try {
			await close();
		} catch (error) {
			failed.push(error);
		}
	unstubAllEnvs();
	unstubAllGlobals();
	try {
		remove(dirs.splice(0));
	} catch (error) {
		failed.push(error);
	}
	if (failed.length === 1) throw failed[0];
	if (failed.length) throw new AggregateError(failed, "test teardown failed");
}

/** The process's teardown: stops process-wide fixtures and removes every template once the last test file ends. */
export async function endProcess(): Promise<void> {
	const failed: unknown[] = [];
	for (const close of processClosers.splice(0))
		try {
			await close();
		} catch (error) {
			failed.push(error);
		}
	try {
		remove(templates.splice(0));
	} catch (error) {
		failed.push(error);
	}
	if (failed.length === 1) throw failed[0];
	if (failed.length) throw new AggregateError(failed, "process teardown failed");
}
