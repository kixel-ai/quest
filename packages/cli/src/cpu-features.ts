import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * Linux x86 flags that name no instruction a program can dispatch on: the kernel's own synthetic bits, speculation
 * mitigations, virtualization and hypervisor bits, power and APIC management, and monitoring. They vary across hosts,
 * such as GitHub-hosted runners, that take the same code paths. A flag missing here only costs cache misses.
 */
const X86_NOISE = new Set([
	// Kernel-defined and scattered bits (Linux's cpufeatures.h words 3, 7, and 11).
	"always",
	"amd_dcm",
	"aperfmperf",
	"arch_perfmon",
	"art",
	"bts",
	"centaur_mcr",
	"cpb",
	"cpuid",
	"cpuid_fault",
	"cxmmx",
	"cyrix_arr",
	"epb",
	"extd_apicid",
	"hw_pstate",
	"intel_ppin",
	"invpcid_single",
	"k6_mtrr",
	"k7",
	"k8",
	"nonstop_tsc",
	"nonstop_tsc_s3",
	"nopl",
	"p3",
	"p4",
	"pebs",
	"proc_feedback",
	"rapl",
	"rep_good",
	"ring3mwait",
	"sysenter32",
	"syscall32",
	"tsc_known_freq",
	"tsc_reliable",
	"up",
	"xcompacted",
	"xtopology",
	"zen",
	"constant_tsc",
	"acc_power",
	"split_lock_detect",
	// Speculation mitigations and their controls.
	"arch_capabilities",
	"core_capabilities",
	"flush_l1d",
	"ibpb",
	"ibrs",
	"ibrs_enhanced",
	"ibt",
	"kernel_ibrs",
	"l1tf_pteinv",
	"md_clear",
	"msr_spec_ctrl",
	"pti",
	"retpoline",
	"retpoline_amd",
	"rsb_ctxsw",
	"rsb_vmexit",
	"rtm_always_abort",
	"spec_ctrl",
	"spec_ctrl_ssbd",
	"spec_store_bypass_disable",
	"srbds_ctrl",
	"ssbd",
	"stibp",
	"tsx_force_abort",
	"use_ibpb",
	"use_ibrs_fw",
	"virt_ssbd",
	// Virtualization: whether the host is a guest, and what it may host.
	"ept",
	"ept_ad",
	"flexpriority",
	"hypervisor",
	"pvunlock",
	"svm",
	"tdx_guest",
	"tpr_shadow",
	"vcpupreempt",
	"vme",
	"vmcall",
	"vmmcall",
	"vmw_vmmcall",
	"vmx",
	"vnmi",
	"vpid",
	"xenpv",
	// Power, thermal, APIC, and machine-check management.
	"acpi",
	"arat",
	"dtherm",
	"est",
	"hwp",
	"hwp_act_window",
	"hwp_epp",
	"hwp_notify",
	"hwp_pkg_req",
	"ida",
	"mca",
	"mce",
	"pln",
	"pts",
	"tm",
	"tm2",
	"tsc_adjust",
	"tsc_deadline_timer",
	"x2apic",
	"xtpr",
	// Monitoring and resource control.
	"cat_l2",
	"cat_l3",
	"cdp_l2",
	"cdp_l3",
	"cqm",
	"cqm_llc",
	"cqm_mbm_local",
	"cqm_mbm_total",
	"cqm_occup_llc",
	"ds_cpl",
	"dtes64",
	"mba",
	"pdcm",
	"perfctr_core",
	"perfctr_llc",
	"perfctr_nb",
	"rdt_a",
	// The macOS spellings of the bits above, from `machdep.cpu.*features`.
	"acapmsr",
	"l1df",
	"mdclear",
	"seglim64",
	"tsxfa",
	"vmm",
]);
/** AMD's mitigation bits all carry its prefix, such as `amd_ibpb` and `amd_ssbd`. */
const X86_NOISE_PREFIX = /^(amd_|virt_)/;

/** Linux arm64 `Features` that name kernel behavior or mitigations, not instructions. */
const ARM_NOISE = new Set(["cpuid", "evtstrm", "ssbs"]);
/** macOS `hw.optional` entries that count debug registers or report speculation mitigations. */
const MAC_NOISE = new Set(["breakpoint", "watchpoint", "arm.feat_csv2", "arm.feat_csv3", "arm.feat_ssbs"]);

/** A sorted, deduplicated feature list. */
const sorted = (features: Iterable<string>) => [...new Set(features)].sort();

/** The instruction-set features in `/proc/cpuinfo`'s first `flags` (x64) or `Features` (arm64) line, or null. */
export function linuxCpuFeatures(cpuinfo: string, arch: string): string[] | null {
	const field = arch === "arm64" ? "Features" : "flags";
	const line = cpuinfo.split("\n").find((each) => new RegExp(`^${field}\\s*:`).test(each));
	if (line === undefined) return null;
	const noise = (flag: string) =>
		arch === "arm64" ? ARM_NOISE.has(flag) : X86_NOISE.has(flag) || X86_NOISE_PREFIX.test(flag);
	return sorted(
		line
			.slice(line.indexOf(":") + 1)
			.trim()
			.split(/\s+/)
			.filter((flag) => flag !== "" && !noise(flag)),
	);
}

/**
 * The features `sysctl hw.optional` and `sysctl machdep.cpu` print on macOS: each set `hw.optional` entry, with its
 * value when it is a size rather than a flag, and each word of `machdep.cpu.*features`, lowercased.
 */
export function macCpuFeatures(sysctl: string): string[] | null {
	const features: string[] = [];
	for (const line of sysctl.split("\n")) {
		const optional = /^hw\.optional\.(\S+):\s*(\S+)$/.exec(line);
		if (optional !== null) {
			const name = optional[1]!.toLowerCase();
			const value = optional[2]!;
			if (value === "0" || MAC_NOISE.has(name)) continue;
			features.push(value === "1" ? name : `${name}=${value}`);
			continue;
		}
		const words = /^machdep\.cpu\.\w*features:\s*(.*)$/.exec(line);
		if (words !== null)
			for (const word of words[1]!.trim().split(/\s+/)) {
				const flag = word.toLowerCase();
				if (flag !== "" && !X86_NOISE.has(flag)) features.push(flag);
			}
	}
	return features.length === 0 ? null : sorted(features);
}

/**
 * This host's instruction-set features, which a task setting `cpu_features` keys its passes on; throws when the host
 * offers no way to read them, since such a pass would otherwise replay on a host taking other code paths.
 */
export function hostCpuFeatures(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string[] {
	let features: string[] | null = null;
	try {
		if (platform === "linux") features = linuxCpuFeatures(readFileSync("/proc/cpuinfo", "utf8"), arch);
		else if (platform === "darwin")
			features = macCpuFeatures(
				// `machdep.cpu` lists no features on Apple silicon, so it alone may print nothing.
				execFileSync("/usr/sbin/sysctl", ["hw.optional", "machdep.cpu"], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}),
			);
	} catch (error) {
		throw new Error(`cannot read this host's CPU features for cpu_features: ${(error as Error).message}`);
	}
	if (features === null)
		throw new Error(`cannot read this host's (${arch}-${platform}) CPU features for cpu_features`);
	return features;
}
