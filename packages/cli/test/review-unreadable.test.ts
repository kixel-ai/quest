import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { ReviewOutageError } from "../src/review/errors";
import { agy } from "../src/review/harnesses/agy";
import type { Context, Turn } from "../src/review/harnesses/types";
import { DIFF_FLAGS, ESCAPES, emptyTree, escaped, roundDiff, sanitizeDiff } from "../src/review/history";
import { unreadDiffs } from "../src/review/runner";
import { tempDir } from "./fixture";
import { fakes, git, quest, review, setup, write } from "./review-fakes";

afterEach(unstubAllEnvs);

function commitBytes(repo: string, path: string, bytes: Buffer, message: string) {
	const full = join(repo, path);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, bytes);
	git(repo, "add", "--", path);
	git(repo, "commit", "-qm", message);
}

function isValidUtf8WithoutNul(buf: Buffer): boolean {
	if (buf.includes(0)) return false;
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(buf);
		return true;
	} catch {
		return false;
	}
}

function diffContext(root: string, readable: string): Context {
	return {
		mergeBase: git(root, "rev-parse", "main"),
		root,
		scratch: dirname(readable),
		instructions: "",
		model: "gemini-4-neon",
		effort: "high",
		schema: { type: "object" },
		env: process.env,
		readable,
	};
}

function runRoundDiff(repo: string, range: string, name = "change.patch", readable = join(tempDir(), "diff")) {
	mkdirSync(readable, { recursive: true });
	const ctx = diffContext(repo, readable);
	const files = roundDiff(ctx, emptyTree(repo), name, range);
	return {
		readable,
		files,
		contents: Object.fromEntries(files.map((file) => [file, readFileSync(file)])),
	};
}

