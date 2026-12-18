# ADR 0003: Keep the owned agent loop over an agent framework

- **Status:** Accepted
- **Date:** 2026-12-18
- **Scope:** the copilot's step loop in `apps/api/src/modules/agent/infrastructure/orchestrator/` and the turn handler in `apps/api/src/modules/agent/application/`. Builds on [ADR 0001](./0001-own-the-ai-routing-layer.md).

## Context

ADR 0001 owns the loop because failover and budgets need turn state. Since then the AI SDK shipped `ToolLoopAgent` and `WorkflowAgent`, and the agent frameworks matured. A review of the agent core on 2026-12-18 measured what a framework would replace. Versions were checked on npm that day.

The parts a framework would replace are the cheap ones: the `while` over one `streamText` per step (`agent-step-loop.ts`), the time-to-first-token and stall timers (`step-call.ts`), and small commodity stores (the pending proposal store, the turn lease). Together that is about 150–300 of the orchestrator's 2,650 lines.

The parts that set the core apart are not offered by any framework reviewed:

- Step-boundary failover that re-prices the rest of the turn at the rescue model's rates and replays the threaded history without re-running tools (`agent-step-loop.ts`, `takeAffordableRescue`).
- Segment close with a reserved, capped synthesis sized in tokens, USD and time (`segment-close.ts`).
- Fail-closed BYOK: a user-key turn never falls back to a platform key or another model.
- Containment under a compromised model (G1–G9), each pinned by a test that drives the real loop with a scripted hostile model (`agent/testing/`).
- Memory taint and the replay input sanitizer (`domain/memory-taint.ts`, `domain/replay-input-sanitizer.ts`).
- Proposals approved by a user, which re-authorize as that user (G1, G2): a database state machine, not a message in a turn.

## Decision

Keep the owned loop on the AI SDK and align it with the SDK where the SDK now covers the same job: upgrade `ai` regularly, keep the step call's own first-part and silence timers (see below), and split the turn handler into cohesive units. Do not adopt an agent framework.

The rule: use the SDK's loop until a requirement needs state the SDK loop does not expose. `payments-case-agent` (ADR 0001 there) chose `ToolLoopAgent` because it is single-model, non-streaming and has no failover; Knowtis has that requirement and the two decisions do not conflict.

## Options considered

| Option                                | Version  | Would replace                                                                     | Would lose                                                                                                                                                         | Assessment                                                                                                                            |
| ------------------------------------- | -------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| **Owned loop on the AI SDK (chosen)** | `ai` 7.1 | n/a                                                                               | n/a                                                                                                                                                                | Keeps every guarantee; the commodity parts shrink as the SDK covers them.                                                             |
| AI SDK `ToolLoopAgent`                | `ai` 7.1 | The step `while`, the timers; `toolApproval` could stand in for proposals         | Reactive failover with re-pricing, the zero-output retry on the same model, the markup hold-back, the synthesis close. `prepareStep` cannot react to a failed step | 1–2 weeks and about 10,000 lines of orchestrator tests rewritten for no user-visible change.                                          |
| `WorkflowAgent` + Workflow SDK        | 5.13     | Pending store, turn lease, resume and continue paths                              | It does not implement the `Agent` interface; contexts must serialize, so the DI-built tool context does not carry over. A second job system beside the app         | Solves durability, which Knowtis does not need: turns are interactive and capped at 300 s.                                            |
| Mastra                                | 1.91     | Memory extraction, conversation persistence, retrieval, fallback array, approvals | Taint, the G1–G9 tests, payer attribution, per-segment USD caps                                                                                                    | Owns its storage schema: a second state store beside Drizzle, with migrations. High lock-in on a fast-moving surface.                 |
| LangGraph.js                          | 1.8      | Pending store, turn lease, resume (checkpointer, interrupt)                       | AI SDK provider features in use (Anthropic cache helpers, provider options, the registry)                                                                          | Adds LangChain models on top of, or instead of, the SDK. Already ruled out in ADR 0001.                                               |
| OpenAI Agents SDK (TS)                | 0.24     | Loop and approvals (`interruptions`, `RunState`)                                  | Multi-provider routing and BYOK, which are central here                                                                                                            | Pre-1.0 and centred on OpenAI. Replaces the least.                                                                                    |
| Google ADK for TypeScript             | 2.7      | Loop, sessions, tool confirmation                                                 | The OpenRouter-first, multi-provider, BYOK design                                                                                                                  | Active, but tool confirmation is experimental in TypeScript and the Python ADK is ahead. Worth learning in Python, not adopting here. |

## Consequences

- **Gained:** every guarantee above stays, each with its test, and the loop keeps a single state store (Postgres through Drizzle, with pending proposals in Redis).
- **Cost:** we keep maintaining the loop and absorbing SDK changes. The 7.1 upgrade is an example: the SDK began rejecting tool calls under `toolChoice: 'none'`, and the step call had to read that as a tool step.
- **Limits:** durable approvals live in Redis with a TTL, and a turn does not survive a deploy.
- **Timers stay ours.** A spike on 2026-12-18 replaced the timers in `step-call.ts` with the SDK's `timeout: { firstChunkMs, chunkMs }`. The SDK's abort is distinguishable: it arrives as an `abort` part while neither the caller's signal nor the segment clock has fired, so the retry and failover gates could be kept. It was not adopted for two reasons. The SDK restarts its timers only on content (non-empty text, reasoning or tool-input deltas, files, tool calls), while ours restart on any stream part: with the SDK, a model that streams no reasoning would have to produce its first text within `AI_AGENT_TTFT_MS`, so silent-reasoning models would fail over sooner. And the orchestrator suite drives stalls through a mocked `streamText` (74 tests), which would all move to the real SDK for a saving of about 20 lines. `modules/ai` single-shot completions keep using the SDK option, where neither concern applies.

## Revisit when

- An approval must outlive the Redis TTL, or a turn must outlive a deploy. Then evaluate `WorkflowAgent` or a checkpointer for that path only.
- The SDK loop exposes a hook that can react to a failed step with the turn's state (re-pricing, replay without re-running tools). Then re-run this comparison for `ToolLoopAgent`.
- A second product needs the same loop. Extraction follows [ADR 0002](./0002-stop-extracting-the-ai-layer.md): only once that consumer imports it.
