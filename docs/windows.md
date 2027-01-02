# Use Quest on native Windows

Quest's local commands, setup, and removal run from PowerShell or CMD without
WSL, Administrator access, or Developer Mode. Release archives contain a
standalone `quest.exe`; Node and Bun are not required to run it.

## Supported systems

The Windows builds target x64 and ARM64, using the repository's pinned Bun.
Bun requires [Windows 10 version 1809 or later](https://bun.sh/docs/installation)
and an x64 processor with SSE4.2; ARM64 uses its native build. The release and
lifecycle CI verify [Windows Server 2022 x64 and Windows 11 ARM64 runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners);
the merge queue runs the Windows gate in parallel with Linux when a candidate
changes a Windows-sensitive path. The nightly unit-test suite also runs on Windows
Server 2022 x64 (`workflow_dispatch` can target `arm64` for a single-task
bisect when `only` is set). See the
[release list](https://github.com/kixel-ai/quest/releases) for Windows ZIPs.

## Install

Install once for your Windows account with
`mise use -g github:kixel-ai/quest@latest` and confirm `quest --version`.
[The GitHub backend](https://mise.jdx.dev/dev-tools/backends/github.html)
selects the matching release asset. Its Windows install is checked separately
from the manual archive path after publishing.

To install an archive manually, replace the tag below with a release that
contains Windows assets, then run this in PowerShell. It verifies the archive
against that release's SHA256SUMS before extracting it. Stop any running Quest
command before replacing an existing Windows executable.

```powershell
$tag = 'vX.Y.Z'
$target = switch ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture) {
    X64 { 'x86_64-pc-windows-msvc' }
    Arm64 { 'aarch64-pc-windows-msvc' }
    default { throw 'Quest has no Windows build for this architecture' }
}
$archive = "quest-$target.zip"
$base = "https://github.com/kixel-ai/quest/releases/download/$tag"
$work = Join-Path ([System.IO.Path]::GetTempPath()) ('quest download ' + [guid]::NewGuid())
$install = Join-Path $env:LOCALAPPDATA 'Programs/Quest/bin'
New-Item -ItemType Directory -Path $work | Out-Null
try {
    Invoke-WebRequest "$base/$archive" -OutFile (Join-Path $work $archive)
    Invoke-WebRequest "$base/SHA256SUMS" -OutFile (Join-Path $work 'SHA256SUMS')
    $entries = @(Get-Content (Join-Path $work 'SHA256SUMS') | ForEach-Object {
        $fields = $_ -split '\s+', 2
        if ($fields.Count -eq 2 -and $fields[1].TrimStart('*') -eq $archive) { $fields[0] }
    })
    if ($entries.Count -ne 1 -or $entries[0] -notmatch '^[a-fA-F0-9]{64}$') { throw 'Missing or duplicate checksum' }
    if ((Get-FileHash (Join-Path $work $archive) -Algorithm SHA256).Hash -ne $entries[0]) { throw 'Checksum mismatch' }
    Expand-Archive (Join-Path $work $archive) -DestinationPath (Join-Path $work 'archive')
    & (Join-Path $work 'archive/quest.exe') --version
    if ($LASTEXITCODE -ne 0) { throw 'The downloaded binary did not run' }
    New-Item -ItemType Directory -Path $install -Force | Out-Null
    Copy-Item (Join-Path $work 'archive/quest.exe') (Join-Path $install 'quest.exe') -Force -ErrorAction Stop
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}
$env:Path = "$install;$env:Path"
quest --version
```

The PATH change above lasts for this terminal only. Add the selected directory
to your user PATH through Windows Settings if you want future terminals to find
Quest.

From the repository root, follow [the setup instructions](../SETUP.md), or run
`quest init` to install the stubs and reference line, then `quest check`.
Both skill directories are real directories on new installs, so Git can track
them without symlink privileges. Existing conventional linked directories remain
supported. Setup preflights both destinations and refuses a user-owned skill
with the same name before writing anything. Uninstall recognizes unchanged
stubs with either LF or CRLF and preserves the instruction file's newline style.

## Agent workflows

Quest does not bundle or start an agent. Install the native tools separately:

- [Claude Code](https://code.claude.com/docs/en/setup#native-windows) supports
  native PowerShell and CMD on x64 and ARM64. Git for Windows is optional for
  its Bash/Monitor tools; native Windows agent sandboxing is currently not
  supported. Those are upstream tool limits, not Quest command requirements.
- [Codex on Windows](https://developers.openai.com/codex/windows) supports
  native PowerShell and Windows sandboxing. Follow its current device and
  enterprise-policy requirements.
  An OpenSSH session cannot follow the user-created junction its standalone
  installer puts on `PATH` (`EnforceRedirectionTrust` / `EUNKNOWN`). `quest setup`
  and `quest setup status` diagnose junction-backed or refused `codex` entries on
  `PATH`: place an upgrade-safe non-junction launcher or package-manager shim
  (such as `npm install -g @openai/codex` or `pnpm add -g @openai/codex`) ahead
  of it on `PATH` instead of pinning a versioned `packages\standalone\releases\<ver>\bin`
  directory. During rollout, Quest still keeps a temporary fallback to the
  newest matching-architecture release under `%CODEX_HOME%` or `%USERPROFILE%\.codex`
  so un-reprovisioned hosts do not regress to `missing`.

[Quest's hooks](agents.md#configure-your-agent) check PowerShell commands from
both and from Antigravity. They also check commands inside `cmd /c`, Git Bash's
`cmd //c`, and `pwsh` or `powershell` with `-Command` or `-c`. They do not
evaluate `Invoke-Expression`.

The skills remain the same workflows. Claims and PR work need Git for Windows
and the appropriate GitHub credentials, and repository builds need that project's
own native toolchain, which its `quest.toml` can
[pin with mise](ci.md#pin-tools-with-mise). A repository requiring Nix or Linux-only checks still needs
its supported environment; installing Quest does not port the repository.
Parallel spawn depends on the foreground agent's subagent support.

`quest review` can run Claude Code on native Windows for writer PRs (in
`dontAsk` mode, since Claude Code has no native Windows sandbox). Quest starts
its native executable or resolves supported npm and pnpm command shims to the
installed executable or Node script, passing base instructions in a file
(including instructions with percent signs or multiple lines). Because
contributor PRs and `quest triage` require a native sandbox, Claude Code fails
closed for both on native Windows.

Quest runs Codex reviewers in Codex's MXC sandbox, read-only and offline with
user configuration disabled. Before a review, it checks that a sandboxed command
can start another program and is denied a write. A review executed directly
inside a non-interactive OpenSSH session cannot start MXC (exit 66) and passes
over Codex; however, work dispatched from an SSH coordinator into a live
interactive Windows desktop/worker session can still run Codex reviews.

To advertise interactive Codex readiness to SSH probes (`quest admit --probe`),
run `quest admit --probe --publish` inside the interactive Windows desktop
session (interactive `quest` runs also refresh it in the background when Codex
is installed or upgraded, and every 5 minutes while unchanged). For idle worker
hosts, schedule a user-session task at logon and hourly (`Run only when user is
logged on`):

```powershell
quest admit --probe --publish
```

The published record lives in the user's private state directory
(`$XDG_STATE_HOME/quest/readiness/windows-session-v1-*.json`, defaulting to
`%USERPROFILE%\.local\state\quest\readiness`) and is valid for 6 hours. Only a
verified interactive (non-SSH, non-Session-0) Windows session running as that
user writes it, after live `codexSandbox` succeeds. Remote SSH probes consume it
instead of launching MXC inside OpenSSH when the record is fresh and matches
host, Windows username, OS/architecture, `QUEST_REVIEW_DIR`, and the live
`codex` executable, resolved shim target, `codex --version`, mtime, and size—and
still verify live `codex login status` and routing rules on every probe.
Unreadable, symlinked, expired, future-dated, or mismatched records count as no
record (reporting `unsupported` without starting MXC over SSH), and local
`quest next` probes and actual `quest review` runs always execute `codexSandbox`
live.

Quest always passes over Antigravity on Windows, where nobody has tested its
rules. A review reports an outage if the remaining models cannot fill its
required seats. The merge queue's land daemon still runs on Linux or macOS.

## Update or remove

Agent hooks queue session records and start `quest records flush` in the
background, so no service or scheduled task runs. Run `quest records flush`
yourself to send the queue, at most once every 15 minutes.

For mise, update globally with `mise upgrade github:kixel-ai/quest`.
For a ZIP install, run `quest upgrade --check`
to see the latest release. Run `quest upgrade` to install it or
`quest upgrade --version <tag>` to select a release. Quest verifies the ZIP
against `SHA256SUMS`, extracts it with Windows’ `tar.exe`, and moves the
running executable aside before installing the new one. Windows may keep the old image locked
until exit. The next upgrade cleans up unlocked `.quest-upgrade-*.old` files.
For Windows CI workflows that pin a release archive directly, update `QUEST_TAG`
and `QUEST_SHA256` together using the archive's digest from that release's
`SHA256SUMS`.

Before removing the executable, follow [SETUP.md's removal workflow](../SETUP.md#remove)
to export active quests if requested and run `quest uninstall`. It removes
unmodified Quest stubs and its reference line, while retaining edited stubs,
custom skills, extra files, and all quest plans. Keep Quest while other repositories
use it. Otherwise run `quest setup remove`, then `mise unuse -g github:kixel-ai/quest`
or delete your ZIP installation’s `quest.exe` and any PATH entry you added.
Delete `quest/` only when you
explicitly choose to discard it.

## Build and verify from source

A source build needs [Bun](https://bun.sh), and the checks also need
[just](https://just.systems), [jq](https://jqlang.org), [mise](https://mise.jdx.dev)
2026.12.0 or later, and Git for Windows' Bash.
From the checkout, run `just install` first, then `just check` (formatting and
lint via `mise exec -- biome` against `mise.lock`, plus `tsc -b` for every
package except the cache Worker) and `just test` (`bun run test`, `bun run
build`, and `bun scripts/release/lifecycle-check.ts dist/quest.js dev`). In
`quest.toml`, these Windows tasks (`windows-install`, `windows-check`,
`windows-test`) run under `nix = false` (`toolchain = "host"`) in the `nightly`
tier, standing in for the Nix gate on Windows, and run uncached on the host's
Bun (`setup-mise` pins mise on CI). The queue runs this tier on `windows-2022`
for [selected paths on main](../.github/workflows/queue-build.yml). Every stable
candidate runs the entire suite through `platform.yml` at `release-gate`, which
includes these nightly tasks. If Linux fails
while Windows is queued or running, the queue cancels the workflow and starts
recovery. Locally, `just gate --all` runs the whole suite on a fresh checkout. `shfmt` and `nixfmt`
do not run on Windows; only the merge queue checks shell and Nix formatting. The shared lifecycle checks
paths containing spaces, actual Git worktrees, CRLF plans/instructions, existing
custom skills, conflicts, and repeated setup/removal without remote writes.
Windows tests do not require symlink privileges; symlink-specific legacy cases
remain exercised on Linux/macOS. Use the Nix shell for the full Unix repository
checks; Nix itself is not required by native Quest users.

The release workflow [cross-compiles with Bun](https://bun.sh/docs/bundler/executables),
then verifies the PE architecture, archive checksum, version, and lifecycle on
each native Windows runner before publishing. The install-check workflow tests
fresh archive and mise installs after publishing. No tag or release is created
by an ordinary pull request.
