import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { RUN_TEMP } from "../src/temp";

test("each test's state and config directories are temporary, apart from the host's", () => {
	const host = { XDG_STATE_HOME: join(homedir(), ".local", "state"), XDG_CONFIG_HOME: join(homedir(), ".config") };
	for (const [name, fallback] of Object.entries(host)) {
		const dir = process.env[name] ?? "";
		// Inside this test's own `quest-xdg-*` directory under the run's parent, wherever that lies, even under the
		// home directory.
		expect(dirname(dir).startsWith(join(process.env[RUN_TEMP]!, "quest-xdg-"))).toBe(true);
		expect(dir).not.toBe(fallback);
	}
});
