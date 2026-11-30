// The trace.json format is an output contract read by reviewers and tests: change it deliberately.
import { writeFile } from "node:fs/promises";

import packageJson from "../../../package.json" with { type: "json" };
import type {
  Answer,
  Evidence,
  ExcludedDocument,
  KnowledgeBase,
  Question,
  Status,
} from "../types.ts";

// A question's steps follow the span types of LLM tracing tools (LangSmith, OpenInference):
// `retriever` for an evidence search and `llm` for a model call, in the order they ran.

/** One evidence search. */
export interface RetrieverStep {
  type: "retriever";
  k: number;
  /** Sections with a score above 0, best first, so there can be fewer than k. */
  results: { sectionId: string; score: number }[];
  durationMs: number;
}

/**
 * Why a model call was made: the first draft, a redraft with more sections after "no coverage"
 * or "partial coverage", or a repair of a reply that was not valid JSON for the schema.
 */
export type LlmReason = "first" | RetryReason | "invalid_reply";

/** Why a question was searched again with more sections: its first draft had no or partial coverage. */
export type RetryReason = "no_coverage" | "partial_coverage";

/** One model call. */
export interface LlmStep {
  type: "llm";
  /** 1 for the question's first model call, then 2, 3… */
  attempt: number;
  reason: LlmReason;
  k: number;
  /** The sections sent in this call. */
  sectionIds: string[];
  /** The model that replied (a refusal fallback can differ from the run's model); null on error. */
  model: string | null;
  promptChars: number;
  durationMs: number;
  reply: string | null;
  error: string | null;
}

export type TraceStep = RetrieverStep | LlmStep;

/** A model call before `questionTrace` numbers it. */
export type LlmCall = Omit<LlmStep, "attempt">;

/** Everything needed to see why a question got its answer. */
export interface QuestionTrace {
  id: string;
  sheet: string;
  question: string;
  answerCell: string;
  /** Every search and model call for this question, in order. */
  steps: TraceStep[];
  citationChecks: { sectionId: string; quote: string; valid: boolean; reason: string | null }[];
  /** Milliseconds per stage; `draft` includes every model call and the wider retry's search. */
  timingsMs: Timings;
  status: Status;
  answer: string | null;
  explanation: string | null;
  flags: string[];
  reviewReason: string | null;
}

export interface RunTrace {
  tool: string;
  createdAt: string;
  questionnaire: string;
  model: string;
  /** `method` is the search used (bm25, langchain-bm25 or semantic). */
  retrieval: { method: string; k: number; retryK: number };
  knowledgeBase: {
    /** Changes whenever any document changes, so two runs show whether they used the same base. */
    version: string | null;
    eligibleSections: number;
    excludedDocuments: ExcludedDocument[];
    warnings: string[];
  };
  questions: QuestionTrace[];
}

export interface Timings {
  retrieve: number;
  draft: number;
  decide: number;
}

export function retrieverStep(k: number, evidence: Evidence[], durationMs: number): RetrieverStep {
  return {
    type: "retriever",
    k,
    results: evidence.map(({ section, score }) => ({
      sectionId: section.id,
      score: Math.round(score * 10_000) / 10_000,
    })),
    durationMs,
  };
}

/** Numbers the model calls 1, 2, 3… in the order they ran. */
export function questionTrace(
  question: Question,
  steps: (RetrieverStep | LlmCall)[],
  answer: Answer,
  timingsMs: Timings,
): QuestionTrace {
  let attempt = 0;
  return {
    id: question.id,
    sheet: question.sheet,
    question: question.text,
    answerCell: question.answerCell,
    steps: steps.map((step) =>
      step.type === "retriever" ? step : { ...step, attempt: ++attempt },
    ),
    citationChecks: answer.checks.map((check) => ({
      sectionId: check.citation.sectionId,
      quote: check.citation.quote,
      valid: check.valid,
      reason: check.reason,
    })),
    timingsMs,
    status: answer.status,
    answer: answer.answerValue,
    explanation: answer.explanationValue,
    flags: [...answer.flags].sort(),
    reviewReason: answer.reviewReason,
  };
}

export function runTrace(
  run: {
    /** File name of the questionnaire. */
    questionnaire: string;
    model: string;
    retriever: string;
    k: number;
    retryK: number;
    knowledgeBase: KnowledgeBase;
  },
  questions: QuestionTrace[],
  createdAt = new Date(),
): RunTrace {
  return {
    tool: `questionnaire-answerer ${packageJson.version}`,
    createdAt: createdAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
    questionnaire: run.questionnaire,
    model: run.model,
    retrieval: { method: run.retriever, k: run.k, retryK: run.retryK },
    knowledgeBase: {
      version: run.knowledgeBase.version,
      eligibleSections: run.knowledgeBase.sections.length,
      excludedDocuments: run.knowledgeBase.excluded,
      warnings: run.knowledgeBase.warnings,
    },
    questions,
  };
}

export async function writeTrace(file: string, trace: RunTrace): Promise<void> {
  await writeFile(file, `${JSON.stringify(trace, null, 2)}\n`, "utf8");
}
