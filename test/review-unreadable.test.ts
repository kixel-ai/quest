import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { ReviewOutageError } from "../packages/cli/src/review/errors";
import { exportDiff, unreadDiffs } from "../packages/cli/src/review/export";
import { review } from "../packages/cli/src/review/review";
import { agyFakes, git, judges, quest, setup, write } from "./review-fakes";
import { stubEnv, unstubAllEnvs } from "./stubs";

afterEach(unstubAllEnvs);

const isValidUtf8WithoutNul = (buf: Buffer) => {
	if (buf.includes(0)) return false;
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(buf);
		return true;
	} catch {
		return false;
	}
};

const commitBytes = (repo: string, rel: string, data: Buffer, message: string) => {
	const full = join(repo, rel);
	mkdirSync(join(full, ".."), { recursive: true });
	writeFileSync(full, data);
	git(repo, "add", rel);
	git(repo, "commit", "-m", message);
};

const runExport = (repo: string, range: string) => {
	const dir = mkdtempSync(join(tmpdir(), "quest-export-diff-"));
	try {
		const empty = execFileSync("git", ["-C", repo, "mktree"], { input: "", encoding: "utf8" }).trim();
		const files = exportDiff(repo, empty, range, join(dir, "diff-1"));
		const contents = Object.fromEntries(files.map((file) => [relative(dir, file), readFileSync(file)]));
		return { dir, files: files.map((file) => relative(dir, file)), contents };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

test("exportDiff writes readable UTF-8 stubs for binary add/delete/modify and ignores head .gitattributes", () => {
	const s = setup(null);
	git(s.repo, "checkout", "main");
	commitBytes(s.repo, "fixtures/legacy.h264", Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0xff, 0xfe]), "add h264");
	commitBytes(s.repo, "src/table.ts", Buffer.from('export const table = ["old"];\0\\tail\n'), "add nul table");
	git(s.repo, "push", "origin", "main");
	git(s.repo, "checkout", "feature");
	git(s.repo, "merge", "--no-edit", "main");

	write(s.repo, ".gitattributes", "*.ts binary -diff\n");
	write(s.repo, "src/lib.ts", "export const x = 42;\n");
	rmSync(join(s.repo, "fixtures/legacy.h264"));
	mkdirSync(join(s.repo, "assets"), { recursive: true });
	writeFileSync(
		join(s.repo, "assets/icon.png"),
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]),
	);
	writeFileSync(join(s.repo, "src/table.ts"), Buffer.from('export const table = ["fresh"];\0\\tail\n'));
	git(s.repo, "add", "-A");
	git(s.repo, "commit", "-m", "mixed text and binary changes");

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const exported = runExport(s.repo, `${base}..${head}`);

	const mainBuf = exported.contents["diff-1.diff"]!;
	expect(isValidUtf8WithoutNul(mainBuf)).toBe(true);
	const mainText = mainBuf.toString("utf8");
	// Controlled --attr-source keeps src/lib.ts inline despite head .gitattributes marking *.ts binary -diff.
	expect(mainText).toContain("+export const x = 42;");
	expect(mainText).toContain("Binary file b/assets/icon.png added;");
	expect(mainText).toContain("Binary file a/fixtures/legacy.h264 deleted;");
	expect(mainText).toContain("Binary files a/src/table.ts and b/src/table.ts differ;");

	const escapedFiles = Object.entries(exported.contents).filter(([name]) => name.startsWith(`diff-1${sep}`));
	expect(escapedFiles).toHaveLength(3);
	for (const [, buf] of escapedFiles) {
		expect(isValidUtf8WithoutNul(buf)).toBe(true);
		expect(/^[\t\n\x20-\x7e]*$/.test(buf.toString("utf8"))).toBe(true);
	}
	const tableDiff = escapedFiles.map(([, buf]) => buf.toString("utf8")).find((c) => c.includes("src/table.ts"));
	expect(tableDiff).toBeDefined();
	expect(tableDiff).toContain('-export const table = ["old"];\\x00\\x5ctail');
	expect(tableDiff).toContain('+export const table = ["fresh"];\\x00\\x5ctail');
});

test("exportDiff keeps a large (>1 MB) clean UTF-8 text diff inline and unescaped", () => {
	const s = setup(null);
	const line = "export const payload = '0123456789abcdef0123456789abcdef'; // utf8 ✓\n";
	write(s.repo, "src/large.ts", line.repeat(18_000));
	git(s.repo, "add", "src/large.ts");
	git(s.repo, "commit", "-m", "add large clean text file");

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const exported = runExport(s.repo, `${base}..${head}`);

	const mainBuf = exported.contents["diff-1.diff"]!;
	expect(isValidUtf8WithoutNul(mainBuf)).toBe(true);
	expect(mainBuf.length).toBeGreaterThan(1_000_000);
	const mainText = mainBuf.toString("utf8");
	expect(mainText).toContain("// utf8 ✓");
	expect(mainText).not.toContain("This diff is written");
	expect(exported.files).toEqual(["diff-1.diff"]);
});

test("exportDiff escapes the main diff when a NUL byte appears past Git's 8,000-byte binary sniff", () => {
	const s = setup(null);
	const prefix = Buffer.from("// clean ascii line\n".repeat(500));
	commitBytes(s.repo, "src/late-nul.ts", Buffer.concat([prefix, Buffer.from("const z = 1;\0\n")]), "add late nul");

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const exported = runExport(s.repo, `${base}..${head}`);

	const mainBuf = exported.contents["diff-1.diff"]!;
	expect(isValidUtf8WithoutNul(mainBuf)).toBe(true);
	const mainText = mainBuf.toString("utf8");
	expect(mainText).toContain("+const z = 1;\\x00");
	expect(mainText).toContain("This diff is written with each byte outside printable ASCII");
	expect(/^[\t\n\x20-\x7e]*$/.test(mainText)).toBe(true);
});

