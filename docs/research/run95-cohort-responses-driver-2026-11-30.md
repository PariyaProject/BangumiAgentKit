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

A live provider deployment still needs an authorized endpoint and model
entitlement, the exact Candidate review and create-once claim, and signed
readback of model, MCP, and artifact evidence. The test is a protocol and
native execution proof and adds zero matrix cells.
