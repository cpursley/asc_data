#!/usr/bin/env node
/**
 * Stage 2: ask the configured model (LM Studio by default, or Fireworks with
 * --provider fireworks / DEDUP_PROVIDER=fireworks) to arbitrate ambiguous
 * Stage-1 cluster pairs, and record the verdicts. Safe to re-run:
 * already-decided pairs are skipped unless --refresh, and manual verdicts are
 * never overwritten. A FIREWORKS_API_KEY alone does not select Fireworks.
 *
 *   pnpm dedup-ai --year 2026 [--provider lmstudio|fireworks|openai] [--model ID]
 *                             [--limit 200] [--dry-run] [--refresh] [--wide] [--wide-geo]
 *                             [--concurrency 4]
 *                             [--timeout 300] [--max-tokens 1024] [--shuffle] [--seed N]
 *                             [--quiet]
 *
 * --timeout is per pair, in SECONDS. Whether --concurrency yields parallel
 * inference or server-side queuing depends on the provider configuration.
 *
 * --wide also asks about 'middle_only' candidates: same surname/home state/
 * middle initial, but no name similarity (the bob/robert net). Off by
 * default -- its base rate is low, so it would dominate the queue with
 * mostly-negative pairs.
 *
 * --wide-geo separately enables same-middle/different-home-state candidates.
 * This tier remains opt-in until its value is measured on labelled examples.
 *
 * --quiet suppresses the per-pair verdict/reasoning lines (still prints the
 * header and summary) -- useful once you trust the model and are running
 * thousands of pairs instead of eyeballing a --limit sample.
 */
import { connectFromEnv } from './lib/db.mjs'
import {
  CANDIDATE_SQL, tierOf, toPair,
} from './lib/dedup_queue.mjs'
import { checkServer, classifyPair } from './lib/llm.mjs'
import { resolveProvider } from './lib/llm_provider.mjs'
import { DEFAULT_MAX_TOKENS } from './lib/verdict.mjs'
import {
  DEFAULT_DEDUP_ARGS, applyQueueOptions, buildCandidateSql, parseDedupArgs,
  summarizeCandidateTiers, terminalText,
} from './lib/dedup_cli.mjs'
import { pathToFileURL } from 'node:url'

const CONFIDENCE_THRESHOLD = 0.85

// Longest tier label ('same_middle_diff_geo' / 'same_state_residual') plus
// brackets, so the person names line up in a column regardless of tier.
const TIER_COLUMN_WIDTH = 22
const REASONING_WRAP_WIDTH = 78
const REASONING_INDENT = '      '

// Human-readable "Name (STATE)" instead of the raw match_key, which is an
// unreadable lowercased composite key (e.g. "john|smith|w|CA||").
function personLabel(first, last, state) {
  const name = terminalText(`${first ?? ''} ${last ?? ''}`.trim()) || '(unknown name)'
  return `${name} (${terminalText(state ?? '??')})`
}

// Collapse embedded newlines (the model sometimes writes multi-paragraph
// reasoning) into a single line, then soft-wrap it to a terminal-friendly
// width with a hanging indent so it stays legible and visually subordinate
// to its verdict line, whether read live or redirected to a file.
function wrapReasoning(text, width = REASONING_WRAP_WIDTH, indent = REASONING_INDENT) {
  const words = terminalText(text).replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
  if (words.length === 0) return `${indent}(no reasoning given)`
  const lines = []
  let current = ''
  for (const word of words) {
    if (current && current.length + 1 + word.length > width) {
      lines.push(current)
      current = word
    } else {
      current = current ? `${current} ${word}` : word
    }
  }
  if (current) lines.push(current)
  return lines.map((line) => `${indent}${line}`).join('\n')
}

// One status marker per outcome. The middle case -- a 'same' verdict that
// still didn't merge because confidence fell short -- is the one Chase can't
// see today, so it gets its own symbol distinct from a flat 'different'.
function statusFor(verdict, threshold) {
  if (verdict.verdict === 'different') return { symbol: '✗', label: 'different' }
  if (verdict.confidence >= threshold) return { symbol: '✓', label: 'same' }
  return { symbol: '–', label: 'same' }
}

function formatVerdictLine(row, tier, verdict, threshold) {
  const { symbol, label } = statusFor(verdict, threshold)
  const a = personLabel(row.a_first, row.a_last, row.a_state)
  const b = personLabel(row.b_first, row.b_last, row.b_state)
  const tierCol = `[${tier}]`.padEnd(TIER_COLUMN_WIDTH)
  return `  ${symbol} ${label.padEnd(9)} ${verdict.confidence.toFixed(2)}  ${tierCol}  ${a} ↔ ${b}`
}

async function mapWithConcurrency(items, limit, worker) {
  const results = []
  let cursor = 0
  let firstError = null
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (firstError === null && cursor < items.length) {
      const index = cursor++
      try {
        results[index] = await worker(items[index], index)
      } catch (error) {
        firstError ??= error
      }
    }
  })
  await Promise.allSettled(runners)
  if (firstError !== null) throw firstError
  return results
}

