# [XS] Answer missing and unauthorized transcripts alike during a partial organization outage

## Goal

A transcript read by someone who may not read it gets the same answer whether or not the session exists, including while one organization cannot be read.

## Plan

`transcripts.read` rereads with the session's repository when the session exists and with every account when it does not, so during a partial outage an ordinary member asking for a teammate's session in a healthy organization gets 404, while a nonexistent session gets 503. The difference reveals that a session exists.

- Make both paths ask for the same freshness (every account, or a fixed scope not derived from the row) and answer the same status under the same conditions; keep owner reads judged by the session's own account once the answer no longer depends on existence.
- Test an existing and a missing session with one organization down.
