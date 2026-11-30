# [M] Reviews and platform runs over the Kixel mesh

## Goal

Each person's hosts join that person's Kixel mesh and offer, as Kixel
functions, `review` for each entry of `quest`'s shipped reviewer order their
logged-in harnesses can run and `run` for their platform. Every review a job
needs is a request for
`fn/review/<harness>/<model>/<effort>/git/<owner>/<repo>/<name>/<sha>`, answered by
whichever of the person's hosts claims that entry, the job's own host first
when it can. An
agent tests or benchmarks a commit on Windows, macOS, or ARM by requesting
`fn/run/<os>-<arch>/<recipe>/git/<owner>/<repo>/<name>/<sha>` from any mesh device on that platform.
Quest-start and iterate jobs stay on the control plane over HTTPS.

Non-goals: sharing hosts between people, and Kixel's hosted reviewers
(the host service's `quest/m2/cloud/reviewers.md`).

## Plan

Decided 2026-11-21 with the maintainer (`/quest-plan`, from the host service's
capabilities epic,
"kixel.quest would be the first service that uses this"):

- **Goal:** ✅ hosts join the mesh for reviews and platform runs only
  (rejected: reviews only; every job on the mesh, which needs hours-long held
  subscriptions from a Durable Object). This reverses 2026-11-10's "no mesh
  for now" for these two uses; [hosts on the mesh](/quest/m2/mesh.md) builds
  on the join this quest adds.
- **Reviews are blind, by effort.** ✅ "just do effort. we want blind reviews
  anyway; I don't like the idea of even knowing who authored the original
  commit" (rejected: an auto stage mapping size to the person's ranking while
  skipping the writer's model; hosts picking by difficulty; the requester
  naming harness and model). A host claims `fn/review/<effort>/` for each
  effort (`low` to `xhigh`) and answers with its own best model there, so one
  name can give different reviews on different hosts. No reviewer is chosen
  to differ from the writer, which drops Quest's "a model other than its
  latest writer reviews" rule for reviews this factory runs. This amends
  the host service's review quest.
  Amended 2026-11-22 (maintainer, `/quest-plan`, [factory insight](/quest/m0/insight/README.md)): ✅ `quest` ships one order of reviewers per size, Codex, Gemini, then Claude, "T-shirt size determines model/effort, while risk determines number of reviewers", which replaces a host answering an effort with its own best model (rejected: keeping effort-only names). A request names the entry it wants, `fn/review/<harness>/<model>/<effort>/`, and a host claims only the entries it can run, so the same request gets the same reviewer on any host; the requester falls through the order when no host claims an entry. Reviews stay blind to the author.
- **Every review is a mesh request** (rejected: local first with the mesh as
  a fallback, two code paths). The job's own host wins when it claims the
  effort, since routing prefers local routes.
- **No Windows or macOS agent hosts.** ✅ (rejected: keeping them for
  hands-on work, with `run` for test-only work; keeping them unchanged).
  `m2/windows.md` and `m2/macos.md` were deleted here. A quest naming
  `windows` or `macos` under `## Hosts` runs on a Linux host and reaches the
  platform through `run`; work that needs hands on the machine goes to the
  person. The `windows` PC and Macs are plain Kixel devices offering `run`.
- **Joining:** ✅ the install line also installs `kixel` and runs `kixel up`,
  which prints the host service's own sign-in code beside this app's (rejected: this
  app holding a the host service OAuth grant to mint enrollment keys; the person
  running `kixel up` separately).

Guidance:

- The host service runs the host service's review function with the harnesses it
  reports logged in, so claims follow logins and usage limits: withdraw a
  claim when its harness exits 3 or 4.
- A review's findings arrive as items; the job posts them to the PR as
  `quest review` does today.

Tests: two hosts with stub harnesses on a namespace mesh; a job on a host
without the harness its review entry names gets its review from the other; a host's own
claim answers its own job's request; a usage-limit exit withdraws that
host's claim.

## Waiting

- Host service: the review and run functions ship (`quest/m2/capabilities/`); git over the mesh shipped in the earlier change, and its sources move to `git/<owner>/<repo>/<name>` with branches as tracks. Check that `review.md`, `run.md`, and `git/tracks.md` there are deleted on its `main`, that the host service's review function claims the factory's names (the host-service change records them), that a host fetches a commit only its requester holds from `kixel://<owner>/<repo>/<name>`, and that the factory's own review and run requests, named as the Goal names them, succeed.

## Required

- [Jobs](/quest/m1/jobs.md) - the jobs whose reviews this routes
