# Run #95 local discovery activation

This G14 workload uses the delivered score-tie, completion-proxy and PNG bridge
from PR #309. It uses a distinctly registered input, model, report, and
permanent claim. The earlier PR #232 and #233 results remain terminal.

## Reviewed scope

- Local model qwen3:1.7b, thinking disabled, temperature zero, 4096 context and
  at most 512 generated tokens per exchange. The isolated macOS Ollama 0.30.11
  process owns an ephemeral loopback listener and a private verified model
  snapshot. Executable, model manifest and blobs are checked before use. The
  compiled MCP bundle and two source descriptors are pinned by the attestation.
- The SDK, Chromium renderer and fixture run in an owned process with network
  denied. The parent brokers a maximum of three local chat requests after
  exact Candidate, Base, CI, review and claim checks. There are exactly two
  closed synthetic searches and one decoded PNG on success. No live Bangumi
  traffic, covers, external model provider, OAuth, accounts or QQ/TIM are in
  scope.
- The fixtures require the lower voting count first for equal scores. They
  distinguish unresolved completion data from a known result below the
  completion proxy threshold. Both searches share the same arguments. The
  model must return those exact facts and the actual rendered PNG dimensions.
- The durable GitHub claim is acquired once. A lost confirmation does not
  dispatch. Stale gates, invalid frames or results, cancellation and unconfirmed
  cleanup cannot earn credit. Terminal recovery operates without inference.
  Failure diagnostics contain only allowlisted codes and whether an attempt
  was observed. The complete request, response and PNG remain ephemeral.

## Evidence admission

A successful result requires one exact signed report after confirmed process
cleanup. Its public Ed25519 key is bound to the durable claim before dispatch.
The file records hashes, bounded counters and synthetic observations. Matrix
admission independently reads the claim and terminal labels, exact reviewed
source, CI run and required jobs, commit ancestry, and matching read-only
descriptors. It can credit the Agent/MCP cells for
`bangumi.query_subjects` and `bangumi.render_query_subjects` only.
G14 remains partial because this fixture covers ranking behavior in the
given sample. Seasonal coverage and catalog completeness require their own
evidence. Metadata probes and scripted tests award zero matrix credit.
