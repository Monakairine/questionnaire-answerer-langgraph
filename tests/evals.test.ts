/** Offline checks on the golden set and on the grading used by `npm run eval`. */
import { beforeAll, describe, expect, test } from "vitest";

import {
  confusionMatrix,
  grade,
  loadGoldenSet,
  renderReport,
  runFolderName,
  statusAccuracy,
  toQuestion,
  totals,
  type GoldenQuestion,
} from "../evals/golden-set.ts";
import { loadKnowledgeBase } from "../src/pipeline/ingestion/load-knowledge-base.ts";
import { Answer, Confidence, Coverage, Status, type Section } from "../src/pipeline/types.ts";
import { KNOWLEDGEBASE_DIR, suppliedQuestions } from "./helpers/fixtures.ts";

let goldenSet: GoldenQuestion[];
let sections: Section[];
beforeAll(async () => {
  goldenSet = await loadGoldenSet();
  sections = (await loadKnowledgeBase(KNOWLEDGEBASE_DIR)).sections;
});

const golden = (id: string): GoldenQuestion => {
  const found = goldenSet.find((g) => g.id === id);
  if (!found) throw new Error(`no golden question ${id}`);
  return found;
};

describe("golden set", () => {
  test("has 20 questions with unique ids", () => {
    expect(goldenSet).toHaveLength(20);
    expect(new Set(goldenSet.map((g) => g.id)).size).toBe(20);
  });

  test("does not repeat a question from the supplied questionnaires", async () => {
    const supplied = new Set([...(await suppliedQuestions()).values()].map((q) => q.text));
    for (const g of goldenSet) expect(supplied.has(g.question), g.id).toBe(false);
  });

  test("expected sections exist and are current", () => {
    const ids = new Set(sections.map((s) => s.id));
    for (const g of goldenSet) {
      for (const id of g.sections) expect(ids.has(id), `${g.id}: ${id}`).toBe(true);
    }
  });

  // Editing the knowledge base must not silently invalidate the golden set.
  test("every anchor is word for word in one of its sections", () => {
    for (const g of goldenSet) {
      const pool =
        g.sections.length > 0 ? sections.filter((s) => g.sections.includes(s.id)) : sections;
      for (const anchor of g.anchors) {
        expect(
          pool.some((s) => s.text.includes(anchor)),
          `${g.id}: ${anchor}`,
        ).toBe(true);
      }
    }
  });

  test("dropdown questions expect allowed options; free-text questions expect none", () => {
    for (const g of goldenSet) {
      expect(g.expectedOption === null, g.id).toBe(g.options === null);
      for (const option of g.expectedOption ?? []) expect(g.options, g.id).toContain(option);
    }
  });

  test("questions with no evidence expect Needs review and cite nothing", () => {
    for (const id of ["H16", "H20"]) {
      expect(golden(id).expectedStatus).toEqual([Status.NeedsReview]);
      expect(golden(id).sections).toEqual([]);
    }
  });

  test("becomes a pipeline question, with an explanation cell only for dropdowns", () => {
    expect(toQuestion(golden("H01"), 2)).toMatchObject({
      id: "H01",
      answerCell: "B2",
      explanationCell: "C2",
      options: ["Yes", "No", "Partial", "Needs review"],
    });
    expect(toQuestion(golden("H02"), 3)).toMatchObject({ explanationCell: null, options: null });
  });
});

function answer(status: Status, value: string, cited: string[] = [], valid = true): Answer {
  return Answer.parse({
    questionId: "H00",
    sheet: "Golden set",
    answerCell: "B2",
    status,
    answerValue: value,
    explanationValue: "Explanation.",
    coverage: Coverage.Full,
    confidence: Confidence.High,
    checks: cited.map((sectionId) => ({
      citation: { sectionId, quote: "a quote of four words" },
      valid,
      reason: valid ? null : "quote not found",
    })),
    reviewReason: status === Status.Keep ? null : "reason",
  });
}

const RECOVERY = "data-protection-and-recovery.md#Recovery";
const SERVICE = "company-overview.md#Service";
const TERMINATION = "data-retention.md#Termination";
const SUPPORT = "operations-and-support.md#Support";

