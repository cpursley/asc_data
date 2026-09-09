import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  DEFAULT_DEDUP_ARGS,
  applyQueueOptions,
  buildCandidateSql,
  parseDedupArgs,
  summarizeCandidateTiers,
  terminalText,
} from './dedup_cli.mjs'
import { CANDIDATE_SQL, MANUAL_ONLY_CLAUSE, UNDECIDED_CLAUSE } from './dedup_queue.mjs'
import { DEFAULT_FIREWORKS_MODEL } from './llm_provider.mjs'
import { main } from '../dedup_ai.mjs'

test('parseDedupArgs accepts an integer year and preserves an explicit zero limit', () => {
  assert.equal(parseDedupArgs(['--year', '2026'], DEFAULT_DEDUP_ARGS).year, 2026)
  const parsed = parseDedupArgs(
    ['--year', '2026', '--limit', '0', '--wide-geo'], DEFAULT_DEDUP_ARGS,
  )
  assert.equal(parsed.limit, 0)
  assert.equal(parsed.wideGeo, true)
})

test('parseDedupArgs accepts --provider openai and --model', () => {
  const parsed = parseDedupArgs(
    ['--year', '2026', '--provider', 'openai', '--model', 'accounts/fireworks/models/other'],
    DEFAULT_DEDUP_ARGS,
  )
  assert.equal(parsed.provider, 'openai')
  assert.equal(parsed.model, 'accounts/fireworks/models/other')
})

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
    () => parseDedupArgs(['--year', '2026', '--provider', 'anthropic'], DEFAULT_DEDUP_ARGS),
    /provider/,
  )
})

test('parseDedupArgs rejects missing, fractional, non-finite, and out-of-range integers', () => {
  for (const argv of [
    ['--year', '2026', '--limit', '-1'],
    ['--year', '2026', '--concurrency', '0'],
    ['--year', '2026', '--timeout', 'NaN'],
    ['--year', '2026', '--max-tokens', '1.5'],
    ['--year', '2026', '--seed'],
    ['--year', '0'],
  ]) {
    assert.throws(() => parseDedupArgs(argv, DEFAULT_DEDUP_ARGS), /integer/)
  }
})

test('parseDedupArgs validates every completed numeric value inherited from defaults', () => {
  const valid = { ...DEFAULT_DEDUP_ARGS, year: 2026 }
  for (const [key, value] of [
    ['year', 0],
    ['concurrency', 0],
    ['timeoutMs', Number.NaN],
    ['timeoutMs', 1.5],
    ['maxTokens', 0],
    ['maxTokens', 1.5],
    ['seed', 0],
    ['limit', -1],
    ['limit', 1.5],
  ]) {
    assert.throws(
      () => parseDedupArgs([], { ...valid, [key]: value }),
      /integer/,
      `${key}=${value} must not bypass validation through defaults`,
    )
  }
  assert.equal(parseDedupArgs([], { ...valid, limit: null }).limit, null)
})

test('parseDedupArgs rejects unsafe integers and timeout values beyond the timer ceiling', () => {
  const valid = { ...DEFAULT_DEDUP_ARGS, year: 2026 }

  assert.equal(
    parseDedupArgs(['--year', '2026', '--timeout', '2147483'], DEFAULT_DEDUP_ARGS).timeoutMs,
    2_147_483_000,
  )
  assert.equal(
    parseDedupArgs([], { ...valid, timeoutMs: 2_147_483_647 }).timeoutMs,
    2_147_483_647,
  )
  assert.throws(
    () => parseDedupArgs(['--year', '2026', '--timeout', '2147484'], DEFAULT_DEDUP_ARGS),
    /integer.*<= 2147483647/,
  )
  assert.throws(
    () => parseDedupArgs(['--year', '9007199254740992'], DEFAULT_DEDUP_ARGS),
    /integer/,
  )
  assert.throws(
    () => parseDedupArgs([], { ...valid, timeoutMs: 2_147_483_648 }),
    /integer.*<= 2147483647/,
  )
})

