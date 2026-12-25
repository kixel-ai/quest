import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";

const entry = fileURLToPath(new URL("./resolve-entry.ts", import.meta.url));
const bunfig = fileURLToPath(new URL("../../../bunfig.toml", import.meta.url));

/** The shell command running this checkout's `quest resolve`, which takes the files to merge. */
export const RESOLVE = `'${process.execPath}' --config='${bunfig}' '${entry}'`;

/**
 * Puts a `quest` first on PATH until the test ends that answers only the two commands the merge driver runs, failing
 * on any other.
 */
export function resolverOnPath(): void {
	const tools = tempDir();
	writeFileSync(
		join(tools, "quest"),
		`#!/bin/sh
case "$1 $2" in
"help resolve") exit 0 ;;
"resolve "*) shift; exec ${RESOLVE} "$@" ;;
esac
echo "this test's quest only resolves, not: $*" >&2
exit 64
`,
		{ mode: 0o755 },
	);
	stubEnv("PATH", `${tools}${delimiter}${process.env.PATH}`);
}