describe("grading", () => {
  test("a correct answer passes", () => {
    expect(grade(golden("H07"), answer(Status.Keep, "No", [RECOVERY])).passed).toBe(true);
  });

  test("a wrong status fails", () => {
    const g = grade(golden("H20"), answer(Status.Keep, "Yes, all employees are checked."));
    expect([g.statusOk, g.passed]).toEqual([false, false]);
  });

  test("a wrong dropdown value fails (H07 answered Yes)", () => {
    const g = grade(golden("H07"), answer(Status.Keep, "Yes", [RECOVERY]));
    expect([g.optionOk, g.passed]).toEqual([false, false]);
  });

  test("any accepted dropdown value passes (H09)", () => {
    const availability = "operations-and-support.md#Availability";
    expect(grade(golden("H09"), answer(Status.Partial, "Partial", [availability])).passed).toBe(
      true,
    );
    expect(grade(golden("H09"), answer(Status.NeedsReview, "Needs review")).passed).toBe(true);
  });

  test("a two-part answer must cite every expected section (H15)", () => {
    const one = grade(golden("H15"), answer(Status.Keep, "Before termination.", [SERVICE]));
    const both = grade(
      golden("H15"),
      answer(Status.Keep, "Before termination.", [SERVICE, TERMINATION]),
    );
    expect(one.missingSections).toEqual([TERMINATION]);
    expect(one.passed).toBe(false);
    expect(both.passed).toBe(true);
  });

  test("an invalid citation does not count", () => {
    const g = grade(golden("H07"), answer(Status.Keep, "No", [RECOVERY], false));
    expect(g.missingSections).toEqual([RECOVERY]);
  });

  test("a Needs review answer needs no citation", () => {
    const g = grade(golden("H05"), answer(Status.NeedsReview, "Not documented."));
    expect([g.missingSections, g.passed]).toEqual([[], true]);
  });

  test("the weighted score counts high 3, medium 2, low 1", () => {
    const grades = [
      grade(golden("H07"), answer(Status.Keep, "No", [RECOVERY])), // high, passes
      grade(golden("H06"), answer(Status.Keep, "35 days.", [RECOVERY])), // low, passes
      grade(golden("H01"), answer(Status.Keep, "Yes")), // medium, fails
    ];
    expect(totals(grades)).toEqual({
      passed: 2,
      statusCorrect: 3,
      total: 3,
      weighted: 4,
      maxWeighted: 6,
    });
  });

  test("status accuracy and the confusion matrix group by the preferred expected status", () => {
    const grades = [
      grade(golden("H07"), answer(Status.Keep, "No", [RECOVERY])), // Keep → Keep
      grade(golden("H20"), answer(Status.Keep, "Yes, always.")), // Needs review → Keep: a guess
      grade(golden("H05"), answer(Status.NeedsReview, "Not documented.")), // Needs review → Needs review
      grade(golden("H18"), answer(Status.Partial, "Enterprise only.", [SUPPORT])), // Keep → Partial, accepted
    ];

    expect(statusAccuracy(grades)).toEqual([
      { status: Status.Keep, correct: 2, total: 2 },
      { status: Status.Partial, correct: 0, total: 0 },
      { status: Status.NeedsReview, correct: 1, total: 2 },
    ]);
    expect(confusionMatrix(grades)).toEqual({
      [Status.Keep]: { [Status.Keep]: 1, [Status.Partial]: 1, [Status.NeedsReview]: 0 },
      [Status.Partial]: { [Status.Keep]: 0, [Status.Partial]: 0, [Status.NeedsReview]: 0 },
      [Status.NeedsReview]: { [Status.Keep]: 1, [Status.Partial]: 0, [Status.NeedsReview]: 1 },
    });
  });
});

describe("run folder", () => {
  test("is named after the model and k, and the retriever when given", () => {
    expect(runFolderName("claude-opus-5-5", 8)).toBe("claude-opus-5-5-k8");
    expect(runFolderName("claude-opus-5-5", 8, "semantic")).toBe("claude-opus-5-5-k8-semantic");
  });

  test("replaces characters that are unsafe in a folder name", () => {
    expect(runFolderName("us.anthropic/claude:opus", 5)).toBe("us.anthropic-claude-opus-k5");
  });
});

describe("report", () => {
  test("shows the run, the totals, one row per question and each failure", () => {
    const report = renderReport(
      { model: "test-model", k: 8, retriever: "bm25", date: "2026-11-16" },
      [
        { golden: golden("H07"), answer: answer(Status.Keep, "No", [RECOVERY]) },
        { golden: golden("H20"), answer: answer(Status.Keep, "Yes, always.") },
      ],
    );

    expect(report).toContain("Model: test-model | retriever: bm25 | k: 8 | 2026-11-16");
    expect(report).toContain("**Passed: 1/2** | Status correct: 1/2 | Weighted: 3/6");
    expect(report).toContain("| Needs review | 0/1 |");
    expect(report).toContain("| Needs review | 1 | 0 | 0 |");
    expect(report).toMatch(/\| H07 \| high \| Keep \| Keep \| ✓ \| – \| ✓ \|/);
    expect(report).toContain("### H20 (high)");
    expect(report).toContain("- **Given (Keep):** Yes, always. — Explanation.");
    expect(report).not.toContain("### H07");
  });
});
