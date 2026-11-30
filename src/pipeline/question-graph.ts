// One question's flow as a LangGraph state graph. Each node is one step from the pipeline
// folders; the only branch is the wider retry when the first draft has missing or partial coverage.
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";

import type { EvidenceRetriever } from "./retrieval/retrieve-evidence.ts";
import type { LLMClient } from "./generation/claude-client.ts";
import { draftAnswer, noEvidenceResult, type DraftResult } from "./generation/draft-answer.ts";
import { validateCitations } from "./verification/validate-citations.ts";
import { decideStatus, needsReview } from "./verification/decide-status.ts";
import {
  questionTrace,
  retrieverStep,
  type LlmCall,
  type QuestionTrace,
  type RetrieverStep,
  type RetryReason,
} from "./reporting/write-trace.ts";
import { Coverage, type Answer, type Evidence, type Question, type Status } from "./types.ts";

/** Sections sent on the one retry when the first draft finds no or partial coverage. */
export const RETRY_K = 10;

export interface QuestionGraphDeps {
  retrieveEvidence: EvidenceRetriever;
  llm: LLMClient;
  k: number;
  onRetry?: (k: number, reason: RetryReason) => void;
}

type StageTimings = Record<"retrieve" | "draft" | "decide", number>;

const QuestionState = Annotation.Root({
  question: Annotation<Question>,
  evidence: Annotation<Evidence[]>,
  drafted: Annotation<DraftResult>,
  // Every search and model call is appended in order, so the trace keeps the first draft even
  // after a retry.
  steps: Annotation<(RetrieverStep | LlmCall)[]>({
    reducer: (saved, added) => [...saved, ...added],
    default: () => [],
  }),
  answer: Annotation<Answer>,
  trace: Annotation<QuestionTrace>,
  // Milliseconds spent in each stage, merged as nodes finish.
  timings: Annotation<StageTimings, Partial<StageTimings>>({
    reducer: (saved, added) => ({ ...saved, ...added }),
    default: () => ({ retrieve: 0, draft: 0, decide: 0 }),
  }),
});

type State = typeof QuestionState.State;

/** Builds the graph for one run; `deps` holds what the nodes need but the state should not carry. */
export function buildQuestionGraph({ retrieveEvidence, llm, k, onRetry }: QuestionGraphDeps) {
  return (
    new StateGraph(QuestionState)
      // [retrieval]
      .addNode("retrieve", async ({ question }: State) => {
        const started = performance.now();
        const evidence = await retrieveEvidence(question.text, k);
        const ms = since(started);
        return { evidence, steps: [retrieverStep(k, evidence, ms)], timings: { retrieve: ms } };
      })
      // [generation]
      .addNode("draft", async ({ question, evidence }: State) => {
        const started = performance.now();
        // With no section there is nothing to cite, so the question needs review without a call.
        const drafted =
          evidence.length === 0
            ? noEvidenceResult()
            : await draftAnswer(llm, question, evidence, k);
        return { drafted, steps: drafted.calls, timings: { draft: since(started) } };
      })
      // [retrieval] + [generation]: search once more with RETRY_K sections and redraft only if
      // that returns more sections. A failed retry keeps the first draft and its evidence, and so
      // does a retry that loses coverage (a partial first draft is not replaced by "none").
      .addNode("retryWider", async ({ question, evidence, drafted, timings }: State) => {
        const started = performance.now();
        // The conditional edge only routes here when the first draft has a retry reason.
        const reason = retryReasonFor(drafted.draft?.coverage) ?? "no_coverage";
        onRetry?.(RETRY_K, reason);
        const moreEvidence = await retrieveEvidence(question.text, RETRY_K);
        const search = retrieverStep(RETRY_K, moreEvidence, since(started));
        if (moreEvidence.length <= evidence.length) {
          return { steps: [search], timings: { draft: timings.draft + since(started) } };
        }
        const retry = await draftAnswer(llm, question, moreEvidence, RETRY_K, reason);
        const lostCoverage =
          reason === "partial_coverage" && retry.draft?.coverage === Coverage.None;
        const kept = retry.draft && !lostCoverage ? { drafted: retry, evidence: moreEvidence } : {};
        return {
          ...kept,
          steps: [search, ...retry.calls],
          timings: { draft: timings.draft + since(started) },
        };
      })
      // [verification]
      .addNode("decide", ({ question, evidence, drafted }: State) => {
        const started = performance.now();
        const answer = drafted.draft
          ? decideStatus(
              question,
              drafted.draft,
              validateCitations(
                drafted.draft,
                evidence.map(({ section }) => section),
              ),
            )
          : // No usable draft (model error or two invalid replies), so the answer needs review.
            needsReview(question, drafted.error ?? "No usable draft from the model.");
        return { answer, timings: { decide: since(started) } };
      })
      // [reporting]
      .addNode("record", (state: State) => ({
        trace: questionTrace(state.question, state.steps, state.answer, state.timings),
      }))
      .addEdge(START, "retrieve")
      .addEdge("retrieve", "draft")
      // The path map lists both targets, so the drawn graph shows only these two branches.
      .addConditionalEdges(
        "draft",
        ({ drafted }: State) =>
          retryReasonFor(drafted.draft?.coverage) && k < RETRY_K ? "retryWider" : "decide",
        ["retryWider", "decide"],
      )
      .addEdge("retryWider", "decide")
      .addEdge("decide", "record")
      .addEdge("record", END)
      .compile()
  );
}

export interface QuestionGraphResult {
  answer: Answer;
  trace: QuestionTrace;
  status: Status;
}

/** Runs one question through the graph. */
export async function runQuestionGraph(
  question: Question,
  deps: QuestionGraphDeps,
): Promise<QuestionGraphResult> {
  const { answer, trace } = await buildQuestionGraph(deps).invoke({ question });
  return { answer, trace, status: answer.status };
}

function since(started: number): number {
  return Math.round(performance.now() - started);
}

/** The retry a first draft earns: none when it is fully covered or there was no draft. */
function retryReasonFor(coverage: Coverage | undefined): RetryReason | undefined {
  if (coverage === Coverage.None) return "no_coverage";
  if (coverage === Coverage.Partial) return "partial_coverage";
  return undefined;
}
