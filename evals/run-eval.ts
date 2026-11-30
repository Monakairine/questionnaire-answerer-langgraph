#!/usr/bin/env node
// Answers the golden set with the real Claude API and writes output/eval/<model>-k<k>-<retriever>/report.md.
// Costs credits.
// Exit codes: 0 report written, 2 bad options or no usable credentials.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import dotenv from "dotenv";

import { processQuestion } from "../src/pipeline/pipeline.ts";
import { ClaudeClient, LLMConfigurationError } from "../src/pipeline/generation/claude-client.ts";
import { loadKnowledgeBase } from "../src/pipeline/ingestion/load-knowledge-base.ts";
import {
  RETRIEVERS,
  createRetriever,
  isRetrieverName,
} from "../src/pipeline/retrieval/create-retriever.ts";
import { DEFAULT_K } from "../src/pipeline/retrieval/retrieve-evidence.ts";
import {
  grade,
  loadGoldenSet,
  renderReport,
  runFolderName,
  toQuestion,
  totals,
} from "./golden-set.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const USAGE = `Usage: npm run eval -- [--k N] [--model NAME] [--retriever ${RETRIEVERS.join("|")}]`;

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      k: { type: "string", default: String(DEFAULT_K) },
      model: { type: "string" },
      retriever: { type: "string", default: "bm25" },
    },
  });
  const retriever = values.retriever;
  if (!isRetrieverName(retriever)) {
    console.error(`error: --retriever must be one of: ${RETRIEVERS.join(", ")}\n${USAGE}`);
    return 2;
  }
  const k = Number(values.k);
  if (!Number.isInteger(k) || k < 1) {
    console.error(`error: --k must be a whole number of at least 1\n${USAGE}`);
    return 2;
  }

  // Credentials: ANTHROPIC_API_KEY (environment or .env) or an `ant auth login` profile.
  dotenv.config({ path: path.join(REPO_ROOT, ".env"), quiet: true });
  const llm = new ClaudeClient(values.model ? { model: values.model } : {});
  const knowledgeBase = await loadKnowledgeBase(path.join(REPO_ROOT, "knowledgebase"));
  const retrieveEvidence = await createRetriever(retriever, knowledgeBase.sections);
  const goldenSet = await loadGoldenSet();

  console.log(
    `Golden set: ${String(goldenSet.length)} questions | ${llm.model} | ${retriever} | k=${String(k)}`,
  );
  const results = [];
  try {
    for (const [i, golden] of goldenSet.entries()) {
      const { answer, trace } = await processQuestion(
        toQuestion(golden, i + 2),
        retrieveEvidence,
        llm,
        k,
      );
      const passed = grade(golden, answer).passed;
      console.log(`  ${golden.id}: ${answer.status} ${passed ? "✓" : "✗"}`);
      results.push({ golden, answer, trace });
    }
  } catch (error) {
    if (!(error instanceof LLMConfigurationError)) throw error;
    console.error(`error: ${error.message}`);
    return 2;
  }

  const report = renderReport(
    { model: llm.model, k, retriever, date: new Date().toISOString() },
    results,
  );
  const outDir = path.join(REPO_ROOT, "output", "eval", runFolderName(llm.model, k, retriever));
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, "report.md"), report, "utf8");
  await writeFile(
    path.join(outDir, "traces.json"),
    `${JSON.stringify(
      results.map(({ trace }) => trace),
      null,
      2,
    )}\n`,
    "utf8",
  );
  const t = totals(results.map(({ golden, answer }) => grade(golden, answer)));
  console.log(
    `\nPassed ${String(t.passed)}/${String(t.total)} | weighted ${String(t.weighted)}/${String(t.maxWeighted)}`,
  );
  console.log(`report: ${path.join(outDir, "report.md")}`);
  return 0;
}

if (import.meta.main) process.exitCode = await main();
