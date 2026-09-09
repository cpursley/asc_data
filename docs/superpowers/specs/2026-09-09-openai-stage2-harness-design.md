# Stage 2 OpenAI-compatible harness — Design

Date: 2026-09-09
Status: approved for implementation planning
Decision: Approach A (single OpenAI Node SDK for LM Studio and Fireworks)

## Problem

Stage 2 (`pnpm dedup-ai`) talks only to LM Studio through `@lmstudio/sdk` over
WebSockets. That path needs a local 27B-class model. Not every operator has LM
Studio or a machine that can run it. Fireworks serverless
`accounts/fireworks/models/deepseek-v4-flash-0731` is the cloud option.

`@lmstudio/sdk` cannot call Fireworks. Fireworks’ official JavaScript client is
the OpenAI Node SDK pointed at `https://api.fireworks.ai/inference/v1`. LM
Studio already exposes OpenAI-compatible `/v1/chat/completions` with
`response_format.json_schema`.

## Locked decisions

1. **One harness.** Add the `openai` package. Remove `@lmstudio/sdk`. Both
   providers use `chat.completions.create` plus `response_format: { type:
   "json_schema" }`. Do not add Vercel AI SDK, LangChain, the Fireworks Python
   SDK, or DeepSeek’s first-party API.
2. **Default stays local.** Provider is `lmstudio` unless
   `--provider fireworks` or `DEDUP_PROVIDER=fireworks` is set. A
   `FIREWORKS_API_KEY` sitting in `.env` must never select Fireworks.
3. **Chat Completions only.** Do not use Fireworks’ Responses API (it stores
   conversation data by default). Do not send `reasoning_effort`. Hidden
   thinking would compete with the existing three-sentence `reasoning` field
   for the `max_tokens` budget.
4. **Same evidence contract.** `SYSTEM_PROMPT`, `VERDICT_SCHEMA`,
   `EVIDENCE_FIELDS`, and `buildUserPrompt` stay shared. Phones still never
   leave the machine. Names, addresses, companies, and licence evidence go to
   whichever endpoint the operator explicitly selected.
5. **Persist the real model id** on `appraiser_match_decision.model` so Studio
   can tell `qwen/qwen3.8-27b` from
   `accounts/fireworks/models/deepseek-v4-flash-0731`.
6. **Existing `ws://` LM Studio URLs keep working** by mapping to
   `http(s)://host:port/v1`. Canonical docs use the HTTP form.

## Providers

| | LM Studio (default) | Fireworks |
|---|---|---|
| Select | `DEDUP_PROVIDER=lmstudio` or omit | `--provider fireworks` or `DEDUP_PROVIDER=fireworks` |
| Base URL | `http://127.0.0.1:1234/v1` | `https://api.fireworks.ai/inference/v1` |
| Auth | dummy `lm-studio` (override `LM_STUDIO_API_KEY`) | `FIREWORKS_API_KEY` required for a real run |
| Model | `qwen/qwen3.8-27b` (`LM_STUDIO_MODEL`) | `accounts/fireworks/models/deepseek-v4-flash-0731` (`FIREWORKS_MODEL`) |
| Default timeout | 300000 ms | 60000 ms |
| Remote | loopback HTTP; non-loopback needs `LM_STUDIO_ALLOW_REMOTE=1` and HTTPS | HTTPS only |

`--timeout` / `--max-tokens` still override the provider default. Dry-run still
counts pairs without a live model; Fireworks without a key is allowed on
`--dry-run` and refused otherwise.

## Non-goals

- Windows PGlite still has no Postgres socket; this does not make loaders or
  `dedup-ai` work there.
- No extra providers (OpenAI, Anthropic, OpenRouter).
- No labelled eval of DeepSeek vs qwen; operators still sample with
  `--limit --shuffle` before a full year.
- No change to Stage 1 SQL, match decisions, or the 0.85 trust threshold.

## External gate (not a plan task)

A live `json_schema` call against Fireworks and against LM Studio HTTP is the
rollback trigger. If Fireworks rejects `json_schema` on this model, the
implementation falls back to `json_object` plus the schema in the prompt, then
Zod-parses `message.content`. If LM Studio HTTP `json_schema` is materially
worse than the current WebSocket SDK on a 15-pair sample, stop and revisit
Approach B (keep `@lmstudio/sdk` locally). That spike is optional for landing
the code: unit tests stay offline.
