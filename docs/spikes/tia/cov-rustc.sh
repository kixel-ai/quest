#!/bin/sh
# RUSTC_WORKSPACE_WRAPPER: instrument only workspace crates for coverage.
exec "$@" -C instrument-coverage --cfg coverage
