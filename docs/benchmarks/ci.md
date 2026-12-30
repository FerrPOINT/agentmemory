# Retrieval benchmarks in CI

Run the existing benchmark harness in [Forge](https://github.com/FerrPOINT/services-base/blob/main/docs/CI_CONVENTION.md) on the exact candidate or use the local replay commands below. Save the SVG, paired scores, source IDs, dataset hashes and both commit IDs as pipeline evidence.

For PRs, use the exact base commit. For releases, use the highest stable `vX.Y.Z` tag reachable from the checkout’s first parent. Run the full comparison for release qualification or an explicit full check.

## What the bars mean

A hit requires **every gold source in the top five**. Each query sees only its own corpus. SQLite FTS5 runs alongside both revisions using the same texts, Porter stemming, an OR query and row ID to break rank ties.

| Workload | Cases | Retrieval path |
| --- | ---: | --- |
| Coding Agent Life | 15 | BM25 on the bundled sessions |
| LoCoMo | 1,534 | BM25 on whole sessions. The 281 multi-hop questions are a subset. Six non-adversarial questions lack complete session references. |
| HotpotQA | 200 | The registered `mem::search` handler on saved memories with project and agent filtering. Each supplied article is a single memory with its original title. |
| LongMemEval-S | 50 or 470 | BM25 on whole sessions. PRs use the first eight answerable questions per category in the pinned file, plus the ninth for multi-session and temporal reasoning. Full runs include all 500 questions and exclude 30 unanswerable cases from coverage. |

HotpotQA uses zero-based distractor validation rows 6000 through 6199 in [this revision](https://huggingface.co/datasets/hotpotqa/hotpot_qa/tree/1908d6afbbead072334abe2965f91bd2709910ab/distractor). Source IDs are hashed and sorted before indexing. A fresh in-memory state fixture serves each question. The measurement excludes HTTP, iii transport, vectors, graph expansion and model reranking. Finding the right articles does not establish sentence coverage or answer accuracy.

## Pull request checks

The benchmark command fails if a gold source retrieved by the base disappears from the first five distinct results for any question in these four workloads. A new gain cannot offset a lost source, even on a question where both builds found only partial evidence. Review the affected question IDs in `lostSources` in each workload’s `paired.json`. Preserve the comparisons as Forge evidence even when the check fails.

The LongMemEval-S table reports sample sizes and exact two-sided McNemar tests for complete evidence, with Bonferroni correction across scored categories. These scores describe retrieval only. Timing and statistical significance do not decide the check.

A separate in-memory fixture exercises smart search, project and agent isolation, context injection and skill ranking after a procedural consolidation pass with a fixed provider response.

## Matched passage comparison

Both AgentMemory revisions run on the same two passage sets. The chart sorts the measured and archived counts for each cutoff. Each public dataset, transformed workload and peer score set has a pinned digest. The same queries and source texts go to both builds. Reference text stays with the scorer.

| Passage set | Queries | Path |
| --- | ---: | --- |
| HotpotQA | 200 | Distractor rows 0 through 199. Saved-memory search over passages of up to 900 UTF-16 code units with sentence boundaries where possible. |
| LoCoMo | 1,531 | One workspace evidence index per conversation. Each session supplies its original messages, roles, timestamps and image captions. Three extra questions lack complete turn references even though their sessions are known. |

A hit requires all annotated text after whitespace normalization. For the first five results, the scorer joins five complete passages. For token budgets, it joins up to 100 passages in retrieval order with a newline and takes the prefix. The counter uses the [pinned Qwen3 tokenizer](https://huggingface.co/Qwen/Qwen3-0.6B/tree/c1899de289a04d12100db370d81485cdf75e47ca) without special tokens. A 200-token prefix compares the builds only.

The **Cited JSON** panel applies the same candidate packer to both HotpotQA rankings. Each gets five sources and 200 tokens for the serialized JSON, including source IDs, offsets and punctuation. Every quote must match its source at its offset. Each required sentence must occur in a quote. This controls for packing differences. Earlier releases did not have this output format. The model's instructions and question are outside this budget.

[Local peer measurements](../../website/public/comparison-runs.json) are dated, archived counts. Mem0 used local Qdrant with inference disabled. Supermemory Local 0.0.9 used chunk search and BGE-small with query rewriting and reranking off. Hindsight used chunks without fact extraction or a cross-encoder. CI does not contact these products. The artifact keeps their full settings, the older AgentMemory bars in `history.svg` and the paired outcomes in `passages.json`. Both passage sets informed development. Small leads can change across samples, especially for LoCoMo where questions share ten conversations. See the [benchmark guide](README.md) for the wider suite.

## Replay

Use Node 24, Git with full history and stable tags, and tar. Run from the repository root after installing dependencies. The public datasets download on first use and are SHA-256 checked. Choose a new output directory for every run.

```sh
node --import tsx scripts/benchmark-ci.ts --base origin/main --out eval/reports/pr-check
node --import tsx scripts/benchmark-ci.ts --full --out eval/reports/release-check
```

Inspect `paired.json` under each workload for gains, regressions and misses. Invalid receipts or incomplete runs fail the benchmark command. The matched passage charts and timing measurements remain available for review.