test('applyQueueOptions treats limit zero as an empty run', () => {
  const one = {
    source_tier: 'name_similar',
    a_suffix_sig: '', b_suffix_sig: '',
  }
  assert.deepEqual(applyQueueOptions([one], {
    limit: 0, shuffle: false, seed: 1, wide: false, wideGeo: false,
  }), [])
})

test('buildCandidateSql preserves manual exclusions during refresh', () => {
  const regular = buildCandidateSql({ refresh: false })
  assert.equal(regular, CANDIDATE_SQL)

  const refreshed = buildCandidateSql({ refresh: true })
  assert.equal(refreshed.includes(UNDECIDED_CLAUSE), false)
  assert.equal(refreshed.split(MANUAL_ONLY_CLAUSE).length - 1, 4)
})

test('queue summaries count effective tiers and distinguish disabled from skipped pairs', () => {
  const common = {
    a_middle_sig: 'r', b_middle_sig: 'r',
    a_home_sig: 'TX', b_home_sig: 'TX',
    a_suffix_sig: '', b_suffix_sig: '',
    a_cert: 'Certified General', b_cert: 'Certified General',
  }
  const rows = [
    { ...common, source_tier: 'same_name_group', a_middle_sig: '?' },
    { ...common, source_tier: 'same_name_group', a_suffix_sig: '?', b_suffix_sig: 'JR' },
    { ...common, source_tier: 'same_name_group', b_home_sig: 'OK' },
    {
      ...common, source_tier: 'same_state_split_pair', a_same_state_split: true,
      b_cert: 'Certified Residential',
    },
    { ...common, source_tier: 'same_state_split_pair', a_same_state_split: true },
    { ...common, source_tier: 'same_name_group', a_suffix_sig: 'JR', b_suffix_sig: 'SR' },
  ]

  assert.deepEqual(summarizeCandidateTiers(rows), {
    tiers: {
      missing_middle: 1,
      missing_suffix: 1,
      same_middle_diff_geo: 1,
      possible_upgrade: 1,
      same_state_residual: 1,
      skip: 1,
    },
    enabled: 3,
    disabled: 2,
    skipped: 1,
  })
  assert.equal('same_state_split_pair' in summarizeCandidateTiers(rows).tiers, false)
})

test('terminalText removes every C0 and C1 terminal control character', () => {
  const controls = Array.from({ length: 0xa0 }, (_, code) => String.fromCharCode(code))
    .filter((_, code) => code <= 0x1f || (code >= 0x7f && code <= 0x9f))
    .join('')
  const clean = terminalText(`before${controls}after`)
  assert.equal(/[\x00-\x1f\x7f-\x9f]/u.test(clean), false)
  assert.match(clean, /before.*after/)
})

test('terminalText neutralizes Unicode line separators and bidirectional controls', () => {
  const controls = [
    '\u061c', '\u200e', '\u200f', '\u2028', '\u2029',
    '\u202a', '\u202b', '\u202c', '\u202d', '\u202e',
    '\u2066', '\u2067', '\u2068', '\u2069',
  ].join('')
  const clean = terminalText(`before${controls}after`)

  assert.equal(/[\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(clean), false)
  assert.equal(clean, `before${' '.repeat(14)}after`)
})

test('dedup_ai can be imported without running the CLI', () => {
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', "await import('./scripts/dedup_ai.mjs')"],
    { cwd: process.cwd(), encoding: 'utf8' },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, '')
})

