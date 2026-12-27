import { expect, test } from "bun:test";

import { parseRecord, parseUpload } from "../src/record";

const record = {
	harness: "claude",
	session: "session",
	parent: null,
	repository: "kixel-ai/quest",
	branch: null,
	quest: null,
	pulls: [],
	role: "interactive",
	models: [],
	cost: 0,
	complete: true,
	start: "2030-01-01T00:00:00.000Z",
	end: "2030-01-01T00:00:01.000Z",
	waits: [],
	gated: null,
	shell: null,
	split: null,
	routing: null,
	rulesVersion: "unknown",
};

const upload = (value: unknown) => ({ repositoryId: 7, records: [value], breakages: [] });

test("records and uploads preserve an omitted, null or explicit Claude resume lineage", () => {
	for (const value of [record, { ...record, resumeLineage: null }, { ...record, resumeLineage: "lineage" }]) {
		expect(parseRecord(value)).toStrictEqual(value);
		expect(parseUpload(upload(value))).toStrictEqual(upload(value));
	}
});

test("resume lineage must be a nonempty string when set and other fields remain strict", () => {
	for (const resumeLineage of ["", 7]) {
		expect(() => parseRecord({ ...record, resumeLineage })).toThrow(/resumeLineage/);
		expect(() => parseUpload(upload({ ...record, resumeLineage }))).toThrow(/resumeLineage/);
	}
	expect(() => parseUpload(upload({ ...record, lineage: "id" }))).toThrow(/unknown field lineage/);
});
