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
    () => resolveProvider({ name: 'anthropic' }),
    /unknown provider: anthropic/,
  )
})

test('openai provider uses LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL', () => {
  const resolved = resolveProvider({
    name: 'openai',
    env: {
      LLM_BASE_URL: 'https://api.example.test/v1',
      LLM_API_KEY: 'sk-test',
      LLM_MODEL: 'accounts/fireworks/models/other',
    },
  })
  assert.equal(resolved.name, 'openai')
  assert.equal(resolved.baseURL, 'https://api.example.test/v1')
  assert.equal(resolved.apiKey, 'sk-test')
  assert.equal(resolved.model, 'accounts/fireworks/models/other')
  assert.equal(resolved.timeoutMs, 60000)
})

test('openai provider fails closed without URL, key, or model', () => {
  assert.throws(
    () => resolveProvider({
      name: 'openai',
      env: { LLM_API_KEY: 'sk-test', LLM_MODEL: 'm' },
    }),
    /LLM_BASE_URL/,
  )
  assert.throws(
    () => resolveProvider({
      name: 'openai',
      env: { LLM_BASE_URL: 'https://api.example.test/v1', LLM_MODEL: 'm' },
    }),
    /LLM_API_KEY/,
  )
  assert.throws(
    () => resolveProvider({
      name: 'openai',
      env: { LLM_BASE_URL: 'https://api.example.test/v1', LLM_API_KEY: 'sk-test' },
    }),
    /LLM_MODEL/,
  )
})

test('openai provider allows dry-run without a key', () => {
  const dry = resolveProvider({
    name: 'openai',
    env: {
      LLM_BASE_URL: 'https://api.example.test/v1',
      LLM_MODEL: 'm',
    },
    requireKey: false,
  })
  assert.equal(dry.apiKey, '')
  assert.equal(dry.model, 'm')
})

test('openai provider requires https except on loopback', () => {
  assert.throws(
    () => resolveProvider({
      name: 'openai',
      env: {
        LLM_BASE_URL: 'http://api.example.test/v1',
        LLM_API_KEY: 'sk-test',
        LLM_MODEL: 'm',
      },
    }),
    /https/i,
  )
  const local = resolveProvider({
    name: 'openai',
    env: {
      LLM_BASE_URL: 'http://127.0.0.1:8000/v1',
      LLM_API_KEY: 'sk-test',
      LLM_MODEL: 'm',
    },
  })
  assert.equal(local.baseURL, 'http://127.0.0.1:8000/v1')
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

test('IPv6 loopback LM Studio URL is treated as local', () => {
  const resolved = resolveProvider({
    env: { LM_STUDIO_URL: 'http://[::1]:1234/v1' },
  })
  assert.equal(resolved.baseURL, 'http://[::1]:1234/v1')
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