test("roundDiff handles binary add, delete, modify, pure rename, and modified rename", () => {
	const s = setup(null);
	git(s.repo, "checkout", "-q", "main");
	const purePayload = Buffer.concat([Buffer.from("PURE\x00"), Buffer.alloc(64, 0x41), Buffer.from("\x00END\n")]);
	const modPayload = Buffer.concat([Buffer.from("MOD\x00"), Buffer.alloc(64, 0x42), Buffer.from("\x00END\n")]);
	commitBytes(s.repo, "assets/deleted.bin", Buffer.from([0x00, 0x01, 0x02, 0x03]), "base deleted");
	commitBytes(s.repo, "assets/modified.bin", Buffer.from([0x00, 0x10, 0x20, 0x30]), "base modified");
	commitBytes(s.repo, "assets/pure-old.bin", purePayload, "base pure rename");
	commitBytes(s.repo, "assets/mod-old.bin", modPayload, "base mod rename");
	git(s.repo, "checkout", "-q", "-B", "feature");

	// Add
	commitBytes(s.repo, "assets/added.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]), "add binary");
	// Delete
	git(s.repo, "rm", "-q", "assets/deleted.bin");
	git(s.repo, "commit", "-qm", "delete binary");
	// Modify
	commitBytes(s.repo, "assets/modified.bin", Buffer.from([0x00, 0x10, 0x99, 0x30]), "modify binary");
	// Pure 100% rename (no content diff -> stays inline!)
	git(s.repo, "mv", "assets/pure-old.bin", "assets/pure-new.bin");
	git(s.repo, "commit", "-qm", "pure rename");
	// Modified rename (high similarity with content diff -> stub preserves rename from/to + companion holds escaped diff)
	git(s.repo, "mv", "assets/mod-old.bin", "assets/mod-new.bin");
	const renamedPayload = Buffer.concat([Buffer.from("MOD\x00"), Buffer.alloc(64, 0x42), Buffer.from("\x00NEW\n")]);
	commitBytes(s.repo, "assets/mod-new.bin", renamedPayload, "modified rename");

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const exported = runRoundDiff(s.repo, `${base}..${head}`);

	const mainFile = join(exported.readable, "change.patch");
	const mainBuf = exported.contents[mainFile]!;
	expect(isValidUtf8WithoutNul(mainBuf)).toBe(true);
	const mainText = mainBuf.toString("utf8");

	// Pure 100% rename stays inline with no companion patch.
	expect(mainText).toContain("diff --git a/assets/pure-old.bin b/assets/pure-new.bin\n");
	expect(mainText).toContain("similarity index 100%\nrename from assets/pure-old.bin\nrename to assets/pure-new.bin\n");
	// Four content-bearing binary sections move to companion patches (add, delete, modify, modified rename).
	expect(exported.files).toHaveLength(5);
	expect(mainText).toContain("diff --git a/assets/added.bin b/assets/added.bin\nnew file mode 100644\n");
	expect(mainText).toContain("diff --git a/assets/deleted.bin b/assets/deleted.bin\ndeleted file mode 100644\n");
	expect(mainText).toContain("diff --git a/assets/modified.bin b/assets/modified.bin\nindex ");
	expect(mainText).toContain("diff --git a/assets/mod-old.bin b/assets/mod-new.bin\n");
	expect(mainText).toContain("rename from assets/mod-old.bin\nrename to assets/mod-new.bin\n");
	expect(mainText).toContain(ESCAPES);

	const companions = exported.files.slice(1);
	for (const companion of companions) {
		const buf = exported.contents[companion]!;
		expect(isValidUtf8WithoutNul(buf)).toBe(true);
		expect(/^[\t\n\x20-\x7e]*$/.test(buf.toString("utf8"))).toBe(true);
		expect(mainText).toContain(companion);
	}
	const combinedCompanions = companions.map((file) => exported.contents[file]!.toString("utf8")).join("\n");
	expect(combinedCompanions).toContain("\\x89PNG\\x00\\xff");
	expect(combinedCompanions).toContain("\\x00\\x01\\x02\\x03");
	expect(combinedCompanions).toContain("\\x00\\x10\\x990");
	expect(combinedCompanions).toContain("MOD\\x00");
	expect(combinedCompanions).toContain("\\x00NEW");
});

test("roundDiff keeps text inline even when head .gitattributes marks *.ts binary -diff", () => {
	const s = setup(null);
	write(s.repo, ".gitattributes", "*.ts binary -diff\n");
	write(s.repo, "src/lib.ts", "export const x = 42;\n");
	git(s.repo, "add", ".gitattributes", "src/lib.ts");
	commitBytes(s.repo, "fixtures/blob.bin", Buffer.from([0x00, 0xfe, 0xed]), "add attributes and binary");

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const exported = runRoundDiff(s.repo, `${base}..${head}`);

	expect(exported.files).toEqual([
		join(exported.readable, "change.patch"),
		join(exported.readable, "change", "1.patch"),
	]);
	const mainText = exported.contents[exported.files[0]!]!.toString("utf8");
	expect(mainText).toContain("+export const x = 42;\n");
	expect(mainText).toContain("*.ts binary -diff");
	expect(mainText).toContain(exported.files[1]!);
});

test("roundDiff isolates late NUL bytes (>8000 bytes) without touching clean regex or Unicode source files", () => {
	const s = setup(null);
	const cleanSource = "export const pattern = /\\d+\\s+\\\\foo/;\n// 日本語と絵文字 🚀\n";
	write(s.repo, "src/clean.ts", cleanSource);
	git(s.repo, "add", "src/clean.ts");
	const lateNul = Buffer.concat([Buffer.from("a".repeat(8500)), Buffer.from("\nconst z = 1;\x00\n")]);
	commitBytes(s.repo, "fixtures/late-nul.txt", lateNul, "add late nul and clean source");

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const exported = runRoundDiff(s.repo, `${base}..${head}`);

	expect(exported.files).toEqual([
		join(exported.readable, "change.patch"),
		join(exported.readable, "change", "1.patch"),
	]);
	const mainBuf = exported.contents[exported.files[0]!]!;
	expect(isValidUtf8WithoutNul(mainBuf)).toBe(true);
	const mainText = mainBuf.toString("utf8");
	// Clean file stays verbatim unescaped (regex backslashes and UTF-8 untouched).
	expect(mainText).toContain(`+export const pattern = /\\d+\\s+\\\\foo/;\n+// 日本語と絵文字 🚀\n`);
	expect(mainText).not.toContain("\\x5c");
	// Offending file moved to companion patch with \x00 escaped.
	const companionText = exported.contents[exported.files[1]!]!.toString("utf8");
	expect(companionText).toContain("+const z = 1;\\x00\n");
	expect(/^[\t\n\x20-\x7e]*$/.test(companionText)).toBe(true);
});

test("roundDiff isolates invalid UTF-8 (Latin-1) without NULs while leaving regex TypeScript and Japanese docs untouched", () => {
	const s = setup(null);
	write(s.repo, "src/regex.ts", "export const rx = /^[a-z0-9_\\\\-]+\\s*$/;\n");
	write(s.repo, "docs/ja.md", "# ガイド\n日本語ドキュメント — 変更確認。\n");
	git(s.repo, "add", "src/regex.ts", "docs/ja.md");
	const latin1 = Buffer.concat([Buffer.from("plain ascii header\n".repeat(40)), Buffer.from([0xff, 0xfe, 0xfd, 0x0a])]);
	commitBytes(s.repo, "fixtures/latin1.txt", latin1, "add latin1 and clean files");

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const exported = runRoundDiff(s.repo, `${base}..${head}`);

	expect(exported.files).toEqual([
		join(exported.readable, "change.patch"),
		join(exported.readable, "change", "1.patch"),
	]);
	const mainBuf = exported.contents[exported.files[0]!]!;
	expect(isValidUtf8WithoutNul(mainBuf)).toBe(true);
	const mainText = mainBuf.toString("utf8");
	expect(mainText).toContain("+export const rx = /^[a-z0-9_\\\\-]+\\s*$/;\n");
	expect(mainText).toContain("+# ガイド\n+日本語ドキュメント — 変更確認。\n");
	const companionText = exported.contents[exported.files[1]!]!.toString("utf8");
	expect(companionText).toContain("+\\xff\\xfe\\xfd\n");
});

test("roundDiff does not split sections on hostile diff --git or CR diff --git lines inside hunks", () => {
	const s = setup(null);
	const hostile = [
		"normal line",
		"diff --git a/fake.ts b/fake.ts",
		"--- a/fake.ts",
		"+++ b/fake.ts",
		"prefix\rdiff --git a/cr-fake.ts b/cr-fake.ts",
		"tail",
		"",
	].join("\n");
	write(s.repo, "src/hostile.txt", hostile);
	git(s.repo, "add", "src/hostile.txt");
	commitBytes(
		s.repo,
		"fixtures/hostile.bin",
		Buffer.from("before\x00\ndiff --git a/fake-bin b/fake-bin\nfoo\rdiff --git a/cr-bin b/cr-bin\n"),
		"add hostile content",
	);

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const exported = runRoundDiff(s.repo, `${base}..${head}`);

	// Only fixtures/hostile.bin is extracted (1 companion), never split on the fake markers inside it.
	expect(exported.files).toEqual([
		join(exported.readable, "change.patch"),
		join(exported.readable, "change", "1.patch"),
	]);
	const mainText = exported.contents[exported.files[0]!]!.toString("utf8");
	expect(mainText).toContain("+diff --git a/fake.ts b/fake.ts\n");
	expect(mainText).toContain("+prefix\rdiff --git a/cr-fake.ts b/cr-fake.ts\n");
	expect(mainText).not.toContain("\ndiff --git a/fake-bin b/fake-bin\n");
	const companionText = exported.contents[exported.files[1]!]!.toString("utf8");
	expect(companionText).toContain(
		"+before\\x00\n+diff --git a/fake-bin b/fake-bin\n+foo\\x0ddiff --git a/cr-bin b/cr-bin\n",
	);
});

test("sanitizeDiff handles diff --git markers, multi-byte UTF-8, and non-UTF-8 headers across small chunk boundaries", () => {
	const cleanSection = Buffer.from(
		"diff --git a/docs/日本語.md b/docs/日本語.md\n" +
			"new file mode 100644\n" +
			"index 0000000..1111111\n" +
			"--- /dev/null\n" +
			"+++ b/docs/日本語.md\n" +
			"@@ -0,0 +1,2 @@\n" +
			"+日本語テキスト\n" +
			"+絵文字🎉🚀✨\n",
		"utf8",
	);
	// Header with non-UTF-8 bytes and CR control byte, plus binary hunk.
	const badHeaderSection = Buffer.concat([
		Buffer.from("diff --git a/bad-"),
		Buffer.from([0xff, 0x0d]),
		Buffer.from(".bin b/bad-"),
		Buffer.from([0xff, 0x0d]),
		Buffer.from(".bin\nnew file mode 100644\nindex 0000000..2222222\n--- /dev/null\n+++ b/bad.bin\n@@ -0,0 +1 @@\n+"),
		Buffer.from([0x00, 0x01, 0x0a]),
	]);
	// Trailing incomplete UTF-8 sequence at EOF without trailing newline.
	const truncatedUtf8Section = Buffer.concat([
		Buffer.from(
			"diff --git a/trunc.txt b/trunc.txt\nindex 1111111..3333333 100644\n--- a/trunc.txt\n+++ b/trunc.txt\n@@ -1 +1 @@\n+",
		),
		Buffer.from([0xe6, 0x97]), // truncated 3-byte UTF-8 sequence
	]);
	const raw = Buffer.concat([cleanSection, badHeaderSection, truncatedUtf8Section]);

	for (const chunkSize of [1, 2, 3, 7, 11, 13, 64]) {
		const dir = tempDir();
		const patch = join(dir, "change.patch");
		const companions = join(dir, "change");
		writeFileSync(patch, raw);
		const files = sanitizeDiff(patch, companions, chunkSize);
		expect(files, `chunkSize=${chunkSize}`).toEqual([patch, join(companions, "1.patch"), join(companions, "2.patch")]);
		const mainBuf = readFileSync(patch);
		expect(isValidUtf8WithoutNul(mainBuf), `chunkSize=${chunkSize}`).toBe(true);
		const mainText = mainBuf.toString("utf8");
		expect(mainText.startsWith(cleanSection.toString("utf8")), `chunkSize=${chunkSize}`).toBe(true);
		// Non-UTF-8 / control bytes in header line are escaped via escaped(..., true).
		expect(mainText).toContain("diff --git a/bad-\\xff\\x0d.bin b/bad-\\xff\\x0d.bin\nnew file mode 100644\n");
		expect(mainText).toContain(join(companions, "1.patch"));
		expect(mainText).toContain(join(companions, "2.patch"));
		expect(readFileSync(join(companions, "1.patch"), "utf8")).toContain("+\\x00\\x01\n");
		expect(readFileSync(join(companions, "2.patch"), "utf8")).toContain("+\\xe6\\x97");
	}
});

test("roundDiff handles >300 binary files in a single diff without argv overflow", () => {
	const s = setup(null);
	for (let i = 0; i < 310; i++) {
		const file = join(s.repo, "assets", `blob-${String(i).padStart(3, "0")}.bin`);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, Buffer.from([0x00, i & 0xff, (i >> 8) & 0xff, 0x0a]));
	}
	git(s.repo, "add", "assets");
	git(s.repo, "commit", "-qm", "add 310 binaries");

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const exported = runRoundDiff(s.repo, `${base}..${head}`);

	expect(exported.files).toHaveLength(311);
	const mainBuf = exported.contents[exported.files[0]!]!;
	expect(isValidUtf8WithoutNul(mainBuf)).toBe(true);
	expect(exported.contents[exported.files[310]!]!.toString("utf8")).toContain("blob-309.bin");
});

