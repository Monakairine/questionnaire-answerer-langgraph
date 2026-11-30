/** `runPipeline()` end to end on both layouts with the question-routed fake client. */
import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect } from "vitest";

import { LLMError } from "../../src/pipeline/generation/claude-client.ts";
import { NO_EVIDENCE } from "../../src/pipeline/generation/draft-answer.ts";
import { Status, type Question } from "../../src/pipeline/types.ts";
import {
  RETRY_K,
  processQuestion,
  runPipeline,
  type ProgressEvent,
} from "../../src/pipeline/pipeline.ts";
import { DEFAULT_K, type Bm25Retriever } from "../../src/pipeline/retrieval/retrieve-evidence.ts";
import type {
  LlmStep,
  QuestionTrace,
  RetrieverStep,
  RunTrace,
} from "../../src/pipeline/reporting/write-trace.ts";
import { REVIEW_SHEET, SOURCES_SHEET } from "../../src/pipeline/workbook/export-workbook.ts";
import { loadWorkbook } from "../../src/pipeline/workbook/read-questionnaire.ts";
import { QuestionRoutedFakeLLMClient, draftReply } from "../helpers/fakes.ts";
import {
  KNOWLEDGEBASE_DIR,
  questionById,
  suppliedRetriever,
  suppliedQuestions,
  test,
} from "../helpers/fixtures.ts";

const NONE = draftReply("Not stated in the provided documents.", "none");

const B08 = draftReply(
  "No",
  "full",
  [
    [
      "data-retention.md#Termination",
      "Customer documents, saved AI drafts and workflow records are deleted from " +
        "production within 60 days of subscription termination.",
    ],
  ],
  {
    explanation: "Production deletion takes up to 60 days; backups expire within a further 35.",
    premiseIssue: "The question assumes 30 days; the current policy is 60 days.",
  },
);
const B09 = draftReply(
  "No",
  "full",
  [["assurance-and-privacy.md#Certifications", "Northstar is not ISO 27001 certified."]],
  { explanation: "Not ISO 27001 certified." },
);
const B10 = draftReply(
  "Partial",
  "partial",
  [["assurance-and-privacy.md#Penetration testing", "The latest test was completed in May 2026."]],
  { explanation: "Completed May 2026; the status of findings is not stated." },
);

let retrieveEvidence: Bm25Retriever;
let questions: Map<string, Question>;
beforeAll(async () => {
  [retrieveEvidence, questions] = await Promise.all([suppliedRetriever(), suppliedQuestions()]);
});

async function cell(file: string, sheet: string, address: string): Promise<unknown> {
  return (await loadWorkbook(file)).getWorksheet(sheet)?.getCell(address).value;
}

describe("runPipeline", () => {
  test("a security run writes answers, the review workbook and the trace", async ({
    securityWorkbook,
    tmpDir,
  }) => {
    const llm = new QuestionRoutedFakeLLMClient({ B08: [B08], B09: [B09], B10: [B10] }, NONE);

    const summary = await runPipeline(securityWorkbook, KNOWLEDGEBASE_DIR, tmpDir, llm);

    expect(summary.outputWorkbook).toBe(`${tmpDir}/security-questionnaire-answered.xlsx`);
    expect(summary.reviewWorkbook).toBe(`${tmpDir}/security-questionnaire-review.xlsx`);
    expect(summary.counts).toEqual({ Keep: 2, Partial: 1, "Needs review": 9 });

    const workbook = await loadWorkbook(summary.outputWorkbook);
    const sheet = workbook.getWorksheet("Supplier review");
    expect(["D17", "D18", "D19"].map((a) => sheet?.getCell(a).value)).toEqual([
      "No",
      "No",
      "Partial",
    ]);
    expect(sheet?.getCell("D20").value).toBe("Needs review"); // B11, DPO
    expect(sheet?.getCell("E17").text).toContain("Premise: The question assumes 30 days");

    const trace = JSON.parse(await readFile(summary.traceFile, "utf8")) as RunTrace;
    expect(trace.model).toBe("fake-model");
    expect(trace.knowledgeBase.excludedDocuments).toEqual([
      {
        doc: "data-retention-2025-archived.md",
        status: "Superseded",
        replacedBy: "data-retention.md",
      },
    ]);
    const byId = new Map(trace.questions.map((entry) => [entry.id, entry]));
    expect(byId.size).toBe(12);
    const b08 = byId.get("B08");
    expect(b08?.steps.map((step) => step.type)).toEqual(["retriever", "llm"]);
    expect(searches(b08)[0]?.results[0]?.sectionId).toBe("data-retention.md#Termination");
    expect(modelCalls(b08)[0]).toMatchObject({ attempt: 1, reason: "first" });
    expect(modelCalls(b08)[0]?.promptChars).toBeGreaterThan(0);
    expect(b08?.citationChecks[0]?.valid).toBe(true);
    expect(b08?.status).toBe("Keep");
  });

  test("a vendor run answers all 24 questions", async ({ vendorWorkbook, tmpDir }) => {
    const summary = await runPipeline(
      vendorWorkbook,
      KNOWLEDGEBASE_DIR,
      tmpDir,
      new QuestionRoutedFakeLLMClient({}, NONE),
    );

    expect(summary.answers).toHaveLength(24);
    expect(summary.counts[Status.NeedsReview]).toBe(24);
    expect(String(await cell(summary.outputWorkbook, "Questionnaire", "C23"))).toMatch(
      /^Needs review: /,
    ); // A22, DPO
    const copy = await loadWorkbook(summary.outputWorkbook);
    expect(copy.worksheets.map((sheet) => sheet.name)).toEqual(["Questionnaire", SOURCES_SHEET]);
    const review = await loadWorkbook(summary.reviewWorkbook);
    expect(review.worksheets.map((sheet) => sheet.name)).toEqual([REVIEW_SHEET]);
    expect(review.getWorksheet(REVIEW_SHEET)?.rowCount).toBe(25);
  });

  test("a run never writes the originals", async ({ securityWorkbook, vendorWorkbook, tmpDir }) => {
    for (const source of [securityWorkbook, vendorWorkbook]) {
      const before = await readFile(source);
      await runPipeline(
        source,
        KNOWLEDGEBASE_DIR,
        tmpDir,
        new QuestionRoutedFakeLLMClient({}, NONE),
      );
      expect(await readFile(source)).toEqual(before);
    }
  });
});

