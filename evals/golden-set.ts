// The golden set and how an answer is graded against it. Kept apart from `run-eval.ts`
// so the grading is tested offline (`tests/evals.test.ts`).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { Question, Status, type Answer } from "../src/pipeline/types.ts";

export const GOLDEN_SET_FILE = path.join(import.meta.dirname, "golden-set.json");

export const Importance = z.enum(["high", "medium", "low"]);
export type Importance = z.infer<typeof Importance>;

/** Points a passing answer earns in the weighted score. */
export const WEIGHT: Record<Importance, number> = { high: 3, medium: 2, low: 1 };

const STATUSES = Object.values(Status);

/** One hand-written question with its expected outcome. */
export const GoldenQuestion = z.strictObject({
  id: z.string().min(1),
  question: z.string().min(1),
  /** Dropdown values, or `null` for a free-text question. */
  options: z.array(z.string().min(1)).nullable(),
  /** Statuses accepted for this question; the first is the preferred one (a confusion-matrix row). */
  expectedStatus: z.array(z.enum(Status)).min(1),
  /** Dropdown values accepted, or `null` when there is no dropdown. */
  expectedOption: z.array(z.string().min(1)).nullable(),
  /** The right answer in words, for the person reading the report. Not graded by code. */
  expectedAnswer: z.string().min(1),
  /** Sections a Keep or Partial answer must cite, one per part of the question. */
  sections: z.array(z.string().min(1)),
  /** Verbatim passages from the knowledge base that prove the expected answer. */
  anchors: z.array(z.string().min(1)),
  importance: Importance,
  /** Why the question is there, e.g. the trap it tests. */
  note: z.string(),
});
export type GoldenQuestion = z.infer<typeof GoldenQuestion>;

export async function loadGoldenSet(file = GOLDEN_SET_FILE): Promise<GoldenQuestion[]> {
  const raw: unknown = JSON.parse(await readFile(file, "utf8"));
  return z.array(GoldenQuestion).parse(raw);
}

/**
 * The golden question as the pipeline sees a workbook row. The cells are placeholders:
 * the eval never writes a workbook.
 */
export function toQuestion(golden: GoldenQuestion, row: number): Question {
  return Question.parse({
    id: golden.id,
    sheet: "Golden set",
    text: golden.question,
    answerCell: `B${String(row)}`,
    explanationCell: golden.options ? `C${String(row)}` : null,
    options: golden.options,
  });
}

/** How one answer compares with its golden question. `null` means "not checked". */
export interface Grade {
  id: string;
  importance: Importance;
  expectedStatus: Status[];
  status: Status;
  statusOk: boolean;
  optionOk: boolean | null;
  /** Expected sections without a valid citation; checked only for Keep and Partial answers. */
  missingSections: string[];
  passed: boolean;
}

export function grade(
  golden: GoldenQuestion,
  answer: Pick<Answer, "status" | "answerValue" | "checks">,
): Grade {
  const statusOk = golden.expectedStatus.includes(answer.status);
  const optionOk = golden.expectedOption
    ? golden.expectedOption.includes(answer.answerValue ?? "")
    : null;
  const cited = new Set(
    answer.checks.filter((check) => check.valid).map((check) => check.citation.sectionId),
  );
  // A Needs review answer claims nothing, so it has nothing to cite.
  const missingSections =
    answer.status === Status.NeedsReview ? [] : golden.sections.filter((id) => !cited.has(id));
  return {
    id: golden.id,
    importance: golden.importance,
    expectedStatus: golden.expectedStatus,
    status: answer.status,
    statusOk,
    optionOk,
    missingSections,
    passed: statusOk && optionOk !== false && missingSections.length === 0,
  };
}

export interface Totals {
  passed: number;
  /** Answers whose status is among the accepted ones, whatever else is wrong. */
  statusCorrect: number;
  total: number;
  weighted: number;
  maxWeighted: number;
}

export function totals(grades: Grade[]): Totals {
  const passed = grades.filter((g) => g.passed);
  return {
    passed: passed.length,
    statusCorrect: grades.filter((g) => g.statusOk).length,
    total: grades.length,
    weighted: passed.reduce((sum, g) => sum + WEIGHT[g.importance], 0),
    maxWeighted: grades.reduce((sum, g) => sum + WEIGHT[g.importance], 0),
  };
}