test("roundDiff handles an all-binary change cleanly", () => {
	const s = setup(null);
	git(s.repo, "checkout", "-q", "main");
	git(s.repo, "checkout", "-q", "-B", "feature");
	commitBytes(s.repo, "blob.bin", Buffer.from([0x00, 0x01, 0x02, 0xff]), "add binary only");

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const exported = runRoundDiff(s.repo, `${base}..${head}`);

	expect(exported.files).toEqual([
		join(exported.readable, "change.patch"),
		join(exported.readable, "change", "1.patch"),
	]);
	const mainText = exported.contents[exported.files[0]!]!.toString("utf8");
	expect(mainText).toContain("diff --git a/blob.bin b/blob.bin\nnew file mode 100644\n");
	expect(mainText).toContain(exported.files[1]!);
	expect(exported.contents[exported.files[1]!]!.toString("utf8")).toContain("\\x00\\x01\\x02\\xff");
});

test("roundDiff keeps a >1 MiB clean UTF-8 diff inline and byte-for-byte unchanged", () => {
	const s = setup(null);
	const line = "export const payload = 'clean utf8 日本語 \\\\ regex /\\w+/';\n";
	const repeats = Math.ceil(1_200_000 / line.length);
	write(s.repo, "src/large.ts", line.repeat(repeats));
	git(s.repo, "add", "src/large.ts");
	git(s.repo, "commit", "-qm", "large clean file");

	const base = git(s.repo, "merge-base", "main", "HEAD");
	const head = git(s.repo, "rev-parse", "HEAD");
	const empty = emptyTree(s.repo);
	const raw = execFileSync(
		"git",
		[
			"-C",
			s.repo,
			"-c",
			"core.quotePath=false",
			`--attr-source=${empty}`,
			"diff",
			...DIFF_FLAGS,
			"--patch",
			`${base}..${head}`,
		],
		{ maxBuffer: 16 * 1024 * 1024 },
	);
	expect(raw.length).toBeGreaterThan(1 << 20);

	const exported = runRoundDiff(s.repo, `${base}..${head}`);
	expect(exported.files).toEqual([join(exported.readable, "change.patch")]);
	expect(existsSync(join(exported.readable, "change"))).toBe(false);
	expect(exported.contents[exported.files[0]!]!.equals(raw)).toBe(true);
});

