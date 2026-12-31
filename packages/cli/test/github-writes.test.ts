import { expect, test } from "bun:test";
import { externalGhWrite, parseGhArguments } from "../src/quest/github-writes";

test("the shared gh parser handles bundled short options and implicit POST", () => {
	expect(parseGhArguments(["api", "-iX", "PATCH", "repos/o/r/issues/7", "-f", "body=text"])).toEqual({
		words: ["api", "repos/o/r/issues/7"],
		method: "PATCH",
		hasBody: true,
		fields: [{ name: "body", value: "text" }],
	});
	expect(parseGhArguments(["api", "-sF", "body=text", "repos/o/r/issues/7"])).toEqual({
		words: ["api", "repos/o/r/issues/7"],
		hasBody: true,
		fields: [{ name: "body", value: "text" }],
	});
	expect(parseGhArguments(["api", "-q.head.ref", "repos/o/r/pulls/7"])).toMatchObject({
		words: ["api", "repos/o/r/pulls/7"],
		hasBody: false,
	});
	expect(parseGhArguments(["pr", "create", "-tRelease"])).toMatchObject({ words: ["pr", "create"] });
});

test("the shared parser gives external writes and hook rules the same REST target", () => {
	const external = (owner: string) => owner.toLowerCase() === "elsewhere";
	for (const args of [
		["api", "-X", "PATCH", "repos/elsewhere/project/issues/7", "-f", "body=text"],
		["api", "-iX", "PATCH", "repos/elsewhere/project/pulls/7", "-f", "body=text"],
		["api", "-sF", "body=text", "repos/elsewhere/project/issues/7/comments"],
	])
		expect(externalGhWrite(args, ".", "mine/project", external), args.join(" ")).toBe(true);
	expect(externalGhWrite(["api", "repos/mine/project/issues/7/comments"], ".", "mine/project", external)).toBe(false);
});
