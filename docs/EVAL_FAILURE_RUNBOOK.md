# DishMap Continuous Evaluation — Failure Response Runbook

This runbook defines the exact triage, root-cause diagnosis, remediation, and verification steps to take whenever any DishMap evaluation gate, live drift check, index release gate, or production canary fails or emits a soft warning.

---

## 0. Quick Triage Decision Matrix

| Signal / Alert | Workflow / Command | Hard Gate or Soft Warn | Immediate Action | Jump To |
| :--- | :--- | :--- | :--- | :--- |
| Red PR check: `CI & Offline Eval Gate` | `.github/workflows/ci-eval.yml` | **Hard (blocks merge)** | Do not merge PR; reproduce locally in `< 30s` at `$0`. | [§1 Loop 1](#1-loop-1--pr-offline-gate-failures-ci-evalyml) |
| Red PR check: `PR Live Prompt & Retrieval Eval` | `.github/workflows/pr-prompt-eval.yml` | **Hard (blocks merge on prompt/retrieval PRs)** | Reproduce `eval:drift` & `eval --current-only` locally with `--max-budget-usd 0.20`. | [§2.2–2.3](#22-stage-b-30-pair-bedrock-drift-failure-evaldrift) |
| GitHub Issue labeled `eval-regression` | `.github/workflows/live-eval.yml` | **Hard (weekly live)** | Download Step Summary & `dashboard.html` artifact; classify drift vs code vs DB vs IAM. | [§2 Loop 2](#2-loop-2--weekly-live-llm--real-db-eval-failures-live-evalyml) |
| `[publish] BLOCKED` on S3 index upload | `indexer gate` / `indexer publish` | **Hard (blocks S3 push)** | Do not pass `--force`; fix index artifact or investigate counterfactual retrieval diff. | [§3 Loop 3](#3-loop-3--index-artifact-release-gate-blocked-indexer-gate--publish) |
| GitHub Issue labeled `canary-outage` | `.github/workflows/canary.yml` | **Hard (prod outage)** | Check live `/api/health` immediately; inspect EC2 via AWS SSM; rollback if bad deploy. | [§4 Loop 4](#4-loop-4--production-canary-outage--online-judge-warnings) |
| `Online LLM-as-Judge (4C)` soft warning | `live-eval.yml` / `eval:online-judge` | **Soft (advisory)** | Run `eval:mine`, inspect lowest-scoring real searches, promote high-signal regressions to datasets. | [§4.3 Online Judge & Mining](#43-online-llm-as-judge-4c-soft-warnings--evalmine-clusters) |
| Auto-opened PR `eval/qrels-update` | `live-eval.yml` | **Informational** | Spot-check newly cached `0`- and `3`-grade entries in `tier0-qrels.json`, then squash-merge. | [§5 Policy](#5-baseline-qrels--issue-hygiene-policy) |

---

## 1. Loop 1 — PR Offline Gate Failures (`ci-eval.yml`)

Reproduce the entire PR gate locally (`$0`, no AWS credentials needed):

```bash
npm run typecheck
npm run test
(cd indexer && npm test)
npm run build
npm run eval:tier0:ci
npm run eval:search:ci
```

### 1.1 Tier 0 Fixture Closed-World FP Leak (`> 0%`), Tier-Ordering, or Abstention Violation
- **What failed:** `confirmedFalsePositiveRatePct > 0`, `tierOrderViolations > 0`, or `abstentionViolations > 0` in `server/src/eval/runTier0Eval.ts`. In `--fixture` mode, every dish placed in `confirmed_menu` is graded against the exhaustive closed-world `FIXTURE_CLOSED_WORLD_GROUND_TRUTH` set, so **any** unexpected dish (even one unlisted in `falsePositiveTraps`) triggers `closed-world:unexpected-dish`.
- **Inspect:** Re-run with `--only <case-id>` to see the exact dish and trap hit:
  ```bash
  npm run eval:tier0 -- --fixture --only tier0-sup-cua
  ```
- **Common root causes & fixes:**
  1. **Fail-closed regression:** Unjudged vector/OR candidates leaked into `confirmed_menu`. Verify `server/src/services/localMenuIndex.ts` only rescues Pass 1A/1B strict-AND hits on omission and defaults all other unjudged candidates to `'reject'`.
  2. **Ranking order regression:** `similar_dish` ranked ahead of `confirmed_menu`. Check the sort comparator in `localMenuIndex.ts` and `shared/sortRestaurants.ts`.
  3. **Abstention leak:** Absent query (`zanzibari urojo mix`) matched relaxed OR / vector tail. Confirm Stage B / fail-closed gating rejects unmatched candidates.

### 1.2 Baseline Ratchet Regression (Recall / Confirmed Volume / MRR@5 / NDCG@5 Drop, or Per-Case Regression)
- **What failed:** `server/src/eval/compare.ts` detected a metric drop beyond threshold (e.g., `expectedSignalRecallPct` drop `> 0%`, `totalConfirmedRestaurants` drop `> 0`, per-case `confirmedCount` drop, `mrrAt5`/`ndcgAt5` drop `> 0.05` with `idealDcg` normalized against known relevant count, or a previously passing case flipped to `FAIL`).
- **Actions:**
  1. Inspect the GFM delta table in the GitHub Actions Step Summary or local output.
  2. Fix the retrieval/scoring regression in `localMenuIndex.ts` or `dishExpander.ts`.
  3. **Only if you intentionally added/edited eval cases** in `tier0Dataset.ts` (and manually verified 0% closed-world FP, 100% recall, and sane top-1 rankings), refresh the committed baseline in the same PR:
     ```bash
     npm run eval:tier0 -- --fixture --update-baseline src/eval/baselines/tier0-fixture.baseline.json
     ```
     Never update the baseline to mask an unexplained metric drop.

### 1.3 SearchEngine End-to-End Replay Failure (`eval:search:ci`)
- **What failed:** `server/src/eval/runSearchEngineEval.ts` detected a failure across non-food guards, progressive radius auto-widening (`2 → 5 → 10 → 15 mi`), Keep-and-Backfill venue deduplication / `CLOSED_PERMANENTLY` fallback, or web grounding citation & dietary verification.
- **Inspect:** Re-run the specific scenario locally at `$0`:
  ```bash
  npm run eval:search -- --only <scenario-id> --strict
  ```
- **Common root causes & fixes:**
  1. **Non-food leak:** Check `isDeterministicNonFoodQuery` (`dishExpander.ts`) and Stage 1 `queryType === 'non_food'` early-exit in `searchEngine.ts`.
  2. **Duplicate venue emission:** Check `seenPlaceIds` / `seenVenues` seeding inside `handleStreamedLocalRestaurant` in `searchEngine.ts`.
  3. **Uncited confirmed claim or FP/dietary leak:** Check `finalizeGroundedEvidence` (`dishMatcher.ts`) and `isUncitedConfirmed` / `failsVegCheck` in `verifier.ts`.

### 1.4 Metamorphic Invariance Failure (`server/src/eval/metamorphic.test.ts`)
Run the suite directly: `npx --workspace=server vitest run src/eval/metamorphic.test.ts`.

| Failed Property | Likely Root Cause | Where to Fix |
| :--- | :--- | :--- |
| **1. Diacritic invariance** (`súp cua` ≈ `sup cua`) | Broken `foldVietnameseD` (`Đ`→`D`) or NFD stripping parity between index and query time. | `server/src/services/localMenuIndex.ts` (`parseLatinTerms`), `server/src/utils/text.ts` |
| **2. Punctuation invariance** (`tso's`, `tom-yum`, `crab&asparagus`) | Query parser stripped separators instead of splitting tokens like SQLite `unicode61`. | `server/src/services/localMenuIndex.ts` (`parseLatinTerms`) |
| **3. Radius monotonicity** (`confirmed(10mi) ⊇ confirmed(5mi)`) | Candidate cap (`STAGE_B_MAX_SIGNATURES = 40` or `maxRestaurants`) evicted an inner-radius hit when outer candidates flooded RRF. | `server/src/services/localMenuIndex.ts` (RRF / candidate pool cap / distance tie-break) |
| **4. Modifier non-collapse** (`with quail egg`, `open late`) | Modifier stripping failed before FTS5 Pass 1A, causing strict AND to require literal modifier words on the menu. | `server/src/services/dishExpander.ts` (`extractModifiersFromQuery`, `stripHoursModifiers`) |
| **5. Abstention** (absent dish returns `> 0`) | Relaxed OR / vector tail bypassed Stage B fail-closed guard. | `server/src/services/localMenuIndex.ts` |
| **6. Cache-mode isolation** (`hyde:` vs `raw:`) | Cache key dropped mode discriminator or overwrote `canonical_title` in `hyde_cache`. | `server/src/services/localMenuIndex.ts`, `server/src/db/cache.ts` |

### 1.5 Warm Stage B Cache Hit `< 100%` or Stage B Omissions `> 0%`
- **What failed:** The warm pass still invoked Bedrock (`warmUsedBedrock = true`), 0 non-abstention queries exercised Stage B (fail-closed `0%`), or Stage B returned fewer verdicts than requested.
- **Actions:**
  1. Check `stageBQueryKey` normalization and `computeDishSignatureHash` determinism in `localMenuIndex.ts`.
  2. Verify every Stage B candidate ID maps cleanly back to `signatureHash` in `parseStageBVerdictsResponse` (`server/src/services/bedrock.ts`).

---

## 2. Loop 2 — Weekly Live LLM & Real-DB Eval Failures (`live-eval.yml` & `pr-prompt-eval.yml`)

When `live-eval.yml` fails, it opens or comments on an **`eval-regression`** GitHub Issue and uploads `dashboard.html` + `eval-history.jsonl` as workflow artifacts (and syncs them to `s3://dishmap-menu-index-236553837104/eval/`). Every weekly run passes `--compare-history "$PWD/eval-results/eval-history.jsonl"` to ratchet against the latest passing S3 run in addition to enforcing absolute `hardMin` floors. PRs touching `server/src/services/{bedrock,dishExpander,localMenuIndex}.ts` also trigger `.github/workflows/pr-prompt-eval.yml` (`eval:drift` + `eval --current-only`, capped at `$0.20`/suite) pre-merge.

**First step for every `eval-regression` issue:** Inspect the failed step logs and Step Summary:
```bash
gh run list -R tuenghile/restaurant_picker --workflow live-eval.yml --limit 5
gh run view <RUN_ID> -R tuenghile/restaurant_picker --log-failed | tail -200
```

### 2.1 AWS OIDC or S3 Pull Failure (`pull_s3` / `Configure AWS credentials`)
- **Symptom:** `Not authorized to perform sts:AssumeRoleWithWebIdentity`, `AccessDenied`, or unexpected S3 error on `eval-history.jsonl`.
- **Actions:**
  1. Verify `live-eval.yml` ran on `--ref main` (`DishMapGitHubEvalRole` is restricted to `refs/heads/main`). For `pr-prompt-eval.yml`, verify the PR is from the same repository and uses the dedicated read-only `DishMapGitHubPrEvalRole` via `AWS_PR_EVAL_ROLE_ARN`.
  2. Verify `DishMapGitHubEvalRole` trust policy includes **both** the GitHub immutable subject and standard subject formats per [`deploy/iam/github-actions-eval-oidc-trust.json`](../deploy/iam/github-actions-eval-oidc-trust.json) (and [`deploy/iam/github-actions-pr-eval-oidc-trust.json`](../deploy/iam/github-actions-pr-eval-oidc-trust.json) for `DishMapGitHubPrEvalRole`).
  3. Confirm `AWS_EVAL_ROLE_ARN` matches `arn:aws:iam::236553837104:role/DishMapGitHubEvalRole` (`s3:ListBucket` + `s3:GetObject` + `s3:PutObject` on `eval/*`) and `AWS_PR_EVAL_ROLE_ARN` matches `arn:aws:iam::236553837104:role/DishMapGitHubPrEvalRole` (`bedrock:InvokeModel` + read-only `s3:GetObject` on `eval/eval-history.jsonl`).
  4. Note: `live-eval.yml` guards S3 history re-upload on `steps.pull_s3.outcome == 'success'`, so a failed S3 pull will never clobber `eval-history.jsonl`.

### 2.2 Stage B 30-Pair Bedrock Drift Failure (`eval:drift`)
- **Hard gate:** `agreementPct < 90%` OR `rejectFlippedToExact > 0`. (**Soft warn:** `90%–96%`.)
- **Reproduce locally:**
  ```bash
  npm run eval:drift -- --strict --max-budget-usd 0.25
  ```
- **Actions:**
  1. Check the **Mismatches** table in the output:
     - **If `reject` flipped to `exact` (highest priority):** This means false-positive traps (e.g., `Cuatro Quesos`, `Sopes`, `Pad Thai`) can now enter production `confirmed_menu`. Tighten the Stage B rubric/examples in `classifyDishCandidatesListwise` (`server/src/services/bedrock.ts`).
     - **If `exact` ↔ `similar` boundary drifted across multiple pairs with NO recent code change:** This indicates **silent Bedrock model drift** on `BEDROCK_EXPAND_MODEL_ID` (`us.anthropic.claude-haiku-4-5-20251001-v1:0`) or fallback to `BEDROCK_FAST_MODEL_ID` (`us.amazon.nova-2-lite-v1:0`). Check `model` column in the mismatch table to see if Haiku throttled and fell back to Nova.
     - **If Haiku fell back to Nova due to throttling/outage:** Re-run `live-eval.yml` once to confirm whether transient; if persistent, adjust Stage B retry/backoff or test an alternate Bedrock model via `BEDROCK_EXPAND_MODEL_ID`.
  2. Never loosen `reject` labels in `stageBDriftDataset.ts` to make a drifted model pass.

### 2.3 Layer 1 Query & Vibe Expander Failure (`runEval.ts --current-only`)
- **Hard gate:** `validJsonPct < 100%`, `vibePromptLeaks > 0`, `queryTypeAccPct < 85%` (or drops `> 5%` vs baseline), or `judgeAvg < 4.0` (or drops `> 0.30` vs baseline).
- **Reproduce locally:**
  ```bash
  npm run eval -- --current-only --strict --max-budget-usd 0.25
  ```
- **Actions:**
  1. Inspect **Current Pipeline Weak/Failed Layer 1 Cases** in the report.
  2. **Prompt leak (`vibePromptLeaks > 0`):** A few-shot example dish leaked into an unrelated vibe (e.g., `laksa` or `spicy miso ramen` appearing for `"i want something stinky"`). Remove or diversify the leaking example in `buildExpansionPrompt` (`server/src/services/dishExpander.ts`).
  3. **Invalid JSON (`validJsonPct < 100%`):** Inspect raw model output; check whether `maxTokens` (900) truncated JSON or model wrapped output in unexpected prose/markdown.
  4. **Judge unavailable (`judgeAvg = 0`):** Confirm Bedrock access to `deepseek.v3.2` / `us.anthropic.claude-sonnet-4-6`.

### 2.4 Tier 0 Real-DB Failure (`eval:tier0 --db ... --qrels ...`)
- **Hard gates (enforced both against absolute `hardMin` floors and against the latest passing S3 `eval-history.jsonl` baseline):**
  - `confirmedFalsePositiveRatePct > 0%`
  - `tierOrderViolations > 0` or `abstentionViolations > 0`
  - `warmStageBCacheHitRatePct < 100%` (fails closed at `0%` if 0 non-abstention queries hit Stage B)
  - `stageBOmissionRatePct > 5%` (warn `> 0%`)
  - `expectedSignalRecallPct < 80%` OR drops `> 3%` vs baseline (warn `< 85%` or drop `1–3%`)
  - `totalConfirmedRestaurants < 50` OR drops below `75%` of baseline (warn `< 88%`), plus per-case `confirmedCount` collapse (`-> 0` or `< 50%` of baseline when baseline `>= 3`)
  - `mrrAt5 < 0.75`, `ndcgAt5 < 0.70`, `qrelsPrecisionAt5 < 0.75`, or `qrelsNdcgAt10 < 0.65` — OR drops `> 0.05` vs baseline (warn `0.02–0.05`)
  - `warmLatencyP95Ms > 2.0x` baseline (warn `> 1.35x`)
- **Reproduce locally on the exact production DB:**
  ```bash
  aws s3 cp s3://dishmap-menu-index-236553837104/scc-menus-compact.db /tmp/scc-menus-compact.db
  npm run eval:tier0 -- --db /tmp/scc-menus-compact.db --only <failing-case-id>
  ```
- **Targeted remediation by failure type:**
  - **Confirmed FP Trap Hit (e.g., Issue #8: `sup cua with quail egg` matching non-súp-cua items):**
    1. Check whether the restaurant/dish was approved by Stage B (`exact`) OR rescued via Pass 1A/1B strict-AND after a Stage B omission/failure.
    2. If Stage B approved it: add the failing `(query, dish)` pair to `stageBDriftDataset.ts` and harden the Stage B prompt in `server/src/services/bedrock.ts` (for modifier queries, ensure Stage B checks the *core dish*, not just the modifier word like `"quail egg"`).
    3. If strict-AND rescued it: inspect `parseLatinTerms` / modifier stripping in `localMenuIndex.ts` to see why a wrong dish matched strict AND.
    4. If the dish row itself is mis-extracted/corrupt in SQLite: fix in `indexer/` and rebuild/re-gate the DB.
  - **Warm Stage B Cache Hit `< 100%` (e.g., Issue #8: `72.7%`):**
    1. Check which queries triggered `warmUsedBedrock = true` in the per-query table.
    2. Common causes: (a) a query's Stage B call omitted candidates on cold pass (omitted signatures aren't persisted, so warm pass re-calls Bedrock for them!), (b) `stageBQueryKey` differed between read and write, or (c) `warmCasesWithStageB` hit a cold/warm candidate-set mismatch (e.g., non-deterministic SQLite tie-break order pushing different signatures into the 40-signature cap).
    3. Fix the underlying caching/determinism bug in `localMenuIndex.ts` — do NOT lower the `100%` cache hit target.
  - **Stage B Omission Rate `> 5%`:**
    1. Check whether `STAGE_B_MAX_SIGNATURES` (40) or `maxTokens` in `classifyDishCandidatesListwise` (`bedrock.ts`) is causing truncated responses on long dish descriptions.
    2. Trim candidate snippet length or raise `maxTokens` ceiling in `bedrock.ts`.
  - **Pooled `qrels` Precision@5 or NDCG@10 Drop:**
    1. Check whether the drop came from newly returned **unlisted false positives** (good catch by `2B`!) or a noisy frontier judge grade.
    2. Inspect the newly added entries in `server/src/eval/qrels/tier0-qrels.json` (or the `eval/qrels-update` PR diff). If a real false positive slipped through, fix Stage B and add it to `falsePositiveTraps` in `tier0Dataset.ts`. If the judge clearly misgraded a valid Bay Area dish, manually correct the entry's `grade`/`reason` in `tier0-qrels.json` (setting `judgeModel: "human-override"`) and commit via PR.
  - **Warm p95 Latency `> 2.0x` Baseline:**
    1. Verify SQLite index size, `PRAGMA cache_size`, and whether `ANALYZE`/`VACUUM` ran during `indexer compact`.
    2. Profile whether latency came from FTS5 query fanout, `Int8Array` cosine scan chunking, or unexpected warm Bedrock calls.

### 2.5 Budget Cap Exceeded (`BedrockBudgetExceededError`)
- **Symptom:** Runner aborts with `Bedrock budget cap exceeded: spent $X >= max $Y`.
- **Actions:**
  1. Note that `qrelsJudge.ts` already saves all previously paid grades in `finally` before exiting — no judge spend is wasted.
  2. Check if a cache miss loop, high retry/fallback rate, or large uncached `qrels` bootstrap caused the spike.
  3. For one-off bootstrapping (e.g., after adding 10+ new queries to `tier0Dataset.ts`), re-run `live-eval.yml` via `workflow_dispatch` with `-f max_budget_usd=1.00`, then return to the `$0.50` default.

---

## 3. Loop 3 — Index Artifact Release Gate Blocked (`indexer gate` / `publish`)

`indexer publish` refuses to upload a candidate `scc-menus-compact.db` to S3 whenever any structural or counterfactual retrieval gate fails.

### 3.1 Structural Gate Failures (`$0`, `< 5s`)

| Failure Message | Remediation Commands (run from `indexer/` with Node 22 LTS) |
| :--- | :--- |
| `SQLite PRAGMA quick_check failed` / `FTS5 index incomplete` | Re-run `node dist/cli.js compact --db <work.db> --out <new.db>` (rebuilds both `dishes_fts` and `dishes_fts_cjk`, runs `ANALYZE` + `VACUUM`). |
| `unquarantined wrong-city / out-of-bounds restaurant(s)` | Inspect with `node dist/cli.js audit-geo --db <work.db>`, quarantine with `node dist/cli.js audit-geo --db <work.db> --quarantine`. For out-of-bounds `lat`/`lng` rows outside SCC (`36.85..37.55`, `-122.25..-121.15`), verify or purge bad coordinates in `<work.db>`, then re-compact. |
| `Duplicate dish rate > 0.5%` | Run `node dist/cli.js dedupe --db <work.db>` then re-compact. |
| `vibe_cues coverage < 98%` | Run `node dist/cli.js enrich --db <work.db> --max-budget <usd>`, then `embed`, then re-compact. |
| `Embedding coverage < 99%` | Run `node dist/cli.js embed --db <work.db> --max-budget <usd>`, then re-compact. |
| `Golden coverage < required` | Check `missingGoldenNames` in the gate report; re-run `resolve`/`crawl`/`extract` with `--golden-only`, then `enrich`, `embed`, and `compact`. |

### 3.2 Counterfactual 2×2 A/B Retrieval Failures (`--prod <current.db>`)
- **Failure:** Candidate DB introduced `> 0` confirmed FP traps OR dropped `expectedSignalRecallPct` by `> 1` query compared to prod DB (soft warn if `mrrAt5` dropped `> 0.03`).
- **Why this matters:** Both DBs were scored by the **exact same `server/` retrieval code**, isolating the regression strictly to the new data/crawl/enrichment/embeddings.
- **Actions:**
  1. Run side-by-side Tier 0 diffs on the regressed queries:
     ```bash
     npm run eval:tier0 -- --db <prod.db> --only <query>
     npm run eval:tier0 -- --db <candidate.db> --only <query>
     ```
  2. Check whether a key restaurant lost dishes during re-crawl (e.g., WAF/timeout), whether `enrich` degraded `vibe_cues`/`canonical_concept`, or whether new noisy dishes need extraction filtering.
  3. Fix in `indexer/`, re-compact, and re-run `node dist/cli.js publish --candidate <new.db> --prod <current.db> --max-budget-usd 0.50 --dry-run`.
  4. **Rule on `--force`:** Never use `--force` for FP traps or wrong-city rows. Only use `--force` in an emergency rollback/hotfix with a documented follow-up issue.

### 3.3 Local Runtime Trap (`no such module: fts5`)
- Ensure you invoke `indexer` with **Node 22 LTS** (`node -v` → `v22.x`). Some Homebrew Node 23 builds compile `node:sqlite` without SQLite FTS5 enabled.

---

## 4. Loop 4 — Production Canary Outage & Online Judge Warnings

### 4.1 `canary-outage` Issue — `/api/health` Failing
- **Immediate check from your terminal:**
  ```bash
  curl -i https://dishmap-50-112-93-136.sslip.io/api/health
  ```
- **Diagnose on EC2 (`i-097c6f8a89623e58b`, SSH closed — use AWS SSM Session Manager):**
  ```bash
  aws ssm start-session --target i-097c6f8a89623e58b --region us-west-2
  ```
  Inside the SSM session:
  ```bash
  sudo systemctl status dishmap caddy --no-pager
  sudo journalctl -u dishmap -n 100 --no-pager
  free -m && df -h
  curl -fsS http://127.0.0.1:3001/api/health | jq .
  ```
- **Common causes & fixes:**
  1. **`localIndex.enabled: false` or `0 restaurants`:** Check `/opt/dishmap/.env` has `LOCAL_MENU_DB_S3_URI=s3://dishmap-menu-index-236553837104/scc-menus-compact.db` and `USE_AWS_IAM_ROLE=true`, check `DishMapEc2InstanceProfile` S3 read permissions, and check `/opt/dishmap/data/scc-menus-compact.db`. Restart with `sudo systemctl restart dishmap`.
  2. **OOM / Disk full on `t4g.small` (2 GB RAM):** Check `dmesg | grep -i oom`, check `/opt/dishmap/data/cache.db*` size (run WAL checkpoint/prune if bloated), check `df -h` for leftover `.tmp` downloads.
  3. **TLS / Reverse proxy failure (`502` / connection refused):** Check `sudo journalctl -u caddy -n 50 --no-pager` and restart Caddy if needed.
  4. **Bad code deploy:** Roll back to the previous known-good commit on EC2 (`git checkout <prev-sha> && npm ci && npm run build && sudo systemctl restart dishmap`) per [`docs/ROLLOUT_PLAN.md`](./ROLLOUT_PLAN.md).

### 4.2 `canary-outage` Issue — SSE Probe Failing (`/api/health` OK)
- **Inspect which probe failed:** Check the Step Summary table in the failed `canary.yml` run (`canary-sup-cua`, `canary-xlb`, `canary-vibe-comfort-broth`).
- **Common causes & fixes:**
  1. **`searchSource` changed from `local_index` to `live_pipeline` (and timed out or returned 0 confirmed):** Local SQLite DB failed to open or coverage bounds broke. Check `dishmap` logs via SSM.
  2. **Bedrock auth / throttling error:** Verify `DishMapEc2InstanceProfile` still has `bedrock:InvokeModel` and check `journalctl -u dishmap` for `ThrottlingException` / `AccessDeniedException`.
  3. **Corrupt `cache.db`:** Stop `dishmap`, move `/opt/dishmap/data/cache.db*` aside as backup, and restart `dishmap` (recreates a fresh WAL `cache.db` cleanly).
- **Verify recovery:** Re-run the canary workflow — a passing run automatically closes the open `canary-outage` GitHub Issue:
  ```bash
  gh workflow run canary.yml -R tuenghile/restaurant_picker --ref main
  ```

### 4.3 Online LLM-as-Judge (`4C`) Soft Warnings & `eval:mine` Clusters
- **Trigger:** `avgRelevanceGrade < 2.0/3` or `irrelevantRatePct > 15%` in weekly `live-eval.yml`, or periodic review of real user telemetry.
- **Weekly triage workflow:**
  1. Pull and cluster the last 14 days of real-world telemetry failures:
     ```bash
     npm run eval:mine -- \
       --s3-bucket dishmap-menu-index-236553837104 \
       --days 14 \
       --out /tmp/mined-draft-cases.json
     ```
  2. Categorize the top clusters by priority signals (`zero-confirmed`, `15s-reformulated`, `stage-b-omissions`, `widened`, `zero-clicks`):
     - **Wrong dish / false positive in `topDishes`:** Add a new case (with `falsePositiveTraps`) to `server/src/eval/tier0Dataset.ts` and a `(query, dish)` pair to `stageBDriftDataset.ts`, then fix Stage B / FTS5.
     - **True menu coverage gap (dish exists in Bay Area, missing from index):** Queue the target area/restaurants in `indexer/` for the next crawl wave.
     - **Tokenization / synonym gap (dish exists in index, missed by FTS5):** Add a `punctuation_edge` / `exact_dish` case to `tier0Dataset.ts` + `metamorphic.test.ts` and update `dishExpander.ts` / `localMenuIndex.ts`.
  3. Review `/tmp/mined-draft-cases.json` manually (fill in real `expectedDishSignals` and `falsePositiveTraps`) and commit selected cases in a PR — never auto-commit unreviewed mined queries.

---

## 5. Baseline, `qrels`, & Issue Hygiene Policy

1. **Updating `server/src/eval/baselines/tier0-fixture.baseline.json`:**
   - **Allowed:** When adding/editing test cases in `tier0Dataset.ts` or legitimately improving metrics (e.g., raising recall/MRR). Always note the reason in the PR description.
   - **Forbidden:** Updating a baseline to silence a regression without understanding and fixing the root cause.
2. **Reviewing `eval/qrels-update` Auto-PRs (`server/src/eval/qrels/tier0-qrels.json`):**
   - **Why these PRs are opened:** `live-eval.yml` (`github-actions[bot]`) automatically commits newly graded `(query, dish)` relevance pairs (`0–3`) to `tier0-qrels.json` so future weekly and local `indexer gate` runs reuse them at `$0` judge cost, keep `Precision@5` / `NDCG@10` deterministic across runs, and keep grades human-auditable.
   - Spot-check any new `grade: 0` entries (potential real false positives!) and `grade: 3` entries before merging.
   - If a `grade: 0` entry is a genuine false positive in production, open/link a bug fix PR and add the dish to `falsePositiveTraps` in `tier0Dataset.ts`.
   - If you bump the grading rubric criteria in `qrelsJudge.ts`, increment `QRELS_RUBRIC_VERSION` (`v1` → `v2`).
3. **Closing `eval-regression` Issues:**
   - Keep the issue open until the root-cause PR is merged **and** a manual `gh workflow run live-eval.yml --ref main` run passes all hard gates — `live-eval.yml` will automatically close the open `eval-regression` issue on recovery.
4. **Closing `canary-outage` Issues:**
   - Let `canary.yml` auto-close the issue on a green verification run rather than closing manually before verifying production recovery.
