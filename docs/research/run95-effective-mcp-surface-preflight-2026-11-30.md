# Check the model-facing MCP tool list before a claim

The startup metadata check validates the configuration parser. A usable model
session also needs the configured tools to appear in its actual first inference
request, without extra tools outside the workload. The two-cohort prototype
already exercised comparison and rendering over the SDK stdio transport. This
check covers a separate boundary in the Codex CLI.

Run both probes with an installed Codex CLI and built workspace:

```sh
node scripts/acceptance/verify-codex-mcp-request-surface.mjs default
node scripts/acceptance/verify-codex-mcp-request-surface.mjs direct
```

Both probes use two synthetic SDK tool descriptors, an ephemeral workspace
and a loopback Responses endpoint that rejects every request. They supply
a synthetic token, turn provider retries off, and discard the raw request.
The verified observation requires exact SDK discovery, one request,
the expected rejection, and zero tool executions. The parent bounds output,
deadline and subprocess cleanup. The reported counts cover both the
top-level declarations and Responses Lite's incremental `additional_tools`
entries.

| CLI 0.171.0-alpha.13.2, GPT-6.1 Sol | SDK discovery | Expected tools on the request | Other tools |
| ----------------------------------- | ------------- | ----------------------------- | ----------- |
| Default routing                     | 2             | 0                             | 4           |
| Explicit direct namespace           | 2             | 2                             | 4           |

In this build, the bundled GPT-6.1 Sol catalog selects Code Mode. An explicit
[direct namespace setting](https://developers.openai.com/codex/config-reference)
restores the MCP declarations, while the startup request still contains
built-in functions. Both probes exit 2 with `TOOL_SURFACE_MISMATCH`. An
unverified observation also exits 2. Exit 0 requires the exact two tools.
This result can be repeated with a newer installed CLI without modifying the
user's settings.

The next real-model workload is a same-session comparison and PNG render
over cohorts sharing one subject, with one available zero and one missing
histogram bucket. Prior C04 used two separate sessions with a one-subject
seasonal aggregate per side. Prior A01 compared a public fixed title with a
season sample, and C07 v4 invoked the renderer independently. The new check
must bind the partial metrics and the image to the same inputs. A separate
execution route with exact model-facing tool isolation remains necessary
before that workload can consume a claim. The loopback proof contributes
zero acceptance cells.