test("roundDiff keeps change/*.patch and since/*.patch isolated in the same readable directory", () => {
	const s = setup(null);
	commitBytes(s.repo, "fixtures/first.bin", Buffer.from([0x00, 0xaa]), "first binary");
	const round1Head = git(s.repo, "rev-parse", "HEAD");
	commitBytes(s.repo, "fixtures/second.bin", Buffer.from([0x00, 0xbb]), "second binary");
	const base = git(s.repo, "merge-base", "main", "HEAD");
	const round2Head = git(s.repo, "rev-parse", "HEAD");

	const readable = join(tempDir(), "diff");
	const whole = runRoundDiff(s.repo, `${base}..${round2Head}`, "change.patch", readable);
	const since = runRoundDiff(s.repo, `${round1Head} ${round2Head}`, "since.patch", readable);

	expect(whole.files).toEqual([
		join(readable, "change.patch"),
		join(readable, "change", "1.patch"),
		join(readable, "change", "2.patch"),
	]);
	expect(since.files).toEqual([join(readable, "since.patch"), join(readable, "since", "1.patch")]);
	expect(readFileSync(join(readable, "change", "1.patch"), "utf8")).toContain("\\x00\\xaa");
	expect(readFileSync(join(readable, "change", "2.patch"), "utf8")).toContain("\\x00\\xbb");
	expect(readFileSync(join(readable, "since", "1.patch"), "utf8")).toContain("\\x00\\xbb");
	expect(readFileSync(join(readable, "since.patch"), "utf8")).toContain(join(readable, "since", "1.patch"));
});

