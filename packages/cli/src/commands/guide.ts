// `quest guide`: the format, workflow, and rules agents follow.

import { GUIDE_SECTIONS } from "../quest/skills";
import { type Cli, UsageError } from "./cli";

/** Register `quest guide`. */
export function registerGuide(cli: Cli): void {
	const { out, program } = cli;
	program
		.command("guide")
		.summary("Print the quest guide: the format, workflow, and rules agents follow")
		.description(
			"Print the quest guide: the format, workflow, and rules agents follow. Each skill already carries " +
				`the sections it needs. Name sections to print only those: ${GUIDE_SECTIONS.join(", ")}.`,
		)
		.argument("[section...]", "Sections to print, ignoring case")
		.action(async (sections: string[]) => {
			const { GUIDE, guideSections, sectionHeading } = await import("../quest/skills");
			if (sections.length === 0) return out.stdout(GUIDE);
			for (const section of sections) {
				try {
					sectionHeading(section);
				} catch (error) {
					throw new UsageError(error instanceof Error ? error.message : String(error));
				}
			}
			out.stdout(`${guideSections(sections)}\n`);
		});
}