describe("processQuestion", () => {
  const answer = (ref: string, llm: QuestionRoutedFakeLLMClient, k = DEFAULT_K) =>
    processQuestion(questionById(questions, ref), retrieveEvidence, llm, k);

  test("an invalid reply gets one repair attempt", async () => {
    const llm = new QuestionRoutedFakeLLMClient({ B09: ["Yes, certified.", B09] }, NONE);

    const { answer: result, trace } = await answer("B09", llm);

    expect(result.status).toBe(Status.Keep);
    expect(modelCalls(trace).map(({ attempt, reason }) => [attempt, reason])).toEqual([
      [1, "first"],
      [2, "invalid_reply"],
    ]);
    const repairPrompt = llm.callsFor("B09")[1]?.prompt;
    expect(repairPrompt).toContain("Yes, certified.");
    expect(repairPrompt).toContain("not valid JSON");
  });

  test("two invalid replies need review", async () => {
    const llm = new QuestionRoutedFakeLLMClient({ B09: ["nope", "still nope"] }, NONE);

    const { answer: result } = await answer("B09", llm);

    expect(result.status).toBe(Status.NeedsReview);
    expect(result.answerValue).toBe("Needs review");
    expect(result.reviewReason).toBe(
      "The model did not return a valid draft after one repair attempt.",
    );
    expect(llm.callsFor("B09")).toHaveLength(2);
  });

  test("a model error needs review without stopping", async () => {
    const llm = new QuestionRoutedFakeLLMClient(
      { B09: [new LLMError("fake-model declined the request")] },
      NONE,
    );

    const { answer: result, trace } = await answer("B09", llm);

    expect(result.status).toBe(Status.NeedsReview);
    expect(result.reviewReason).toBe("Model error: fake-model declined the request");
    expect(result.explanationValue).toBe("Model error: fake-model declined the request");
    expect(modelCalls(trace)).toEqual([
      {
        type: "llm",
        attempt: 1,
        reason: "first",
        k: DEFAULT_K,
        sectionIds: searches(trace)[0]?.results.map(({ sectionId }) => sectionId),
        model: null,
        promptChars: expect.any(Number) as number,
        durationMs: expect.any(Number) as number,
        reply: null,
        error: "fake-model declined the request",
      },
    ]);
  });

  test("an unexpected error is not swallowed", async () => {
    const llm = new QuestionRoutedFakeLLMClient({}, NONE);
    llm.complete = () => Promise.reject(new TypeError("bug"));

    await expect(answer("B09", llm)).rejects.toThrow(TypeError);
  });

  test("progress events mark the retry and the end, and the trace records timings", async () => {
    const llm = new QuestionRoutedFakeLLMClient({ B11: [NONE, NONE] }, NONE);
    const events: ProgressEvent[] = [];

    const { trace } = await processQuestion(
      questionById(questions, "B11"),
      retrieveEvidence,
      llm,
      DEFAULT_K,
      (event) => events.push(event),
    );

    expect(events.map((event) => event.stage)).toEqual(["retrying", "done"]);
    expect(events[1]).toMatchObject({ stage: "done", status: Status.NeedsReview });
    for (const ms of Object.values(trace.timingsMs)) expect(ms).toBeGreaterThanOrEqual(0);
  });

  test("a question that matches no section needs review without a model call", async () => {
    const llm = new QuestionRoutedFakeLLMClient({}, NONE);
    const unrelated = {
      ...questionById(questions, "B05"),
      text: "What is Monalisa favority color?",
    };

    const { answer: result, trace } = await processQuestion(unrelated, retrieveEvidence, llm);

    expect(llm.callsFor("B05")).toHaveLength(0);
    expect(trace.steps).toEqual([
      { type: "retriever", k: DEFAULT_K, results: [], durationMs: expect.any(Number) as number },
    ]);
    expect(result.status).toBe(Status.NeedsReview);
    expect(result.reviewReason).toBe(NO_EVIDENCE);
  });

  test("no coverage retries once with more sections", async () => {
    const llm = new QuestionRoutedFakeLLMClient({ B11: [NONE, NONE] }, NONE);

    const { answer: result, trace } = await answer("B11", llm);

    const calls = llm.callsFor("B11");
    expect(calls).toHaveLength(2);
    const sections = (prompt: string | undefined) => (prompt ?? "").split("<section id=").length;
    expect(sections(calls[1]?.prompt)).toBeGreaterThan(sections(calls[0]?.prompt));
    expect(trace.steps.map(describeStep)).toEqual([
      `retriever k=${String(DEFAULT_K)}`,
      `llm 1 first k=${String(DEFAULT_K)}`,
      `retriever k=${String(RETRY_K)}`,
      `llm 2 no_coverage k=${String(RETRY_K)}`,
    ]);
    expect(result.status).toBe(Status.NeedsReview);
  });

  test("a model error during the wider retry keeps the first draft and its evidence", async () => {
    const llm = new QuestionRoutedFakeLLMClient(
      { B11: [NONE, new LLMError("retry unavailable")] },
      NONE,
    );

    const { answer: result, trace } = await answer("B11", llm, 1);

    expect(result.status).toBe(Status.NeedsReview);
    expect(result.reviewReason).toBe("The knowledge base does not answer this question.");
    expect(modelCalls(trace).map(({ k, error }) => [k, error])).toEqual([
      [1, null],
      [RETRY_K, "retry unavailable"],
    ]);
    // Both searches stay in the trace, even though the wider retry's draft was not used.
    const [first, retry] = searches(trace);
    expect(first?.results).toHaveLength(1);
    expect(modelCalls(trace)[0]?.sectionIds).toEqual(first?.results.map((r) => r.sectionId));
    expect(retry?.results.length).toBeGreaterThan(1);
  });

  test("partial coverage retries once and uses the wider draft", async () => {
    const llm = new QuestionRoutedFakeLLMClient({ B10: [B10, B10] }, NONE);

    const { trace } = await answer("B10", llm, 1);

    expect(modelCalls(trace).map(({ reason, k }) => [reason, k])).toEqual([
      ["first", 1],
      ["partial_coverage", RETRY_K],
    ]);
  });

  test("a retry that finds no coverage keeps the partial first draft", async () => {
    const llm = new QuestionRoutedFakeLLMClient({ B10: [B10, NONE] }, NONE);

    const { answer: result, trace } = await answer("B10", llm, 1);

    expect(result.coverage).toBe("partial");
    expect(result.answerValue).toBe("Partial");
    expect(modelCalls(trace).map(({ reason }) => reason)).toEqual(["first", "partial_coverage"]);
  });

  test("the retry can rescue an answer", async () => {
    const llm = new QuestionRoutedFakeLLMClient({ B09: [NONE, B09] }, NONE);

    const { answer: result, trace } = await answer("B09", llm, 1);

    expect(result.status).toBe(Status.Keep);
    expect(modelCalls(trace).map(({ reason }) => reason)).toEqual(["first", "no_coverage"]);
    expect(searches(trace)[1]?.results.length).toBeGreaterThan(1);
  });
});

function searches(trace: QuestionTrace | undefined): RetrieverStep[] {
  return (trace?.steps ?? []).filter((step): step is RetrieverStep => step.type === "retriever");
}

function modelCalls(trace: QuestionTrace | undefined): LlmStep[] {
  return (trace?.steps ?? []).filter((step): step is LlmStep => step.type === "llm");
}

function describeStep(step: RetrieverStep | LlmStep): string {
  return step.type === "retriever"
    ? `retriever k=${String(step.k)}`
    : `llm ${String(step.attempt)} ${step.reason} k=${String(step.k)}`;
}
