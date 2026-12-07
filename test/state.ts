// Gives each test its own XDG_STATE_HOME, XDG_CONFIG_HOME, XDG_CACHE_HOME, and HOME, so a test that calls `main()` or
// `hook()` in process never reads or writes the host's quest state, tokens, record queue, caches, or rule files.
// Every directory lives under the run's parent (test/temp.ts).

import { join } from "node:path";

import { afterAll, afterEach, beforeEach } from "bun:test";

import { RUN_TEMP, create, makeTemp, remove } from "./temp";

// A bare `bun test` has no runner to make the run's parent, so this process makes its own and removes it on exit.
// Set in the environment, so a later preload in this process and every process a test starts reuse it.
if (!process.env[RUN_TEMP]) {
	const own = create();
	process.env[RUN_TEMP] = own;
	// Bun emits no `exit` event in a test process, but a preload's `afterAll` runs once its last file ends.
	afterAll(() => remove([own]));
}

const scratch: string[] = [];

/** A fresh directory under the run's parent, by its real path, removed after the current test. */
export function scratchDir(prefix: string): string {
	const dir = makeTemp(prefix);
	scratch.push(dir);
	return dir;
}

beforeEach(() => {
	const root = scratchDir("quest-xdg-");
	process.env.XDG_STATE_HOME = join(root, "state");
	process.env.XDG_CONFIG_HOME = join(root, "config");
	process.env.XDG_CACHE_HOME = join(root, "cache");
	process.env.HOME = join(root, "home");
	delete process.env.CLAUDE_CONFIG_DIR;
});

afterEach(() => remove(scratch.splice(0)));
