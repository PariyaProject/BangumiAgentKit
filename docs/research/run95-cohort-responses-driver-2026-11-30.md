# Exact-tool Responses driver for cohort comparison and rendering

The installed Codex CLI discovers the cohort tools but its model-facing tool
surface has extra built-ins or omits the intended tools. This driver uses an
explicit Responses request with two function descriptors obtained from MCP.
The target is one stateless GPT-6.1 Sol session at `xhigh`. A caller supplies
the transport. The module has no provider endpoint or credential reader.

The three serial requests allow a comparison call, a render call with the
same arguments, and a structured answer. Responses must carry unique IDs.
Only validated encrypted reasoning, the checked function call, and the
matching tool result return to the provider in the next request. The driver
refuses unexpected items, extra calls, or changed arguments before MCP
dispatch. It applies a 120-second workflow deadline, request and response
byte limits, and no retry. The final answer must match the actual tool
results, including the distinction between a measured zero and a missing
histogram, overlap, an unavailable delta, and PNG metadata.

The [function-calling guide](https://developers.openai.com/api/docs/guides/function-calling)
defines the function result pairing, and the
[reasoning guide](https://developers.openai.com/api/docs/guides/reasoning)
describes encrypted reasoning continuity with `store: false`.

The integration test drives a scripted HTTP endpoint on loopback and a
separate MCP stdio process. It uses the real tool registry, official v0
adapter and Chromium renderer with twelve fixed synthetic responses and
zero external assets. The test decodes the stored PNG, checks that it agrees
with the MCP metadata, verifies that the child closed, and removes the
temporary files. The cohort answer covers partial histograms and overlap
within a single session. The older C04, A01 and C07 profiles remain terminal.

Malformed model answer and renderer artifact JSON produce fixed errors for
their respective phases. Failures from SDK catalog discovery or tool
dispatch discard raw messages and causes. Cancellation during an SDK call
keeps its own classification. Regression tests check the exact error and
verify that the sequence stops without retry or a success receipt.

The optional preflight accepts an explicitly supplied credential and makes
one read-only request to the official
[model metadata endpoint](https://developers.openai.com/api/reference/resources/models/methods/retrieve)
for [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol).
The lookup has an eight-second deadline, a 16 KiB body limit and redirect
rejection. It returns only a fixed state, the public model ID on success,
or the HTTP status on rejection. A missing credential results in zero
requests. A successful lookup establishes model visibility for that
credential. Responses availability, execution and charges require separate
evidence.

The native fixture test now signs and verifies a closed Ed25519 receipt.
Three exchanges contribute request and received response body digests,
byte counts and digests of their distinct IDs. The receipt also binds the
exact descriptors, the two tool results and the checked final answer.
After MCP closes, the inspector checks its completion counters and matches
the sole local PNG to the renderer's artifact ID digest. It reads bounded
regular files, rejects links and fully decodes the PNG before hashing it.
The signature covers the transport classification and the expected
claim, Candidate, Base, CI, source catalog, native descriptors and bundle
binding. The verifier takes this context and the public key independently
from its caller. The receipt carries no raw request, response, ID, key or
image.

The test uses a fixture binding and a temporary signing key. Live credit
still requires a reviewed profile to derive the binding and key from the
actual claim, dispatch the exact authenticated transport under the
create-once gate, and verify the signed receipt against the terminal
disposition. The fixture results add zero acceptance cells.
