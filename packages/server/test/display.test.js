import { expect, test } from "bun:test";
import { scatter } from "../dashboards/ui/display.js";

test("an XY chart leaves out a cell missing either value instead of plotting it at zero", () => {
	const points = [
		{ label: "measured", x: 4, y: 12.5 },
		{ label: "young", x: 3, y: null },
		{ label: "unpriced", x: null, y: 0 },
		{ label: "thin", x: "2", y: "0", faint: true },
	];
	const svg = scatter(points);
	expect(svg.match(/<circle /g)).toHaveLength(2);
	expect(svg).toContain("measured");
	expect(svg).toContain("thin");
	expect(svg).not.toContain("young");
	expect(svg).not.toContain("unpriced");
	expect(scatter([{ label: "young", x: 3, y: null }])).toContain("No cell has both values yet.");
});
