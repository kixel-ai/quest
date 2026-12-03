# [XS] Honor consent when publishing cached resource measurements

## Goal

Turning host metrics off during a task prevents its cached result from retaining resource measurements.

## Plan

The run currently decides whether to include `resources` from its initial `capture` flag. Check the original consent generation at cache publication. Exercise withdrawal and withdrawal followed by re-enabling during the same run. Verify a later hit still uses the task result and counts no resource savings from that producer.
