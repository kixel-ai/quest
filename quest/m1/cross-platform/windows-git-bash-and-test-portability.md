# [S] Fix Windows Git Bash resolution, child-only task env, JUnit backslashes, and 100755 mode cache drift

## Goal

Fix four native-Windows failures in `quest test` and `quest fmt` without changing POSIX behavior:

- **Windows `System32\bash.exe` WSL trap:** `test.ts` and `fmt.ts` call `requireProgram("bash", env)`. On Windows hosts with WSL installed, `C:\Windows\System32\bash.exe` precedes Git Bash on `PATH` and routes Windows tasks into Linux WSL; on default Git for Windows installs (`Git\cmd` only on `PATH`), `bash.exe` is missing from `PATH` even when Git Bash is installed.
- **Windows `env.exe` dependency for tasks with `environment`:** `test.ts` runs `requireProgram("env", runtime.env)` and prefixes non-Nix commands with `["env", ...]`, failing on default Git for Windows installs that do not put `Git\usr\bin\env.exe` on `PATH` (while POSIX must keep the `env` prefix so `supervise()`'s `nice`/`systemd-run` and `QUEST_WORKERS` stay unaffected by a task setting `PATH` or `QUEST_WORKERS`).
- **Windows JUnit backslash attribution:** `attribute()` (`packages/cli/src/ci/test.ts`) compares `suite.replace(/^\.\//, "").startsWith(\`${each[0]}/\`)` without normalizing `\` to `/`, rejecting Windows JS workspace JUnit suites (`packages\cli\test\...`) as strangers.
- **Windows `100755` executable mode drift:** `lstatSync` on Windows never sets `0o100`, so dirty or CRLF-converted (`convertedCheckouts()`) tracked `100755` scripts get downgraded to `100644` in `treeFiles()` (`packages/cli/src/ci/task-cache.ts`) and fail `test.ts`'s post-run `rehash` check, breaking task-cache hits on Windows checkouts with `core.autocrlf = true`.

Non-goals: Windows `cpu_features = true` probing (`hostCpuFeatures()` intentionally fails closed), Cargo workspace 8.3 short-path canonicalization, or changing the remote task-cache wire format.

## Hosts

- windows - verify Git Bash resolution with `System32\bash.exe` present, non-Nix `task.environment` without `env.exe`, JUnit backslash paths, and tracked `100755` cache stability

## Plan

1. **Resolve Git for Windows' `bash.exe` reliably (`packages/cli/src/sys/program.ts`, `packages/cli/src/ci/test.ts`, `packages/cli/src/ci/fmt.ts`):**
   - Add `resolveBash(env, platform)` in `packages/cli/src/sys/program.ts`:
     - On POSIX, delegate to `requireProgram("bash", env)`.
     - On `win32`, scan absolute `PATH` entries for `bash.exe` while skipping WSL launchers (`<SystemRoot>\System32\bash.exe`, `<SystemRoot>\Sysnative\bash.exe`, and `...\WindowsApps\bash.exe`).
     - If no non-WSL `bash.exe` is on `PATH`, locate `git.exe` via `which("git", env)` and probe its Git for Windows installation (`..\bin\bash.exe`, `..\usr\bin\bash.exe`, and relative to `git --exec-path`), failing with an actionable Git-for-Windows error if absent (settled with maintainer: skip WSL and auto-locate Git Bash with zero config knobs).
   - Switch `test.ts` and `fmt.ts` to `resolveBash(...)` for non-Nix (`host` and `mise`) task execution.

2. **Apply `task.environment` to the Bash child alone on Windows (`packages/cli/src/ci/job.ts`, `packages/cli/src/sys/supervise.ts`, `packages/cli/src/ci/test.ts`):**
   - Keep `["env", ...assigned, ...]` unchanged on POSIX (`test.test.ts:267`, `test-admission.test.ts:189`).
   - On `win32`, when `!("develop" in runtime)`, skip `requireProgram("env", runtime.env)` and omit `"env"` from `command()`, passing `task.environment` through `SuperviseOptions` into `job.ts`'s `QUEST_GATE_JOB` payload (`childEnv`) so the Windows job stub merges `childEnv` last right before spawning `runtime.bash`.

3. **Fix Windows JUnit backslashes and `100755` tracked-mode preservation (`packages/cli/src/ci/test.ts`, `packages/cli/src/ci/task-cache.ts`):**
   - In `attribute()` (`packages/cli/src/ci/test.ts`), normalize `\` to `/` (`suite.replaceAll("\\", "/").replace(/^\.\//, "")`) before matching JS workspace package prefixes.
   - In `treeFiles()` (`packages/cli/src/ci/task-cache.ts`), on `win32`, keep `indexed.get(path)?.mode ?? "100644"` for regular files instead of forcing `"100644"` on tracked `100755` files; apply the same tracked-mode check in `test.ts`'s post-run `rehash` filter.

4. **Verification:**
   - Add unit tests in `packages/cli/test/test.test.ts` (Windows `task.environment` overriding `PATH` and `QUEST_WORKERS` without `env.exe`, POSIX `env` prefix preserved, JUnit backslash suite names, Windows `100755` tracked-file mode preservation) and `packages/cli/test/fmt.test.ts` / `program.test.ts` (`resolveBash()` skipping `System32\bash.exe` and locating Git Bash next to `git.exe`).
   - Run `just check` and `just test`.

## Related

- [`manifest-non-nix-and-default-branch-portability.md`](/quest/m1/oss-adoption/manifest-non-nix-and-default-branch-portability.md) - complementary external-repo `quest.toml` portability