test('dry-run header reports effective queue tiers plus disabled and skipped totals', async () => {
  const common = {
    load_id: '00000000-0000-4000-8000-0000000000cc', year: 2026,
    key_a: 'a', key_b: 'b',
    a_middle_sig: 'r', b_middle_sig: 'r',
    a_home_sig: 'TX', b_home_sig: 'TX',
    a_suffix_sig: '', b_suffix_sig: '',
    a_cert: 'Certified General', b_cert: 'Certified General',
  }
  const rows = [
    { ...common, source_tier: 'same_name_group', key_a: 'missing-middle', a_middle_sig: '?' },
    { ...common, source_tier: 'same_name_group', key_a: 'missing-suffix', a_suffix_sig: '?', b_suffix_sig: 'JR' },
    { ...common, source_tier: 'same_name_group', key_a: 'wide-geo', b_home_sig: 'OK' },
    {
      ...common, source_tier: 'same_state_split_pair', key_a: 'upgrade',
      a_same_state_split: true, b_cert: 'Certified Residential',
    },
    {
      ...common, source_tier: 'same_state_split_pair', key_a: 'residual',
      a_same_state_split: true,
    },
    {
      ...common, source_tier: 'same_name_group', key_a: 'suffix-conflict',
      a_suffix_sig: 'JR', b_suffix_sig: 'SR',
    },
  ]
  const logs = []
  await main(['--year', '2026', '--dry-run'], {
    connect: async () => ({ query: async () => ({ rows }), close: async () => {} }),
    healthCheck: async () => ({ ok: false, error: 'not needed for dry run' }),
    logger: { log: (line) => logs.push(line), warn() {}, error() {} },
    env: {},
  })

  const header = logs[0]
  for (const tier of [
    'missing_middle', 'missing_suffix', 'same_middle_diff_geo',
    'possible_upgrade', 'same_state_residual', 'skip',
  ]) assert.match(header, new RegExp(`${tier}=1`))
  assert.match(header, /disabled=2/)
  assert.match(header, /skipped=1/)
  assert.doesNotMatch(header, /same_state_split_pair/)
})

test('main counts only decisions actually returned by the guarded upsert', async () => {
  const candidate = {
    load_id: '00000000-0000-4000-8000-0000000000cc',
    year: 2026,
    key_a: 'alex|smith||||', key_b: 'alexander|smith||||',
    source_tier: 'name_similar',
    a_first: 'Alex', a_last: 'Smith', a_state: 'TX', a_suffix_sig: '',
    b_first: 'Alexander', b_last: 'Smith', b_state: 'OK', b_suffix_sig: '',
  }
  const queries = []
  const db = {
    async query(sql, params) {
      queries.push({ sql, params })
      if (sql.includes('ORDER BY key_a, key_b')) return { rows: [candidate] }
      if (sql.includes('insert into appraiser_match_decision')) return { rows: [] }
      return { rows: [] }
    },
    async close() {},
  }
  const logs = []
  const result = await main(['--year', '2026', '--quiet'], {
    connect: async () => db,
    healthCheck: async () => ({ ok: true }),
    classify: async () => ({ verdict: 'same', confidence: 0.99, reasoning: 'same person' }),
    logger: { log: (line) => logs.push(line), warn() {}, error() {} },
    env: {},
  })

  assert.deepEqual(result.counts, { trustedSame: 0, different: 0, belowThreshold: 0, notSaved: 1 })
  const upsert = queries.find(({ sql }) => sql.includes('insert into appraiser_match_decision'))
  assert.match(upsert.sql, /returning verdict, confidence/i)
  assert.deepEqual(upsert.params.slice(0, 4), [
    candidate.load_id, 2026, candidate.key_a, candidate.key_b,
  ])
  assert.deepEqual(upsert.params.slice(4), [
    'same', 0.99, 'qwen/qwen3.8-27b', 'same person',
  ])
  assert.match(logs.join('\n'), /0 decided/)
  assert.match(logs.join('\n'), /1 not saved/)
})

