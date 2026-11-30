@AGENTS.md

# Claude Code guide for `questionnaire-answerer` (TypeScript)

The plan, decisions and phase checklist live in [docs/plan.md](docs/plan.md). Work one phase at a time,
each on its own branch and PR, and tick its checklist items in the same PR.

## Commands

```bash
npm install                      # install runtime + dev dependencies (Node >= 24)
npm test                         # unit tests, no network
npm run eval -- [--k N] [--model NAME] [--retriever R]   # golden-set evaluation with the real Anthropic API (costs credits)
npm run lint                     # ESLint (typescript-eslint strict, type-checked)
npm run format                   # Prettier
npm run typecheck                # tsc --noEmit
npm run check                    # lint + format check + typecheck + tests
npm run answer -- questionnaires/<file.xlsx>... --kb knowledgebase/ --out output/
```

Before opening a PR, `npm run check` must pass.

## Setup

- Copy `.env.example` to `.env` and set `ANTHROPIC_API_KEY` (and optionally `ANTHROPIC_MODEL`). Never commit `.env` or print the key.
- Output files go to `output/` (git-ignored).
- Node runs `.ts` files directly (type stripping): import with the `.ts` extension and use only
  erasable syntax (no `enum`, `namespace` or parameter properties).

## Architecture

One file per step of the implementation diagram, grouped by stage under `src/pipeline/`:
`ingestion/`, `retrieval/`, `generation/`, `verification/`, `reporting/` and `workbook/` (Excel
read and export). `src/pipeline/pipeline.ts` is the whole flow and the place to start reading;
shared types are in `src/pipeline/types.ts`. Only `cli.ts` and `main.ts` stay directly in `src/`. The step → file table is in
[README → How it works](README.md#how-it-works); keep it there and nowhere else.

- Only `claude-client.ts` talks to the API; everything else receives an `LLMClient`, so tests use the fake.
- Only `pipeline.ts` connects the steps; `cli.ts` only calls `runPipeline()`.
- `main.ts` is the command's entry point: it loads `.env` and calls `main()` in `cli.ts`, which has no start-up code.
- Vocabulary: question → evidence (retrieved sections) → draft → citation check → answer → trace.

## Workbook layouts

Both live in `questionnaires/`.

- `vendor-questionnaire.xlsx`: sheet `Questionnaire`, header row 1, 24 free-text questions (A01–A24).
- `security-questionnaire.xlsx`: `Read first` cover (keep its `COUNTA` formula) + `Supplier review`,
  header row 6 from column B, section rows, 12 questions (B01–B12), dropdown in D, explanation in E.
- Both use an `x:` XML namespace prefix that exceljs cannot read; normalise it before loading.

## Rules

- Evidence comes only from `knowledgebase/`. Never answer from other files or model knowledge.
- Never write to the original workbooks. Tests use the copy fixtures in `tests/helpers/fixtures.ts`.
- Write only to reserved answer/explanation cells. No new columns. Keep sheets, formulas, formatting and data validations.
- Status is decided in code from coverage, the citation check and confidence, never taken from the LLM as-is.
- A citation is valid only if its section ID is among the sections sent in the prompt and its quote, at least 4 words long, is found in that section.
- When unsure, the result is `Needs review` with a reason. Never fill a gap from model knowledge.
- If the plan conflicts with the data or is ambiguous, stop and ask.

## Code style

- `strict` TypeScript (plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`). No `any`
  except at the Anthropic API boundary.
- Small functions; keep side effects (files, network) in the read/load/export/write files and `claude-client.ts`.
- A function never changes the data it receives; return new values instead. No `readonly` or `Object.freeze`.
- Shared data types live in `types.ts` as a zod schema and a type with the same name (`Question.parse()` / `Question`). Use zod where data enters (Excel, Markdown, LLM replies); plain interfaces are fine elsewhere.
- camelCase field names everywhere, including the JSON the LLM is asked to return.
- No new dependencies without a reason in the PR description.

## Tests

- `tests/` mirrors `src/`, folders included (`tests/pipeline/retrieval/retrieve-evidence.test.ts`); shared fakes and fixtures are in `tests/helpers/`.
- `evals/` is not a test suite: it measures answer quality on the golden set with the real API (`golden-set.json`, `golden-set.ts`, `run-eval.ts`). Keep grading logic in `golden-set.ts` and test it offline in `tests/evals.test.ts`.
- Unit tests must not use the network. Use the fake client in `tests/helpers/fakes.ts`.
- Workflow changes exercise both layouts and the known cases in docs/plan.md: archived policy and false
  premise (A17/B08), partial evidence (A21/B10), missing evidence (A22/B11), explicit "No" (A20/B09).
- Name tests after the behaviour: `test("archived policy is not indexed", …)`.