function normalizedPersistedVerdict(persisted) {
  const confidence = Number(persisted.confidence)
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new Error(`database returned invalid decision confidence: ${terminalText(persisted.confidence)}`)
  }
  return { ...persisted, confidence }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const {
    connect = connectFromEnv,
    healthCheck = checkServer,
    classify = classifyPair,
    logger = console,
    env = process.env,
  } = deps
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
  if (!argv.includes('--timeout')) {
    const timeoutMs = Number(provider.timeoutMs)
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error(`timeoutMs must be an integer >= 1, got ${provider.timeoutMs}`)
    }
    args.timeoutMs = timeoutMs
  }
  const modelKey = args.model || provider.model

  // Fail fast before doing any work.
  const health = await healthCheck({ provider })
  if (!health.ok && !args.dryRun) {
    if (provider.name === 'fireworks') {
      throw new Error(
        `Fireworks is not reachable (${terminalText(health.error)}). ` +
        'Check FIREWORKS_API_KEY and that https://api.fireworks.ai/inference/v1 is reachable.',
      )
    }
    if (provider.name === 'openai') {
      throw new Error(
        `OpenAI-compatible endpoint is not reachable (${terminalText(health.error)}). ` +
        'Check LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL.',
      )
    }
    throw new Error(
      `LM Studio is not reachable (${terminalText(health.error)}). ` +
      'Start it: open LM Studio, Developer tab, Start Server; or run "lms server start".',
    )
  }

  const db = await connect()
  try {
    const sql = buildCandidateSql({ candidateSql: CANDIDATE_SQL, refresh: args.refresh })
    const { rows } = await db.query(sql, [args.year])

    const selected = applyQueueOptions(rows, args)

    const queueSummary = summarizeCandidateTiers(rows, args)
    const tierSummary = Object.entries(queueSummary.tiers)
      .map(([tier, n]) => `${tier}=${n}`)
      .join(', ')
    logger.log(
      `year ${args.year}: ${rows.length} candidate pairs ` +
      `(${tierSummary}; disabled=${queueSummary.disabled}, skipped=${queueSummary.skipped}), ` +
      `${queueSummary.enabled} worth asking, ` +
      `${selected.length} selected`,
    )
    if (args.dryRun) {
      for (const row of selected.slice(0, 20)) {
        logger.log(
          `  ${tierOf(row).padEnd(22)} ${terminalText(row.key_a)}  <->  ${terminalText(row.key_b)}`,
        )
      }
      return { args, counts: { trustedSame: 0, different: 0, belowThreshold: 0, notSaved: 0 } }
    }

    let trustedSame = 0
    let differentCount = 0
    let belowThreshold = 0
    let notSaved = 0
    const failures = []

    await mapWithConcurrency(selected, args.concurrency, async (row) => {
      let verdict
      try {
        verdict = await classify(toPair(row), {
          modelKey, timeoutMs: args.timeoutMs, maxTokens: args.maxTokens, provider,
        })
      } catch (err) {
        // A bad pair never aborts the batch.
        failures.push({ row, message: err.message })
        const a = personLabel(row.a_first, row.a_last, row.a_state)
        const b = personLabel(row.b_first, row.b_last, row.b_state)
        logger.warn(`  ! failed  ${a} ↔ ${b}  ${terminalText(err.message)}`)
        return
      }
      // Manual verdicts win and are never overwritten.
      const saved = await db.query(
        `insert into appraiser_match_decision
           (load_id, year, key_a, key_b, verdict, confidence, model, reasoning, source)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'ai')
         on conflict (load_id, key_a, key_b) do update
           set verdict = excluded.verdict,
               confidence = excluded.confidence,
               model = excluded.model,
               reasoning = excluded.reasoning,
               decided_at = now()
           where appraiser_match_decision.source = 'ai'
         returning verdict, confidence`,
        [row.load_id, args.year, row.key_a, row.key_b, verdict.verdict,
         verdict.confidence, modelKey, verdict.reasoning],
      )
      const persistedRow = saved.rows[0]
      if (!persistedRow) {
        notSaved += 1
        logger.warn(
          `  ! not saved  ${terminalText(row.key_a)} ↔ ${terminalText(row.key_b)}  manual decision preserved`,
        )
        return
      }
      const persisted = normalizedPersistedVerdict(persistedRow)
      if (persisted.verdict === 'same' && persisted.confidence >= CONFIDENCE_THRESHOLD) trustedSame += 1
      else if (persisted.verdict === 'same') belowThreshold += 1
      else differentCount += 1

      if (!args.quiet) {
        const tier = tierOf(row)
        logger.log(formatVerdictLine(row, tier, persisted, CONFIDENCE_THRESHOLD))
        logger.log(wrapReasoning(verdict.reasoning))
        logger.log('')
      }
    })

    const decided = trustedSame + belowThreshold + differentCount
    logger.log(
      `${decided} decided: trusted same decisions=${trustedSame} ` +
      `(${differentCount} judged different, ${belowThreshold} same but below ${CONFIDENCE_THRESHOLD}), ` +
      `${notSaved} not saved, ${failures.length} failed`,
    )
    // Verdicts just written change clustering through appraisers' recursive
    // merge (appraiser_match_decision -> confirmed -> canon), and appraisers
    // is a materialized view: without this it keeps showing pre-verdict
    // clusters until something else happens to refresh it.
    await db.query('select public.refresh_appraisers()')
    await db.query(`notify pgrst, 'reload schema'`)
    logger.log('decision writes complete (saved reasoning included); appraisers refreshed')
    return {
      args,
      counts: { trustedSame, different: differentCount, belowThreshold, notSaved },
      failures,
    }
  } finally {
    await db.close()
  }
}

export async function runCli(argv = process.argv.slice(2), deps = {}, processLike = process) {
  const result = await main(argv, deps)
  if (result.failures?.length > 0) processLike.exitCode = 1
  return result
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runCli().catch((err) => {
    console.error(terminalText(err.message))
    process.exitCode = 1
  })
}
