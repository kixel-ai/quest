// Gives each test its own XDG_STATE_HOME, XDG_CONFIG_HOME, XDG_CACHE_HOME, and HOME, so a test that calls `main()` or
// `hook()` in process never reads or writes the host's quest state, tokens, record queue, caches, or rule files.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach } from "bun:test";

let root = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "quest-xdg-"));
	process.env.XDG_STATE_HOME = join(root, "state");
	process.env.XDG_CONFIG_HOME = join(root, "config");
	process.env.XDG_CACHE_HOME = join(root, "cache");
	process.env.HOME = join(root, "home");
	delete process.env.CLAUDE_CONFIG_DIR;
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});
