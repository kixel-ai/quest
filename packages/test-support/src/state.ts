// Gives each test its own XDG_STATE_HOME, XDG_CONFIG_HOME, XDG_CACHE_HOME, XDG_DATA_HOME, HOME, and USERPROFILE, and
// unsets the agents' own config variables, so a test that calls `main()` or `hook()` in process, or spawns quest with
// the inherited environment, never reads or writes the host's quest state, tokens, record queue, caches, rule files, or
// agent settings. Every directory lives under the run's parent (temp.ts). Module-level code in a test file, which
// runs before any test, gets a home of the process's own, and home.ts fails the process if anything still
// changed the real home's agent settings.

import { afterAll, afterEach, beforeEach } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { guard } from "./home";
import { makeTemp, releaseFallback, remove } from "./temp";

const checkHome = guard();

const scratch: string[] = [];

/** A fresh directory under the run's parent, by its real path, removed after the current test. */
export function scratchDir(prefix: string): string {
	const dir = makeTemp(prefix);
	scratch.push(dir);
	return dir;
}

/** Points the home and state variables at fresh directories under `root`. */
function isolate(root: string): void {
	process.env.XDG_STATE_HOME = join(root, "state");
	process.env.XDG_CONFIG_HOME = join(root, "config");
	process.env.XDG_CACHE_HOME = join(root, "cache");
	process.env.XDG_DATA_HOME = join(root, "data");
	process.env.HOME = join(root, "home");
	process.env.USERPROFILE = join(root, "home");
	// As any account's home does, it exists: Windows' `homedir()` reads USERPROFILE, and nothing starts in a missing one.
	mkdirSync(process.env.HOME);
	delete process.env.CLAUDE_CONFIG_DIR;
	delete process.env.CODEX_HOME;
	delete process.env.T3CODE_HOME;
	delete process.env.QUEST_MODELS_FILE;
}

// Removed by the process's end, with the rest of the run's parent.
isolate(makeTemp("quest-xdg-"));

beforeEach(() => isolate(scratchDir("quest-xdg-")));

afterEach(() => remove(scratch.splice(0)));

// Bun emits no `exit` event in a test process, but runs a preload's `afterAll` once its last file ends.
afterAll(() => {
	releaseFallback();
	checkHome();
});
