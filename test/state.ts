// Gives each test its own XDG_STATE_HOME, XDG_CONFIG_HOME, XDG_CACHE_HOME, and HOME, so a test that calls `main()` or
// `hook()` in process never reads or writes the host's quest state, tokens, record queue, caches, or rule files.
// Every directory lives under the run's parent (test/temp.ts).

import { join } from "node:path";

import { afterAll, afterEach, beforeEach } from "bun:test";

import { makeTemp, releaseFallback, remove } from "./temp";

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

// Bun emits no `exit` event in a test process, but runs a preload's `afterAll` once its last file ends.
afterAll(releaseFallback);
