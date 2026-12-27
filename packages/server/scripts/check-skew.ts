// Senders follow releases. The server follows deployments. Moving floors use the checkout's fork point, while the
// deployed tag and exact released-sender floor retain their tagged commits.
import { join, resolve } from "node:path";
import { baselines } from "./baselines";
import { httpSkew } from "./http-skew";
import { extract, load, skew } from "./skew";

const root = resolve(import.meta.dir, "../../..");
const supplied =
	process.env.QUEST_BASE ??
	(process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : process.env.QUEST_LAND_BASE);

const head = await load(root);
for (const baseline of baselines(root, supplied)) {
	const { name, sha, newSender, newServer } = baseline;
	console.error(`check: checking the ingest wire against ${name} (${sha.slice(0, 12)})`);
	const old = extract(root, sha, join(root, ".tmp/server-skew"));
	try {
		const base = await load(old.dir);
		const problems = skew(base, head, baseline);
		if (newSender)
			for (const problem of await httpSkew(root, head, old.dir))
				problems.push(`new sender against ${name}: ${problem}`);
		if (newServer)
			for (const problem of await httpSkew(old.dir, base, root))
				problems.push(`${name} sender against new server: ${problem}`);
		for (const problem of problems) console.error(`check: ${problem}`);
		if (problems.length > 0) {
			console.error(
				"check: senders and the server deploy separately. Deploy the server expansion before sending a new " +
					"field, enum value or path. Retire old senders before removing support. Use Unsent, Unemitted or " +
					"Unposted in packages/server/test/wire/ while staging a change.",
			);
			process.exitCode = 1;
		}
	} finally {
		old.remove();
	}
}
