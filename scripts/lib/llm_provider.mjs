export const DEFAULT_LM_STUDIO_MODEL = 'qwen/qwen3.8-27b'
export const DEFAULT_FIREWORKS_MODEL = 'accounts/fireworks/models/deepseek-v4-flash-0731'
export const DEFAULT_LM_STUDIO_TIMEOUT_MS = 300000
export const DEFAULT_FIREWORKS_TIMEOUT_MS = 60000
export const DEFAULT_LM_STUDIO_BASE_URL = 'http://127.0.0.1:1234/v1'
export const DEFAULT_FIREWORKS_BASE_URL = 'https://api.fireworks.ai/inference/v1'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function rejectCredentials(url, label) {
  if (url.username || url.password) {
    throw new Error(`${label} must not include username or password credentials`)
  }
}

function resolveLmStudioBaseURL(env) {
  const raw = env.LM_STUDIO_URL ?? DEFAULT_LM_STUDIO_BASE_URL
  const url = new URL(raw)

  if (url.protocol === 'ws:') url.protocol = 'http:'
  else if (url.protocol === 'wss:') url.protocol = 'https:'

  rejectCredentials(url, 'LM_STUDIO_URL')

  if (url.pathname === '/' || url.pathname === '') {
    url.pathname = '/v1'
  } else if (url.pathname === '/v1/') {
    url.pathname = '/v1'
  } else if (url.pathname !== '/v1') {
    throw new Error('LM_STUDIO_URL pathname must be empty or /v1')
  }

  const local = LOOPBACK_HOSTS.has(url.hostname)
  if (!local && env.LM_STUDIO_ALLOW_REMOTE !== '1') {
    throw new Error('remote LM Studio requires LM_STUDIO_ALLOW_REMOTE=1')
  }
  if (!local && url.protocol !== 'https:') {
    throw new Error('remote LM Studio requires https://')
  }
  if (local && url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('LM_STUDIO_URL must use http:// or https://')
  }

  return `${url.origin}${url.pathname}`
}

function resolveFireworksBaseURL(env) {
  const raw = env.FIREWORKS_BASE_URL ?? DEFAULT_FIREWORKS_BASE_URL
  const url = new URL(raw)

  if (url.protocol !== 'https:') {
    throw new Error('FIREWORKS_BASE_URL must use https://')
  }
  rejectCredentials(url, 'FIREWORKS_BASE_URL')

  if (url.pathname === '/' || url.pathname === '') {
    url.pathname = '/inference/v1'
  }

  return `${url.origin}${url.pathname}`
}

function resolveOpenAiBaseURL(env) {
  const raw = String(env.LLM_BASE_URL ?? '').trim()
  if (!raw) throw new Error('LLM_BASE_URL is required for provider openai')
  const url = new URL(raw)
  rejectCredentials(url, 'LLM_BASE_URL')
  const local = LOOPBACK_HOSTS.has(url.hostname)
  if (!local && url.protocol !== 'https:') {
    throw new Error('LLM_BASE_URL must use https://')
  }
  if (local && url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('LLM_BASE_URL must use http:// or https://')
  }
  const pathname = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '')
  return `${url.origin}${pathname}`
}

export function resolveProvider({ env = process.env, name, requireKey = true } = {}) {
  const raw = name ?? env.DEDUP_PROVIDER ?? 'lmstudio'
  const provider = String(raw).trim().toLowerCase()
  if (provider !== 'lmstudio' && provider !== 'fireworks' && provider !== 'openai') {
    throw new Error(`unknown provider: ${raw} (expected lmstudio, fireworks, or openai)`)
  }

  if (provider === 'fireworks') {
    const apiKey = String(env.FIREWORKS_API_KEY ?? '').trim()
    if (!apiKey && requireKey) {
      throw new Error('FIREWORKS_API_KEY is required for provider fireworks')
    }
    return {
      name: 'fireworks',
      baseURL: resolveFireworksBaseURL(env),
      apiKey,
      model: env.FIREWORKS_MODEL ?? DEFAULT_FIREWORKS_MODEL,
      timeoutMs: DEFAULT_FIREWORKS_TIMEOUT_MS,
    }
  }

  if (provider === 'openai') {
    const apiKey = String(env.LLM_API_KEY ?? '').trim()
    if (!apiKey && requireKey) {
      throw new Error('LLM_API_KEY is required for provider openai')
    }
    const model = String(env.LLM_MODEL ?? '').trim()
    if (!model) throw new Error('LLM_MODEL is required for provider openai')
    return {
      name: 'openai',
      baseURL: resolveOpenAiBaseURL(env),
      apiKey,
      model,
      timeoutMs: DEFAULT_FIREWORKS_TIMEOUT_MS,
    }
  }

  return {
    name: 'lmstudio',
    baseURL: resolveLmStudioBaseURL(env),
    apiKey: env.LM_STUDIO_API_KEY || 'lm-studio',
    model: env.LM_STUDIO_MODEL ?? DEFAULT_LM_STUDIO_MODEL,
    timeoutMs: parseTimeoutMs(env.LM_STUDIO_TIMEOUT_MS, DEFAULT_LM_STUDIO_TIMEOUT_MS),
  }
}

function parseTimeoutMs(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) return fallback
  return value
}
