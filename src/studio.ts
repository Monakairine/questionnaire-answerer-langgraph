// Entry point for LangGraph Studio (`npm run studio`), listed in langgraph.json. Studio loads a
// compiled graph from a module export, so this file builds one with the real knowledge base and
// Claude client instead of the dependencies the pipeline passes in.
import path from "node:path";

import dotenv from "dotenv";

import { ClaudeClient } from "./pipeline/generation/claude-client.ts";
import { loadKnowledgeBase } from "./pipeline/ingestion/load-knowledge-base.ts";
import { DEFAULT_K } from "./pipeline/retrieval/retrieve-evidence.ts";
import { createRetriever, isRetrieverName } from "./pipeline/retrieval/create-retriever.ts";
import { buildQuestionGraph } from "./pipeline/question-graph.ts";

dotenv.config({ quiet: true });

const kbDir = process.env["STUDIO_KB_DIR"] ?? path.join(import.meta.dirname, "..", "knowledgebase");
const knowledgeBase = await loadKnowledgeBase(kbDir);
// STUDIO_RETRIEVER picks the search (bm25, langchain-bm25 or semantic); restart to change it.
const retrieverName = process.env["STUDIO_RETRIEVER"] ?? "bm25";
if (!isRetrieverName(retrieverName)) throw new Error(`unknown STUDIO_RETRIEVER: ${retrieverName}`);

export const graph = buildQuestionGraph({
  retrieveEvidence: await createRetriever(retrieverName, knowledgeBase.sections),
  llm: new ClaudeClient(),
  k: DEFAULT_K,
});
