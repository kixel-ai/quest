import { fileURLToPath } from "node:url";

import { git } from "@kixel-ai/quest-core/test/git-history";
import { tempDir } from "./fixture";

const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const bunfig = fileURLToPath(new URL("../../../bunfig.toml", import.meta.url));

/** A repository on `main`, its `quest` merge driver this checkout's `quest resolve`. */
export function repository(): string {
	const dir = tempDir();
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.name", "Quest test");
	git(dir, "config", "user.email", "test@example.invalid");
	git(dir, "config", "merge.quest.driver", `bun --config='${bunfig}' '${bin}' resolve %A %O %B`);
	// Git's defaults, which a person's own config may change for `git merge`, and GitHub's merges keep.
	git(dir, "config", "diff.algorithm", "histogram");
	git(dir, "config", "merge.conflictStyle", "merge");
	return dir;
}
