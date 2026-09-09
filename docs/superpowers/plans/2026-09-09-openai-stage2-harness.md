# Stage 2 OpenAI-compatible harness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let `pnpm dedup-ai` arbitrate Stage-2 pairs through one OpenAI-compatible client, defaulting to local LM Studio HTTP and opting into Fireworks DeepSeek-V4-Flash only when the operator asks.

**Architecture:** Split the current `lmstudio.mjs` blob. Prompts and the Zod verdict schema live in `verdict.mjs` (unchanged evidence contract). `llm_provider.mjs` picks `lmstudio` or `fireworks` from an explicit flag/env and never from a key sitting in `.env`. `llm.mjs` calls `openai.chat.completions.create` with `response_format.json_schema`, then Zod-parses `message.content`. `@lmstudio/sdk` is removed.

**Tech Stack:** Node.js ESM (>=22), `node:test`, pnpm, `openai` (official Node SDK), Zod 3.25.x. No Vercel AI SDK, LangChain, Fireworks Python SDK, or DeepSeek first-party API.

**Spec:** `docs/superpowers/specs/2026-09-09-openai-stage2-harness-design.md`

## Global Constraints

- Do not commit, stage, unstage, stash, reset, or push. The planning skill's commit steps are review checkpoints only.
- Never weaken or delete a prompt/evidence test. Move them with their assertions intact.
- Phones never enter the model payload. Company and phone remain context-only in the prompt.
- Do not auto-select Fireworks because `FIREWORKS_API_KEY` is set.
- Use Chat Completions only. Do not call `/v1/responses`. Do not send `reasoning_effort`.
- Persist the provider's real model id on `appraiser_match_decision.model`.
- Do not run a full-year `pnpm dedup-ai`. Live Fireworks/LM Studio checks are an optional external gate, not a merge requirement.
- Do not mention third-party sample projects in docs or comments.
- Keep dataset counts out of `README.md`, `AGENTS.md`, and ordinary `docs/`.
- Windows PGlite still has no loader socket; do not claim Fireworks fixes that.

## File Map

- Create: `scripts/lib/verdict.mjs` — `SYSTEM_PROMPT`, `VERDICT_SCHEMA`, `VERDICT_JSON_SCHEMA`, `EVIDENCE_FIELDS`, `buildUserPrompt`, `DEFAULT_MAX_TOKENS`.
- Create: `scripts/lib/verdict.test.mjs` — every prompt/evidence test currently in `lmstudio.test.mjs`.
- Create: `scripts/lib/llm_provider.mjs` — `resolveProvider`, URL/key validation, provider defaults.
- Create: `scripts/lib/llm_provider.test.mjs`.
- Create: `scripts/lib/llm.mjs` — `checkServer`, `classifyPair` against an injectable OpenAI-shaped client.
- Create: `scripts/lib/llm.test.mjs`.
- Modify: `scripts/lib/lmstudio.mjs` then delete it once callers move.
- Modify: `scripts/lib/lmstudio.test.mjs` then delete it.
- Modify: `scripts/lib/dedup_cli.mjs`, `scripts/lib/dedup_cli.test.mjs`, `scripts/lib/dedup_queue.test.mjs`, `scripts/dedup_ai.mjs`.
- Modify: `package.json` / `pnpm-lock.yaml` — add `openai`, remove `@lmstudio/sdk`.
- Modify: `.env.example`, `README.md`, `AGENTS.md`, `docs/ai-review.md`, `docs/dedup-architecture.md`.

## Public interfaces (lock these names)

```js
// scripts/lib/verdict.mjs
export const SYSTEM_PROMPT // existing string, do not rewrite
export const VERDICT_SCHEMA // z.object({ verdict: z.enum(['same','different']), confidence: z.number().min(0).max(1), reasoning: z.string() })
export const VERDICT_JSON_SCHEMA // JSON Schema 2020-12 object matching VERDICT_SCHEMA; additionalProperties: false
export const EVIDENCE_FIELDS // existing descriptor table
export const DEFAULT_MAX_TOKENS // Number(process.env.LM_STUDIO_MAX_TOKENS ?? process.env.DEDUP_MAX_TOKENS ?? 1024)
export function buildUserPrompt(pair) // existing renderer

// scripts/lib/llm_provider.mjs
export const DEFAULT_LM_STUDIO_MODEL = 'qwen/qwen3.8-27b'
export const DEFAULT_FIREWORKS_MODEL = 'accounts/fireworks/models/deepseek-v4-flash-0731'
export const DEFAULT_LM_STUDIO_TIMEOUT_MS = 300000
export const DEFAULT_FIREWORKS_TIMEOUT_MS = 60000
export const DEFAULT_LM_STUDIO_BASE_URL = 'http://127.0.0.1:1234/v1'
export const DEFAULT_FIREWORKS_BASE_URL = 'https://api.fireworks.ai/inference/v1'
export function resolveProvider({ env = process.env, name, requireKey = true } = {})
// returns {
//   name: 'lmstudio' | 'fireworks',
//   baseURL: string,
//   apiKey: string,
//   model: string,
//   timeoutMs: number,
// }

// scripts/lib/llm.mjs
export async function checkServer({ client, timeoutMs = 5000 } = {})
// -> { ok: true, models: string[] } | { ok: false, models: [], error: string }
export async function classifyPair(pair, opts = {})
// opts: { client, modelKey, timeoutMs, maxTokens, timers }
// -> { verdict: 'same'|'different', confidence: number, reasoning: string }
```

