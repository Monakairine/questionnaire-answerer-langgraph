/** The LangChain-based searches, on the real knowledge base. Nothing here downloads a model. */
import { beforeAll, describe, expect, test } from "vitest";

import { loadKnowledgeBase } from "../../../src/pipeline/ingestion/load-knowledge-base.ts";
import {
  createLangChainBm25Retriever,
  createSemanticRetriever,
} from "../../../src/pipeline/retrieval/langchain-retrievers.ts";
import {
  RETRIEVERS,
  createRetriever,
  isRetrieverName,
} from "../../../src/pipeline/retrieval/create-retriever.ts";
import { createBm25Retriever } from "../../../src/pipeline/retrieval/retrieve-evidence.ts";
import type { KnowledgeBase } from "../../../src/pipeline/types.ts";
import { FakeEmbeddings } from "../../helpers/fakes.ts";
import { KNOWLEDGEBASE_DIR } from "../../helpers/fixtures.ts";

const ARCHIVED = "data-retention-2025-archived.md";
const RETENTION = "How long are customer documents kept after termination?";

let knowledgeBase: KnowledgeBase;
beforeAll(async () => {
  knowledgeBase = await loadKnowledgeBase(KNOWLEDGEBASE_DIR);
});

describe("LangChain BM25", () => {
  test("returns matching Current sections with positive scores, best first", async () => {
    const retrieve = createLangChainBm25Retriever(knowledgeBase.sections);

    const evidence = await retrieve(RETENTION, 5);

    expect(evidence.length).toBeGreaterThan(0);
    expect(evidence.length).toBeLessThanOrEqual(5);
    expect(evidence.map(({ section }) => section.doc)).not.toContain(ARCHIVED);
    expect(evidence.every(({ score }) => score > 0)).toBe(true);
    const scores = evidence.map(({ score }) => score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  // Our BM25 drops stopwords, so this question has no matching word and skips the model call.
  // LangChain's keeps "what" and "is", which appear in many sections.
  test("keeps stopwords, so an unrelated question still finds sections", async () => {
    const question = "What is Monalisa favority color?";

    const evidence = await createLangChainBm25Retriever(knowledgeBase.sections)(question, 5);

    expect(evidence.length).toBeGreaterThan(0);
    expect(createBm25Retriever(knowledgeBase.sections)(question, 5)).toEqual([]);
  });

  test("a question whose words appear in no section returns nothing", async () => {
    const evidence = await createLangChainBm25Retriever(knowledgeBase.sections)(
      "Monalisa favority colour",
      5,
    );

    expect(evidence).toEqual([]);
  });
});

describe("semantic search", () => {
  test("embeds every section once and returns k Current sections by similarity", async () => {
    const embeddings = new FakeEmbeddings();
    const retrieve = await createSemanticRetriever(knowledgeBase.sections, embeddings);
    expect(embeddings.calls).toBe(knowledgeBase.sections.length);

    const evidence = await retrieve(RETENTION, 5);

    expect(evidence).toHaveLength(5);
    expect(embeddings.calls).toBe(knowledgeBase.sections.length + 1);
    expect(evidence.map(({ section }) => section.doc)).not.toContain(ARCHIVED);
    const scores = evidence.map(({ score }) => score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(scores.every((score) => score >= -1 && score <= 1)).toBe(true);
  });

  test("always returns k sections, even for an unrelated question", async () => {
    const retrieve = await createSemanticRetriever(knowledgeBase.sections, new FakeEmbeddings());

    expect(await retrieve("What is Monalisa favority color?", 3)).toHaveLength(3);
  });
});

describe("createRetriever", () => {
  test("knows every listed name and nothing else", () => {
    expect(RETRIEVERS.every(isRetrieverName)).toBe(true);
    expect(isRetrieverName("magic")).toBe(false);
  });

  test.each(RETRIEVERS)("%s returns sections from the knowledge base", async (name) => {
    const retrieve = await createRetriever(name, knowledgeBase.sections, {
      embeddings: new FakeEmbeddings(),
    });

    const evidence = await retrieve(RETENTION, 3);

    expect(evidence.length).toBeGreaterThan(0);
    const ids = new Set(knowledgeBase.sections.map(({ id }) => id));
    expect(evidence.every(({ section }) => ids.has(section.id))).toBe(true);
  });

  test("bm25 is our own BM25", async () => {
    const retrieve = await createRetriever("bm25", knowledgeBase.sections);

    expect(await retrieve(RETENTION, 5)).toEqual(
      createBm25Retriever(knowledgeBase.sections)(RETENTION, 5),
    );
  });
});
