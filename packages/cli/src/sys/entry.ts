import { fileURLToPath } from "node:url";

/** Invoke the current Quest, whether it is compiled, a Bun bundle, or running from source. */
export function questExecutable(entry: string[]): [string, ...string[]] {
	const [script = "", executable = process.execPath] = entry;
	if (/^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(script)) return [executable];
	// Source imports the bundled Markdown as text, even when the child starts in another repository. This package's
	// config applies whichever of the checkout's scripts is the entry.
	const config = script.endsWith(".ts")
		? [`--config=${fileURLToPath(new URL("../../bunfig.toml", import.meta.url))}`]
		: [];
	return [executable, "--no-env-file", ...config, script];
}