`classifyPair` still accepts an injected `client` so tests never open a socket. The client is OpenAI-shaped:

```js
client.chat.completions.create(body, { signal })
client.models.list({ signal } | undefined)
```

---

### Task 1: Extract the verdict module

**Files:**
- Create: `scripts/lib/verdict.mjs`
- Create: `scripts/lib/verdict.test.mjs`
- Modify: `scripts/lib/lmstudio.mjs` (re-export from `verdict.mjs`; keep classify/check/URL there for now)
- Modify: `scripts/lib/lmstudio.test.mjs` (leave classify/check/URL tests; drop the moved ones)
- Modify: `scripts/lib/dedup_queue.test.mjs` (import `buildUserPrompt` from `./verdict.mjs`)
- Modify: `scripts/lib/dedup_cli.mjs` (import `DEFAULT_MAX_TOKENS` from `./verdict.mjs`)

**Interfaces:**
- Consumes: current prompt/schema/evidence code in `scripts/lib/lmstudio.mjs`.
- Produces: `verdict.mjs` exports listed above. `lmstudio.mjs` re-exports them so leftover imports still work.

- [ ] **Step 1: Write the failing import test**

Create `scripts/lib/verdict.test.mjs` by moving, **verbatim**, every test from `lmstudio.test.mjs` whose subject is `SYSTEM_PROMPT`, `EVIDENCE_FIELDS`, `buildUserPrompt`, or `DEFAULT_MAX_TOKENS` (the payload-contract block through the geography block and the "reasoning short enough" test). Change only the import:

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildUserPrompt,
  SYSTEM_PROMPT,
  EVIDENCE_FIELDS,
  VERDICT_SCHEMA,
  VERDICT_JSON_SCHEMA,
  DEFAULT_MAX_TOKENS,
} from './verdict.mjs'
```

Add this extra assertion (new, because the JSON schema does not exist yet):

```js
test('VERDICT_JSON_SCHEMA matches VERDICT_SCHEMA required keys', () => {
  assert.equal(VERDICT_JSON_SCHEMA.type, 'object')
  assert.deepEqual(
    [...VERDICT_JSON_SCHEMA.required].sort(),
    ['confidence', 'reasoning', 'verdict'],
  )
  assert.deepEqual(VERDICT_JSON_SCHEMA.properties.verdict.enum, ['same', 'different'])
  assert.equal(VERDICT_JSON_SCHEMA.additionalProperties, false)
  const parsed = VERDICT_SCHEMA.parse({
    verdict: 'same', confidence: 0.9, reasoning: 'x',
  })
  assert.equal(parsed.verdict, 'same')
})
```

Leave classify/check/URL tests in `lmstudio.test.mjs`. Point `dedup_queue.test.mjs` at `./verdict.mjs`.

- [ ] **Step 2: Verify RED**

Run: `node --test scripts/lib/verdict.test.mjs scripts/lib/dedup_queue.test.mjs`

Expected: FAIL — `Cannot find module './verdict.mjs'`.

- [ ] **Step 3: Move the code**

Create `scripts/lib/verdict.mjs` with the existing `SYSTEM_PROMPT`, `VERDICT_SCHEMA`, `EVIDENCE_FIELDS`, `literal`, `describe`, `middleNameFact`, `renderLicenses`, `buildUserPrompt`, and `DEFAULT_MAX_TOKENS` cut out of `lmstudio.mjs` unchanged, plus:

```js
export const VERDICT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['same', 'different'] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reasoning: { type: 'string' },
  },
  required: ['verdict', 'confidence', 'reasoning'],
  additionalProperties: false,
}
```

Do not rewrite the system prompt. `lmstudio.mjs` re-exports every name it used to export:

```js
export {
  SYSTEM_PROMPT,
  VERDICT_SCHEMA,
  EVIDENCE_FIELDS,
  buildUserPrompt,
  DEFAULT_MAX_TOKENS,
} from './verdict.mjs'
```

`dedup_cli.mjs` imports `DEFAULT_MAX_TOKENS` from `./verdict.mjs`.

- [ ] **Step 4: Verify GREEN**

Run: `node --test scripts/lib/verdict.test.mjs scripts/lib/lmstudio.test.mjs scripts/lib/dedup_queue.test.mjs scripts/lib/dedup_cli.test.mjs`

Expected: PASS.

- [ ] **Step 5: Review checkpoint**

Read-only. Confirm the prompt string and `EVIDENCE_FIELDS` keys are byte-identical to HEAD besides the JSON schema addition.

---

### Task 2: Explicit provider resolution

**Files:**
- Create: `scripts/lib/llm_provider.mjs`
- Create: `scripts/lib/llm_provider.test.mjs`

**Interfaces:**
- Consumes: nothing from Task 1 except shared timeout/model constants you define here.
- Produces: `resolveProvider({ env, name, requireKey })` as specified above.

- [ ] **Step 1: Write the failing tests**

Create `scripts/lib/llm_provider.test.mjs`:

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  resolveProvider,
  DEFAULT_LM_STUDIO_MODEL,
  DEFAULT_FIREWORKS_MODEL,
  DEFAULT_LM_STUDIO_BASE_URL,
  DEFAULT_FIREWORKS_BASE_URL,
} from './llm_provider.mjs'

test('default provider is lmstudio even when FIREWORKS_API_KEY is set', () => {
  const resolved = resolveProvider({
    env: { FIREWORKS_API_KEY: 'fw_secret' },
  })
  assert.equal(resolved.name, 'lmstudio')
  assert.equal(resolved.model, DEFAULT_LM_STUDIO_MODEL)
  assert.equal(resolved.baseURL, DEFAULT_LM_STUDIO_BASE_URL)
  assert.equal(resolved.apiKey, 'lm-studio')
  assert.equal(resolved.timeoutMs, 300000)
})

test('DEDUP_PROVIDER=fireworks is required to select Fireworks', () => {
  const resolved = resolveProvider({
    env: { DEDUP_PROVIDER: 'fireworks', FIREWORKS_API_KEY: 'fw_secret' },
  })
  assert.equal(resolved.name, 'fireworks')
  assert.equal(resolved.model, DEFAULT_FIREWORKS_MODEL)
  assert.equal(resolved.baseURL, DEFAULT_FIREWORKS_BASE_URL)
  assert.equal(resolved.apiKey, 'fw_secret')
  assert.equal(resolved.timeoutMs, 60000)
})

test('explicit name wins over DEDUP_PROVIDER', () => {
  const resolved = resolveProvider({
    name: 'lmstudio',
    env: { DEDUP_PROVIDER: 'fireworks', FIREWORKS_API_KEY: 'fw_secret' },
  })
  assert.equal(resolved.name, 'lmstudio')
})

test('unknown provider is rejected', () => {
  assert.throws(
    () => resolveProvider({ name: 'openai' }),
    /unknown provider: openai/,
  )
})

test('Fireworks without a key fails closed unless requireKey is false', () => {
  assert.throws(
    () => resolveProvider({ name: 'fireworks', env: {} }),
    /FIREWORKS_API_KEY/,
  )
  const dry = resolveProvider({
    name: 'fireworks',
    env: {},
    requireKey: false,
  })
  assert.equal(dry.name, 'fireworks')
  assert.equal(dry.apiKey, '')
})

test('whitespace-only Fireworks keys are treated as missing', () => {
  assert.throws(
    () => resolveProvider({ name: 'fireworks', env: { FIREWORKS_API_KEY: '  ' } }),
    /FIREWORKS_API_KEY/,
  )
})

test('legacy ws:// LM Studio origins map to http://host/v1', () => {
  const resolved = resolveProvider({
    env: { LM_STUDIO_URL: 'ws://localhost:1234' },
  })
  assert.equal(resolved.baseURL, 'http://localhost:1234/v1')
})

test('canonical LM Studio HTTP URLs are accepted', () => {
  const resolved = resolveProvider({
    env: { LM_STUDIO_URL: 'http://127.0.0.1:1234/v1' },
  })
  assert.equal(resolved.baseURL, 'http://127.0.0.1:1234/v1')
})

test('LM Studio origin without /v1 gets /v1 appended rather than mutated elsewhere', () => {
  const resolved = resolveProvider({
    env: { LM_STUDIO_URL: 'http://127.0.0.1:1234' },
  })
  assert.equal(resolved.baseURL, 'http://127.0.0.1:1234/v1')
})

test('remote LM Studio still requires opt-in HTTPS', () => {
  assert.throws(
    () => resolveProvider({ env: { LM_STUDIO_URL: 'http://192.0.2.10:1234/v1' } }),
    /remote/i,
  )
  assert.throws(
    () => resolveProvider({
      env: {
        LM_STUDIO_URL: 'http://192.0.2.10:1234/v1',
        LM_STUDIO_ALLOW_REMOTE: '1',
      },
    }),
    /https/i,
  )
  const resolved = resolveProvider({
    env: {
      LM_STUDIO_URL: 'https://model.example.test/v1',
      LM_STUDIO_ALLOW_REMOTE: '1',
    },
  })
  assert.equal(resolved.baseURL, 'https://model.example.test/v1')
})

test('legacy remote wss:// LM Studio origins map to https://host/v1 when allowed', () => {
  const resolved = resolveProvider({
    env: {
      LM_STUDIO_URL: 'wss://model.example.test',
      LM_STUDIO_ALLOW_REMOTE: '1',
    },
  })
  assert.equal(resolved.baseURL, 'https://model.example.test/v1')
})

test('provider URLs reject embedded credentials', () => {
  assert.throws(
    () => resolveProvider({
      env: { LM_STUDIO_URL: 'http://operator:secret@localhost:1234/v1' },
    }),
    /credential|username|password/i,
  )
})

test('Fireworks base URL must be HTTPS', () => {
  assert.throws(
    () => resolveProvider({
      name: 'fireworks',
      env: {
        FIREWORKS_API_KEY: 'fw_secret',
        FIREWORKS_BASE_URL: 'http://api.fireworks.ai/inference/v1',
      },
    }),
    /https/i,
  )
})

test('provider-specific model env vars win', () => {
  assert.equal(
    resolveProvider({ env: { LM_STUDIO_MODEL: 'gemma-4-e2b' } }).model,
    'gemma-4-e2b',
  )
  assert.equal(
    resolveProvider({
      name: 'fireworks',
      env: {
        FIREWORKS_API_KEY: 'fw_secret',
        FIREWORKS_MODEL: 'accounts/fireworks/models/other',
      },
    }).model,
    'accounts/fireworks/models/other',
  )
})
```

