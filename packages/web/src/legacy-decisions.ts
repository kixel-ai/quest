import { parseDecisions } from "@kixel-ai/quest-core/core";

/** Strip only the empty fields older senders wrote, leaving any other value for the strict parser to reject. */
export function replayDecisions(body: string) {
	const post = JSON.parse(body);
	for (const decision of post.decisions) {
		if (decision.outcome === null) delete decision.outcome;
		if (Array.isArray(decision.disputes) && decision.disputes.length === 0) delete decision.disputes;
	}
	return parseDecisions(post);
}
