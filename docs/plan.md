# PLAN — Questionnaire answering tool (`questionnaire-answerer`, TypeScript)

Fill Excel security and vendor questionnaires from the company's own Markdown documents.
Every answer cites its source. Anything not fully supported is flagged for review, never guessed.

## Decisions

| Topic | Decision | Why |
|---|---|---|
| Language | TypeScript (strict), ESM, Node ≥ 24 running `.ts` directly via native type stripping; `npm` | No build step or loader; `erasableSyntaxOnly` keeps the code runnable as-is. |
| Validation | `zod` schemas with inferred types | Runtime validation of LLM output and data crossing modules, like pydantic. |
| Excel | `exceljs`, plus a namespace normalisation step (`jszip`) before loading | The supplied files use an `x:` namespace prefix that exceljs cannot parse. After renaming it, exceljs keeps formulas, dropdowns, widths, frozen panes and fills (`tests/export-workbook.test.ts`). It re-indexes style records, which does not change how cells look. |
| LLM | `@anthropic-ai/sdk`; `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` in `.env` (`dotenv`) | Unit tests use a fake client and need no key or network. |
| Evidence | Only `knowledgebase/*.md` | The supplied knowledge base is the single source of truth for answers. |
| Eligibility | Parse each header (`Status`, `Effective`, `Reviewed`, `Replaced by`); drop non-Current docs **before** building the index | Archived text can neither be cited nor skew BM25 term weights. Excluded docs go to the trace. A missing `Status` counts as Current and is recorded as a warning. |
| Sections | Split by `##`; ID = `<file>.md#<Heading>`, e.g. `assurance-and-privacy.md#Penetration testing` | Small, citable units. The original text is kept for quote checks. |
| Retrieval | Own BM25 Okapi (same parameters and IDF floor as Python's `rank_bm25`) over eligible sections (document title + heading + text, light stemming), top-5 per question; one retry with a larger k when the LLM reports no or partial coverage | Small, deterministic and testable without a key; no dependency; ranks exactly like the Python version. |
| Citations | Section ID + exact quote | Code can verify every citation deterministically. |
| Output | Copy of the workbook; write only reserved answer cells; no new columns; new `Sources` sheet (answer, section IDs, quotes); a separate `<name>-review.xlsx` with the `Answer review` sheet; `trace.json` per run | Originals, existing sheets, formulas, formatting and dropdowns stay intact. Review signals (status, coverage, confidence, citation checks) never reach the customer's file. |
| Interface | CLI only | A review UI is a later improvement. |
| Tooling | ESLint (`typescript-eslint` strict, type-checked) + Prettier, `tsc --noEmit`, `vitest` | `npm run check` runs all four. |

## Architecture

One file per step of the implementation diagram, grouped by stage under `src/pipeline/`
(`ingestion/`, `retrieval/`, `generation/`, `verification/`, `reporting/`, `workbook/`), with
`src/pipeline/pipeline.ts` as the whole flow. The step → file table lives in [README → How it works](../README.md#how-it-works).

## Workbook layouts (verified against the files in `questionnaires/`)

| File | Layout |
|---|---|
| `vendor-questionnaire.xlsx` | Sheet `Questionnaire`, header row 1 `ID \| Question \| Answer`, **24** free-text questions `A01`–`A24`. |
| `security-questionnaire.xlsx` | Cover sheet `Read first` (keeps its `COUNTA` formula) + `Supplier review`: header row 6 starting at column B (`Ref \| Question \| Response \| Explanation`), section rows, **12** questions `B01`–`B12`, dropdown `Yes, No, Partial, Needs review` in column D, explanation in column E. |

Both files are written with an `x:` namespace prefix; `read-questionnaire.ts` normalises it before loading.

## Status rules (decided in code, never taken from the LLM as-is)

| Coverage | Citation check | Result |
|---|---|---|
| full | all valid | **Keep**: answer (`Yes`/`No` in dropdowns). Low confidence → `Check` flag. |
| partial | all valid | **Partial**: keep with a caveat in the explanation. |
| none, or any | any invalid | **Needs review**: record the gap or the citation problem. |

- A citation is valid when its section ID is among the sections **sent in the prompt** for that
  question and its quote, at least 4 words long, appears in that section's text
  (whitespace-normalised). Sent sections come only from the eligible index, so this also
  enforces "current policies only".
- The check proves provenance (the quote exists where it says), not that the quote supports the
  answer. Correctness is left to the reviewer via the `Answer review` sheet of the review workbook.
- A false premise contradicted by the evidence is answered (e.g. `No`) with the correct fact.
  A premise the evidence cannot settle → `Needs review`.
- Free-text layout: answer text in the answer cell; flagged items start with `Needs review:`.
- `Check` appears only in the review workbook; it does not change the answer cell.
- `Sources` columns (customer's copy): sheet, ref, question, answer, source, quote; sources only
  for Keep and Partial answers.
- `Answer review` columns (review workbook): sheet, ref, question, answer, status, coverage,
  confidence, section IDs, quotes, citation check result, flags, reason (why Partial / Needs review).
- `trace.json`, per question: ordered `steps` (`retriever`: k, section IDs + scores; `llm`:
  attempt, reason, sections sent, prompt size, model, raw reply), citation checks, final status.
  Per run: excluded documents and warnings.

## Known cases (verified against the knowledge base)

| Case | Expected |
|---|---|
| A17 / B08: retention after termination | Current policy: production deletion within 60 days, backups expire within a further 35 days (up to 95). The archived 30-day policy is never retrieved or cited. B08 asks "within 30 days?" → `No` with the correct fact. |
| A21 / B10: pen test + findings resolved | Test completed May 2026; findings status not stated → `Partial`. |
| A22 / B11: DPO name | Not in the knowledge base → `Needs review`. |
| A20 / B09: ISO 27001 | Knowledge base says not certified → `No`. |

## Technical standards

- `src/` with kebab-case files; `strict` plus `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`;
  no `any` (ESLint enforces it) except at the Anthropic API boundary.
- Small pure functions in the core; side effects only in I/O modules.
- zod schemas for data entering the program; functions never change the data they receive (no `readonly`).
- `vitest`; tests never use the network. The evaluation with real API calls lives in `evals/` (`npm run eval`), not in `tests/`.
- Tests work on copies of the workbooks in a temp dir (`tests/helpers/fixtures.ts`); originals are never written.
- Before every PR: `npm run check` (ESLint, Prettier check, `tsc --noEmit`, `vitest run`).
- No new dependencies without a reason in the PR.

## Phases (one branch + PR each)

File names in the phases below are the ones used at the time. After phase 7 the files were
renamed after the diagram steps (see Architecture); the behaviour did not change.

### 0. Setup and plan
- [x] `package.json`, `package-lock.json`, strict `tsconfig.json`, ESLint, Prettier, vitest
- [x] Workbook-copy fixtures, smoke tests, exceljs round-trip test on both layouts
- [x] `.env.example`, `.gitignore`; `references/` no longer tracked
- [x] `npm run check` passes
- [x] `PLAN.md` and `CLAUDE.md` describe the 9-file architecture

### 1. Models (`models.ts`)
- [x] `Question`, `Section`, `Citation`, `Draft`, `CitationCheck`, `Answer`
- [x] Enums for coverage, confidence, status and flags
- [x] Tests: validation rejects unknown enum values and malformed drafts

### 2. Read workbooks (`workbook.ts`)
- [x] Normalise the `x:` namespace prefix before loading (move it from the round-trip test)
- [x] Detect the question sheet and header row by labels (`ID`/`Ref`, `Question`, `Answer`/`Response`, `Explanation`)
- [x] Skip cover sheets and section rows (non-anchor merged cells read as empty); read dropdown options from data validation
- [x] Tests: vendor → 24 free-text questions; security → 12 questions with options and explanation cell
- [x] Clear error when no question sheet is found

### 3. Knowledge base and retrieval (`knowledge-base.ts`, `retrieval.ts`)
- [x] Parse header metadata; exclude non-Current docs before indexing; warn on missing `Status`
- [x] Split by `##` into `Section`s with IDs
- [x] BM25 with lowercase, punctuation stripping, stopwords (negations kept) and light stemming; default k = 5
- [x] Tests: archived policy is not indexed; expected section(s) in top-k for 35 of 36 questions (A23 has no relevant section)

### 4. Draft and verify (`llm.ts`, `generation.ts`, `verification.ts`)
- [x] `LLMClient` interface and `AnthropicClient` (structured outputs, refusal fallbacks); fake client in `tests/fakes.ts`
- [x] Prompt with ONLY the retrieved sections and a JSON schema (section IDs and dropdown options as enums); draft parsing and the repair prompt
- [x] Citation check against sent sections; status rules
- [x] Tests: full, partial, missing, invalid quote, quote from a section not sent, archived trap

### 5. Export and pipeline (`workbook.ts` writing, `pipeline.ts`)
- [x] Write reserved cells of a copy; add `Answer review` (plus a Reason column); write `trace.json`
- [x] One repair attempt on an invalid draft; retry once with a larger k (10) when coverage is none; model errors become Needs review
- [x] Tests: reopen the copy; `COUNTA` formula and data validations intact; originals byte-identical
- [x] Work around an exceljs bug that writes overlapping validation ranges (`compactValidations`)

### 6. CLI (`cli.ts`, started by `main.ts`)
- [x] `questionnaire-answerer answer <file.xlsx>... --kb knowledgebase/ --out output/ [--k N] [--model M]` (`npm run answer -- …`); client built in `buildLlmClient()`
- [x] End-to-end tests of `run()` and the CLI on both layouts with the fake client; input and configuration errors (including missing credentials) exit 2
- [x] `main.ts` entry point (loads `.env`, sets the exit code), tested as a real process; `cli.ts` keeps no start-up code

### 7. Evaluation
- [x] Golden set of 20 hand-written questions not in the supplied questionnaires, with expected status, dropdown value, sections, verbatim anchors and importance (`evals/golden-set.json`)
- [x] `npm run eval -- [--k N] [--model M] [--retriever R]` (`evals/run-eval.ts`) answers the golden set with Claude and writes passed / weighted score per question (`output/eval/<model>-k<k>-<retriever>/report.md`); exits 2 without credentials
- [ ] Run the live evaluation with an API key and record the results in the README
- [x] README section: how to run, design choices, known limitations

## Later improvements (out of scope for v1)

- Hybrid retrieval (BM25 + embeddings) for paraphrases such as "switch off" vs "disable"
- A second check that the quote actually supports the answer (LLM judge)
- LLM fallback for unknown workbook layouts, with user confirmation
- Parallel calls and caching for large questionnaires
- Review UI listing only flagged answers