test('main normalizes persisted numeric confidence and labels trusted same decisions accurately', async () => {
  const candidate = {
    load_id: '00000000-0000-4000-8000-0000000000cc',
    year: 2026,
    key_a: 'alex|smith||||', key_b: 'alexander|smith||||',
    source_tier: 'name_similar',
    a_first: 'Alex', a_last: 'Smith', a_state: 'TX', a_suffix_sig: '',
    b_first: 'Alexander', b_last: 'Smith', b_state: 'OK', b_suffix_sig: '',
  }
  const logs = []
  const db = {
    async query(sql) {
      if (sql.includes('ORDER BY key_a, key_b')) return { rows: [candidate] }
      if (sql.includes('insert into appraiser_match_decision')) {
        return { rows: [{ verdict: 'same', confidence: '0.950' }] }
      }
      return { rows: [] }
    },
    async close() {},
  }

  const result = await main(['--year', '2026'], {
    connect: async () => db,
    healthCheck: async () => ({ ok: true }),
    classify: async () => ({ verdict: 'same', confidence: 0.95, reasoning: 'same person' }),
    logger: { log: (line) => logs.push(line), warn() {}, error() {} },
    env: {},
  })

  assert.deepEqual(result.counts, {
    trustedSame: 1, different: 0, belowThreshold: 0, notSaved: 0,
  })
  assert.match(logs.join('\n'), /trusted same decisions/)
  assert.doesNotMatch(logs.join('\n'), /\bmerged\b/)
  assert.match(logs.join('\n'), /0\.95/)
})

test('main rejects a persisted confidence outside the finite probability range', async () => {
  const candidate = {
    load_id: '00000000-0000-4000-8000-0000000000cc', year: 2026,
    key_a: 'a', key_b: 'b', source_tier: 'name_similar',
    a_first: 'A', a_last: 'Smith', a_state: 'TX', a_suffix_sig: '',
    b_first: 'B', b_last: 'Smith', b_state: 'OK', b_suffix_sig: '',
  }
  let closed = false
  const db = {
    async query(sql) {
      if (sql.includes('ORDER BY key_a, key_b')) return { rows: [candidate] }
      if (sql.includes('insert into appraiser_match_decision')) {
        return { rows: [{ verdict: 'same', confidence: 'NaN' }] }
      }
      return { rows: [] }
    },
    async close() { closed = true },
  }

  await assert.rejects(main(['--year', '2026', '--quiet'], {
    connect: async () => db,
    healthCheck: async () => ({ ok: true }),
    classify: async () => ({ verdict: 'same', confidence: 0.95, reasoning: 'same person' }),
    logger: { log() {}, warn() {}, error() {} },
    env: {},
  }), /database returned invalid decision confidence/)
  assert.equal(closed, true)
})

test('main drains started workers and preserves their writes before closing after a worker error', async () => {
  const candidate = (key) => ({
    load_id: '00000000-0000-4000-8000-0000000000cc', year: 2026,
    key_a: key, key_b: `${key}-b`, source_tier: 'name_similar',
    a_first: key, a_last: 'Smith', a_state: 'TX', a_suffix_sig: '',
    b_first: `${key} B`, b_last: 'Smith', b_state: 'OK', b_suffix_sig: '',
  })
  const rows = [candidate('slow'), candidate('fail'), candidate('unstarted')]
  let releaseSlow
  const slowGate = new Promise((resolve) => { releaseSlow = resolve })
  let signalWriteFailure
  const writeFailed = new Promise((resolve) => { signalWriteFailure = resolve })
  const classified = []
  const persisted = []
  let closed = false
  const db = {
    async query(sql, params) {
      if (sql.includes('ORDER BY key_a, key_b')) return { rows }
      if (sql.includes('insert into appraiser_match_decision')) {
        if (params[2] === 'fail') {
          signalWriteFailure()
          throw new Error('decision write failed')
        }
        persisted.push(params[2])
        return { rows: [{ verdict: 'different', confidence: '0.900' }] }
      }
      return { rows: [] }
    },
    async close() { closed = true },
  }
  const running = main(['--year', '2026', '--concurrency', '2', '--quiet'], {
    connect: async () => db,
    healthCheck: async () => ({ ok: true }),
    classify: async (pair) => {
      const key = pair.a.name.split(' ')[0]
      classified.push(key)
      if (key === 'slow') await slowGate
      return { verdict: 'different', confidence: 0.9, reasoning: 'different people' }
    },
    logger: { log() {}, warn() {}, error() {} },
    env: {},
  })

  await writeFailed
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(closed, false, 'the database must remain open while an assigned worker is running')
  releaseSlow()
  await assert.rejects(running, /decision write failed/)
  assert.deepEqual(classified.sort(), ['fail', 'slow'])
  assert.deepEqual(persisted, ['slow'])
  assert.equal(closed, true)
})

