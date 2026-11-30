import { stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import packageJson from "../package.json" with { type: "json" };
import {
  outputFiles,
  runPipeline,
  type ProgressEvent,
  type QuestionnaireSummary,
} from "./pipeline/pipeline.ts";
import {
  ClaudeClient,
  LLMConfigurationError,
  type LLMClient,
} from "./pipeline/generation/claude-client.ts";
import { QuestionnaireLayoutError } from "./pipeline/workbook/read-questionnaire.ts";
import { DEFAULT_K } from "./pipeline/retrieval/retrieve-evidence.ts";
import {
  RETRIEVERS,
  isRetrieverName,
  type RetrieverName,
} from "./pipeline/retrieval/create-retriever.ts";
import { Status } from "./pipeline/types.ts";

export const EXIT_OK = 0;
export const EXIT_USAGE = 2;

export const USAGE = `Usage: questionnaire-answerer answer FILE.xlsx... [options]

Answer Excel questionnaires from a Markdown knowledge base, with citations.
Writes <name>-answered.xlsx (a copy with answers and a 'Sources' sheet, for the customer),
<name>-review.xlsx (status, confidence and citation checks, for the reviewer) and
<name>-trace.json to the output directory. The originals are never modified.

Options:
  --kb DIR       knowledge base directory (default: knowledgebase)
  --out DIR      output directory (default: output)
  --k N          sections sent per question (default: ${String(DEFAULT_K)})
  --retriever R  evidence search: ${RETRIEVERS.join(", ")} (default: bm25);
                 semantic downloads a local embedding model on first use
  --model NAME   Claude model (default: $ANTHROPIC_MODEL or built-in)
  -h, --help     show this help
  --version      show the version`;

export function buildLlmClient(model?: string): LLMClient {
  return new ClaudeClient(model ? { model } : {});
}

const defaultDependencies = {
  buildClient: buildLlmClient,
  out: (text: string) => {
    console.log(text);
  },
  err: (text: string) => {
    console.error(text);
  },
};

export type CLIDependencies = typeof defaultDependencies;

interface AnswerArgs {
  questionnaires: string[];
  kb: string;
  out: string;
  k: number;
  model: string | undefined;
  retriever: RetrieverName;
}

/** Exit code 0 on success (flagged answers are a normal outcome), 2 for bad input or configuration. */
export async function main(
  argv: string[],
  overrides: Partial<CLIDependencies> = {},
): Promise<number> {
  const cli = { ...defaultDependencies, ...overrides };
  let parsed: AnswerArgs | "help" | "version";
  try {
    parsed = parseCommand(argv);
  } catch (error) {
    cli.err(`error: ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed === "help") {
    cli.out(USAGE);
    return EXIT_OK;
  }
  if (parsed === "version") {
    cli.out(`questionnaire-answerer ${packageJson.version}`);
    return EXIT_OK;
  }

  return run(parsed, cli);
}

function parseCommand(argv: string[]): AnswerArgs | "help" | "version" {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      kb: { type: "string", default: "knowledgebase" },
      out: { type: "string", default: "output" },
      k: { type: "string", default: String(DEFAULT_K) },
      model: { type: "string" },
      retriever: { type: "string", default: "bm25" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean" },
    },
  });
  if (values.help) return "help";
  if (values.version) return "version";

  const [command, ...questionnaires] = positionals;
  if (command !== "answer") {
    throw new Error(command ? `unknown command '${command}'` : "missing command 'answer'");
  }
  if (questionnaires.length === 0) throw new Error("give at least one FILE.xlsx");
  if (!isRetrieverName(values.retriever)) {
    throw new Error(`--retriever must be one of: ${RETRIEVERS.join(", ")}`);
  }
  return {
    questionnaires,
    kb: values.kb,
    out: values.out,
    k: Number(values.k),
    model: values.model,
    retriever: values.retriever,
  };
}

async function run(args: AnswerArgs, { buildClient, out, err }: CLIDependencies): Promise<number> {
  const problems = await validateInputs(args);
  if (problems.length > 0) {
    for (const problem of problems) err(`error: ${problem}`);
    return EXIT_USAGE;
  }

  const llm = buildClient(args.model);
  out(
    `Model: ${llm.model} | knowledge base: ${args.kb} | retriever: ${args.retriever} | k=${String(args.k)}`,
  );
  try {
    for (const questionnaire of args.questionnaires) {
      out(path.basename(questionnaire));
      const summary = await runPipeline(
        questionnaire,
        args.kb,
        args.out,
        llm,
        args.k,
        (event) => {
          out(formatProgress(event));
        },
        args.retriever,
      );
      out(formatSummary(summary));
    }
  } catch (error) {
    if (error instanceof QuestionnaireLayoutError || error instanceof LLMConfigurationError) {
      err(`error: ${error.message}`);
      return EXIT_USAGE;
    }
    throw error;
  }
  return EXIT_OK;
}

async function validateInputs({ questionnaires, kb, out, k }: AnswerArgs): Promise<string[]> {
  const errors: string[] = [];

  for (const file of questionnaires) {
    if (!(await isFile(file))) {
      errors.push(`${file}: file not found`);
    } else if (path.extname(file).toLowerCase() !== ".xlsx") {
      errors.push(`${file}: expected an .xlsx file`);
    }
  }

  errors.push(...outputCollisions(questionnaires, out));

  if (!(await isDirectory(kb))) {
    errors.push(`${kb}: knowledge base directory not found`);
  }

  if (!Number.isInteger(k) || k < 1) {
    errors.push("--k must be a whole number of at least 1");
  }

  return errors;
}

// Checked before any model call: otherwise the later questionnaire silently overwrites the
// earlier one's workbook and trace. Names are compared case-insensitively, as on macOS and Windows.
function outputCollisions(questionnaires: string[], out: string): string[] {
  const writers = new Map<string, string>();
  const errors: string[] = [];
  for (const file of questionnaires) {
    const { workbook } = outputFiles(file, out);
    const first = writers.get(workbook.toLowerCase());
    if (first === undefined) {
      writers.set(workbook.toLowerCase(), file);
    } else {
      errors.push(`${first} and ${file} would both write ${workbook}; rename one of them`);
    }
  }
  return errors;
}

/** One line when a question starts, so a slow model call never looks like a hang. */
export function formatProgress(event: ProgressEvent): string {
  switch (event.stage) {
    case "start":
      return `  ${String(event.position)}/${String(event.total)} ${event.question.sheet} ${event.question.id}`;
    case "retrying":
      return `      ${event.reason === "no_coverage" ? "no" : "partial"} coverage; retrying with ${String(event.k)} sections`;
    case "done":
      return `      ${event.status} (${(event.durationMs / 1000).toFixed(1)} s)`;
  }
}

export function formatSummary(summary: QuestionnaireSummary): string {
  const { counts } = summary;
  return (
    `${path.basename(summary.questionnaire)}: ${String(summary.answers.length)} questions | ` +
    `Keep ${String(counts[Status.Keep])} | Partial ${String(counts[Status.Partial])} | ` +
    `Needs review ${String(counts[Status.NeedsReview])}\n` +
    `  workbook: ${summary.outputWorkbook}\n` +
    `  review:   ${summary.reviewWorkbook}\n` +
    `  trace:    ${summary.traceFile}`
  );
}

async function isFile(file: string): Promise<boolean> {
  return (await stat(file).catch(() => null))?.isFile() ?? false;
}

async function isDirectory(dir: string): Promise<boolean> {
  return (await stat(dir).catch(() => null))?.isDirectory() ?? false;
}
