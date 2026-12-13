# Paired chat history

The optional OpenAGI history reader runs alongside an already paired worker. Start it with `node scripts/serve-coding-history.js` as the same user, with the same OpenAGI data directory, after the hub has the history routes. The reader does not enroll, heartbeat, launch models or take over a writer. It uses the existing scoped node bearer and outbound connection. Keep the normal worker running.

Opening a native chat with a page limit asks the selected worker for that page. The hub checks the thread key and uses its normal supervisor route on miss, timeout, stale enrollment or unsupported host. Earlier pages use the oldest sequence number as an exclusive cursor. Transcripts are read from the worker’s canonical OpenAGI event log. An import that is behind its external provider must still be reconciled; a successful read says nothing about provider ownership.

To seed an iOS migration, place a private `fleet-migrated-recents.json` in the hub data directory before startup with `nodeId` equal to the selected worker and `keys` an ordered list of up to twelve canonical coding thread keys. Only visible snapshot keys are returned. Device visits take precedence.

Verify the newest message ID and a preceding page across the actual paired connection. Compare file timestamps with any remaining live provider, and verify sending, approvals, and queued turns independently. Retire the old scheduler only after matching execution and delivery under the native schedule. The migration audit distinguishes changed handles from absent imports. A changed handle may be intentional. Schedule copies are inactive templates; copying them does not give the new runner ownership of a trigger.