test("escaped encodes non-printable bytes and backslashes while preserving tabs and newlines unless controls=true", () => {
	const sample = Buffer.from("a\\b\t\n\r\x00\xff", "latin1");
	expect(escaped(sample).toString("latin1")).toBe("a\\x5cb\t\n\\x0d\\x00\\xff");
	expect(escaped(sample, true).toString("latin1")).toBe("a\\x5cb\\x09\\x0a\\x0d\\x00\\xff");
});

test("unreadDiffs handles file:// URIs, relative paths, symlinks, checkout reads, retries, optional diffs, and companions", () => {
	const root = tempDir();
	const realRoot = realpathSync(root);
	const cwd = join(realRoot, "turn");
	const readable = join(realRoot, "diff");
	const linkDir = join(realRoot, "diff-link");
	const checkout = join(realRoot, "checkout");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(join(readable, "change"), { recursive: true });
	mkdirSync(checkout, { recursive: true });
	symlinkSync(readable, linkDir);

	const changePatch = join(readable, "change.patch");
	const companionPatch = join(readable, "change", "1.patch");
	const sincePatch = join(readable, "since.patch");
	const checkoutBin = join(checkout, "blob.bin");
	for (const file of [changePatch, companionPatch, sincePatch, checkoutBin]) writeFileSync(file, "");

	const call: Turn = {
		argv: [],
		stdin: "",
		env: {},
		workspace: { dir: cwd, cwd },
		readable: linkDir,
		diffs: [join(linkDir, "change.patch"), companionPatch, sincePatch],
	};

	// file:// URI failed read -> flagged with label relative to readable.
	expect(unreadDiffs(call, { reads: [{ path: pathToFileURL(changePatch).href, read: false }] })).toEqual([
		"change.patch",
	]);
	// Relative path from workspace.cwd -> flagged.
	expect(unreadDiffs(call, { reads: [{ path: "../diff/change/1.patch", read: false }] })).toEqual(["change/1.patch"]);
	// Symlinked path failed read -> matched via nativeRealpath.
	expect(unreadDiffs(call, { reads: [{ path: join(linkDir, "change", "1.patch"), read: false }] })).toEqual([
		"change/1.patch",
	]);
	// Non-diff checkout read error ignored; ERROR then DONE retry cleared; untouched optional change.patch allowed.
	expect(
		unreadDiffs(call, {
			reads: [
				{ path: checkoutBin, read: false },
				{ path: sincePatch, read: false },
				{ path: sincePatch, read: true },
			],
		}),
	).toEqual([]);
	// Untouched change.patch + failed since.patch flags only since.patch.
	expect(unreadDiffs(call, { reads: [{ path: sincePatch, read: false }] })).toEqual(["since.patch"]);
});