test("exportDiff escapes the main diff when invalid UTF-8 appears without any NUL byte", () => {
	const s = setup(null);
	commitBytes(
		s.repo,
		"src/latin1.txt",
		Buffer.concat([Buffer.from("plain ascii header\n".repeat(40)), Buffer.from([0xff, 0xfe, 0xfd, 0x0a])]),
		"add invalid utf8",
	);

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const exported = runExport(s.repo, `${base}..${head}`);

	const mainBuf = exported.contents["diff-1.diff"]!;
	expect(isValidUtf8WithoutNul(mainBuf)).toBe(true);
	const mainText = mainBuf.toString("utf8");
	expect(mainText).toContain("+\\xff\\xfe\\xfd");
	expect(mainText).toContain("This diff is written with each byte outside printable ASCII");
	expect(/^[\t\n\x20-\x7e]*$/.test(mainText)).toBe(true);
});

test("exportDiff handles an all-binary change cleanly", () => {
	const s = setup(null);
	git(s.repo, "checkout", "main");
	git(s.repo, "checkout", "-B", "feature");
	commitBytes(s.repo, "blob.bin", Buffer.from([0x00, 0x01, 0x02, 0xff]), "add binary only");

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const exported = runExport(s.repo, `${base}..${head}`);

	expect(exported.files).toEqual(["diff-1.diff", join("diff-1", "1.diff")]);
	expect(exported.contents["diff-1.diff"]!.toString("utf8")).toContain("Binary file b/blob.bin added;");
	expect(exported.contents[join("diff-1", "1.diff")]!.toString("utf8")).toContain("\\x00\\x01\\x02\\xff");
});

test("unreadDiffs flags failed diff reads (including file:// URIs), ignores head reads, and clears retried reads", () => {
	const dir = mkdtempSync(join(tmpdir(), "quest-unread-"));
	try {
		const cwd = join(dir, "workspace");
		mkdirSync(cwd, { recursive: true });
		const diff1 = join(dir, "diff-1.diff");
		const nested = join(dir, "diff-1", "1.diff");
		mkdirSync(join(dir, "diff-1"), { recursive: true });
		writeFileSync(diff1, "");
		writeFileSync(nested, "");
		const call = {
			argv: [],
			stdin: "",
			env: {},
			workspace: { dir, cwd, diffs: ["diff-1.diff", join("diff-1", "1.diff")] },
		};
		expect(unreadDiffs(call, { reads: [{ path: pathToFileURL(diff1).href, read: false }] })).toEqual(["diff-1.diff"]);
		expect(
			unreadDiffs(call, {
				reads: [
					{ path: join(dir, "head", "blob.bin"), read: false },
					{ path: diff1, read: false },
					{ path: diff1, read: true },
				],
			}),
		).toEqual([]);
		expect(unreadDiffs(call, { reads: [{ path: nested, read: false }] })).toEqual([join("diff-1", "1.diff")]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

agyFakes("a failed agy read_file on a diff file declines the seat and keeps the full range unreviewed", async () => {
	const s = setup(null);
	const base = git(s.repo, "rev-parse", "main");
	const head = git(s.repo, "rev-parse", "HEAD");
	stubEnv("FAKE_FAILS", "claude-opus-5-6");
	stubEnv("FAKE_LIMITED", "unknown");
	stubEnv("FAKE_AGY_READS", JSON.stringify([{ path: "diff-1.diff", state: "ERROR", uri: true }]));

	const err = await review({ root: s.repo }, { env: process.env, queue: () => {} }).catch((e: unknown) => e);
	expect(err).toBeInstanceOf(ReviewOutageError);
	expect((err as Error).message).toContain("could not read diff-1.diff");

	stubEnv(
		"FAKE_AGY_READS",
		JSON.stringify([
			{ path: "head/src/lib.ts", state: "ERROR" },
			{ path: "diff-1.diff", state: "ERROR" },
			{ path: "diff-1.diff", state: "DONE" },
		]),
	);
	const recovered = await review({ root: s.repo }, { env: process.env, queue: () => {} });
	expect(recovered.rounds.map((r) => r.reviewer)).toEqual(["codex", "agy"]);
	const agyCalls = s.calls().filter((c) => c.argv.includes("--model") && c.argv.includes("gemini-4-neon"));
	expect(agyCalls.filter((call) => !judges(call)).at(-1)!.stdin).toContain(`${base}..${head}`);
});

agyFakes(
	"an unread agy diff in offline range review exits 1 as an incomplete verdict, not a harness outage",
	async () => {
		const s = setup(null);
		stubEnv("FAKE_AGY_READS", JSON.stringify([{ path: "diff-1.diff", state: "ERROR" }]));
		const run = await quest(
			"--root",
			s.repo,
			"review",
			"--head",
			"feature",
			"--base",
			"main",
			"--harness",
			"agy",
			"--model",
			"gemini-4-neon",
			"--effort",
			"high",
			"--json",
		);
		expect(run.code).toBe(1);
		expect(run.stdout).toBe("");
		expect(run.stderr).toContain("reviewed=false");
		expect(run.stderr).toContain("could not read diff-1.diff");
	},
);
