import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "bun:test";

import { verdict } from "../packages/cli/src/review";
import { type Call, agyFakes, git, quest, setup, write } from "./review-fakes";
import { moveBase, reviewersOf } from "./review-shared";
import { stubEnv, unstubAllEnvs } from "./stubs";

afterEach(() => {
	unstubAllEnvs();
});

/** The agy turns a run made, leaving out its status checks. */
const neonTurns = (calls: Call[]) => calls.filter((call) => call.argv.includes("gemini-4-neon"));

const HIGH = JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." });
const CLEAN = JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] });

agyFakes(
	"a shell-less seat reads source lines beside a PNG, whatever the head's attributes, as text",
	async () => {
		const s = setup();
		stubEnv("FAKE_RISK", HIGH);
		stubEnv("FAKE_REPLY", CLEAN);
		const mergeBase = moveBase(s.repo, (dir) => writeFileSync(join(dir, "src", "table.ts"), "const old = 1;\0\n"));
		git(s.repo, "fetch", "-q", "origin");
		git(s.repo, "rebase", "-q", "origin/main");
		writeFileSync(join(s.repo, "src", "table.ts"), "const fresh = 2;\0\n");
		// A NUL past the 8,000 bytes Git checks keeps a file inline, so the main diff is escaped whole; a backslash
		// reads apart from an escape.
		write(s.repo, "src/big.ts", `${"// filler\n".repeat(1000)}`);
		git(s.repo, "add", "-A");
		git(s.repo, "commit", "-qm", "filler");
		writeFileSync(join(s.repo, "src", "big.ts"), `${"// filler\n".repeat(1000)}const late = "\\x00";\0\n`);
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0xff, 0x00]);
		writeFileSync(join(s.repo, "logo.png"), png);
		// The head marks its own source binary and unshown, which the export ignores.
		write(s.repo, ".gitattributes", "*.ts binary -diff\n");
		git(s.repo, "add", "-A");
		git(s.repo, "commit", "-qm", "binary");
		const out = await quest("--root", s.repo, "review", "--size", "L");
		expect(out.code, out.stderr).toBe(0);
		expect(reviewersOf(out.stdout)).toContain("reviewer agy gemini-4-neon medium third");
		const review = neonTurns(s.calls())[0]!;
		const files = review.workspace!;
		const diff = files["diff-1.diff"]!;
		expect(git(s.repo, "merge-base", "HEAD", "origin/main")).toBe(mergeBase);
		// Text the binary detection passes stays inline, and no raw byte is left for a file reader to refuse.
		expect(diff).toContain("+export const x = 2;");
		expect(diff).toContain("+*.ts binary -diff");
		const dir = join(review.cwd, "..");
		expect(diff).toContain(
			`Binary files a/logo.png and b/logo.png differ; ${join(dir, "diff-1", "1.diff")} holds its diff`,
		);
		expect(diff).toContain(
			`Binary files a/src/table.ts and b/src/table.ts differ; ${join(dir, "diff-1", "2.diff")}`,
		);
		for (const name of ["diff-1.diff", "diff-1/1.diff", "diff-1/2.diff"])
			expect(files[name], name).toMatch(/^[\t\n\x20-\x7e]*$/);
		expect(files["diff-1/1.diff"]).toContain("+\\x89PNG\\x0d");
		expect(files["diff-1/2.diff"]).toContain("\n-const old = 1;\\x00\n+const fresh = 2;\\x00\n");
		expect(diff).toContain('+const late = "\\x5cx00";\\x00\n');
		expect(diff).toContain(
			"This diff is written with each byte outside printable ASCII, and each backslash, written as \\xHH.",
		);
	},
	20_000,
);

agyFakes(
	"a seat whose CLI could not read the diff passes to the next model, and its next session reviews the whole range",
	async () => {
		const s = setup();
		stubEnv("FAKE_RISK", HIGH);
		stubEnv("FAKE_REPLY", CLEAN);
		stubEnv("FAKE_UNREAD", "read");
		const first = await quest("--root", s.repo, "review", "--size", "L");
		expect(first.code, first.stderr).toBe(0);
		expect(first.stdout).toContain("\nskipped agy gemini-4-neon medium unreadable\n");
		expect(reviewersOf(first.stdout)).toEqual([
			"reviewer codex gpt-6.2-astra high",
			"reviewer claude claude-opus-5-5 high second",
			"reviewer codex gpt-6.2-sol xhigh third",
		]);
		// The failed read of the head's file was retried, so only the diff counts as unread, and no report turn ran.
		expect(first.stderr + first.stdout).not.toContain("lib.ts");
		expect(neonTurns(s.calls()).map((call) => call.argv.includes("--json-schema"))).toEqual([false]);

		stubEnv("FAKE_UNREAD", "");
		write(s.repo, "src/lib.ts", "export const x = 3;\n");
		git(s.repo, "commit", "-qam", "more");
		const before = s.calls().length;
		const second = await quest("--root", s.repo, "review", "--size", "L");
		expect(second.code, second.stderr).toBe(0);
		expect(reviewersOf(second.stdout)).toContain("reviewer agy gemini-4-neon medium third");
		const mergeBase = git(s.repo, "merge-base", "HEAD", "origin/main");
		const head = git(s.repo, "rev-parse", "HEAD");
		const [review] = neonTurns(s.calls().slice(before));
		expect(review!.argv).not.toContain("--conversation");
		expect(review!.stdin).toContain(`holds \`git diff ${mergeBase}..${head}\``);
	},
	20_000,
);

