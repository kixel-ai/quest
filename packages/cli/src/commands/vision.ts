// `quest vision`: the shared engineering vision, followed by the repository's optional root VISION.md.

import { type Cli, DOCS } from "./cli";

/** Register `quest vision`. */
export function registerVision(cli: Cli): void {
	const { out, program, root } = cli;
	program
		.command("vision")
		.summary("Print the shared engineering vision and the repository's optional root VISION.md")
		.description(
			"Print the shared engineering vision, followed by the checkout's optional root VISION.md when present. " +
				"Planning skills (audit, brainstorm, import, plan) include both automatically.\n\n" +
				`${DOCS}/vision.md`,
		)
		.action(async () => {
			const { renderVision } = await import("../quest/skills");
			out.stdout(renderVision(root()));
		});
}
