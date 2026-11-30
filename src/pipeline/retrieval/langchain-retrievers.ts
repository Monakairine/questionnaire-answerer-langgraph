// Two searches built from LangChain parts, with the same shape as our own BM25: they take the
// Current sections and return an `EvidenceRetriever`, so the rest of the pipeline is unchanged.
import { HuggingFaceTransformersEmbeddings } from "@langchain/community/embeddings/huggingface_transformers";
import { BM25Retriever } from "@langchain/community/retrievers/bm25";
import { MemoryVectorStore } from "@langchain/classic/vectorstores/memory";
import { Document } from "@langchain/core/documents";
import type { EmbeddingsInterface } from "@langchain/core/embeddings";

import { Evidence, type Section } from "../types.ts";
import { indexedText, type EvidenceRetriever } from "./retrieve-evidence.ts";

/** A small sentence-embedding model that runs locally; downloaded once on first use (86 MB). */
export const LOCAL_EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";

/**
 * LangChain's `BM25Retriever`. Unlike our BM25 it only lowercases and splits on spaces: no
 * stopwords, no stemming and no punctuation removal, so "keys?" does not match "keys", and
 * common words like "is" make unrelated sections match.
 */
export function createLangChainBm25Retriever(sections: Section[]): EvidenceRetriever {
  const documents = sections.map(toDocument);
  const byId = sectionsById(sections);
  return async (question, k) => {
    // The retriever fixes k when it is built, and it re-scores every document on each query
    // anyway, so building one per call costs nothing extra.
    const retriever = BM25Retriever.fromDocuments(documents, { k, includeScore: true });
    const found = await retriever.invoke(question);
    // LangChain returns the top k even at score 0. Keeping only matches gives the same contract
    // as our BM25: a question that shares no word with any section skips the model call.
    return found
      .map((document) => toEvidence(document, Number(document.metadata["bm25Score"]), byId))
      .filter(({ score }) => score > 0);
  };
}

/**
 * Semantic search: every section is embedded once into an in-memory vector store, and each
 * question is ranked by cosine similarity. It always returns k sections, so the no-evidence
 * shortcut never applies; a weak match is left for the model and the status rules to judge.
 * @param embeddings Defaults to the local model; tests pass a deterministic fake.
 */
export async function createSemanticRetriever(
  sections: Section[],
  embeddings: EmbeddingsInterface = new HuggingFaceTransformersEmbeddings({
    model: LOCAL_EMBEDDING_MODEL,
  }),
): Promise<EvidenceRetriever> {
  const store = await MemoryVectorStore.fromDocuments(sections.map(toDocument), embeddings);
  const byId = sectionsById(sections);
  return async (question, k) => {
    const found = await store.similaritySearchWithScore(question, k);
    return found.map(([document, score]) => toEvidence(document, score, byId));
  };
}

function toDocument(section: Section): Document {
  return new Document({ pageContent: indexedText(section), metadata: { sectionId: section.id } });
}

function sectionsById(sections: Section[]): Map<string, Section> {
  return new Map(sections.map((section) => [section.id, section]));
}

function toEvidence(document: Document, score: number, byId: Map<string, Section>): Evidence {
  const id = String(document.metadata["sectionId"]);
  const section = byId.get(id);
  if (!section) throw new Error(`retriever returned an unknown section: ${id}`);
  return Evidence.parse({ section, score });
}
