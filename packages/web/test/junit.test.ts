import { expect, test } from "vitest";
import { hash, outcomes, reports } from "../src/junit";
import { Unreadable } from "../src/metrics";

async function tests(text: string): Promise<Map<string, { failed: boolean; passed: boolean }>> {
	const table = await outcomes(text);
	const out = new Map<string, { failed: boolean; passed: boolean }>();
	for await (const batch of reports(text))
		for (const r of batch) {
			const o = table.outcome(r.hash);
			if (o !== null) out.set(r.id, o);
		}
	return out;
}

test("the JUnit reader takes what every dialect agrees on, and refuses what is not plainly XML", async () => {
	const outcomes = await tests(
		`<?xml version="1.0"?>
		<!-- vitest -->
		<testsuites name="vitest"><testsuite name="src/a.test.ts">
			<properties><property name="seed" value="1"/></properties>
			<testcase classname="src/a.test.ts" name="adds &amp; subtracts"/>
			<testcase classname="src/a.test.ts" name="skips"><skipped/></testcase>
			<testcase classname="src/a.test.ts" name="fails"><failure><![CDATA[<boom>]]></failure></testcase>
			<testcase classname="src/a.test.ts" name="errors"><error message="x"/></testcase>
			<testcase classname="src/a.test.ts" name="twice"><failure/></testcase>
			<testcase classname="src/a.test.ts" name="twice"/>
			<testcase classname="src/a.test.ts" name="again"><failure/></testcase>
			<testcase classname="src/a.test.ts" name="again"><failure/></testcase>
			<testcase classname="src/a.test.ts" name="a&#10;line"/>
			<testcase classname="src/a.test.ts" name="${"p".repeat(1100)}1"/>
			<testcase classname="src/a.test.ts" name="${"p".repeat(1100)}2"><failure/></testcase>
			<testcase name="bare"><flakyError/></testcase>
			<testsuite name="nested"><testcase classname="n" name="deep"/><testcase name="unclassed"/></testsuite>
		</testsuite></testsuites>`,
	);
	expect(Object.fromEntries([...outcomes].filter(([id]) => !id.startsWith("src/a.test.ts::ppp")))).toEqual({
		"src/a.test.ts::adds & subtracts": { failed: false, passed: true },
		"src/a.test.ts::fails": { failed: true, passed: false },
		"src/a.test.ts::errors": { failed: true, passed: false },
		// Two reports of one name that disagree are two tests sharing it, so neither is judged; ones that agree are one.
		"src/a.test.ts::again": { failed: true, passed: false },
		"src/a.test.ts::a line": { failed: false, passed: true },
		"src/a.test.ts::bare": { failed: true, passed: true },
		"n::deep": { failed: false, passed: true },
		"nested::unclassed": { failed: false, passed: true },
	});
	// Two long names that share a prefix are cut apart, each ending in a hash of the whole.
	const long = [...outcomes].filter(([id]) => id.startsWith("src/a.test.ts::ppp"));
	expect(long.map(([id, o]) => [[...id].length, /#[0-9a-f]{16}$/.test(id), o.failed])).toEqual([
		[1024, true, false],
		[1024, true, true],
	]);
	// A suite's long name, which each test naming no class repeats, is cut once, so its tests stay apart and bounded.
	const suite = "s".repeat(1 << 20);
	const cases = Array.from({ length: 5000 }, (_, i) => `<testcase name="t${i}"/>`).join("");
	const repeated = await tests(`<testsuite name="${suite}">${cases}</testsuite>`);
	expect(repeated.size).toBe(5000);
	expect([...repeated.keys()].every((id) => id.startsWith("sss") && [...id].length <= 1024)).toBe(true);
	// Two long suites that differ only past the cut keep their tests apart, so one's pass and the other's failure stay two.
	const apart = await tests(
		`<testsuites><testsuite name="${"q".repeat(1100)}A"><testcase name="t"/></testsuite>` +
			`<testsuite name="${"q".repeat(1100)}B"><testcase name="t"><failure/></testcase></testsuite></testsuites>`,
	);
	expect([...apart.values()]).toEqual([
		{ failed: false, passed: true },
		{ failed: true, passed: false },
	]);
	// A long suite's tests keep the names they were stored by, its head and the SHA-256 of `suite::name` whole: names whose
	// last block of the hash falls at each padding edge, with a control character and characters past one UTF-8 byte.
	const named = `é\t${"q".repeat(1100)}😀`;
	const names = [0, 1, 40, 41, 47, 48, 55, 56, 63, 64, 200].map((n) => `t${"n".repeat(n)}`).concat(["é\u2028x"]);
	const stored = await tests(
		`<testsuite name="${named.replace("\t", "&#9;")}">${names.map((n) => `<testcase name="${n.replace("\u2028", "&#x2028;")}"/>`).join("")}</testsuite>`,
	);
	const expected = await Promise.all(
		names.map(async (n) => {
			const whole = `${named}::${n}`.replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
			return `${[...whole].slice(0, 1007).join("")}#${(await hash(whole)).toString(16).padStart(16, "0")}`;
		}),
	);
	expect([...stored.keys()]).toEqual(expected);
	expect((await tests('<testsuite name="a"/>')).size).toBe(0);
	for (const bad of [
		'<!DOCTYPE x [<!ENTITY e "boom">]><testsuite><testcase name="&e;"/></testsuite>',
		'<testsuite><testcase name="&e;"/></testsuite>',
		'<report><testcase name="a"/></report>',
		'<testsuites><testcase name="a"/></testsuites>',
		'<testsuite><testcase classname="a"/></testsuite>',
		'<testsuite><testcase name="a"><testcase name="b"/></testcase></testsuite>',
		'<testsuite><testcase name="a"></testsuite>',
		"not xml",
	])
		await expect(tests(bad), bad).rejects.toThrow(Unreadable);
});
