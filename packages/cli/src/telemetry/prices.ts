// The price catalog Quest ships in `packages/cli/assets/prices/`, written to a file for `token-max --prices-file`.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import dated from "../../assets/prices/dated.json";
import { digest } from "../sys/user-config";

type Catalog = Record<string, { models: Record<string, { cost?: object }> }>;

// Loaded on first use, since a source run compresses the catalog whenever it loads this.
const packed = () => (require("./prices-packed") as typeof import("./prices-packed")).packed;

/** The dated rates in force at `now`, which the catalog's own undated rates replace once they end. */
const active = (now: number) => dated.filter(({ until }) => now < Date.parse(until));

// Antigravity ACP reports this label for the model that `agy models` calls gemini-4-hydrogen.
const aliases = [{ provider: "google", alias: "gemini-4-hydrogen-tiered", model: "gemini-4-hydrogen" }];

/** Both the cached file and the key for repricing incomplete sessions depend on every rate and alias. */
export const catalogDigest = (now = Date.now()): string =>
	digest(JSON.stringify([packed().digest, active(now), aliases]));

/** The path of the catalog as of `now`, under `$XDG_CACHE_HOME/quest/prices`, written there when missing. */
export function catalogFile(env: NodeJS.ProcessEnv, now = Date.now()): string {
	const dir = join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest", "prices");
	const path = join(dir, `${catalogDigest(now)}.json`);
	if (existsSync(path)) return path;
	const catalog = JSON.parse(gunzipSync(Buffer.from(packed().gzip, "base64")).toString()) as Catalog;
	for (const { provider, model, cost } of active(now)) {
		const row = catalog[provider]?.models[model];
		if (row === undefined)
			throw new Error(`packages/cli/assets/prices/dated.json prices ${provider}/${model}, which models.json lacks`);
		row.cost = cost;
	}
	for (const { provider, alias, model } of aliases) {
		const models = catalog[provider]?.models;
		if (models?.[alias] !== undefined) continue;
		const row = models?.[model];
		if (!models || !row) throw new Error(`Price alias ${provider}/${alias} targets missing model ${model}`);
		models[alias] = row;
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const draft = `${path}.${randomUUID()}.new`;
	try {
		writeFileSync(draft, JSON.stringify(catalog), { mode: 0o600, flag: "wx" });
		renameSync(draft, path);
	} finally {
		rmSync(draft, { force: true });
	}
	return path;
}
