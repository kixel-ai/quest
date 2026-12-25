// `quest resolve` alone, for fixtures whose merges run it from PATH as the merge driver: no fixture then loads, or
// depends on, the whole CLI, whose own tests run merges through it.
import { parseArgs } from "node:util";
import { resolveStatus } from "../src/quest/resolve";

const label = { type: "string" } as const;
const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: { "marker-size": label, "ours-label": label, "base-label": label, "theirs-label": label },
});
const [ours, base, theirs, ...extra] = positionals;
if (theirs === undefined || extra.length > 0) throw new Error("quest resolve takes <ours> <base> <theirs>");
process.exitCode = resolveStatus(
	[ours!, base!, theirs],
	{
		...(values["marker-size"] !== undefined && { markerSize: Number(values["marker-size"]) }),
		oursLabel: values["ours-label"],
		baseLabel: values["base-label"],
		theirsLabel: values["theirs-label"],
	},
	(message) => console.error(`quest: ${message}`),
);
