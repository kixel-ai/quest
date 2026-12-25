// What a coordinator reads of a host before it dispatches there: its platform, capacity, quota, and reviewers.
import type { Arch, HostFacts, Host as Os } from "@kixel-ai/quest-core/doc";
import { cachedReadiness, type ReviewerReadiness } from "../review/host";
import { which } from "../sys/program";
import type { ProviderQuotaMap } from "../telemetry/provider-quota";
import { probe, processAdmission } from "./admission";
import { nativeOs } from "./manifest";

/** What `quest gate admit --probe` prints. */
export type HostProbe = ReturnType<typeof probe> & {
	os: Os;
	arch: Arch | (string & {});
	nix: boolean;
	quota?: ProviderQuotaMap;
	reviewers: ReviewerReadiness;
};

/** This host, as `## Hosts` constrains it. */
export const localHost = (env: NodeJS.ProcessEnv): HostFacts => ({
	os: nativeOs(),
	arch: process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch,
	nix: process.platform !== "win32" && which("nix", env) !== undefined,
});

/** Read this host, reserving nothing. */
export async function hostProbe(env: NodeJS.ProcessEnv): Promise<HostProbe> {
	const reviewers = await cachedReadiness(env);
	return {
		...localHost(env),
		...probe(processAdmission(env, () => {})),
		reviewers,
	};
}
