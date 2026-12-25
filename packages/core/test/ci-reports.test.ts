import { expect, test } from "bun:test";
import { readJunit, splitJunit } from "../src/ci-reports";

const suite = (body: string) => `<testsuite name="s">${body}</testsuite>`;
const split = (text: string) => splitJunit(text, (name) => name);

test("only a testcase's own children say how it ended", () => {
	const report = suite(`<!-- <failure/> --><?note x?>
		<testcase name="a"><system-out><failure/></system-out><!--c--></testcase>
		<testsuite name="inner"><properties/><testcase name="b"><skipped/></testcase></testsuite>
		<testcase name="c" classname="k"><flakyError/><error/></testcase>`);
	expect(readJunit(report)).toEqual([
		{ suite: "s", name: "a", status: "passed" },
		{ suite: "inner", name: "b", status: "skipped" },
		{ suite: "k", name: "c", status: "failed" },
	]);
});

test.each([
	["<testsuites><testsuite></testsuites>", "XML Parse error"],
	[suite("&undeclared;"), "not declared"],
	["", "XML Parse error"],
	["<report/>", "its root is report"],
	['<testsuites><testcase name="a"/></testsuites>', "outside a testsuite"],
	[suite('<testcase name="a"><testcase name="b"/></testcase>'), "outside a testsuite"],
	[suite('<testcase name=""/>'), "has no name"],
	[suite("<testcase/>"), "has no name"],
])("refuses %j", (report, why) => {
	expect(() => readJunit(report)).toThrow(why);
});

test.each([
	"",
	"\ufeff",
	'<?xml version="1.0"?>\n',
	'\ufeff<?xml version="1.0"?>\n<!-- <testsuite> --> <?pi ?>\n<!---->',
])("refuses a DTD after %j", (prolog) => {
	const report = `${prolog}<!DOCTYPE testsuite [<!ENTITY e "x">]>${suite("&e;")}`;
	expect(() => readJunit(report)).toThrow("it declares a DTD");
	expect(() => split(report)).toThrow("it declares a DTD");
});

test("a doctype that is only text is no DTD", () => {
	const report = `<!-- <!DOCTYPE a> -->${suite('<testcase name="a"><system-out><![CDATA[--><!DOCTYPE html>]]></system-out></testcase>')}`;
	expect(readJunit(report)).toEqual([{ suite: "s", name: "a", status: "passed" }]);
});

test("a split keeps whole outermost testsuites, without comments, instructions, or what surrounds them", () => {
	const report = `<testsuites name="run"><properties/>text
		<testsuite name="a" note="&lt;&quot;&#10;"><!--c-->x &amp; <?pi y?>y<testsuite name="b"><![CDATA[<z>]]></testsuite></testsuite>
		<wrap><testsuite name="c"/></wrap><testsuite name="a"/></testsuites>`;
	const groups = split(report);
	expect([...groups.keys()]).toEqual(["a", "c"]);
	expect(groups.get("a")).toBe(
		`<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="a" note="&lt;&quot;&#xA;">x &amp; y<testsuite name="b">&lt;z&gt;</testsuite></testsuite><testsuite name="a"/></testsuites>\n`,
	);
});
