# How appraiser deduplication works

The ASC Federal Registry has no national ID for a person. It lists
**licenses**, not people. One appraiser licensed in six states appears as six
separate rows, and nothing in the file says they are the same human.

Working out who is who is the job this page describes.

## The core difficulty

Two opposite mistakes are possible, and fixing one usually worsens the other.

| Mistake           | What it looks like                               | How often       |
| ----------------- | ------------------------------------------------ | --------------- |
| **Over-merging**  | Four different John Smiths become one appraiser  | The common case |
| **Under-merging** | Bob Smith and Robert Smith counted as two people | Much rarer      |

Matching names more loosely fixes under-merging and makes over-merging worse.
So we do not simply loosen the name match. We use the other columns in the
file to tell same-name people apart.

Matching on name alone merges every appraiser who happens to share a name
into a single cluster - every John Smith in the file becomes one row,
regardless of home state, address, or middle name. The rules below split
those merged groups apart wherever the file actually gives us evidence that
they are different people, and leave an unambiguous name untouched.

## Two stages

| | Stage 1 | Stage 2 |
| --- | --- | --- |
| When | Every `pnpm load-asc` | Optional `pnpm dedup-ai` |
| Engine | SQL identity key | Model on pairs Stage 1 split |
| Merge | Key match | `same` at ≥ 0.85, or manual `same` |
| Split | Yes (last-resort residual) | Never |
| Effect on `appraisers` | Writes the baseline people | Folds trusted pairs into one row after refresh |

`appraisers` is a view over materialized `appraiser_clusters`. It already includes those folds. `match_method = name_middle_geo` is Stage 1 only; `ai_arbitrated` means Stage 2 merged `member_keys`. Weaker `same` verdicts stay two people.

```mermaid
flowchart TD
    A["asc_licenses_raw<br/>license rows"] --> B["Stage 1 - rules only<br/>plain SQL, runs instantly"]
    B --> C["appraisers<br/>one row per person"]
    B -.->|"pairs it could not<br/>decide on its own"| D["Stage 2 - optional<br/>AI arbitration (LM Studio or Fireworks)"]
    D -.->|"verdicts"| C

    style B fill:#e8f0fe,stroke:#4285f4
    style D fill:#fef3e8,stroke:#f4a142
    style C fill:#e8f5e9,stroke:#34a853
```

Loaders refresh `appraiser_clusters` automatically. Hand-edits need `select public.refresh_appraisers();` — see `AGENTS.md`.

## Stage 1: building an identity key

Each license gets a short text key. Licenses with identical keys are the same
person. That is the entire rule, which is why it is fast and easy to check -
it is a `GROUP BY` on a computed key, not a pairwise comparison of every
license against every other license.

```mermaid
flowchart LR
    A["given name<br/><i>as written</i>"] --> B["surname"]
    B --> C["middle initial<br/><i>only if this name<br/>is ambiguous</i>"]
    C --> D["home state<br/><i>only if this name<br/>is ambiguous</i>"]
    D --> E["andrew - kepchar - j - TX"]

    style E fill:#e8f0fe,stroke:#4285f4
```

The two "only if ambiguous" parts are what make this work. If there is exactly
one Marisol Quill in the file, her key stays plain and nothing can split her.
The extra detail is added **only** when several people share a name and it is
actually needed to tell them apart - the middle-initial and home-state parts
of the key stay empty for every unambiguous name.

Two more parts exist for the rare residual case, and stay empty for the same
reason the first two do: a generational suffix (`Jr` vs `Sr`), when the name
group has one on file, and - only when a same-name, same-state collision
still remains after everything above - the home city. Neither changes how an
ordinary, unambiguous name is keyed.

The given name itself is taken as written, lowercased - there is no nickname
folding. An earlier version of this project tried resolving nicknames
(`andy` to `andrew`) through a hand-written table, but no finite list can
cover real name variation, and it moved far too many licenses to gain very
few correct merges. Nickname pairs are handled later, in Stage 2, where a
model can weigh the whole picture instead of a blind substitution - see
below.

### Worked example: telling four people apart

Four licenses, one name. Under the old exact-name rule they collapse into a
single "appraiser":

