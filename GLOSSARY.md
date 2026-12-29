# Agent Kit terminology

- **Host** — the process running a native kernel. It owns native sessions and the receipts for dispatched work.
- **Router** — the component coordinating admission, ordered events, delivery and retries.
- **Steer** — an input offered to an active native turn. A dispatch ID identifies a single attempt across network retries.
- **Steer receipt** — the Host's evidence about a dispatch. A missing reply alone cannot establish consumption.
- **Ledger** — the ordered conversation history. A `steer.update` event references the original message and carries its new delivery state.
- **Connector** — an implementation of a service's tools and account lifecycle. A connection is one configured instance.
- **File claim** — a short-lived reference redeemed by a trusted service on behalf of the same owner and agent.
