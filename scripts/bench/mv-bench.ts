// Measure `quest mv` on a large synthetic tree: an epic per milestone-sized
// chunk, cross-linked quests, and `count` quests moved to a new milestone.
//
//   bun scripts/bench/mv-bench.ts [quests=850] [moved=80] [mode=batch|single]
//
// `batch` moves them all in one `quest mv <src>... <dir>`; `single` runs one
// `quest mv <from> <to>` per quest, as the CLI required before batch moves.
// Prints the wall time of the moves alone, excluding building the tree.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { main } from "../../packages/cli/src/main";

const [quests = 850, moved = 80] = process.argv.slice(2, 4).map(Number);
const mode = process.argv[4] ?? "batch";
const root = mkdtempSync(join(tmpdir(), "quest-mv-bench-"));
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
const write = (path: string, text: string) => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
};

try {
	write("quest/README.md", "# Quests\n\n## Goal\n\nG.\n");
	write("quest/m0/README.md", "# M0\n\n## Goal\n\nG.\n");
	write("quest/m1/README.md", "# M1\n\n## Goal\n\nG.\n");
	const path = (i: number) => `quest/m0/e${Math.floor(i / 50)}/q${i}.md`;
	for (let e = 0; e * 50 < quests; e++) write(`quest/m0/e${e}/README.md`, `# E${e}\n\n## Goal\n\nG.\n`);
	for (let i = 0; i < quests; i++) {
		// Each quest relates to the next few, so moved quests link each other and stay linked from elsewhere.
		const related = [1, 7, 31]
			.map((step) => (i + step) % quests)
			.map((j) => `- [Q${j}](/${path(j)})`)
			.join("\n");
		write(path(i), `# [S] Q${i}\n\n## Goal\n\nG.\n\n## Related\n\n${related}\n`);
	}
	git("init", "-q", "-b", "main");
	git("-c", "user.name=bench", "-c", "user.email=bench@example.com", "add", "-A");
	git("-c", "user.name=bench", "-c", "user.email=bench@example.com", "commit", "-q", "-m", "init");

	// Every tenth quest, so the moves span every epic.
	const picked = Array.from({ length: moved }, (_, k) => path((k * 10) % quests));
	const out = { stdout: () => {}, stderr: () => {} };
	const start = performance.now();
	if (mode === "single") {
		for (const from of picked) {
			const code = await main(["--root", root, "mv", from, `quest/m1/${from.split("/").pop()}`], out);
			if (code !== 0) throw new Error(`quest mv ${from} exited ${code}`);
		}
	} else {
		const code = await main(["--root", root, "mv", ...picked, "quest/m1"], out);
		if (code !== 0) throw new Error(`quest mv exited ${code}`);
	}
	const seconds = (performance.now() - start) / 1000;
	console.log(`${mode}: ${quests} quests, ${moved} moved in ${seconds.toFixed(2)}s`);
} finally {
	rmSync(root, { recursive: true, force: true });
}
