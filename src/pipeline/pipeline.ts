import path from "node:path";

// Imports follow the order of the steps below.
import { readQuestionnaire } from "./workbook/read-questionnaire.ts";
import { loadKnowledgeBase } from "./ingestion/load-knowledge-base.ts";
import { DEFAULT_K, type EvidenceRetriever } from "./retrieval/retrieve-evidence.ts";
import { createRetriever, type RetrieverName } from "./retrieval/create-retriever.ts";
import type { LLMClient } from "./generation/claude-client.ts";
// Steps 3a-3e (retrieve, draft, validate, decide, trace) run as a LangGraph graph.
import { RETRY_K, runQuestionGraph } from "./question-graph.ts";
import { exportReview, exportWorkbook } from "./workbook/export-workbook.ts";
import {
  runTrace,
  writeTrace,
  type QuestionTrace,
  type RetryReason,
} from "./reporting/write-trace.ts";
import { Status, type Answer, type Question } from "./types.ts";

export { RETRY_K };

export interface QuestionResult {
  answer: Answer;
  trace: QuestionTrace;
}

export type QuestionnaireSummary = Awaited<ReturnType<typeof runPipeline>>;

/** Progress for whoever runs the pipeline: a terminal, a log or a job status. */
export type ProgressEvent =
  | { stage: "start"; question: Question; position: number; total: number }
  | { stage: "retrying"; question: Question; k: number; reason: RetryReason }
  | { stage: "done"; question: Question; status: Status; durationMs: number };
export type OnProgress = (event: ProgressEvent) => void;

/**
 * Writes `<name>-answered.xlsx` (for the customer), `<name>-review.xlsx` (for the reviewer) and
 * `<name>-trace.json` to `outDir`; the original is never modified.
 */
export async function runPipeline(
  questionnaire: string,
  kbDir: string,
  outDir: string,
  llm: LLMClient,
  k = DEFAULT_K,
  onProgress?: OnProgress,
  retriever: RetrieverName = "bm25",
) {
  // ---- 1. [workbook] Read the questionnaire
  const questions = await readQuestionnaire(questionnaire);

  // ---- 2. [ingestion] Load the knowledge base
  const knowledgeBase = await loadKnowledgeBase(kbDir);

  // [retrieval] The evidence search, chosen by name (see retrieval/create-retriever.ts).
  // Every search gets only Current sections, so none can return an archived document.
  const retrieveEvidence = await createRetriever(retriever, knowledgeBase.sections);

  // ---- 3. For each question: retrieve, draft, validate and decide (see processQuestion)
  const results: QuestionResult[] = [];
  for (const [position, question] of questions.entries()) {
    onProgress?.({ stage: "start", question, position: position + 1, total: questions.length });
    results.push(await processQuestion(question, retrieveEvidence, llm, k, onProgress));
  }
  const answers = results.map(({ answer }) => answer);

  // ---- 4. [workbook] Export the customer's workbook and the reviewer's workbook
  const files = outputFiles(questionnaire, outDir);
  const { workbook: outputWorkbook, review: reviewWorkbook, trace: traceFile } = files;
  await exportWorkbook(questionnaire, outputWorkbook, questions, answers);
  await exportReview(reviewWorkbook, questions, answers);

  // ---- 5. [reporting] Write the trace (completed Excel + trace.json)
  await writeTrace(
    traceFile,
    runTrace(
      {
        questionnaire: path.basename(questionnaire),
        model: llm.model,
        retriever,
        k,
        retryK: RETRY_K,
        knowledgeBase,
      },
      results.map(({ trace }) => trace),
    ),
  );

  return {
    questionnaire,
    outputWorkbook,
    reviewWorkbook,
    traceFile,
    answers,
    counts: countByStatus(answers),
  };
}

/** Output names come from the file name only, so two inputs with the same name collide. */
export function outputFiles(questionnaire: string, outDir: string) {
  const name = path.parse(questionnaire).name;
  return {
    workbook: path.join(outDir, `${name}-answered.xlsx`),
    review: path.join(outDir, `${name}-review.xlsx`),
    trace: path.join(outDir, `${name}-trace.json`),
  };
}

/** Runs one question through the graph in `question-graph.ts` and reports its progress. */
export async function processQuestion(
  question: Question,
  retrieveEvidence: EvidenceRetriever,
  llm: LLMClient,
  k = DEFAULT_K,
  onProgress?: OnProgress,
): Promise<QuestionResult> {
  const started = performance.now();
  const { answer, trace } = await runQuestionGraph(question, {
    retrieveEvidence,
    llm,
    k,
    onRetry: (retryK, reason) => {
      onProgress?.({ stage: "retrying", question, k: retryK, reason });
    },
  });
  const durationMs = Math.round(performance.now() - started);
  onProgress?.({ stage: "done", question, status: answer.status, durationMs });
  return { answer, trace };
}

function countByStatus(answers: Answer[]): Record<Status, number> {
  const counts: Record<Status, number> = {
    [Status.Keep]: 0,
    [Status.Partial]: 0,
    [Status.NeedsReview]: 0,
  };
  for (const answer of answers) counts[answer.status]++;
  return counts;
}
