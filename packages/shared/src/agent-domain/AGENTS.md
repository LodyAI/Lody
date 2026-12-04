# Agent domain contracts

- `src/agent-domain/` stays pure and protocol-neutral: never import `@agentclientprotocol/sdk`,
  `acp-extension-core`, or Node-only APIs there, and expose it through the `@lody/shared/agent-domain`
  subpath rather than the package barrel.
- `AcpEntityStore` owns three-state `Patch<T>` merges, top-level `_meta` key replacement (`ai.lody/*`),
  `content: []` replay resets, pure streaming UTF-8 terminal byte decoding, and prompt echo deduplication;
  `HistoryProjector` owns CRDT durability budgets and backward-compatible `MessageContent` projection.
