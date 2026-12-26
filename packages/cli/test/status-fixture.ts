// What the `quest pr status` tests share.

import { status as statusShown } from "@kixel-ai/quest-core/forge";
import { pullRequestStatus as readStatus } from "@kixel-ai/quest-github/status";
import { described } from "./fixture";

/** `pullRequestStatus`, whose reading `quest schema pr status` describes. */
export const pullRequestStatus = async (...given: Parameters<typeof readStatus>) =>
	described(statusShown, await readStatus(...given));