test('runCli signals per-pair failures only after refresh and leaves imported main testable', async () => {
  const { runCli } = await import('../dedup_ai.mjs')
  assert.equal(typeof runCli, 'function')

  const candidate = {
    load_id: '00000000-0000-4000-8000-0000000000cc', year: 2026,
    key_a: 'a', key_b: 'b', source_tier: 'name_similar',
    a_first: 'A', a_last: 'Smith', a_state: 'TX', a_suffix_sig: '',
    b_first: 'B', b_last: 'Smith', b_state: 'OK', b_suffix_sig: '',
  }
  const events = []
  const db = {
    async query(sql) {
      if (sql.includes('ORDER BY key_a, key_b')) return { rows: [candidate] }
      if (sql.includes('refresh_appraisers')) events.push('refresh')
      return { rows: [] }
    },
    async close() { events.push('close') },
  }
  const processLike = { exitCode: 0 }
  const result = await runCli(['--year', '2026', '--quiet'], {
    connect: async () => db,
    healthCheck: async () => ({ ok: true }),
    classify: async () => { throw new Error('bad pair') },
    logger: { log() {}, warn() {}, error() {} },
    env: {},
  }, processLike)

  assert.equal(result.failures.length, 1)
  assert.deepEqual(events, ['refresh', 'close'])
  assert.equal(processLike.exitCode, 1)
})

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

test('main passes the resolved Fireworks provider into healthCheck and classify', async () => {
  const seen = []
  const candidate = {
    load_id: '00000000-0000-4000-8000-0000000000cc',
    year: 2026,
    key_a: 'alex|smith||||', key_b: 'alexander|smith||||',
    source_tier: 'name_similar',
    a_first: 'Alex', a_last: 'Smith', a_state: 'TX', a_suffix_sig: '',
    b_first: 'Alexander', b_last: 'Smith', b_state: 'OK', b_suffix_sig: '',
  }
  await main(['--year', '2026', '--provider', 'fireworks', '--quiet'], {
    env: { FIREWORKS_API_KEY: 'fw_secret' },
    connect: async () => ({
      async query(sql) {
        if (sql.includes('ORDER BY key_a, key_b')) return { rows: [candidate] }
        if (sql.includes('insert into appraiser_match_decision')) {
          return { rows: [{ verdict: 'different', confidence: 0.9 }] }
        }
        return { rows: [] }
      },
      async close() {},
    }),
    healthCheck: async (opts) => { seen.push(['health', opts]); return { ok: true } },
    classify: async (_pair, opts) => { seen.push(['classify', opts]); return { verdict: 'different', confidence: 0.9, reasoning: 'x' } },
    logger: { log() {}, warn() {}, error() {} },
  })
  const health = seen.find(([kind]) => kind === 'health')[1]
  const classifyOpts = seen.find(([kind]) => kind === 'classify')[1]
  assert.equal(health.provider.name, 'fireworks')
  assert.match(health.provider.baseURL, /api\.fireworks\.ai/)
  assert.equal(classifyOpts.provider.name, 'fireworks')
  assert.match(classifyOpts.provider.baseURL, /api\.fireworks\.ai/)
})

test('main health-check errors mention Fireworks, not LM Studio, for that provider', async () => {
  await assert.rejects(
    () => main(['--year', '2026', '--provider', 'fireworks'], {
      env: { FIREWORKS_API_KEY: 'fw_secret' },
      connect: async () => ({ query: async () => ({ rows: [] }), close: async () => {} }),
      healthCheck: async () => ({ ok: false, error: '401 unauthorized' }),
      classify: async () => ({ verdict: 'same', confidence: 1, reasoning: 'x' }),
    }),
    (error) => {
      assert.match(error.message, /Fireworks/)
      assert.match(error.message, /FIREWORKS_API_KEY/)
      assert.doesNotMatch(error.message, /Start it: open LM Studio/)
      return true
    },
  )
})
