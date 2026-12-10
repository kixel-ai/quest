#!/usr/bin/env bash
# Runs every job in jobs.txt, eight at a time.
cd "$(dirname "$0")"
xargs -P 8 -L 1 ./one.sh < jobs.txt
