# Running the AI review

Reference for `pnpm dedup-ai` — the optional Stage 2 step. For what the model is
actually asked and why, see [how deduplication works](dedup-architecture.md).
For setup, see [step 6 in the README](../README.md#6-optional-ai-assisted-review).

## Flags

| Flag                   | Default    | What it does                                                                       |
| ---------------------- | ---------- | ---------------------------------------------------------------------------------- |
| `--year YYYY`          | —          | Required. Which loaded year to work on                                             |
| `--provider NAME`      | `lmstudio` | `lmstudio` or `fireworks`; never inferred from a key                               |
| `--dry-run`            | off        | Counts and previews pairs without inference; a bounded server health check may run |
| `--limit N`            | all        | Stop after N pairs                                                                 |
| `--shuffle`            | off        | Draw the sample at random instead of in query order                                |
| `--seed N`             | 1          | Pin the shuffle so two runs sample the same pairs. Implies `--shuffle`             |
| `--concurrency N`      | 4          | Maximum pairs in flight; actual server execution is configuration-dependent        |
| `--timeout N`          | 300        | Seconds allowed per pair                                                           |
| `--max-tokens N`       | 1024       | Ceiling on tokens the model may generate per verdict                               |
| `--wide`               | off        | Add the low-yield `middle_only` and `same_state_residual` tiers                    |
| `--wide-geo`           | off        | Add `same_middle_diff_geo`; keep off pending a labelled evaluation                 |
| `--refresh`            | off        | Re-ask AI-decided pairs; manual decisions remain excluded                          |
| `--quiet`              | off        | Summary only, no per-pair reasoning                                                |

| Environment variable     | Default                                            | What it does                                                           |
| ------------------------ | -------------------------------------------------- | ---------------------------------------------------------------------- |
| `DEDUP_PROVIDER`         | `lmstudio`                                         | `lmstudio` or `fireworks`; never inferred from a key                   |
| `LM_STUDIO_MODEL`        | `qwen/qwen3.8-27b`                                 | LM Studio model identifier                                             |
| `LM_STUDIO_URL`          | `http://127.0.0.1:1234/v1`                         | OpenAI-compat LM Studio base URL                                       |
| `LM_STUDIO_ALLOW_REMOTE` | `0`                                                | Set to `1` to permit a non-loopback URL; remote URLs must be `https://` |
| `LM_STUDIO_TIMEOUT_MS`   | `300000`                                           | Per-pair timeout in milliseconds; `--timeout` overrides it             |
| `LM_STUDIO_MAX_TOKENS`   | `1024`                                             | Generated-token ceiling; `--max-tokens` overrides it                   |
| `FIREWORKS_API_KEY`      | (none)                                             | Fireworks bearer token; required for a non-dry-run Fireworks run       |
| `FIREWORKS_MODEL`        | `accounts/fireworks/models/deepseek-v4-flash-0731` | Fireworks model identifier                                             |
| `FIREWORKS_BASE_URL`     | `https://api.fireworks.ai/inference/v1`            | Override; must be HTTPS                                                |

Loopback LM Studio over HTTP is the default. A legacy `ws://` origin is still
accepted and rewritten to the OpenAI-compatible HTTP base URL. If you opt into
a remote LM Studio endpoint or Fireworks, names, addresses, companies, and
licence evidence leave your machine over HTTPS. Phone numbers are never included
in the model payload. A `FIREWORKS_API_KEY` alone does not select Fireworks.

Re-running is safe. Already-decided pairs are skipped, so a run that stops
half-way can simply be started again.

## Sample before you commit to a full run

Always start with `--dry-run`, which makes no inference or classification calls
and tells you how many pairs are pending. It may perform a bounded provider
health check, but an unavailable server does not prevent the dry run.

Then judge the model on a sample. `--limit` on its own takes the first N pairs in
query order, which groups them by name — fifteen consecutive `Aaron A…` rows tell
you very little. Add `--shuffle` for a spread, and `--seed` to pin it so two
prompt versions can be compared on the same pairs:

```bash
pnpm dedup-ai --year 2026 --dry-run
pnpm dedup-ai --year 2026 --limit 15 --shuffle --seed 42
pnpm dedup-ai --year 2026 --provider fireworks --limit 15 --shuffle --seed 42
```

Read the reasoning it prints. Every verdict is stored with its reasoning,
rejections included, so you can also review them later:

```sql
SELECT key_a, key_b, verdict, confidence, reasoning
  FROM appraiser_match_decision ORDER BY decided_at DESC;
```

## How long it takes

Runtime depends on the model, hardware or cloud latency, server configuration,
concurrency, and queue size. Use `--dry-run` to get the current queue size, then
time a small shuffled sample on the same setup before scheduling a full run.
Requests may be queued or executed concurrently; do not assume either behavior
without measuring your configuration.

Verdicts are written as they arrive, so stopping a run loses nothing already
decided.

## Choosing a model

The local default is [qwen/qwen3.8-27b](https://lmstudio.ai/models/qwen/qwen3.8-27b).
The Fireworks default is `accounts/fireworks/models/deepseek-v4-flash-0731`.
This stage depends on the model returning a strict same/different JSON verdict
via Chat Completions `json_schema`. LM Studio's own documentation describes
structured output as unreliable below roughly 7B parameters — a local model that
ignores the schema breaks the run rather than answering badly.

A smaller local model is worth trying for speed. Check its verdicts on a shuffled
sample before trusting it on a year:

```bash
LM_STUDIO_MODEL="gemma-4-e2b" pnpm dedup-ai --year 2026 --limit 15 --shuffle
```

`LM_STUDIO_MODEL` must match the identifier LM Studio reports for the loaded
model — visible in the app, or via `lms get <name>`. A mismatch is the usual
cause of a run that fails immediately.

## When it goes wrong

**Every pair returns `! failed … timeout`.** The per-pair budget may be too
small for the selected model and server configuration. Requests may queue or
run concurrently, so measure rather than assuming how `--concurrency` behaves.
Raise `--timeout`, lower `--concurrency`, or both:

```bash
pnpm dedup-ai --year 2026 --limit 15 --concurrency 2 --timeout 600
```

**`Failed to parse structured output`** on JSON that starts correctly and stops
mid-sentence. The model was cut off before closing the object, and a truncated
generation is not valid against the schema, so the verdict is discarded. Give it
more room:

```bash
pnpm dedup-ai --year 2026 --limit 15 --max-tokens 2048
```

That caps what the model **writes**. It is not the model's *context length*,
which governs how much it can read and (for LM Studio) is set on the model
inside the app (Developer tab, per-model load settings) — raising `--max-tokens`
above the loaded context length does nothing.

**Provider not reachable / health check failed.**

- **LM Studio:** start its server (Developer tab → Start Server, or
  `lms server start`). The canonical URL is `http://127.0.0.1:1234/v1`. A
  non-loopback URL requires both `LM_STUDIO_ALLOW_REMOTE=1` and `https://`.
- **Fireworks:** confirm `DEDUP_PROVIDER=fireworks` or `--provider fireworks`,
  that `FIREWORKS_API_KEY` is set for a non-dry-run, and that
  `https://api.fireworks.ai/inference/v1` is reachable. A key alone never
  selects this provider.

## Overruling the model

A `manual` verdict always wins and is never overwritten by a re-run. Insert one
in Studio's SQL editor, then refresh:

```sql
WITH current_load AS (
  SELECT id AS load_id, year
  FROM dataset_load
  WHERE dataset = 'asc' AND year = 2026
)
INSERT INTO appraiser_match_decision
  (load_id, year, key_a, key_b, verdict, source)
SELECT load_id, year,
       'aaron|brown|?|OR||', 'aaron|brown|j|OR||',
       'different', 'manual'
FROM current_load;

SELECT public.refresh_appraisers();
```

The current-load lookup is required: decisions are scoped to the ASC import that
produced the two keys, so an older reload cannot affect the current clusters.
`key_a` must sort before `key_b` — a constraint enforces it, so the same pair can
never be recorded twice under two orderings. A `manual` verdict of `different`
is also how you keep two clusters apart for that load.