export interface RunInfo {
  model: string;
  k: number;
  retriever: string;
  date: string;
}

/**
 * Rows: the preferred expected status. Columns: the status given. A count off the diagonal
 * can still be accepted, e.g. Partial for a question that accepts Keep or Partial.
 */
export function confusionMatrix(grades: Grade[]): Record<Status, Record<Status, number>> {
  const row = () => Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
  const matrix = Object.fromEntries(STATUSES.map((s) => [s, row()])) as Record<
    Status,
    Record<Status, number>
  >;
  for (const g of grades) {
    const preferred = g.expectedStatus[0];
    if (preferred) matrix[preferred][g.status] += 1;
  }
  return matrix;
}

/** Per preferred expected status: answers with an accepted status, and how many there were. */
export function statusAccuracy(
  grades: Grade[],
): { status: Status; correct: number; total: number }[] {
  return STATUSES.map((status) => {
    const group = grades.filter((g) => g.expectedStatus[0] === status);
    return { status, correct: group.filter((g) => g.statusOk).length, total: group.length };
  });
}

/**
 * Folder for one run's report, named after its settings, e.g. `claude-opus-5-5-k8`. Characters
 * unsafe in a folder name become "-". Running the same settings again overwrites that folder.
 */
export function runFolderName(model: string, k: number, retriever?: string): string {
  return [model, `k${String(k)}`, retriever]
    .filter(Boolean)
    .join("-")
    .replace(/[^A-Za-z0-9._-]+/g, "-");
}

/** The fields of an answer the report reads. */
export type GradedAnswer = Pick<Answer, "status" | "answerValue" | "explanationValue" | "checks">;

/** One row per question, the totals, and the expected vs given answer for each failure. */
export function renderReport(
  run: RunInfo,
  results: { golden: GoldenQuestion; answer: GradedAnswer }[],
): string {
  const grades = results.map(({ golden, answer }) => grade(golden, answer));
  const t = totals(grades);
  const matrix = confusionMatrix(grades);
  const mark = (ok: boolean | null) => (ok === null ? "–" : ok ? "✓" : "✗");
  const rows = grades.map(
    (g) =>
      `| ${g.id} | ${g.importance} | ${g.expectedStatus.join(" / ")} | ${g.status} | ` +
      `${mark(g.optionOk)} | ${g.missingSections.join(", ") || "–"} | ${mark(g.passed)} |`,
  );
  const failures = results
    .filter((_, i) => grades[i]?.passed === false)
    .flatMap(({ golden, answer }) => {
      const given = [answer.answerValue, answer.explanationValue].filter(Boolean).join(" — ");
      return [
        `### ${golden.id} (${golden.importance})`,
        "",
        `- **Question:** ${golden.question}`,
        `- **Expected:** ${golden.expectedAnswer}`,
        `- **Given (${answer.status}):** ${given || "(empty)"}`,
        ...(golden.note ? [`- **Note:** ${golden.note}`] : []),
        "",
      ];
    });
  return [
    "# Golden set evaluation",
    "",
    `Model: ${run.model} | retriever: ${run.retriever} | k: ${String(run.k)} | ${run.date}`,
    "",
    `**Passed: ${String(t.passed)}/${String(t.total)}** | ` +
      `Status correct: ${String(t.statusCorrect)}/${String(t.total)} | ` +
      `Weighted: ${String(t.weighted)}/${String(t.maxWeighted)} (high 3, medium 2, low 1)`,
    "",
    "## Status accuracy (by preferred expected status)",
    "",
    "| Expected | Correct |",
    "|---|---|",
    ...statusAccuracy(grades).map(
      (a) => `| ${a.status} | ${String(a.correct)}/${String(a.total)} |`,
    ),
    "",
    "## Confusion matrix (rows: preferred expected status, columns: status given)",
    "",
    `| | ${STATUSES.join(" | ")} |`,
    `|---${"|---".repeat(STATUSES.length)}|`,
    ...STATUSES.map(
      (expected) =>
        `| ${expected} | ${STATUSES.map((given) => String(matrix[expected][given])).join(" | ")} |`,
    ),
    "",
    "## Questions",
    "",
    "| ID | Importance | Expected status | Status | Option | Missing citations | Passed |",
    "|---|---|---|---|---|---|---|",
    ...rows,
    "",
    ...(failures.length > 0 ? ["## Failures", "", ...failures] : []),
  ].join("\n");
}
