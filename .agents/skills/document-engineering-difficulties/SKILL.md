---
name: document-engineering-difficulties
description: Concisely records non-trivial engineering difficulties, root causes, concrete failure examples, and architectural lessons in the repository's engineering case study (e.g. docs/ENGINEERING_CASE_STUDY.md) whenever a significant technical bottleneck, data-quality bug, ranking/retrieval failure, or design trade-off is uncovered or resolved.
---
# Document Engineering Difficulties

Use this skill whenever you uncover, diagnose, or resolve a non-trivial engineering difficulty (e.g., retrieval/ranking failure, data pipeline bug, performance bottleneck, unexpected third-party API behavior, or fragile heuristic vs. principled fix).

## Procedure

1. **Locate the target doc:**
   - Prefer `docs/ENGINEERING_CASE_STUDY.md` (look for or append to an `Engineering Difficulties & Lessons Learned` section).
   - If the repository has no `docs/ENGINEERING_CASE_STUDY.md`, look for an existing architecture/postmortem/lessons doc under `docs/` or create `docs/ENGINEERING_CASE_STUDY.md`.
2. **Keep every entry concise (<= 10 lines):**
   Write a tight subsection (`### <N.M> <Short Problem Title>`) containing only:
   - **Symptom (with 1 concrete example & numbers):** Exact query/input, observed failure, or measured metric.
   - **Root Cause(s):** The underlying technical reason (not surface symptoms).
   - **Lesson & Path Forward:** What worked short-term (if applicable), why heuristics fall short, and the principled fix or trade-off.
3. **Stay grounded in verified facts:**
   - Only record metrics, IDs, timings, and examples observed directly from code, logs, or queries—never fabricate numbers.
   - Do not rewrite unrelated sections of the document; append cleanly and avoid duplicating existing entries.
