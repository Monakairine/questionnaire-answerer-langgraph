# questionnaire-answerer

Companies often answer long customer questionnaires about security, data handling and product capabilities. This is a TypeScript CLI, built with LangGraph and LangChain, that fills those Excel questionnaires from the Markdown documents in `knowledgebase/`. Every answer cites a knowledge-base section and an exact quote. Anything the evidence does not fully support is flagged for review instead of guessed.

## Quick start

```bash
npm install                               # Node >= 24; runs the .ts sources directly, no build step
cp .env.example .env                      # set ANTHROPIC_API_KEY (and optionally ANTHROPIC_MODEL),
                                          # or skip the key and run `ant auth login` instead
npm run answer -- questionnaires/security-questionnaire.xlsx questionnaires/vendor-questionnaire.xlsx \
  --kb knowledgebase/ --out output/
```

For each questionnaire, `output/` receives:

- **`<name>-answered.xlsx`**, for the customer: a copy of the workbook with the answer cells filled (and the explanation cells, where the layout has them), plus a **`Sources`** sheet with one row per question: the answer, the cited section IDs and the quotes. Sources are listed only for Keep and Partial answers. The original file is never modified.
- **`<name>-review.xlsx`**, for the reviewer, not the customer: an **`Answer review`** sheet with one row per question: status, coverage, confidence, cited section IDs, quotes, the citation check result, flags, and the reason for any flag. The reviewer checks the flagged answers here, fixes the customer's copy, and sends only that copy.
- **`<name>-trace.json`**: for every question, its **steps** in the order they ran, then the citation checks, the time per stage and the final decision. A step is either a `retriever` search (k, the sections found with their scores, its time) or an `llm` call (attempt number, `reason`: `first`, `no_coverage` or `partial_coverage` for the redraft with more sections, or `invalid_reply` for the repair of a malformed reply; the sections sent, prompt size, the model that replied, its raw reply and its time). The step types follow LLM tracing tools such as LangSmith and OpenInference. At the run level, it also records which search was used (`retrieval.method`), which documents were excluded and why, and the knowledge-base `version`: a sha256 of every `.md` file read, archived ones included. Editing any document gives a new version, so two traces show whether their answers came from the same knowledge base.

