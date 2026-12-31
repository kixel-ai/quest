import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const stage = resolve(process.env.QUEST_COMPILE_DIR ?? resolve(root, "dist"));
mkdirSync(stage, { recursive: true });
const result = spawnSync(
	process.execPath,
	[
		`--config=${resolve(root, "packages/cli/bunfig.toml")}`,
		"build",
		resolve(root, "packages/cli/src/bin.ts"),
		"--compile",
		"--no-compile-autoload-dotenv",
		"--outfile",
		resolve(stage, "quest"),
	],
	{ cwd: stage, stdio: "inherit", env: { ...process.env, NODE_ENV: "production" } },
);
if (result.error) throw result.error;
process.exit(result.status ?? 1);
