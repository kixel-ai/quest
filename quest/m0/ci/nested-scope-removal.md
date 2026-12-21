# [S] Synchronize the nested gate test with cgroup removal

## Goal

The Linux nested-scope test waits for systemd's asynchronous cgroup removal and still fails if the descendant survives or systemd leaves the scope behind.

## Hosts

- linux - the integration test needs cgroup v2 and a systemd user manager

## Plan

- Reproduce the timing reported in the issue around `insideScope` in `test/gate.test.ts`. Distinguish the child exit, the unit stop, and removal of the exact cgroup created by the nested gate.
- Synchronize the test with removal of that cgroup using an observable event. Account for removal before or while subscribing by checking the exact path after the listener is installed. Keep the test's existing deadline and close the listener when the test finishes.
- Preserve the assertions for exit status, descendant termination, cgroup removal, binding to the enclosing scope, and placement in the background slice. A missing cleanup must still fail. Keep production gate behavior unchanged.
- Run the focused scope test and the affected suite on Linux with a real user manager. Verify the delayed-removal case on the affected runner or with a deterministic signal-driven fixture.

## Closes

- [#2300](https://github.com/kixel-ai/quest/issues/2300)
