// The status is decided here, in code; the LLM's own view of the status is never used.
// Rules are grouped by outcome: Needs review first, then Partial, otherwise Keep.
import {
  Answer,
  Confidence,
  Coverage,
  Flag,
  Status,
  type CitationCheck,
  type Draft,
  type Question,
} from "../types.ts";

export function decideStatus(question: Question, draft: Draft, checks: CitationCheck[]): Answer {
  const [status, reason] = statusAndReason(question, draft, checks);
  // Partial and Needs review answers are reviewed anyway. A Keep answer would reach the customer
  // unseen, so low confidence on a Keep is the one case worth a second look.
  const flags = status === Status.Keep && draft.confidence === Confidence.Low ? [Flag.Check] : [];
  const [answerValue, explanationValue] = cellValues(question, draft, status, reason);

  return Answer.parse({
    questionId: question.id,
    sheet: question.sheet,
    answerCell: question.answerCell,
    status,
    answerValue,
    explanationValue,
    coverage: draft.coverage,
    confidence: draft.confidence,
    checks,
    flags,
    reviewReason: reason,
  });
}

/** The answer for a question that never got a usable draft (model error, invalid reply). */
export function needsReview(question: Question, reason: string): Answer {
  const [answerValue, explanationValue] = statusCellValues(question, Status.NeedsReview, reason);
  return Answer.parse({
    questionId: question.id,
    sheet: question.sheet,
    answerCell: question.answerCell,
    status: Status.NeedsReview,
    answerValue,
    explanationValue,
    coverage: Coverage.None,
    confidence: Confidence.Low,
    reviewReason: reason,
  });
}

function statusAndReason(
  question: Question,
  draft: Draft,
  checks: CitationCheck[],
): [Status, string | null] {
  // Needs review is checked first, so a partial answer with a failed citation is never kept.
  const review = needsReviewReason(question, draft, checks);
  if (review) return [Status.NeedsReview, review];
  const partial = partialReason(draft);
  if (partial) return [Status.Partial, partial];
  return [Status.Keep, null];
}

/** Why the draft cannot be used as it is, or null. The first rule that applies gives the reason. */
function needsReviewReason(
  question: Question,
  draft: Draft,
  checks: CitationCheck[],
): string | null {
  if (draft.coverage === Coverage.None) {
    return draft.explanation || "The knowledge base does not answer this question.";
  }
  if (checks.length === 0) return "The draft gives no citation for its answer.";
  const invalid = checks.filter((check) => !check.valid);
  if (invalid.length > 0) {
    const details = invalid
      .map((check) => `${check.citation.sectionId}: ${check.reason ?? "invalid"}`)
      .join("; ");
    return `Citation check failed (${details}).`;
  }
  if (question.options?.length && !question.options.includes(draft.answer)) {
    return `Answer ${JSON.stringify(draft.answer)} is not an allowed option.`;
  }
  if (draft.answer === Status.NeedsReview) {
    return draft.explanation || "The draft itself asks for review.";
  }
  return null;
}

/** Why a usable draft answers only part of the question, or null. */
function partialReason(draft: Draft): string | null {
  if (draft.coverage === Coverage.Partial || draft.answer === Status.Partial) {
    return draft.explanation || "The knowledge base answers only part of this question.";
  }
  return null;
}

/** `[answer cell, explanation cell]` values for the question's layout. */
function cellValues(
  question: Question,
  draft: Draft,
  status: Status,
  reason: string | null,
): [string | null, string | null] {
  const explanation = draft.premiseIssue
    ? `${draft.explanation} Premise: ${draft.premiseIssue}`.trim()
    : draft.explanation;

  if (status === Status.Keep) {
    return [draft.answer, question.explanationCell ? explanation : null];
  }
  if (status === Status.Partial && question.options === null) {
    // A free-text answer is still worth writing; the caveat goes wherever the layout has room.
    const caveat = explanation || (reason ?? "");
    return question.explanationCell ? [draft.answer, `Partial: ${caveat}`] : [draft.answer, null];
  }
  if (status === Status.Partial) return statusCellValues(question, status, explanation.trim());
  // Without an explanation column the reason shares the answer cell, so it stays short.
  // The reason is often the draft's own explanation; then it is written once, with any premise.
  const note = question.explanationCell
    ? explanation.startsWith(reason ?? "")
      ? explanation
      : `${reason ?? ""} ${explanation}`.trim()
    : (reason ?? "");
  return statusCellValues(question, status, note.trim());
}

/**
 * Cells for an answer that shows its status instead of the draft: the status in the answer cell
 * and `note` in the explanation cell, or both in the answer cell when the layout has no
 * explanation column.
 */
function statusCellValues(
  question: Question,
  status: Status,
  note: string,
): [string | null, string | null] {
  if (question.options !== null) {
    return [dropdownStatus(question, status), question.explanationCell ? note : null];
  }
  return question.explanationCell ? [status, note] : [`${status}: ${note}`, null];
}

// A dropdown cell may only hold one of its options. When the status label is not one of them,
// the cell is left as it is and the review workbook carries the status.
function dropdownStatus(question: Question, status: Status): string | null {
  return question.options?.includes(status) ? status : null;
}
