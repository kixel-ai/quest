// The options that give a PR or comment its body.

import { readFileSync } from "node:fs";
import { type Command, Option } from "commander";

/** Add the options giving a body. */
export const bodyOptions = (command: Command) =>
	command
		.addOption(new Option("-b, --body <text>", "Body text").conflicts("bodyFile"))
		.option("-F, --body-file <file>", "Read the body from a file, or - for stdin");

/** The body the options give, `null` when they give none. */
export const bodyText = (options: { body?: string; bodyFile?: string }): string | null =>
	options.body ??
	(options.bodyFile === undefined ? null : readFileSync(options.bodyFile === "-" ? 0 : options.bodyFile, "utf8"));