Options: `--k N` (sections sent per question, default 5), `--retriever bm25|langchain-bm25|semantic` (default `bm25`, see [Choosing the evidence search](#choosing-the-evidence-search)), `--model M`, `--help`. Exit code 0 on success (flagged answers are a normal outcome), 2 for bad input or configuration.

## Repository layout

```
questionnaires/   two example Excel questionnaires (inputs; never modified)
knowledgebase/    the Markdown knowledge base (the only source of evidence)
src/              the command: main.ts starts it, cli.ts parses arguments
  pipeline/       pipeline.ts (the whole flow; start here) and types.ts (shared data types)
    ingestion/    load the knowledge base
    retrieval/    rank evidence sections
    generation/   Claude client and answer drafting
    verification/ citation check and status decision
    reporting/    run trace
    workbook/     read questionnaires and export answered copies
tests/            offline tests mirroring src/; shared fakes and fixtures in tests/helpers/
evals/            evaluation of answer quality with the real Claude API (npm run eval)
docs/plan.md      decisions, status rules, known cases and the build history
output/           generated workbooks, traces and eval reports (git-ignored)
```

## How it works

```
read workbook → load knowledge base → for each question: retrieve → draft → validate → decide → export
```

| Step | File | What it guarantees |
|---|---|---|
| Read | `workbook/read-questionnaire.ts` | Finds question sheets by header labels (`ID`/`Ref`, `Question`, `Answer`/`Response`, `Explanation`), skips cover sheets and section rows, and reads dropdown options from data validation. Both layouts go through one code path. |
| Load | `ingestion/load-knowledge-base.ts` | Drops documents whose `Status` is not `Current`, or that have no `Status` header, **before indexing**, so the archived 30-day retention policy can neither be retrieved nor cited. Splits documents into `##` sections with IDs like `data-retention.md#Termination`. |
| Retrieve evidence | `retrieval/retrieve-evidence.ts` | Ranks eligible sections with BM25 (title + heading + text, light stemming, negations kept) and returns the top 5. `--retriever` picks another search through `retrieval/create-retriever.ts` (see [Choosing the evidence search](#choosing-the-evidence-search)); a hybrid search is only a commented sketch. |
| Draft | `generation/draft-answer.ts` + `generation/claude-client.ts` | Claude sees **only** the retrieved sections. The question and each section sit inside their own tags, and the system prompt tells the model to treat that text as data, not as instructions. Structured output restricts `sectionId` to those IDs and dropdown answers to the cell's options. An invalid reply gets one repair attempt; a "no coverage" or "partial coverage" draft gets one retry with k=10, and a partial draft is kept if the retry finds no coverage. |
| Validate and decide | `verification/validate-citations.ts` + `verification/decide-status.ts` | A citation is valid only if its section **was sent** and the quote, at least 4 words long, appears in it. The status is decided **in code**: full coverage (as the model reports it) + valid citations → Keep; partial → Partial; none, no citation or any invalid citation → Needs review. Low confidence adds a `Check` flag to a Keep answer, the only status that is not reviewed anyway. |
| Export | `workbook/export-workbook.ts` + `reporting/write-trace.ts` | Writes only the reserved cells of a copy, keeps formulas, styles, merges and dropdowns, adds the `Sources` sheet, and writes the separate review workbook and the trace. |
| The whole flow | `pipeline.ts` | Calls the steps above in order for every question; `cli.ts` only parses arguments and calls it, and `main.ts` loads `.env` and starts `cli.ts`. Shared data types are in `types.ts`. |

Paths in the table are relative to `src/pipeline/`. Each of those files is one box of the implementation diagram, and `pipeline.ts` (the place to start reading) calls them in the diagram's order. Only `claude-client.ts` talks to the API; everything else receives an `LLMClient`, so every behaviour is tested offline with a fake client. Data entering the program (Excel, Markdown, LLM replies) is validated with zod.

The folders follow the RAG stages: `ingestion/` prepares the knowledge base for search, `retrieval/` finds evidence for each question, `generation/` drafts the answer, and `verification/` and `reporting/` check and record it. The questionnaire is also an input, but its questions become search queries rather than indexed content, so reading and writing it lives in `workbook/`. Each step in `pipeline.ts` is tagged with its folder.

### One question as a LangGraph graph

`runPipeline()` stays a plain loop over the questions. Each question runs through a small [LangGraph](https://docs.langchain.com/oss/javascript/langgraph/overview) state graph in `question-graph.ts`, so the retry branch is an explicit edge instead of an `if` inside a function:

```mermaid
graph TD;
  start([start]) --> retrieve;
  retrieve --> draft;
  draft -. "coverage none and k < 10" .-> retryWider;
  draft -. otherwise .-> decide;
  retryWider --> decide;
  decide --> record;
  record --> finish([end]);
```

| Node | Stage | Does |
|---|---|---|
| `retrieve` | retrieval | Top k sections from the chosen search (BM25 by default) |
| `draft` | generation | Claude drafts the JSON answer (one repair attempt inside) |
| `retryWider` | retrieval + generation | Searches again with k = 10 and redrafts; keeps the first draft if the retry fails |
| `decide` | verification | Validates citations and decides Keep / Partial / Needs review |
| `record` | reporting | Builds the question's trace entry |

The graph changed no behaviour: when it replaced the plain-function version, the existing tests passed without edits, and the change only added `question-graph.test.ts`. Model calls, retrieval and status rules are the same code; LangGraph only orchestrates them. It does not provide retrieval, so the searches stay in `retrieval/`.

What LangGraph would add from here, none of it used yet: a checkpointer to resume a run after a crash, `interrupt` to pause on a Needs review answer for a human, and fan-out to answer questions in parallel. The cost is a large dependency and one more abstraction between the code and what the model sees.

#### Watching the graph in LangGraph Studio

```bash
npm run studio
```

This starts a local LangGraph server on port 2024 with the graph from `src/studio.ts`, which loads `knowledgebase/` and the Claude client from `.env`. Open `https://smith.langchain.com/studio?baseUrl=http://localhost:2024`, which needs a free LangSmith login, and run one question by giving it a `question` object in the same shape `readQuestionnaire` produces, for example:

```json
{
  "question": {
    "id": "B10",
    "sheet": "Security",
    "text": "Do you encrypt customer data at rest?",
    "answerCell": "D10",
    "explanationCell": "E10",
    "options": ["Yes", "No"]
  }
}
```

Studio highlights each node as it runs and shows the state after every step. Each run is one real Claude call. The server and the graph run on your machine, but the Studio page is hosted by LangChain and shows the state you run, including policy excerpts. Tracing to LangSmith stays off unless you set `LANGSMITH_TRACING=true` and `LANGSMITH_API_KEY`. In that case every question, evidence section and answer is sent to LangSmith, so don't turn it on for a confidential knowledge base.

To run Studio with another search, start it with `STUDIO_RETRIEVER=langchain-bm25 npm run studio` (or `semantic`).

[`docs/studio-inputs.md`](docs/studio-inputs.md) has ready-to-paste inputs: the traps from both questionnaires and the golden set, off-topic questions, prompt-injection attempts and edge cases, each with the expected outcome.

Known limitation: the CLI cannot extract the input schema with TypeScript 6, and logs `Failed to extract schema for "question"`. The graph still loads and runs, but Studio may show a plain JSON input instead of a form.

### Choosing the evidence search

Every search takes the Current sections and returns the top k with a score, so the rest of the pipeline does not change. `retrieval/create-retriever.ts` picks one by name, and the trace records it as `retrieval.method`.

| `--retriever` | What it is | Expected sections in the top 5 (35 questions) |
|---|---|---|
| `bm25` (default) | Our BM25 (`retrieval/retrieve-evidence.ts`): stopwords removed, negations kept, light stemming | 35/35 |
| `langchain-bm25` | LangChain's `BM25Retriever` (`@langchain/community`): lowercase and split on spaces only | 31/35 (misses B04, B11, A01, A02) |
| `semantic` | LangChain `MemoryVectorStore` with local embeddings (`Xenova/all-MiniLM-L6-v2` through `@huggingface/transformers`), cosine similarity | 34/35 (misses B04) |

The numbers come from an offline check against the expected sections of the 36 example questions, listed in `tests/pipeline/retrieval/retrieve-evidence.test.ts` (A23 has none); no model was called.

Differences that matter:

- **No match, no call.** Our BM25 returns nothing when a question shares no word with the knowledge base, and the question goes to Needs review without a model call. LangChain's BM25 keeps stopwords, so "What is …" matches sections through "is". Semantic search always returns k sections, so this shortcut never applies; the model and the status rules judge the weak matches instead.
- **Local model.** `semantic` downloads the model once (86 MB `model.onnx`, cached under `node_modules/@huggingface/transformers/.cache`). After that it runs offline and no policy text leaves the machine. Tests use deterministic fake embeddings and never download it.
- **Dependencies.** `@langchain/community` declares about 115 peer dependencies, and one requires `dotenv@16`, so `.npmrc` sets `legacy-peer-deps=true`. With that setting npm no longer installs peers automatically, so `vite` (for Vitest) and `@hono/node-server` (for the Studio server) are listed explicitly.

## Design choices and trade-offs

- **Workflow, not an agent.** Each question is one retrieval and one model call. The code knows exactly what the model saw, which is what makes the citation check meaningful and the output auditable. An agent with a search tool would help multi-part questions, but it would make "what did the model see?" harder to answer.
- **The model proposes, code decides.** Claude reports coverage, confidence and citations. The status comes from deterministic rules, so an answer without a valid citation, or with any invalid one, cannot be marked Keep. Keep still trusts the model's claim that its citations cover every part of the question.
- **The check proves provenance, not correctness.** It shows that each quote is at least 4 words long, comes from a current section the model was given, and appears in it word for word. It does not show that the quotes support the answer, or that every part of the answer has a quote: a Keep answer can pass every check and still state something no quote backs. That judgement is left to the reviewer, which is why the review sheet puts the answer, the quotes and the reasons side by side.
- **BM25 over embeddings, by default.** The knowledge base has 25 sections. Lexical retrieval is deterministic, needs no extra service and is easy to test: all expected sections are in the top 5 for 35 of 36 questions (A23 has none). Its weak spot is a paraphrase that shares no word with the section. Semantic search is available with `--retriever semantic` and scored 34/35 on the same check. The BM25 is a small own implementation that ranks exactly like the Python version's `rank_bm25`.
- **No new columns in the customer's sheets, and nothing internal in the customer's file.** Sources go in a separate `Sources` sheet, which is what the security workbook's cover sheet asks for ("Add source references in a separate sheet or companion file"). Status, coverage, confidence and citation checks are for the reviewer, so they go in a separate review workbook that is not sent to the customer.
- **Failures stay per question.** Refusals, truncation and transient API errors turn that question into Needs review and the run continues. Missing or bad credentials and an unknown model stop the run immediately (exit code 2).
- **exceljs, with two workarounds.** The example files use an `x:` XML namespace prefix that exceljs cannot parse, so `read-questionnaire.ts` normalises it in memory before loading. When writing, exceljs can emit overlapping data-validation ranges, so validations are grouped into non-overlapping runs first. Both are covered by tests, and the output was cross-checked with Python's openpyxl.

## Evaluation

Tests check that the code does what it should; the evaluation measures how good the model's answers are. They are kept apart: `tests/` is offline, free and deterministic, while `evals/` calls Claude, costs API credits and its score can vary between runs.

The evaluation uses a **golden set**: [`evals/golden-set.json`](evals/golden-set.json), 20 questions written by hand from the knowledge base, with the expected answer written before running the system. None of them is in the supplied questionnaires, so the score is not inflated by tuning on the questions used during development. They vary the wording ("third parties" for subprocessors, "audit logs" for audit events, a scenario instead of "24/7 support") and include traps:

- **H07 / H09:** recovery targets and a 99.9% availability target that are not contractual guarantees;
- **H16:** a question about the archived 2025 retention policy, which is not used as evidence (Needs review);
- **H05 / H20:** the DPO's address and employee background checks, which the knowledge base does not cover (Needs review);
- **H18 / H19:** answers that depend on the plan or on when a breach is confirmed.

Each question has the accepted statuses, the dropdown value(s) for the 6 dropdown questions, the sections a Keep or Partial answer must cite, **anchors** (verbatim passages that prove the expected answer) and an **importance** (high for traps). A test checks that every anchor is still word for word in its section. The idea of anchors and importance comes from Legora's public [BAR tax case](https://github.com/legora-oss/legora-bar-tax-case).

```bash
npm run check                                       # lint, format, typecheck and the offline tests, no network
npm run eval                                        # 20 real Claude calls with the defaults
npm run eval -- --k 8 --model claude-opus-5-5       # same golden set, other settings
npm run eval -- --retriever semantic                # other evidence search
```

An answer **passes** when its status is accepted, its dropdown value is right, and it validly cites every expected section (a Needs review answer cites nothing). The facts in the answer text are not graded by code: matching words rejects correct paraphrases, so `expectedAnswer` is shown next to the given answer for each failure, for a person to judge. Each run writes to a folder named after its settings, `output/eval/<model>-k<k>-<retriever>/` (e.g. `output/eval/claude-opus-5-5-k8-semantic/`), so runs with different settings sit side by side; running the same settings again overwrites its folder. The report (`report.md`) shows the model, retriever, k, passed questions, status correct, a weighted score (high 3, medium 2, low 1), status accuracy and a confusion matrix by expected status (it shows whether the system guesses where it should say Needs review), and one row per question; `traces.json` keeps the full traces. The model varies between runs, so repeat a setting before drawing a conclusion. Without usable credentials the command stops with exit code 2. The grading (`evals/golden-set.ts`) is tested offline in `tests/evals.test.ts`.

## Known limitations

- **Layouts:** detection relies on header labels; a questionnaire with different labels is rejected with a clear error rather than guessed.
- **Retrieval:** the default search is lexical, with a crude stemmer. `semantic` uses a small general-purpose embedding model, and the two are not combined: there is no hybrid search or reranking.
- **Citation check:** verifies provenance, not entailment, and not that every part of the answer is cited. Quotes under 4 words are rejected, since short phrases appear in many sections.
- **Workbook fidelity:** exceljs re-indexes style records (cells look the same, but the file is not byte-identical apart from the answers) and does not preserve every Excel feature (e.g. some charts, pivot tables, macros); the supplied files use none of them. The output has been checked with openpyxl, not opened in Microsoft Excel.
- **Running from source:** the command runs as `node src/main.ts` (through `npm run answer`) with Node's type stripping. There is no installable `bin` command; publishing as a package would need a build step and a `bin` entry.
- **Throughput:** questions are answered one at a time, with no caching.

## What I would improve next

- Hybrid retrieval (merging the BM25 and semantic rankings that already exist), or an agentic search step for multi-part questions.
- A second check that each quote actually supports the answer (an LLM judge), reported separately from provenance.
- Recording live responses so the demo can replay offline; prompt caching and parallel calls for large questionnaires.
- An LLM fallback for unknown layouts, with user confirmation; a review UI that lists only flagged answers.
- Using the security workbook's `Customer priority` column to order the review workbook.