- [ ] **Step 2: Verify RED**

Run: `node --test scripts/lib/llm_provider.test.mjs`

Expected: FAIL — `Cannot find module './llm_provider.mjs'`.

- [ ] **Step 3: Implement `resolveProvider`**

Rules, in this order:

1. `name` if passed, else `env.DEDUP_PROVIDER`, else `'lmstudio'`. Lowercase and trim. Anything other than `lmstudio` / `fireworks` throws `unknown provider: ${raw} (expected lmstudio or fireworks)`.
2. **Never** branch on `FIREWORKS_API_KEY` to pick the provider.
3. LM Studio URL: read `LM_STUDIO_URL` (default `http://127.0.0.1:1234/v1`). Reject username/password. Map `ws:` → `http:`, `wss:` → `https:`. If pathname is `/` or empty, set it to `/v1`. If pathname is `/v1/` strip the trailing slash. Reject any other pathname. Loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) may use `http:`. Non-loopback requires `LM_STUDIO_ALLOW_REMOTE === '1'` and `https:`.
4. Fireworks URL: read `FIREWORKS_BASE_URL` (default `https://api.fireworks.ai/inference/v1`). Must be `https:`. No credentials. If pathname is `/` or empty, set it to `/inference/v1`.
5. Fireworks key: `FIREWORKS_API_KEY` trimmed. If empty and `requireKey`, throw `FIREWORKS_API_KEY is required for provider fireworks`. If `requireKey` is false, `apiKey` is `''`.
6. LM Studio key: `LM_STUDIO_API_KEY` or `'lm-studio'`.
7. Models and timeouts as in the interface table. `LM_STUDIO_TIMEOUT_MS` overrides only the lmstudio default; do not let it bleed into Fireworks.

