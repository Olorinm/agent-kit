# Steering receipts and cancellation

Accepted. A lost HTTP reply cannot determine whether the native turn received the message. Replaying every timeout risks duplicate execution. Ignoring a failed steer risks losing the owner's request.

Router records the message and pending dispatch atomically. Host advertises `steerReceipts` and saves the dispatch ID and payload fingerprint before handing off the input. A repeated ID with a different payload conflicts. Receipt queries use a separate GET endpoint. Older Hosts receive the original text payload. Files that cannot be injected follow the regular turn path.

Host confirms consumption from the native acknowledgement. Claude reports the client's message UUID. Reading the prompt iterator is insufficient. Codex can reconcile a lost acknowledgement from a unique input in the recorded native turn. An incomplete history leaves the outcome unknown.

If the target finishes or cancellation wins, Router queues one normal turn for an unapplied message. An unresolved outcome after turn end is marked as a possible duplicate. A terminal attachment or session error is visible on the message. Failures are isolated per pending dispatch. Snapshot annotations are paired with a sequenced `steer.update` so other tabs see the new state and turn ID. Channel delivery continues to use its separate `delivery` event.
