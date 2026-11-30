/** The command line, end to end on both layouts with the fake client. */
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import ExcelJS from "exceljs";
import { afterEach, describe, expect, vi } from "vitest";

import { EXIT_OK, EXIT_USAGE, buildLlmClient, main, type CLIDependencies } from "../src/cli.ts";
import {
  ClaudeClient,
  LLMConfigurationError,
  type LLMClient,
} from "../src/pipeline/generation/claude-client.ts";
import { loadWorkbook } from "../src/pipeline/workbook/read-questionnaire.ts";
import { QuestionRoutedFakeLLMClient, draftReply } from "./helpers/fakes.ts";
import { KNOWLEDGEBASE_DIR, test } from "./helpers/fixtures.ts";

const NONE = draftReply("Not stated in the provided documents.", "none");
const B09 = draftReply("No", "full", [
  ["assurance-and-privacy.md#Certifications", "Northstar is not ISO 27001 certified."],
]);

/** Runs `main` with a fixed client and captured output. */
async function cli(argv: string[], client: LLMClient = new QuestionRoutedFakeLLMClient({}, NONE)) {
  const out: string[] = [];
  const err: string[] = [];
  const models: (string | undefined)[] = [];
  const io: CLIDependencies = {
    buildClient: (model) => {
      models.push(model);
      return client;
    },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
  };
  const code = await main(argv, io);
  return { code, out: out.join("\n"), err: err.join("\n"), models };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("answer", () => {
  test("answers both layouts in one run", async ({ securityWorkbook, vendorWorkbook, tmpDir }) => {
    const out = path.join(tmpDir, "output");
    const fake = new QuestionRoutedFakeLLMClient({ B09: [B09] }, NONE);

    const log = vi.spyOn(console, "log").mockReturnValue(undefined);
    const result = await cli(
      ["answer", securityWorkbook, vendorWorkbook, "--kb", KNOWLEDGEBASE_DIR, "--out", out],
      fake,
    );

    expect(result.code).toBe(EXIT_OK);
    expect((await readdir(out)).sort()).toEqual([
      "security-questionnaire-answered.xlsx",
      "security-questionnaire-review.xlsx",
      "security-questionnaire-trace.json",
      "vendor-questionnaire-answered.xlsx",
      "vendor-questionnaire-review.xlsx",
      "vendor-questionnaire-trace.json",
    ]);
    expect(result.out).toContain("Model: fake-model");
    // One progress line per question, through the CLI's own output; the steps print nothing.
    expect(result.out).toMatch(
      /security-questionnaire\.xlsx\n {2}1\/12 Supplier review B01\n {6}no coverage; retrying with 10 sections\n {6}Needs review \(\d+\.\d s\)/,
    );
    expect(result.out).toMatch(/ {2}9\/12 Supplier review B09\n {6}Keep \(\d+\.\d s\)/);
    expect(result.out).toContain("  24/24 Questionnaire A24");
    expect(log).not.toHaveBeenCalled();
    expect(result.out).toContain(
      "security-questionnaire.xlsx: 12 questions | Keep 1 | Partial 0 | Needs review 11",
    );
    expect(result.out).toContain(
      "vendor-questionnaire.xlsx: 24 questions | Keep 0 | Partial 0 | Needs review 24",
    );
    const answered = await loadWorkbook(path.join(out, "security-questionnaire-answered.xlsx"));
    expect(answered.getWorksheet("Supplier review")?.getCell("D18").value).toBe("No");
  });

  test("--k controls the sections sent", async ({ securityWorkbook, tmpDir }) => {
    const fake = new QuestionRoutedFakeLLMClient({ B09: [B09] }, NONE);

    await cli(
      ["answer", securityWorkbook, "--kb", KNOWLEDGEBASE_DIR, "--out", tmpDir, "--k", "2"],
      fake,
    );

    const prompt = fake.callsFor("B09")[0]?.prompt ?? "";
    expect(prompt.split("<section id=").length - 1).toBeLessThanOrEqual(2);
  });

  test("--retriever picks the search and is recorded in the trace", async ({
    securityWorkbook,
    tmpDir,
  }) => {
    const result = await cli([
      "answer",
      securityWorkbook,
      "--kb",
      KNOWLEDGEBASE_DIR,
      "--out",
      tmpDir,
      "--retriever",
      "langchain-bm25",
    ]);

    expect(result.code).toBe(EXIT_OK);
    expect(result.out).toContain("retriever: langchain-bm25");
    const trace = JSON.parse(
      await readFile(path.join(tmpDir, "security-questionnaire-trace.json"), "utf8"),
    ) as { retrieval: { method: string } };
    expect(trace.retrieval.method).toBe("langchain-bm25");
  });

  test("--model reaches the client", async ({ vendorWorkbook, tmpDir }) => {
    const result = await cli([
      "answer",
      vendorWorkbook,
      "--kb",
      KNOWLEDGEBASE_DIR,
      "--out",
      tmpDir,
      "--model",
      "claude-sonnet-5-5",
    ]);

    expect(result.models).toEqual(["claude-sonnet-5-5"]);
  });
});

describe("errors", () => {
  test("missing inputs are reported together", async ({ tmpDir }) => {
    const notes = path.join(tmpDir, "notes.txt");
    await writeFile(notes, "hello");

    const result = await cli([
      "answer",
      path.join(tmpDir, "missing.xlsx"),
      notes,
      "--kb",
      path.join(tmpDir, "nokb"),
      "--k",
      "0",
    ]);

    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("missing.xlsx: file not found");
    expect(result.err).toContain("notes.txt: expected an .xlsx file");
    expect(result.err).toContain("knowledge base directory not found");
    expect(result.err).toContain("--k must be a whole number of at least 1");
    expect(result.models).toEqual([]); // no client built
  });

  test("questionnaires that would write the same output files are rejected before any call", async ({
    securityWorkbook,
    tmpDir,
  }) => {
    const files = ["client-a", "client-b"].map((client) =>
      path.join(tmpDir, client, "Security.xlsx"),
    );
    for (const file of files) {
      await mkdir(path.dirname(file), { recursive: true });
      await copyFile(securityWorkbook, file);
    }
    const lowercase = path.join(tmpDir, "client-c", "security.xlsx");
    await mkdir(path.dirname(lowercase), { recursive: true });
    await copyFile(securityWorkbook, lowercase);
    const out = path.join(tmpDir, "out");

    const result = await cli([
      "answer",
      ...files,
      lowercase,
      "--kb",
      KNOWLEDGEBASE_DIR,
      "--out",
      out,
    ]);

    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain(`${files[0] ?? ""} and ${files[1] ?? ""} would both write`);
    expect(result.err).toContain(`${files[0] ?? ""} and ${lowercase} would both write`);
    expect(result.models).toEqual([]); // no client built
  });

  test.each([
    [[], /missing command 'answer'/],
    [["ask", "a.xlsx"], /unknown command 'ask'/],
    [["answer"], /at least one FILE\.xlsx/],
    [["answer", "a.xlsx", "--colour"], /Unknown option '--colour'/],
    [["answer", "a.xlsx", "--retriever", "magic"], /--retriever must be one of/],
  ])("bad usage %j exits 2 with the usage text", async (argv, message) => {
    const result = await cli(argv);

    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toMatch(message);
    expect(result.err).toContain("Usage: questionnaire-answerer answer");
  });

  test("a workbook without questions is a usage error", async ({ tmpDir }) => {
    const empty = path.join(tmpDir, "empty.xlsx");
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Sheet1");
    await workbook.xlsx.writeFile(empty);

    const result = await cli(["answer", empty, "--kb", KNOWLEDGEBASE_DIR, "--out", tmpDir]);

    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("no sheet has a header row");
  });

  test("a configuration error stops with a clear message", async ({ vendorWorkbook, tmpDir }) => {
    const unauthorised: LLMClient = {
      model: "claude-opus-5-5",
      complete: () =>
        Promise.reject(new LLMConfigurationError("Claude API rejected the configuration (401)")),
    };

    const result = await cli(
      ["answer", vendorWorkbook, "--kb", KNOWLEDGEBASE_DIR, "--out", tmpDir],
      unauthorised,
    );

    expect(result.code).toBe(EXIT_USAGE);
    expect(result.err).toContain("rejected the configuration (401)");
    expect(await readdir(tmpDir)).toEqual(["vendor-questionnaire.xlsx"]); // nothing written
  });
});

describe("other commands", () => {
  test("--help and --version exit 0", async () => {
    const help = await cli(["--help"]);
    const version = await cli(["--version"]);

    expect([help.code, version.code]).toEqual([EXIT_OK, EXIT_OK]);
    expect(help.out).toContain("--kb DIR");
    expect(version.out).toBe("questionnaire-answerer 0.1.0");
  });

  test("buildLlmClient returns an ClaudeClient for the given model", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key-not-used");

    const client = buildLlmClient("claude-haiku-5-5");

    expect(client).toBeInstanceOf(ClaudeClient);
    expect(client.model).toBe("claude-haiku-5-5");
  });
});
