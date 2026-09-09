import { DEFAULT_LM_STUDIO_TIMEOUT_MS } from './llm_provider.mjs'
import { DEFAULT_MAX_TOKENS } from './verdict.mjs'
import {
  CANDIDATE_SQL,
  MANUAL_ONLY_CLAUSE,
  UNDECIDED_CLAUSE,
  selectQueue,
  shuffleQueue,
  tierOf,
} from './dedup_queue.mjs'

export const DEFAULT_DEDUP_ARGS = Object.freeze({
  concurrency: 4,
  dryRun: false,
  refresh: false,
  wide: false,
  wideGeo: false,
  quiet: false,
  limit: null,
  year: null,
  timeoutMs: DEFAULT_LM_STUDIO_TIMEOUT_MS,
  maxTokens: DEFAULT_MAX_TOKENS,
  shuffle: false,
  seed: 1,
  provider: 'lmstudio',
  model: null,
})

const MAX_TIMER_DELAY_MS = 2_147_483_647

function integer(name, raw, { min, max = Number.MAX_SAFE_INTEGER }) {
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer >= ${min} and <= ${max}`)
  }
  return value
}

function providerName(raw) {
  const value = String(raw ?? '').trim().toLowerCase()
  if (value !== 'lmstudio' && value !== 'fireworks' && value !== 'openai') {
    throw new Error(`unknown provider: ${raw} (expected lmstudio, fireworks, or openai)`)
  }
  return value
}

export function parseDedupArgs(argv, defaults = DEFAULT_DEDUP_ARGS) {
  const args = { ...defaults }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--year') args.year = integer('--year', argv[++i], { min: 1 })
    else if (arg === '--limit') args.limit = integer('--limit', argv[++i], { min: 0 })
    else if (arg === '--concurrency') args.concurrency = integer('--concurrency', argv[++i], { min: 1 })
    else if (arg === '--timeout') {
      const seconds = integer('--timeout', argv[++i], {
        min: 1,
        max: Math.floor(Number.MAX_SAFE_INTEGER / 1000),
      })
      args.timeoutMs = integer('timeoutMs', seconds * 1000, {
        min: 1,
        max: MAX_TIMER_DELAY_MS,
      })
    } else if (arg === '--max-tokens') args.maxTokens = integer('--max-tokens', argv[++i], { min: 1 })
    else if (arg === '--provider') args.provider = providerName(argv[++i])
    else if (arg === '--model') {
      const value = String(argv[++i] ?? '').trim()
      if (!value) throw new Error('--model must be a non-empty model identifier')
      args.model = value
    }
    else if (arg === '--shuffle') args.shuffle = true
    else if (arg === '--seed') {
      args.seed = integer('--seed', argv[++i], { min: 1 })
      args.shuffle = true
    } else if (arg === '--dry-run') args.dryRun = true
    else if (arg === '--refresh') args.refresh = true
    else if (arg === '--wide') args.wide = true
    else if (arg === '--wide-geo') args.wideGeo = true
    else if (arg === '--quiet') args.quiet = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  // Validate the completed configuration, not only values seen in argv.
  // LM Studio defaults may come from environment variables, and injected
  // defaults are part of this public helper's contract too.
  args.year = integer('--year', args.year, { min: 1 })
  args.concurrency = integer('--concurrency', args.concurrency, { min: 1 })
  args.timeoutMs = integer('timeoutMs', args.timeoutMs, { min: 1, max: MAX_TIMER_DELAY_MS })
  args.maxTokens = integer('maxTokens', args.maxTokens, { min: 1 })
  args.seed = integer('--seed', args.seed, { min: 1 })
  args.limit = args.limit === null ? null : integer('--limit', args.limit, { min: 0 })
  args.provider = providerName(args.provider)
  return args
}

export function buildCandidateSql({ refresh = false, candidateSql = CANDIDATE_SQL } = {}) {
  if (!refresh) return candidateSql
  return candidateSql.split(UNDECIDED_CLAUSE).join(MANUAL_ONLY_CLAUSE)
}

export function applyQueueOptions(rows, {
  wide = false,
  wideGeo = false,
  shuffle = false,
  seed = 1,
  limit = null,
} = {}) {
  const ordered = selectQueue(rows, { wide, wideGeo })
  const queue = shuffle && limit !== null ? shuffleQueue(ordered, seed) : ordered
  return limit === null ? queue : queue.slice(0, limit)
}

export function summarizeCandidateTiers(rows, { wide = false, wideGeo = false } = {}) {
  const enabledRows = new Set(selectQueue(rows, { wide, wideGeo }))
  const summary = { tiers: {}, enabled: 0, disabled: 0, skipped: 0 }

  for (const row of rows) {
    const tier = tierOf(row)
    summary.tiers[tier] = (summary.tiers[tier] ?? 0) + 1
    if (tier === 'skip') summary.skipped += 1
    else if (enabledRows.has(row)) summary.enabled += 1
    else summary.disabled += 1
  }

  return summary
}

export function terminalText(value) {
  return String(value ?? '').replace(
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    ' ',
  )
}
