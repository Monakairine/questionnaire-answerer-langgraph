import type { EmbeddingsInterface } from "@langchain/core/embeddings";

import type { Section } from "../types.ts";
import { createBm25Retriever, type EvidenceRetriever } from "./retrieve-evidence.ts";
import { createLangChainBm25Retriever, createSemanticRetriever } from "./langchain-retrievers.ts";

/** The searches a run can use; `bm25` (our own) is the default. */
export const RETRIEVERS = ["bm25", "langchain-bm25", "semantic"] as const;
export type RetrieverName = (typeof RETRIEVERS)[number];

export function isRetrieverName(name: string): name is RetrieverName {
  return (RETRIEVERS as readonly string[]).includes(name);
}

/**
 * Builds the named search over the Current sections only, so no search can return an archived
 * document. `semantic` loads (and on first use downloads) the local embedding model.
 */
export async function createRetriever(
  name: RetrieverName,
  sections: Section[],
  options: { embeddings?: EmbeddingsInterface } = {},
): Promise<EvidenceRetriever> {
  switch (name) {
    case "bm25":
      return createBm25Retriever(sections);
    case "langchain-bm25":
      return createLangChainBm25Retriever(sections);
    case "semantic":
      return createSemanticRetriever(sections, options.embeddings);
  }
}