agyFakes(
	"a resumed seat that says it could not read the diff passes it on, and its next session reviews the whole range",
	async () => {
		const s = setup();
		stubEnv("FAKE_RISK", HIGH);
		stubEnv("FAKE_REPLY", CLEAN);
		const first = await quest("--root", s.repo, "review", "--size", "L");
		expect(first.code, first.stderr).toBe(0);

		write(s.repo, "src/lib.ts", "export const x = 3;\n");
		git(s.repo, "commit", "-qam", "more");
		stubEnv("FAKE_UNREAD", "reply");
		const second = await quest("--root", s.repo, "review", "--size", "L");
		expect(second.code, second.stderr).toBe(0);
		expect(second.stdout).toContain("\nskipped agy gemini-4-neon medium unreadable\n");
		expect(reviewersOf(second.stdout)).toContain("reviewer codex gpt-6.2-sol xhigh third");

		stubEnv("FAKE_UNREAD", "");
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "again");
		const before = s.calls().length;
		const third = await quest("--root", s.repo, "review", "--size", "L");
		expect(third.code, third.stderr).toBe(0);
		expect(reviewersOf(third.stdout)).toContain("reviewer agy gemini-4-neon medium third");
		const head = git(s.repo, "rev-parse", "HEAD");
		const mergeBase = git(s.repo, "merge-base", "HEAD", "origin/main");
		const [review] = neonTurns(s.calls().slice(before));
		// The seat's session is Sol's now, so Neon's next one opens afresh on the whole change it never read.
		expect(review!.argv).not.toContain("--conversation");
		expect(review!.stdin).toContain(`holds \`git diff ${mergeBase}..${head}\``);
	},
	30_000,
);

for (const [name, as] of [
	["a file URI", "uri"],
	["a diff the round never wrote", "guess"],
] as const)
	agyFakes(
		`a failed agy read of ${name} counts by the file it names`,
		async () => {
			const s = setup();
			stubEnv("FAKE_RISK", HIGH);
			stubEnv("FAKE_REPLY", CLEAN);
			stubEnv("FAKE_UNREAD", "read");
			stubEnv("FAKE_UNREAD_AS", as);
			const out = await quest("--root", s.repo, "review", "--size", "L");
			expect(out.code, out.stderr).toBe(0);
			if (as === "uri") expect(out.stdout).toContain("\nskipped agy gemini-4-neon medium unreadable\n");
			else expect(reviewersOf(out.stdout)).toContain("reviewer agy gemini-4-neon medium third");
		},
		20_000,
	);

test("a reply names the diff files it was given that it could not read, whatever its score or what it leaves unsettled", () => {
	const reply = { score: 0, rationale: "Could not read the diff.", recommendation: null, findings: [] };
	const run = resolve("run", "x");
	const report = resolve("run", "y");
	const given = [
		{ cwd: join(run, "workspace"), files: [join(run, "diff-1.diff"), join(run, "diff-1", "1.diff")] },
		{ cwd: join(report, "workspace"), files: [join(report, "diff-1.diff")] },
	];
	const binary = { file: pathToFileURL(join(run, "diff-1", "1.diff")).href, reason: "binary" };
	expect(verdict({ structured: { ...reply, unread: [binary] } }, 0, 1, given).unread).toEqual([binary]);
	expect(
		verdict({ structured: { ...reply, unread: [{ file: "../diff-1.diff", reason: "binary" }] } }, 0, 1, given)
			.unread,
	).toHaveLength(1);
	// A fresh report turn reads its own copies, and an entry naming either turn's counts.
	expect(
		verdict(
			{ structured: { ...reply, unread: [{ file: join(report, "diff-1.diff"), reason: "binary" }] } },
			0,
			1,
			given,
		).unread,
	).toHaveLength(1);
	// One that could not read the diff settles nothing it would have had to.
	expect(verdict({ structured: { ...reply, unread: [binary], earlier: [] } }, 2, 1, given).unread).toEqual([binary]);
	// A note on anything but a diff file it was given, such as a guessed one or a path inside one, reads as no gap.
	for (const file of [join(run, "diff-2.diff"), "fixtures/change.patch", "assets/logo.png"])
		expect(verdict({ structured: { ...reply, unread: [{ file, reason: "binary" }] } }, 0, 1, given).unread).toEqual(
			[],
		);
	// A completed review can still score zero.
	expect(verdict({ structured: { ...reply, unread: [] } }, 0)).toMatchObject({ score: 0, unread: [] });
	expect(() => verdict({ structured: reply }, 0)).toThrow("no list of the files it could not read");
	expect(() => verdict({ structured: { ...reply, unread: ["diff-1.diff"] } }, 0)).toThrow("unread entry 1");
});