test("agy.reader collects read_file DONE and ERROR steps on both normal and no-result replies", () => {
	const reader = agy.reader();
	reader.line(JSON.stringify({ event: "init", conversation_id: "c-1" }));
	reader.line(
		JSON.stringify({
			event: "step_update",
			step_update: {
				step_index: 1,
				tool_name: "read_file",
				state: "ACTIVE",
				tool_info: { parameters: { Path: "/tmp/diff/change.patch" } },
			},
		}),
	);
	reader.line(
		JSON.stringify({
			event: "step_update",
			step_update: {
				step_index: 1,
				tool_name: "read_file",
				state: "ERROR",
				tool_info: { parameters: { Path: "/tmp/diff/change.patch" } },
			},
		}),
	);
	reader.line(
		JSON.stringify({
			event: "step_update",
			step_update: {
				step_index: 2,
				tool_name: "read_file",
				state: "DONE",
				tool_info: { parameters: { Path: "/tmp/diff/change/1.patch" } },
			},
		}),
	);
	expect(reader.reply(1, "boom").reads).toEqual([
		{ path: "/tmp/diff/change.patch", read: false },
		{ path: "/tmp/diff/change/1.patch", read: true },
	]);
	reader.line(
		JSON.stringify({ event: "result", result: { conversation_id: "c-1", status: "SUCCESS", response: "{}" } }),
	);
	expect(reader.reply(0, "").reads).toEqual([
		{ path: "/tmp/diff/change.patch", read: false },
		{ path: "/tmp/diff/change/1.patch", read: true },
	]);
});