- [ ] **Step 4: Verify GREEN**

Run: `node --test scripts/lib/llm_provider.test.mjs`

Expected: PASS.

- [ ] **Step 5: Review checkpoint**

Confirm there is no `if (env.FIREWORKS_API_KEY)` provider selection.

---

### Task 3: OpenAI chat client

**Files:**
- Create: `scripts/lib/llm.mjs`
- Create: `scripts/lib/llm.test.mjs`
- Modify: `package.json` (add `openai`; do not remove `@lmstudio/sdk` until Task 4)

**Interfaces:**
- Consumes: `buildUserPrompt`, `SYSTEM_PROMPT`, `VERDICT_SCHEMA`, `VERDICT_JSON_SCHEMA`, `DEFAULT_MAX_TOKENS` from `verdict.mjs`; `resolveProvider` from `llm_provider.mjs`.
- Produces: `checkServer`, `classifyPair` with the OpenAI-shaped injectable client.

- [ ] **Step 1: Add the dependency**

Run: `pnpm add openai`

Use Context7 (`/openai/openai-node` or the installed types) before writing the call. The production call is `client.chat.completions.create`, **not** `client.chat.completions.parse` (that helper is OpenAI-cloud specific). Pass `response_format` as documented by Fireworks:

```js
response_format: {
  type: 'json_schema',
  json_schema: { name: 'verdict', schema: VERDICT_JSON_SCHEMA },
}
```

Use `max_tokens` (Fireworks and LM Studio), not `max_completion_tokens`. Pass `{ signal }` as the second argument if the installed SDK documents it there; otherwise pass `signal` on the body. Confirm against the installed type declarations before choosing.

- [ ] **Step 2: Write the failing tests**

Create `scripts/lib/llm.test.mjs`:

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyPair, checkServer } from './llm.mjs'
import { SYSTEM_PROMPT, VERDICT_JSON_SCHEMA } from './verdict.mjs'

const PAIR = {
  a: { name: 'Alan Poe', middle: 'ray', homeCity: 'Austin', homeState: 'TX',
       companies: ['Poe Appraisal'], licenses: [{
         state: 'TX', number: '1', certification: 'Certified General',
         effectiveDate: '2020-01-01', expirationDate: '2027-01-01',
       }] },
  b: { name: 'Alan Poe', middle: null, homeCity: 'Austin', homeState: 'TX',
       companies: [], licenses: [{
         state: 'OK', number: '2', certification: 'Certified General',
         effectiveDate: '2021-01-01', expirationDate: '2027-01-01',
       }] },
}

function fakeOpenAI({ create, list } = {}) {
  return {
    chat: {
      completions: {
        create: create ?? (async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                verdict: 'same', confidence: 0.93, reasoning: 'same city and surname',
              }),
            },
          }],
        })),
      },
    },
    models: {
      list: list ?? (async () => ({ data: [{ id: 'qwen/qwen3.8-27b' }] })),
    },
  }
}

test('classifyPair returns a typed verdict from message.content', async () => {
  const out = await classifyPair(PAIR, { client: fakeOpenAI(), modelKey: 'stub' })
  assert.equal(out.verdict, 'same')
  assert.equal(out.confidence, 0.93)
  assert.match(out.reasoning, /same city/)
})

