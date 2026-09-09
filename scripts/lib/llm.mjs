/**
 * OpenAI-compatible chat client for Stage 2 arbitration.
 *
 * Talks to LM Studio HTTP or Fireworks through the official openai SDK.
 * The client is injectable so tests never hit a network.
 */
import OpenAI from 'openai'
import {
  SYSTEM_PROMPT,
  VERDICT_SCHEMA,
  VERDICT_JSON_SCHEMA,
  buildUserPrompt,
  DEFAULT_MAX_TOKENS,
} from './verdict.mjs'
import { resolveProvider } from './llm_provider.mjs'

function defaultClient(provider) {
  const resolved = provider ?? resolveProvider({ env: process.env })
  return new OpenAI({ apiKey: resolved.apiKey, baseURL: resolved.baseURL })
}

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function withAbortTimeout(run, ms, timers = { setTimeout, clearTimeout }) {
  const controller = new AbortController()
  let timer
  const operation = Promise.resolve().then(() => run(controller.signal))
  const timeout = new Promise((_, reject) => {
    timer = timers.setTimeout(() => {
      const error = new Error(`timeout after ${ms}ms`)
      controller.abort(error)
      reject(error)
    }, ms)
  })

  try {
    return await Promise.race([operation, timeout])
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason
    throw error
  } finally {
    timers.clearTimeout(timer)
  }
}

function readPart(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part.text === 'string') return part.text
      return ''
    }).join('')
  }
  return ''
}

function stripFence(text) {
  const trimmed = text.trim()
  if (!trimmed.startsWith('```')) return trimmed
  return trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
}

function readMessageContent(message) {
  const content = stripFence(readPart(message?.content))
  if (content) return content
  const reasoning = stripFence(readPart(message?.reasoning_content))
  if (reasoning) return reasoning
  throw new Error('missing message content')
}

export async function checkServer({ client, timeoutMs = 5000, provider } = {}) {
  try {
    const listed = await withTimeout((client ?? defaultClient(provider)).models.list(), timeoutMs)
    const models = Array.isArray(listed?.data) ? listed.data.map((model) => model.id) : []
    return { ok: true, models }
  } catch (err) {
    return { ok: false, models: [], error: String(err?.message ?? err) }
  }
}

export async function classifyPair(pair, opts = {}) {
  const {
    client,
    modelKey,
    timeoutMs,
    maxTokens = DEFAULT_MAX_TOKENS,
    timers,
    provider: providerOpt,
  } = opts
  const provider = providerOpt ?? resolveProvider({ env: process.env, requireKey: !client })
  const openai = client ?? defaultClient(provider)
  const model = modelKey ?? provider.model
  const budgetMs = timeoutMs ?? provider.timeoutMs

  const result = await withAbortTimeout(
    (signal) => openai.chat.completions.create({
      model,
      temperature: 0.1,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserPrompt(pair) },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'verdict', schema: VERDICT_JSON_SCHEMA },
      },
    }, { signal }),
    budgetMs,
    timers,
  )

  const content = readMessageContent(result?.choices?.[0]?.message)
  let raw
  try {
    raw = JSON.parse(content)
  } catch {
    const start = content.indexOf('{')
    const end = content.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        raw = JSON.parse(content.slice(start, end + 1))
      } catch {
        throw new Error(`could not parse verdict JSON: ${content.slice(0, 120)}`)
      }
    } else {
      throw new Error(`could not parse verdict JSON: ${content.slice(0, 120)}`)
    }
  }

  const check = VERDICT_SCHEMA.safeParse(raw)
  if (!check.success) {
    const where = check.error.issues.map((i) => i.path.join('.')).join(', ')
    throw new Error(`invalid verdict payload (${where}): ${check.error.issues[0].message}`)
  }
  return check.data
}