fakes(
	"a failed agy read_file on change.patch or change/1.patch declines the seat and recovers after retry",
	async () => {
		const s = setup(null);
		commitBytes(s.repo, "fixtures/blob.bin", Buffer.from([0x00, 0x01, 0x02]), "add binary");
		const queued: string[] = [];
		stubEnv("FAKE_AGY", "1");
		stubEnv("FAKE_FAILS", "claude,codex");
		stubEnv("FAKE_LIMITED", "unknown");
		stubEnv("FAKE_REPLY", JSON.stringify({ reviewed: true, score: 10, rationale: "Looks good.", findings: [] }));

		// Failed read on change.patch via file:// URI -> fails closed even though agy returned reviewed=true.
		stubEnv("FAKE_AGY_READS", JSON.stringify([{ path: "change.patch", state: "ERROR", uri: true }]));
		const errMain = await review(
			{ root: s.repo, size: "S" },
			{ env: process.env, queue: (spent) => queued.push(spent.session) },
		).catch((e: unknown) => e);
		expect(errMain).toBeInstanceOf(ReviewOutageError);
		expect((errMain as Error).message).toContain("could not read change.patch");
		expect(queued).toContain("conversation-1");

		// Failed read on companion change/1.patch after reading change.patch -> also fails closed.
		stubEnv(
			"FAKE_AGY_READS",
			JSON.stringify([
				{ path: "change.patch", state: "DONE" },
				{ path: "change/1.patch", state: "ERROR" },
			]),
		);
		const errCompanion = await review({ root: s.repo, size: "S" }, { env: process.env, queue: () => {} }).catch(
			(e: unknown) => e,
		);
		expect(errCompanion).toBeInstanceOf(ReviewOutageError);
		expect((errCompanion as Error).message).toContain("could not read change/1.patch");

		// Non-diff checkout read error ignored + retried ERROR -> DONE succeeds and keeps session tracking intact.
		stubEnv(
			"FAKE_AGY_READS",
			JSON.stringify([
				{ path: join(s.repo, "fixtures/blob.bin"), state: "ERROR" },
				{ path: "change.patch", state: "ERROR" },
				{ path: "change.patch", state: "DONE" },
				{ path: "change/1.patch", state: "DONE" },
			]),
		);
		const recovered = await review({ root: s.repo, size: "S" }, { env: process.env, queue: () => {} });
		expect(recovered.rounds.map((r) => [r.reviewer, r.session])).toEqual([["agy", "conversation-1"]]);
	},
);

fakes("an unread agy diff in quest review range fails closed without printing a verdict", async () => {
	const s = setup(null);
	stubEnv("FAKE_AGY", "1");
	stubEnv("FAKE_REPLY", JSON.stringify({ reviewed: true, score: 10, rationale: "Looks good.", findings: [] }));
	stubEnv("FAKE_AGY_READS", JSON.stringify([{ path: "change.patch", state: "ERROR" }]));

	const run = await quest(
		"--root",
		s.repo,
		"review",
		"range",
		"--base",
		"main",
		"--head",
		"feature",
		"--seat",
		"agy/gemini-4-neon/high",
		"--json",
	);
	expect(run.code).toBe(3);
	expect(run.stdout).toBe("");
	expect(run.stderr).toContain("reviewed=false");
	expect(run.stderr).toContain("could not read change.patch");
});