test('classifyPair sends json_schema, temperature 0.1, and no reasoning_effort', async () => {
  let body
  const client = fakeOpenAI({
    create: async (payload) => {
      body = payload
      return {
        choices: [{
          message: { content: JSON.stringify({ verdict: 'different', confidence: 0.4, reasoning: 'x' }) },
        }],
      }
    },
  })
  await classifyPair(PAIR, { client, modelKey: 'stub', maxTokens: 17 })
  assert.equal(body.model, 'stub')
  assert.equal(body.temperature, 0.1)
  assert.equal(body.max_tokens, 17)
  assert.equal(body.reasoning_effort, undefined)
  assert.deepEqual(body.response_format, {
    type: 'json_schema',
    json_schema: { name: 'verdict', schema: VERDICT_JSON_SCHEMA },
  })
  assert.equal(body.messages[0].role, 'system')
  assert.equal(body.messages[0].content, SYSTEM_PROMPT)
  assert.equal(body.messages[1].role, 'user')
})

test('classifyPair rejects an out-of-range confidence', async () => {
  const client = fakeOpenAI({
    create: async () => ({
      choices: [{ message: { content: JSON.stringify({ verdict: 'same', confidence: 7, reasoning: 'x' }) } }],
    }),
  })
  await assert.rejects(() => classifyPair(PAIR, { client, modelKey: 'stub' }), /confidence/)
})

test('classifyPair rejects an unknown verdict value', async () => {
  const client = fakeOpenAI({
    create: async () => ({
      choices: [{ message: { content: JSON.stringify({ verdict: 'maybe', confidence: 0.9, reasoning: 'x' }) } }],
    }),
  })
  await assert.rejects(() => classifyPair(PAIR, { client, modelKey: 'stub' }), /verdict/)
})

test('classifyPair rejects malformed JSON rather than guessing', async () => {
  const client = fakeOpenAI({
    create: async () => ({
      choices: [{ message: { content: '{"verdict":"same","confi' } }],
    }),
  })
  await assert.rejects(() => classifyPair(PAIR, { client, modelKey: 'stub' }), /parse/i)
})

test('classifyPair rejects missing message content', async () => {
  const client = fakeOpenAI({
    create: async () => ({ choices: [{ message: {} }] }),
  })
  await assert.rejects(() => classifyPair(PAIR, { client, modelKey: 'stub' }), /content/i)
})

test('classifyPair aborts timed-out responses', async () => {
  let responseSignal
  const client = fakeOpenAI({
    create: (_body, opts) => {
      responseSignal = opts?.signal ?? _body?.signal
      return new Promise((_, reject) => {
        responseSignal?.addEventListener('abort', () => reject(responseSignal.reason), { once: true })
      })
    },
  })
  await assert.rejects(
    () => classifyPair(PAIR, { client, modelKey: 'stub', timeoutMs: 20 }),
    /timeout after 20ms/,
  )
  assert.ok(responseSignal instanceof AbortSignal)
  assert.equal(responseSignal.aborted, true)
})

test('classifyPair rejects at the deadline when a response ignores abort', async () => {
  let responseSignal
  let resolveResponse
  const client = fakeOpenAI({
    create: (_body, opts) => {
      responseSignal = opts?.signal ?? _body?.signal
      return new Promise((resolve) => { resolveResponse = resolve })
    },
  })
  const classification = classifyPair(PAIR, { client, modelKey: 'stub', timeoutMs: 20 })
  let watchdog
  try {
    await assert.rejects(
      Promise.race([
        classification,
        new Promise((_, reject) => {
          watchdog = setTimeout(() => reject(new Error('test watchdog expired')), 100)
        }),
      ]),
      /timeout after 20ms/,
    )
  } finally {
    clearTimeout(watchdog)
    resolveResponse?.({
      choices: [{ message: { content: JSON.stringify({ verdict: 'same', confidence: 0.9, reasoning: 'late' }) } }],
    })
    await classification.catch(() => {})
  }
  assert.equal(responseSignal.aborted, true)
})

test('checkServer reports unreachable rather than throwing', async () => {
  const client = fakeOpenAI({
    list: async () => { throw new Error('ECONNREFUSED') },
  })
  const out = await checkServer({ client })
  assert.equal(out.ok, false)
  assert.ok(out.error)
})

test('checkServer lists model ids when reachable', async () => {
  const out = await checkServer({ client: fakeOpenAI() })
  assert.equal(out.ok, true)
  assert.deepEqual(out.models, ['qwen/qwen3.8-27b'])
})