| Licensed in | Middle name | Home city       | Key               |
| ----------- | ----------- | --------------- | ----------------- |
| CA          | William     | San Diego       | `john/smith/w/CA` |
| CA          | Jacob       | Diamond Springs | `john/smith/j/CA` |
| MS          | Bryan       | Pearl           | `john/smith/b/MS` |
| NM          | Daniel      | Las Cruces      | `john/smith/d/NM` |

Four different keys, so four different people. Correct.

(The real key separates its parts with a vertical bar rather than a slash;
slashes are used here only so the table renders.)

### Worked example: not splitting someone who travels

Gerald Rasmussen is licensed across the country. He is one person with one home
address who happens to work nationally.

The key uses his **home** state, never the states he is licensed in. Every
one of his licenses produces the same key and stays a single appraiser. This
is the most important thing the design gets right, and the first thing to
check if a clustering ever looks wrong.

## Stage 2: what only a human or an AI can judge

Some cases genuinely cannot be decided by a rule.

The classic case, inside one name group: one license says **James** and the
other says **J**. Those are compatible, not conflicting - but a rule cannot
safely assume it.

Stage 2 also proposes pairs across *different* given names, which Stage 1
can never do on its own - a `GROUP BY` key cannot notice that `bob` and
`robert` might be the same person. To find those candidates, Stage 2
compares given names phonetically (soundex, a metaphone variant, trigram
similarity, and edit distance) within a shared surname and home state. This
matching is used only to *propose* a pair worth asking about - a person or
the model still decides. That order matters: putting the same phonetic
matching into the identity key instead, so that similar-sounding names just
merged automatically, would be reckless - `jane`, `john`, `joan`, `juan`,
`june`, and `jim` all share a soundex code, so a key built that way would
quietly merge common but genuinely different people.

One source of candidates is off by default: pairs that share a surname, home
state, and middle initial but are **not** alike by any of the measures
above. This is the only net that catches a real nickname pair like
`bob`/`robert` - soundex, metaphone, trigram, and edit distance all miss it,
since the two words share almost no letters or sound. But most of what it
finds turns out to be colleagues or relatives who share a surname, state,
and middle initial rather than one person recorded twice, so leaving it on
by default would flood the queue with mostly-negative pairs. Pass `--wide`
to `pnpm dedup-ai` to include it anyway. The separate `same_middle_diff_geo`
tier is also opt-in via `--wide-geo`, pending a labelled evaluation.

```mermaid
flowchart TD
    A["Two clusters,<br/>a Stage 2 candidate pair"] --> B{"Same given name?"}
    B -->|"different middle<br/>initials - J vs R"| C["Different people.<br/>Never asked."]
    B -->|"one middle initial<br/>is missing"| D["Ask the model"]
    B -->|"same initial,<br/>different home state"| D
    B -->|"different given name,<br/>phonetically alike,<br/>or --wide"| D
    D --> E{"Confident<br/>it is one person?"}
    E -->|"current 0.85 threshold"| F["Merge"]
    E -->|"below that"| G["Leave separate,<br/>record why"]

    style C fill:#f1f3f4,stroke:#9aa0a6
    style F fill:#e8f5e9,stroke:#34a853
    style G fill:#f1f3f4,stroke:#9aa0a6
```

Stage 1 produces a complete conservative result on its own; Stage 2 only looks
at candidate pairs that the deterministic rules did not join.

### Operational boundaries

Every Stage 2 decision is tied to the ASC `load_id` that produced its pair.
Reloading a year therefore leaves decisions from the old load unable to affect
the new clusters. Before the materialized views refresh, invalid manual
constraints stop the refresh rather than publishing an unsafe clustering.

Loopback LM Studio over the OpenAI-compatible HTTP API is the default
(`http://127.0.0.1:1234/v1`). Fireworks is explicit opt-in
(`DEDUP_PROVIDER=fireworks` or `--provider fireworks`); a key alone never
selects it. A non-loopback LM Studio URL requires `LM_STUDIO_ALLOW_REMOTE=1`
and `https://`. Request concurrency depends on the model and server
configuration, so this project makes no assumption that requests serialize.
Stage 2 uses Chat Completions with `json_schema`; do not use the Responses API.

