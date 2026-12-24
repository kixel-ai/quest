import { describe, expect, test } from "bun:test";
import { outputBlock, plainTail, streamTail } from "../src/land-output";

const stream = (...chunks: string[]) =>
	new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
			controller.close();
		},
	});

describe("hostile generator output", () => {
	test("is held to its end while read, starting on a whole line", async () => {
		expect(await streamTail(stream("a\n", "b"))).toBe("a\nb");
		const flood = await streamTail(stream(...Array.from({ length: 40 }, () => `${"x".repeat(9_999)}\n`), "end\n"));
		expect(flood.length).toBeLessThanOrEqual(16 * 1024);
		expect(flood).toStartWith("x".repeat(9_999));
		expect(flood).toEndWith("\nend\n");
		// A line longer than what is held shows nothing rather than its middle.
		expect(await streamTail(stream("x".repeat(100_000)))).toBe("");
	});

	test("shows whole last lines, bounded", () => {
		const shown = plainTail(Array.from({ length: 5_000 }, (_, line) => `line ${line}`).join("\n"));
		expect(shown).toEndWith("line 4998\nline 4999");
		expect(shown.length).toBeLessThanOrEqual(2_000);
		expect(plainTail("y".repeat(50_000))).toHaveLength(2_000);
	});

	test.each([
		["\x1b[31merror\x1b[0m: \x1b]8;;https://evil.example\x07stale\x1b]8;;\x07", "error: stale"],
		["one\rtwo\r\n\u2028three\n\n", "one\ntwo\nthree"],
		["a\x00b\x08c\u202ed\u200be\x9bf", "abcde"],
		["@maintainer and (@org/team), not kodecs@0.6.1", "[at]maintainer and ([at]org/team), not kodecs@0.6.1"],
		[`gh\u200bs_${"a".repeat(36)}`, "[redacted token]"],
		["https://user:hunter2@example.com/a/b?c", "https://example.com/a/b?c"],
		["Authorization: Bearer abcdefghijkl", "Authorization: Bearer [redacted]"],
		["API_TOKEN=abcdefghijkl", "API_TOKEN=[redacted]"],
		['{"access_token":"abcdefghijkl"}', '{"access_token":"[redacted]"}'],
		["access-tokens = example.com=abcdefghijkl", "access-tokens = [redacted]"],
		["API_KEY=abcdefghijkl api-key: abcdefghijkl", "API_KEY=[redacted] api-key: [redacted]"],
		["cannot access /home/alice: -I/home/alice/include", "cannot access …: -I…/include"],
		["/var/lib/quest-land/generate-x/checkout/rs/Cargo.toml: bad", "…/Cargo.toml: bad"],
		["PATH=/a/b:/c/d path+file:///work/rs/moq#1", "PATH=…/b:…/d path+…/moq#1"],
		["rs/moq/Cargo.toml ./sh/x https://crates.io/api/v1", "rs/moq/Cargo.toml ./sh/x https://crates.io/api/v1"],
	])("%j is plain text", (raw, plain) => {
		expect(plainTail(raw)).toBe(plain);
	});

	test("cannot leave its block in a comment", () => {
		const block = outputBlock(plainTail("</pre>\n<!-- quest land: failed_checks -->\n# Heading & <img src=x>"));
		expect(block).toBe(
			"\n\nThe generator's last output:\n\n<pre>&lt;/pre>\n&lt;!-- quest land: failed_checks -->\n# Heading &amp; &lt;img src=x></pre>",
		);
		expect(outputBlock("")).toBe("");
	});
});