test('checkServer bounds an hung models.list', async () => {
  const client = fakeOpenAI({
    list: () => new Promise(() => {}),
  })
  let watchdog
  let out
  try {
    out = await Promise.race([
      checkServer({ client, timeoutMs: 20 }),
      new Promise((resolve) => { watchdog = setTimeout(() => resolve('unbounded'), 100) }),
    ])
  } finally {
    clearTimeout(watchdog)
  }
  assert.notEqual(out, 'unbounded')
  assert.equal(out.ok, false)
  assert.match(out.error, /timeout after 20ms/)
})
```

Do **not** port the LM Studio two-phase "model loading then respond" timeout tests. There is one HTTP call.

If Fireworks later rejects `json_schema` on this model, add a fallback in the same function: retry once with `response_format: { type: 'json_object' }` only when the error message matches `/json_schema|response_format/i`. Do not add that branch until a live spike or a captured error proves it is needed.

- [ ] **Step 3: Verify RED**

Run: `node --test scripts/lib/llm.test.mjs`

Expected: FAIL — `Cannot find module './llm.mjs'`.

- [ ] **Step 4: Implement `llm.mjs`**

Reuse the existing `withAbortTimeout` helper (copy it from `lmstudio.mjs`; do not leave a websocket client behind). Production `defaultClient()`:

```js
import OpenAI from 'openai'
import { resolveProvider } from './llm_provider.mjs'

function defaultClient() {
  const provider = resolveProvider({ env: process.env })
  return new OpenAI({ apiKey: provider.apiKey, baseURL: provider.baseURL })
}
```

`classifyPair` builds messages from `SYSTEM_PROMPT` + `buildUserPrompt(pair)`, calls `create` with `temperature: 0.1`, `max_tokens`, and the json_schema format, reads `result.choices[0].message.content`, `JSON.parse`s it, then `VERDICT_SCHEMA.safeParse`. Same error strings as today (`could not parse verdict JSON`, `invalid verdict payload`). `checkServer` calls `client.models.list`, maps `data[].id`, and never throws.

If `message.content` is an array (some OpenAI-compat servers), join text parts. If it is missing, throw.

- [ ] **Step 5: Verify GREEN**

Run: `node --test scripts/lib/llm.test.mjs scripts/lib/verdict.test.mjs`

Expected: PASS.

- [ ] **Step 6: Review checkpoint**

Confirm the request body never includes `reasoning_effort` or a Responses-API path.

---

### Task 4: Wire CLI, drop the LM Studio SDK

**Files:**
- Modify: `scripts/lib/dedup_cli.mjs`
- Modify: `scripts/lib/dedup_cli.test.mjs`
- Modify: `scripts/dedup_ai.mjs`
- Delete: `scripts/lib/lmstudio.mjs`
- Delete: `scripts/lib/lmstudio.test.mjs`
- Modify: `package.json` / lockfile (`pnpm remove @lmstudio/sdk`)

**Interfaces:**
- Consumes: `parseDedupArgs` grows `provider`; `main` uses `resolveProvider` + `checkServer`/`classifyPair` from `llm.mjs`.
- Produces: `pnpm dedup-ai --year YYYY --provider fireworks` and `DEDUP_PROVIDER=fireworks`.

- [ ] **Step 1: Write the failing CLI tests**

In `dedup_cli.test.mjs` add:

```js
test('parseDedupArgs accepts --provider lmstudio or fireworks', () => {
  assert.equal(
    parseDedupArgs(['--year', '2026', '--provider', 'fireworks'], DEFAULT_DEDUP_ARGS).provider,
    'fireworks',
  )
  assert.equal(
    parseDedupArgs(['--year', '2026'], { ...DEFAULT_DEDUP_ARGS, provider: 'lmstudio' }).provider,
    'lmstudio',
  )
})

test('parseDedupArgs rejects an unknown --provider', () => {
  assert.throws(
    () => parseDedupArgs(['--year', '2026', '--provider', 'openai'], DEFAULT_DEDUP_ARGS),
    /provider/,
  )
})
```

In the existing `main(..., { env })` dry-run / classify tests, pass `healthCheck` as today. Add:

```js
test('main refuses Fireworks without a key on a real run', async () => {
  await assert.rejects(
    () => main(['--year', '2026', '--provider', 'fireworks'], {
      env: {},
      connect: async () => ({ query: async () => ({ rows: [] }), close: async () => {} }),
      healthCheck: async () => ({ ok: true }),
      classify: async () => ({ verdict: 'same', confidence: 1, reasoning: 'x' }),
    }),
    /FIREWORKS_API_KEY/,
  )
})

test('main dry-run allows Fireworks without a key and does not classify', async () => {
  let classified = false
  const result = await main(['--year', '2026', '--provider', 'fireworks', '--dry-run'], {
    env: {},
    connect: async () => ({
      query: async () => ({ rows: [] }),
      close: async () => {},
    }),
    healthCheck: async () => ({ ok: false, error: 'no key' }),
    classify: async () => {
      classified = true
      return { verdict: 'same', confidence: 1, reasoning: 'x' }
    },
  })
  assert.equal(classified, false)
  assert.equal(result.counts.trustedSame, 0)
})

