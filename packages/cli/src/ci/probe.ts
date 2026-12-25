// What a coordinator reads of a host before it dispatches there: its platform, capacity, quota, and reviewers.
import type { Arch, Host as Os } from "@kixel-ai/quest-core";
import { cachedReadiness, type ReviewerReadiness } from "../review/host";
import { which } from "../sys/program";
import type { ProviderQuotaMap } from "../telemetry/provider-quota";
import { probe, processAdmission } from "./admission";
import { nativeOs } from "./test";

/** What `quest gate admit --probe` prints. */
export type HostProbe = ReturnType<typeof probe> & {
	os: Os;
	arch: Arch | (string & {});
	nix: boolean;
	quota?: ProviderQuotaMap;
	reviewers: ReviewerReadiness;
};

/** Read this host, reserving nothing. */
export async function hostProbe(env: NodeJS.ProcessEnv): Promise<HostProbe> {
	const reviewers = await cachedReadiness(env);
	return {
		os: nativeOs(),
		arch: process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch,
		nix: process.platform !== "win32" && which("nix", env) !== undefined,
		...probe(processAdmission(env, () => {})),
		reviewers,
	};
}
