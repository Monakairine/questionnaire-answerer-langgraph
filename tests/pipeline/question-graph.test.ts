import { describe, expect, test } from "vitest";

import { buildQuestionGraph } from "../../src/pipeline/question-graph.ts";
import { FakeLLMClient } from "../helpers/fakes.ts";

// Behaviour is covered through processQuestion in pipeline.test.ts; this checks the graph's shape.
describe("question graph", () => {
  test("runs retrieve, draft, decide and record, with one optional wider retry", async () => {
    const graph = buildQuestionGraph({
      retrieveEvidence: () => Promise.resolve([]),
      llm: new FakeLLMClient([]),
      k: 5,
    });
    const drawn = await graph.getGraphAsync();
    const edges = drawn.edges
      .map(
        ({ source, target, conditional }) =>
          `${source}${conditional ? " -?-> " : " --> "}${target}`,
      )
      .sort();

    expect(edges).toEqual(
      [
        "__start__ --> retrieve",
        "retrieve --> draft",
        "draft -?-> retryWider",
        "draft -?-> decide",
        "retryWider --> decide",
        "decide --> record",
        "record --> __end__",
      ].sort(),
    );
  });
});
