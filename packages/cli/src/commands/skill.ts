// `quest skill`: a skill with everything it builds on.

import { type Cli, DOCS, UsageError } from "./cli";

/** Register `quest skill`. */
export function registerSkill(cli: Cli): void {
	const { out, print, program, root } = cli;
	program
		.command("skill")
		.summary("Print a skill's instructions, or list the skills with no name")
		.description(
			"Print a skill's instructions, with every skill and guide section it builds on (plus the shared vision " +
				"and the checkout's optional root VISION.md for planning skills), or list the skills with no name. " +
				"The stubs quest init writes run this, so the installed binary decides what an agent follows.\n\n" +
				`${DOCS}/agents.md`,
		)
		.argument("[name]", "Skill to print")
		.action(async (name: string | undefined) => {
			const { SKILLS, skill } = await import("../quest/skills");
			if (name === undefined) {
				for (const s of SKILLS) print(`${s.name} - ${s.description}`);
				return;
			}
			const found = skill(name);
			if (!found) throw new UsageError(`no skill named ${name} (have: ${SKILLS.map((s) => s.name).join(", ")})`);
			out.stdout(found.render(root()));
		});
}
