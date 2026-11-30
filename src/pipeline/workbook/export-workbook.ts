import { mkdir } from "node:fs/promises";
import path from "node:path";
import ExcelJS from "exceljs";

import { loadWorkbook, parseCellRef } from "./read-questionnaire.ts";
import { Status, type Answer, type Question } from "../types.ts";

/** The customer's copy gets this sheet: where each answer comes from, and nothing internal. */
export const SOURCES_SHEET = "Sources";
/** `[header, width]` for each column of the sources sheet. */
export const SOURCES_COLUMNS: [string, number][] = [
  ["Sheet", 16],
  ["Ref", 7],
  ["Question", 50],
  ["Answer", 40],
  ["Source", 38],
  ["Quote", 60],
];

/** The reviewer's own workbook: the status of each answer and the signals behind it. */
export const REVIEW_SHEET = "Answer review";
/** `[header, width]` for each column of the review sheet. */
export const REVIEW_COLUMNS: [string, number][] = [
  ["Sheet", 16],
  ["Ref", 7],
  ["Question", 50],
  ["Answer", 40],
  ["Status", 13],
  ["Coverage", 10],
  ["Confidence", 11],
  ["Section IDs", 38],
  ["Quotes", 60],
  ["Citation check", 40],
  ["Flags", 8],
  ["Reason", 50],
];

/**
 * Writes the copy that goes to the customer: only each question's answer and explanation cells,
 * plus the `Sources` sheet. Review signals go in a separate workbook (see `exportReview`).
 * @throws {Error} If the destination is the source file or an answer has no matching question.
 */
export async function exportWorkbook(
  source: string,
  destination: string,
  questions: Question[],
  answers: Answer[],
): Promise<void> {
  if (path.resolve(destination) === path.resolve(source)) {
    throw new Error("refusing to overwrite the original questionnaire");
  }
  const rows = pairAnswers(questions, answers);

  const workbook = await loadWorkbook(source);
  for (const [question, answer] of rows) {
    const sheet = workbook.getWorksheet(question.sheet);
    if (!sheet) throw new Error(`no sheet for question ${answer.questionId}`);
    if (answer.answerValue !== null) sheet.getCell(question.answerCell).value = answer.answerValue;
    if (question.explanationCell !== null && answer.explanationValue !== null) {
      sheet.getCell(question.explanationCell).value = answer.explanationValue;
    }
  }

  workbook.worksheets.forEach(compactValidations);
  addSheet(workbook, SOURCES_SHEET, SOURCES_COLUMNS, rows.map(sourcesRow));
  await save(workbook, destination);
}

/**
 * Writes the reviewer's workbook: one `Answer review` row per answer, with its status,
 * coverage, confidence, citation checks and reason. It is not meant for the customer.
 * @throws {Error} If an answer has no matching question.
 */
export async function exportReview(
  destination: string,
  questions: Question[],
  answers: Answer[],
): Promise<void> {
  const rows = pairAnswers(questions, answers);
  const workbook = new ExcelJS.Workbook();
  addSheet(
    workbook,
    REVIEW_SHEET,
    REVIEW_COLUMNS,
    rows.map(([q, a]) => reviewRow(q, a)),
  );
  await save(workbook, destination);
}

/** Matches each answer to its question by sheet and answer cell, in the answers' order. */
function pairAnswers(questions: Question[], answers: Answer[]): [Question, Answer][] {
  // A question reference can repeat, but an answer cell is unique within its sheet.
  const questionsByCell = new Map(
    questions.map((question) => [JSON.stringify([question.sheet, question.answerCell]), question]),
  );
  const rows: [Question, Answer][] = [];
  const unknown: string[] = [];
  for (const answer of answers) {
    const key = JSON.stringify([answer.sheet, answer.answerCell]);
    const question = questionsByCell.get(key);
    if (question?.id === answer.questionId) {
      rows.push([question, answer]);
      questionsByCell.delete(key);
    } else {
      unknown.push(answer.questionId);
    }
  }
  if (unknown.length > 0) throw new Error(`answers for unknown questions: ${unknown.join(", ")}`);
  return rows;
}

async function save(workbook: ExcelJS.Workbook, destination: string): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });
  await workbook.xlsx.writeFile(destination);
}

/**
 * A row of the customer's `Sources` sheet. Sources are listed only for Keep and Partial answers,
 * whose citations all passed the check; a Needs review answer has no source to show.
 */
export function sourcesRow([question, answer]: [Question, Answer]): string[] {
  const cited = answer.status === Status.NeedsReview ? [] : answer.checks.filter((c) => c.valid);
  return [
    question.sheet,
    question.id,
    question.text,
    answer.answerValue ?? "",
    cited.map((check) => check.citation.sectionId).join("\n"),
    cited.map((check) => `“${check.citation.quote}”`).join("\n"),
  ];
}

export function reviewRow(question: Question, answer: Answer): string[] {
  const { checks } = answer;
  return [
    question.sheet,
    question.id,
    question.text,
    answer.answerValue ?? "(cell left blank)",
    answer.status,
    answer.coverage,
    answer.confidence,
    checks.map((check) => check.citation.sectionId).join("\n"),
    checks.map((check) => `“${check.citation.quote}”`).join("\n"),
    checks.map((check) => (check.valid ? "valid" : `invalid: ${check.reason ?? ""}`)).join("\n"),
    [...answer.flags].sort().join(", "),
    answer.reviewReason ?? "",
  ];
}

/** Adds a table sheet with a bold, frozen header row and a filter. */
function addSheet(
  workbook: ExcelJS.Workbook,
  name: string,
  columns: [string, number][],
  rows: string[][],
): void {
  // Never replace a sheet the customer already has.
  let title = name;
  for (let n = 2; workbook.getWorksheet(title); n++) title = `${name} (${String(n)})`;

  const sheet = workbook.addWorksheet(title, { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = columns.map(([header, width]) => ({ header, width }));
  sheet.getRow(1).font = { bold: true };
  for (const row of rows) sheet.addRow(row).alignment = { wrapText: true, vertical: "top" };
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: rows.length + 1, column: columns.length },
  };
}

/** Where exceljs keeps a sheet's validations, one entry per cell; missing from its types. */
interface ValidationStore {
  model: Record<string, ExcelJS.DataValidation | undefined>;
}

// ExcelJS sorts cell addresses as text and can emit overlapping validations.
// Write explicit ranges, including single-cell ranges, to preserve dropdowns.
export function compactValidations(sheet: ExcelJS.Worksheet): void {
  const store = (sheet as unknown as { dataValidations?: Partial<ValidationStore> })
    .dataValidations;
  if (!store?.model) return;

  const model: ValidationStore["model"] = {};
  const cells: {
    address: string;
    row: number;
    col: number;
    validation: ExcelJS.DataValidation;
    key: string;
  }[] = [];
  for (const [address, validation] of Object.entries(store.model)) {
    if (!validation) continue;
    const ref = address.includes(":") ? null : parseCellRef(address);
    if (ref) cells.push({ address, ...ref, validation, key: JSON.stringify(validation) });
    else model[address] = validation; // already a range
  }
  cells.sort((a, b) => a.col - b.col || a.row - b.row);

  let start = cells[0];
  let end = start;
  for (const cell of [...cells.slice(1), undefined]) {
    if (start && end && cell?.col === end.col && cell.row === end.row + 1 && cell.key === end.key) {
      end = cell;
      continue;
    }
    if (start && end) model[`${start.address}:${end.address}`] = start.validation;
    start = end = cell;
  }
  store.model = model;
}