The `0.85` trust threshold for accepting an AI `same` verdict is the current
uncalibrated operating threshold, not a measured optimum. Address occupancy is
the number of distinct Stage-1 identity clusters using a normalized home
address, not a count of license rows. The two-holder interpretation and the
`0.85`/`0.5` street-similarity bands are heuristics, not calibrated boundaries.

By default, the model runs **on your own machine** through LM Studio, so its
evidence stays on your computer. If you explicitly opt into a remote LM Studio
endpoint or Fireworks, that endpoint receives names, addresses, companies, and
licence evidence over HTTPS; only use a remote endpoint you trust. Phone numbers
are never included in the model payload. Every verdict is written down with the
model's reasoning, including the ones that were rejected, so you can always see
why two records were or were not joined. You can overrule any of them, and a
re-run will not undo your decision.

### What the model is shown

Each record arrives as a small dossier - name, middle name, generational
suffix, full home address, companies, and aligned licence records containing
work jurisdiction, number, certification, effective date, and expiration date -
plus one line describing the pair as a whole:

> `Geography: NJ and NY share a border; homes are about 152 miles apart; different street addresses`

That line exists because the model is unreliable about American geography and
will confidently invent it. Asked about a pair living in New Jersey and New
York, it described them as being in "different, distant states" - the two share
a border. So the facts are supplied rather than requested: whether the two home
states touch, the real distance between the two homes, and whether the street
addresses match once spelling and abbreviations are set aside, so that
`1206 S 175 E` and `1206 South 175 East` read as one address.

A shared border cuts both ways, which is why it is never decisive on its own.
It explains how one appraiser could work either side of a state line - and
equally how two different people of the same name end up in one regional job
market.

### A shared address can be an office

The same trap as the shared phone, one step along. A matching street address is
usually the strongest single signal there is, but not always: some addresses on
file belong to firms rather than homes, and some are shared by many appraisers.
So the model is told how many distinct Stage-1 identity clusters have that
normalized address, and can tell a household from an office building. The two-holder interpretation is a
heuristic, as are the `0.85`/`0.5` street-similarity bands; neither is a
calibrated boundary.

### A trusted "no" is never outvoted

Trusted `same` verdicts are joined up: if A and B are the same person, and B and
C are the same person, then A, B and C become one appraiser. That chaining is
the point - it is how someone recorded three slightly different ways ends up as
one row.

But it can also overrule a trusted rejection: a manual `different` verdict, or
an AI `different` verdict at or above the current `0.85` trust threshold. A
record with no home address on file has nothing to contradict anyone, so it
tends to match everything and can drag together two records that were compared
directly and judged **different**.

The resolver first preserves every component created by manual `same` verdicts,
then applies trusted AI `same` edges to propose larger components. If a proposed
component contains a trusted rejection or a deterministic conflict (incompatible
suffixes, incompatible middle initials for the same name, or an unwaived shared
licensing state), all AI edges in that proposed component are discarded. Its
preserved manual components remain intact; only records that were not manually
joined fall back to singletons. Invalid manual components are exposed through
`appraiser_match_conflicts`, and `refresh_appraisers()` refuses to publish them.
Leaving two rows that might be one person is a mistake you can see and fix;
merging two people who are not the same is invisible and permanent.

## What we deliberately do not do

**We never merge two records because they share a phone number.** In a normal
customer database a shared phone means one person. In this registry it means
one *office*. When we checked, the records sharing a phone and surname were
overwhelmingly colleagues and family members - Adam and David Thien, Amy and
Brian Long - not one person entered twice. Merging on a shared phone would
manufacture duplicates rather than remove them.

We also do not link people **across years**. Each yearly file is clustered on
its own.

## Reading the confidence column

| Value    | Meaning                                                                         |
| -------- | ------------------------------------------------------------------------------- |
| `high`   | The name is unique this year, or Stage 2 resolved it                            |
| `medium` | Others shared this name, and this person was separated by real evidence         |
| `low`    | Others shared this name, and the distinguishing detail is missing from the file |

A Stage 2 resolution can come from the configured model's verdict or from a
person's manual override - both count as `high` once confirmed.

`low` does not mean wrong. It means the registry did not give us enough to be
sure, and the record is a good candidate for Stage 2 or a human glance.