test('main persists the resolved Fireworks model id, not the LM Studio default', async () => {
  const candidate = {
    load_id: '00000000-0000-4000-8000-0000000000cc',
    year: 2026,
    key_a: 'alex|smith||||', key_b: 'alexander|smith||||',
    source_tier: 'name_similar',
    a_first: 'Alex', a_last: 'Smith', a_state: 'TX', a_suffix_sig: '',
    b_first: 'Alexander', b_last: 'Smith', b_state: 'OK', b_suffix_sig: '',
  }
  const queries = []
  await main(['--year', '2026', '--provider', 'fireworks', '--quiet'], {
    env: { FIREWORKS_API_KEY: 'fw_secret' },
    connect: async () => ({
      async query(sql, params) {
        queries.push({ sql, params })
        if (sql.includes('ORDER BY key_a, key_b')) return { rows: [candidate] }
        if (sql.includes('insert into appraiser_match_decision')) {
          return { rows: [{ verdict: 'different', confidence: 0.9 }] }
        }
        return { rows: [] }
      },
      async close() {},
    }),
    healthCheck: async () => ({ ok: true }),
    classify: async () => ({ verdict: 'different', confidence: 0.9, reasoning: 'x' }),
    logger: { log() {}, warn() {}, error() {} },
  })
  const upsert = queries.find(({ sql }) => sql.includes('insert into appraiser_match_decision'))
  assert.equal(upsert.params[6], DEFAULT_FIREWORKS_MODEL)
})
```

Import `DEFAULT_FIREWORKS_MODEL` from `./llm_provider.mjs`. Also add a test that a failed Fireworks health check mentions Fireworks, not "Start it: open LM Studio".

- [ ] **Step 2: Verify RED**

Run: `node --test scripts/lib/dedup_cli.test.mjs`

Expected: FAIL — unknown argument `--provider` and/or `FIREWORKS_API_KEY` not thrown.

- [ ] **Step 3: Implement wiring**

`DEFAULT_DEDUP_ARGS.provider = 'lmstudio'`.

`parseDedupArgs`: `--provider` reads the next argv token, lowercases it, and accepts only `lmstudio` | `fireworks`.

`scripts/dedup_ai.mjs` selection order: `--provider` if present, else `env.DEDUP_PROVIDER`, else `lmstudio`. Pass the env default into `parseDedupArgs` so omitted flags inherit it, then resolve once:

```js
import { checkServer, classifyPair } from './lib/llm.mjs'
import { resolveProvider } from './lib/llm_provider.mjs'
import { DEFAULT_MAX_TOKENS } from './lib/verdict.mjs'

