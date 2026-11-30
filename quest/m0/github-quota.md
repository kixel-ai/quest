# [S] Track each host's Quest GitHub request count

## Goal

The quota dashboard distinguishes account headroom from requests Quest made on
each host. The CLI sends an hourly request count alongside its quota sample,
and the Worker stores and displays both.

## Plan

GitHub shares REST and GraphQL quota among a person's tokens, so the samples
the record sender already posts describe the account's headroom. Add an
optional bounded request count to the shared parser, deploy the Worker reader
first, then release the counter and sender. A sample from an older CLI still
records the account's headroom. The installation counters continue to come
from the Worker's GitHub responses.

Test two hosts sharing one account with distinct request counts, alongside a
sample from an older CLI. Confirm both host series in the factory quota view.

## Related

- [Count GitHub reads on the forge](/quest/m0/forge-spent-reads.md) - pulls request counts from the same client
