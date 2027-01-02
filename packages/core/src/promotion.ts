/** Root configurations release-plz reads. Both the nightly and the queue recognize versioned repositories here. */
export const RELEASE_PLZ_FILES = ["release-plz.toml", ".release-plz.toml"];

export class WorkflowParseError extends Error {}

/** Read the workflow inputs from the commits, independently of the editable promotion body. */
export function requiresPreview(git: (...args: string[]) => string, main: string, stable: string): boolean {
	for (const ref of [stable, main]) {
		if (git("ls-tree", "--name-only", ref, "--", ...RELEASE_PLZ_FILES)) return true;
		const workflows = git("ls-tree", "-z", "--name-only", ref, "--", ".github/workflows/");
		for (const path of workflows.split("\0")) {
			if (!/\.ya?ml$/i.test(path)) continue;
			const text = git("show", `${ref}:${path}`);
			if (!/promote\.yml/i.test(text)) continue;
			type Job = { uses?: string; with?: { preview?: unknown } };
			let workflow: { jobs?: Record<string, Job> };
			try {
				workflow = Bun.YAML.parse(text) as typeof workflow;
			} catch (error) {
				throw new WorkflowParseError(`${ref}:${path}: ${String(error)}`);
			}
			for (const job of Object.values(workflow?.jobs ?? {})) {
				if (/\/\.github\/workflows\/promote\.yml(?:@.+)?$/i.test(job?.uses ?? "") && job.with?.preview) return true;
			}
		}
	}
	return false;
}

export interface PreviewInputs {
	main: string;
	stable: string;
	release: string | null;
}

export function label(s: PreviewInputs) {
	return `Verified main \`${s.main}\` against stable \`${s.stable}\`${s.release === null ? "" : ` with latest release \`${s.release}\``}`;
}

export const previewBlock = /<!-- quest-preview -->\r?\n([\s\S]*?)\r?\n<!-- \/quest-preview -->/;

/** Check only the generated block. Migration notes may surround it. */
export function currentPreview(body: string, inputs: PreviewInputs): boolean {
	const block = previewBlock.exec(body);
	if (!block || body.replace(block[0], "").includes("quest-preview -->")) return false;
	const [heading, blank, ...rows] = block[1]!.replaceAll("\r\n", "\n").split("\n");
	return (
		heading === label(inputs) && blank === "" && rows.length > 0 && rows.every((row) => /^- \S.* → \S.*$/.test(row))
	);
}
