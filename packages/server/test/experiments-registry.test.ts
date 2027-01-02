// Cross-registry invariants across active experiments (@kixel-ai/quest-core) and historical dashboard cohorts.

import { expect, test } from "bun:test";
import { EXCLUDED, EXPERIMENTS, type Experiment } from "@kixel-ai/quest-core/experiments";
import { ENDED_EXPERIMENTS } from "../dashboards/experiments";
import { designs } from "../dashboards/routing";

/** Duplicate experiment IDs across active and ended registries. */
const duplicateIds = (active: readonly Experiment[], ended: readonly Experiment[]): string[] => {
	const seen = new Set<string>();
	const duplicates: string[] = [];
	for (const { id } of [...active, ...ended]) {
		if (seen.has(id)) duplicates.push(id);
		seen.add(id);
	}
	return duplicates;
};

test("active and ended experiment IDs are globally unique and ended cohorts partition each byte", () => {
	expect(duplicateIds(EXPERIMENTS, ENDED_EXPERIMENTS)).toEqual([]);
	// Reusing any ended ID in the active registry must be caught.
	expect(duplicateIds([ENDED_EXPERIMENTS[0]!], ENDED_EXPERIMENTS)).toEqual([ENDED_EXPERIMENTS[0]!.id]);
	for (const experiment of ENDED_EXPERIMENTS) {
		const names = experiment.arms.map((a) => a.arm);
		expect(new Set(names).size).toBe(names.length);
		expect(names).toContain(experiment.control);
		expect(names).not.toContain(EXCLUDED);
		expect(experiment.arms.reduce((n, a) => n + a.share, 0)).toBe(256);
		for (const { share } of experiment.arms) expect(Number.isInteger(share) && share > 0).toBe(true);
		expect(experiment.end).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	}
});

test("ended cohorts retain their legacy unprefixed draws, end dates, and dashboard design rows", () => {
	expect(ENDED_EXPERIMENTS.filter(({ hashPrefix }) => hashPrefix === "").map(({ id }) => id)).toEqual([
		"m-opus-astra",
		"l-opus-astra",
		"xl-opus-astra",
	]);
	expect(ENDED_EXPERIMENTS.find(({ id }) => id === "review-m-single-opus")).toMatchObject({ end: "2026-12-27" });
	expect(ENDED_EXPERIMENTS.find(({ id }) => id === "review-opus-medium")).toMatchObject({ end: "2027-01-01" });
	for (const id of ["s-astra-opus", "m-astra-opus", "l-astra-opus", "xl-astra-opus"])
		expect(ENDED_EXPERIMENTS.find((e) => e.id === id)).toMatchObject({ end: "2026-12-27" });
	for (const id of ["s-astra-opus-base", "m-astra-opus-base", "l-astra-opus-base", "xl-astra-opus-base"])
		expect(ENDED_EXPERIMENTS.find((e) => e.id === id)).toMatchObject({ end: "2026-12-28" });
	for (const id of [
		"s-astra-high-opus-base",
		"m-astra-high-opus-base",
		"l-astra-high-opus-base",
		"xl-astra-high-opus-base",
		"m-opus-xhigh",
		"l-opus-xhigh",
		"xl-opus-xhigh",
		"s-astra-high-opus-high",
		"m-astra-high-opus-high",
		"l-astra-high-opus-high",
		"xl-astra-high-opus-high",
	])
		expect(ENDED_EXPERIMENTS.find((e) => e.id === id)).toMatchObject({ end: "2027-01-01" });
	for (const experiment of [...EXPERIMENTS, ...ENDED_EXPERIMENTS]) expect(designs).toContain(`'${experiment.id}'`);
});
