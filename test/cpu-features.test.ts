import { expect, test } from "bun:test";

import { hostCpuFeatures, linuxCpuFeatures, macCpuFeatures } from "../packages/cli/src/ci/cpu-features";

test("x64 Linux keeps instruction-set flags and drops kernel, hypervisor, and mitigation bits", () => {
	const cpuinfo = [
		"processor\t: 0",
		"flags\t\t: fpu sse2 avx2 hypervisor constant_tsc rep_good ibpb amd_ssbd md_clear bmi2 avx512f sse2",
		"bugs\t\t: spectre_v1",
		"processor\t: 1",
		"flags\t\t: fpu",
	].join("\n");
	expect(linuxCpuFeatures(cpuinfo, "x64")).toEqual(["avx2", "avx512f", "bmi2", "fpu", "sse2"]);
	expect(linuxCpuFeatures("processor\t: 0\n", "x64")).toBeNull();
});

test("arm64 Linux reads Features and drops kernel bits", () => {
	expect(linuxCpuFeatures("Features\t: fp asimd evtstrm aes sve cpuid\n", "arm64")).toEqual([
		"aes",
		"asimd",
		"fp",
		"sve",
	]);
	// arm64's cpuinfo has no `flags` line, so an x64 reading of it finds nothing.
	expect(linuxCpuFeatures("Features\t: fp asimd\n", "x64")).toBeNull();
});

test("macOS reads set hw.optional entries, sizes, and machdep feature words", () => {
	const sysctl = [
		"hw.optional.arm.FEAT_SME: 1",
		"hw.optional.arm.FEAT_FP8: 0",
		"hw.optional.arm.FEAT_CSV2: 1",
		"hw.optional.arm.sme_max_svl_b: 64",
		"hw.optional.watchpoint: 4",
		"machdep.cpu.brand_string: Intel(R) Core(TM) i7",
		"machdep.cpu.features: FPU SSE2 VMM",
		"machdep.cpu.leaf7_features: AVX2 MDCLEAR",
	].join("\n");
	expect(macCpuFeatures(sysctl)).toEqual(["arm.feat_sme", "arm.sme_max_svl_b=64", "avx2", "fpu", "sse2"]);
	expect(macCpuFeatures("machdep.cpu.brand_string: x\n")).toBeNull();
});

test.if(process.platform === "linux" || process.platform === "darwin")("this host reports its features", () => {
	expect(hostCpuFeatures().length).toBeGreaterThan(0);
});

test("a host with no reader fails loud", () => {
	expect(() => hostCpuFeatures("freebsd", "x64")).toThrow("cannot read this host's (x64-freebsd) CPU features");
});
