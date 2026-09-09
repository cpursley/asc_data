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

test('classifyPair parses JSON from reasoning_content when content is empty', async () => {
  const client = fakeOpenAI({
    create: async () => ({
      choices: [{
        message: {
          content: '',
          reasoning_content: JSON.stringify({
            verdict: 'different', confidence: 0.91, reasoning: 'from reasoning_content',
          }),
        },
      }],
    }),
  })
  const out = await classifyPair(PAIR, { client, modelKey: 'stub' })
  assert.equal(out.verdict, 'different')
  assert.equal(out.confidence, 0.91)
  assert.match(out.reasoning, /reasoning_content/)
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
