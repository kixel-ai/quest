// Print the installer as a release publishes it: the template with the publishing repository and tags filled in,
// so a fork's release installs the fork's binaries and refers to its release history.
//
//   installer-release.ts <owner/name> <tag> [last-intel-tag]
import { readFileSync } from "node:fs";

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG = /^v[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.+-]*$/;
const INTEL_TAG = /^v[0-9]+\.[0-9]+\.[0-9]+$/;

/** The installer template filled in for `repository`'s release `tag`, naming `lastIntelTag` (or none) to Intel Macs. */
export function render(repository: string, tag: string, lastIntelTag: string): string {
	if (!REPOSITORY.test(repository)) throw new Error(`Invalid repository: ${repository}`);
	if (!TAG.test(tag)) throw new Error(`Invalid release tag: ${tag}`);
	if (lastIntelTag !== "" && !INTEL_TAG.test(lastIntelTag))
		throw new Error(`Invalid Intel release tag: ${lastIntelTag}`);
	// Replacer functions, so a `$` in a value is never read as a replacement pattern.
	return readFileSync(new URL("installer.sh", import.meta.url), "utf8")
		.replaceAll("@REPOSITORY@", () => repository)
		.replaceAll("@TAG@", () => tag)
		.replaceAll("@LAST_INTEL_TAG@", () => lastIntelTag);
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	if (args.length < 2 || args.length > 3) {
		console.error("usage: installer-release.ts owner/name tag [last-intel-tag]");
		process.exit(2);
	}
	try {
		process.stdout.write(render(args[0]!, args[1]!, args[2] ?? ""));
	} catch (error) {
		console.error((error as Error).message);
		process.exit(1);
	}
}
