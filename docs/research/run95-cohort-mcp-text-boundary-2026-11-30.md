# Bounded MCP text for cohort comparisons

The actual MCP server returned `INTERNAL_ERROR` for a valid comparison after
the text presenter reached 3,833 bytes against its 3,600-byte budget. The same
fixture with one cohort returned a bounded aggregate. The regression exercises
the SDK transport, tool registry and generated Bangumi v0 client using an
injected public-response fixture.

The existing text projection still wins when it fits. If even one row per
cohort leaves the text over budget after the existing reductions, the presenter
omits the rows and counts those omissions. A smaller summary also omits query
details when necessary. It retains cohort order, overlap, metric states and
counts, partial averages, and the standard-deviation formula identity. The
full result is available in structured content in each case.

The compiled fixture produced 3,445, 3,203 and 2,916 text bytes for the
aggregation, ordinary comparison and escaped-label comparison, respectively.
Both comparisons preserved a measured zero, a missing histogram bucket, and
an overlap counted in both cohorts. The partial standard-deviation averages
remained 0 and 1 with no delta.

TypeScript 5.9.3 produced 209 JavaScript modules before and after the fix.
Only `apps/mcp/dist/result-presenter.js` changed, and all 136 modules in the
existing account evidence seal matched exactly. The [compatibility receipt](../live-probes/run95-cohort-mcp-text-account-compatibility-2026-11-30.json)
preserves the twelve prior observations. The fixture supplies regression
evidence for MCP delivery and leaves A01 scenario and matrix acceptance pending.