export async function main(argv = process.argv.slice(2), deps = {}) {
  const { env = process.env } = deps
  const args = parseDedupArgs(argv, {
    ...DEFAULT_DEDUP_ARGS,
    provider: env.DEDUP_PROVIDER ?? 'lmstudio',
    maxTokens: DEFAULT_MAX_TOKENS,
  })
  const provider = resolveProvider({
    env,
    name: args.provider,
    requireKey: !args.dryRun,
  })
  if (!argv.includes('--timeout')) args.timeoutMs = provider.timeoutMs
```

`argv.includes('--timeout')` is acceptable because `parseDedupArgs` already forbids unknown flags, so a lone `--timeout` cannot appear without a value. After this, `modelKey` is `provider.model` for both `classify(...)` and the INSERT.

Health-check errors:

```js
if (!health.ok && !args.dryRun) {
  if (provider.name === 'fireworks') {
    throw new Error(
      `Fireworks is not reachable (${terminalText(health.error)}). ` +
      'Check FIREWORKS_API_KEY and that https://api.fireworks.ai/inference/v1 is reachable.',
    )
  }
  throw new Error(
    `LM Studio is not reachable (${terminalText(health.error)}). ` +
    'Start it: open LM Studio, Developer tab, Start Server; or run "lms server start".',
  )
}
```

Pass `{ client }` only in tests. Production `checkServer()` / `classifyPair()` construct the OpenAI client via `resolveProvider(process.env)` — **tests inject `healthCheck` and `classify`**, so they must not open a real socket. If `checkServer` would call `resolveProvider` without an injected client, `main`'s default `healthCheck = checkServer` would try Fireworks/LM Studio during unit tests that forget to inject. Existing tests already inject `healthCheck`. Keep that. Default `checkServer` may call `defaultClient()`; that is production-only.

Then delete `lmstudio.mjs` and `lmstudio.test.mjs`. Grep for `lmstudio` under `scripts/` and fix leftovers (`dedup_queue.test.mjs` should already import `verdict.mjs`).

Run: `pnpm remove @lmstudio/sdk`

- [ ] **Step 4: Verify GREEN**

Run: `node --test scripts/lib/dedup_cli.test.mjs scripts/lib/llm.test.mjs scripts/lib/llm_provider.test.mjs scripts/lib/verdict.test.mjs`

Expected: PASS. `rg "lmstudio\\.mjs|@lmstudio/sdk" scripts package.json` is empty except comments/docs you have not reached yet.

- [ ] **Step 5: Full suite**

Run: `pnpm test`

Expected: PASS.

- [ ] **Step 6: Review checkpoint**

No websocket imports. Insert bind for `model` is `provider.model`.

---

### Task 5: Operator docs and env

**Files:**
- Modify: `.env.example`
- Modify: `README.md` (section 6)
- Modify: `AGENTS.md` (env table + Stage 2 paragraph)
- Modify: `docs/ai-review.md`
- Modify: `docs/dedup-architecture.md` (operational boundaries)

**Interfaces:**
- Consumes: the env names and defaults from Task 2.
- Produces: operators can choose LM Studio or Fireworks without reading the spec.

- [ ] **Step 1: Write the failing doc assertions as a grep gate**

This task has no runtime test. The gate is a targeted search that must pass after the edits:

```bash
rg -n "ws://localhost:1234|@lmstudio/sdk|LM Studio SDK base URL" README.md AGENTS.md docs/ai-review.md docs/dedup-architecture.md .env.example
```

Expected before edits: hits on the old websocket contract.
Expected after edits: no `@lmstudio/sdk`, no "SDK speaks websockets", no `ws://localhost:1234` as the documented canonical URL. A single sentence in `docs/ai-review.md` may mention that a legacy `ws://` origin is still accepted and rewritten.

Also require these strings to appear:

```bash
rg -n "DEDUP_PROVIDER|FIREWORKS_API_KEY|deepseek-v4-flash-0731|--provider fireworks" README.md AGENTS.md docs/ai-review.md .env.example
```

- [ ] **Step 2: Update `.env.example`**

Replace the Stage 2 block with:

```
# Stage 2 (optional): LLM arbitration. Default is local LM Studio.
# DEDUP_PROVIDER=lmstudio
# LM_STUDIO_URL=http://127.0.0.1:1234/v1
# LM_STUDIO_MODEL=qwen/qwen3.8-27b
# A sub-7B local model is not recommended: structured output is unreliable
# below roughly 7B parameters, and this stage depends on it.
# Remote LM Studio is refused by default. Set LM_STUDIO_ALLOW_REMOTE=1 only
# with an https:// URL.
# LM_STUDIO_ALLOW_REMOTE=0
#
# Cloud option (sends names, addresses, companies, and licence evidence to
# Fireworks over HTTPS; phones are never sent). Opt in explicitly — a key
# alone does not select this provider.
# DEDUP_PROVIDER=fireworks
# FIREWORKS_API_KEY=
# FIREWORKS_MODEL=accounts/fireworks/models/deepseek-v4-flash-0731
```

- [ ] **Step 3: Update README section 6**

Keep the local LM Studio steps. After them, add a Fireworks subsection:

1. Create an API key at Fireworks.
2. Set `DEDUP_PROVIDER=fireworks` and `FIREWORKS_API_KEY` in `.env`, or pass `--provider fireworks`.
3. Same `--dry-run` / `--limit 15 --shuffle` sample loop.
4. State that this sends registry names and home addresses to Fireworks. Chat Completions is zero-data-retention for open models; do not use the Responses API.
5. Default model `accounts/fireworks/models/deepseek-v4-flash-0731`.

Do not claim Windows loaders start working.

- [ ] **Step 4: Update AGENTS.md, `docs/ai-review.md`, `docs/dedup-architecture.md`**

Env table rows to add/replace:

| Variable | Purpose | Default |
|---|---|---|
| `DEDUP_PROVIDER` | `lmstudio` or `fireworks`; never inferred from a key | `lmstudio` |
| `LM_STUDIO_URL` | OpenAI-compat base URL (`http://127.0.0.1:1234/v1`); legacy `ws://` origins are rewritten | `http://127.0.0.1:1234/v1` |
| `LM_STUDIO_ALLOW_REMOTE` | Permit non-loopback LM Studio; remote URLs must be `https://` | `0` |
| `LM_STUDIO_MODEL` | LM Studio model id | `qwen/qwen3.8-27b` |
| `FIREWORKS_API_KEY` | Fireworks bearer token; required for a non-dry-run Fireworks run | (none) |
| `FIREWORKS_MODEL` | Fireworks model id | `accounts/fireworks/models/deepseek-v4-flash-0731` |
| `FIREWORKS_BASE_URL` | Override; must be HTTPS | `https://api.fireworks.ai/inference/v1` |

`--provider` flag in `docs/ai-review.md` flags table. Health-check troubleshooting: Fireworks vs LM Studio as two bullets.

Stage 2 paragraph in AGENTS.md: "Optional. Default is loopback LM Studio via the OpenAI-compatible HTTP API. Fireworks is explicit opt-in (`DEDUP_PROVIDER=fireworks` or `--provider fireworks`)."

- [ ] **Step 5: Verify the grep gate and the suite**

Run the two `rg` commands from Step 1, then `pnpm test`.

Expected: grep matches the new contract; tests PASS.

- [ ] **Step 6: Review checkpoint**

Read README section 6 as an operator who has never used LM Studio. They must be able to pick Fireworks without a GPU, and they must see that names/addresses leave the machine.

---

## Optional external gate (not required to close the plan)

If a Fireworks key and a running LM Studio are available:

```bash
pnpm dedup-ai --year YYYY --provider fireworks --limit 15 --shuffle --seed 42
pnpm dedup-ai --year YYYY --limit 15 --shuffle --seed 42
```

Stop if Fireworks `json_schema` errors or if LM Studio HTTP truncates/refuses schema. Then implement the documented fallback or reopen Approach B. Do not treat a live sample as a unit test.

## Self-review

- Spec coverage: one harness, explicit provider, Chat Completions, json_schema, shared prompts, no key auto-detect, ws→http compat, persist real model id, docs, drop `@lmstudio/sdk` — each has a task.
- No placeholders, no "add validation later", no live-network tests in CI.
- Names match: `resolveProvider`, `classifyPair`, `checkServer`, `VERDICT_JSON_SCHEMA`, `DEFAULT_FIREWORKS_MODEL`.
- Commit steps replaced with review checkpoints per repo git rules.
