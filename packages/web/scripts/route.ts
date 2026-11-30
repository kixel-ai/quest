// Which tests a change runs, apart from scripts/check.ts so its test loads it without Node's types:
//
// - Quests and docs outside src/ and test/: none, since nothing builds or runs them.
// - The browser script, src/client/: the Node tests in test/unit/, where its tests live, and test/ui.test.ts, which
//   reads its bundle as the Worker serves it; the Worker never imports it.
// - A test file: that file.
// - Anything else, such as src/, migrations/, a test helper, or the config: every test.

/** What the paths `changed` need run: every test, or only the test paths it lists, none at all included. */
export function route(changed: string[]): "all" | string[] {
	const tests = new Set<string>();
	for (const path of changed) {
		const prose = path.endsWith(".md") && !path.startsWith("src/") && !path.startsWith("test/");
		if (path.startsWith("quest/") || prose) continue;
		if (path.startsWith("src/client/")) {
			tests.add("test/unit/");
			tests.add("test/ui.test.ts");
		} else if (path.startsWith("test/") && path.endsWith(".test.ts")) tests.add(path);
		else return "all";
	}
	return [...tests];
}
