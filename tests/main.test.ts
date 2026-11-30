/** The entry point, run as a real process: `node src/main.ts` must reach the CLI and set the exit code. */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect } from "vitest";

import packageJson from "../package.json" with { type: "json" };
import { EXIT_USAGE } from "../src/cli.ts";
import { REPO_ROOT, test } from "./helpers/fixtures.ts";

const MAIN = path.join(REPO_ROOT, "src", "main.ts");

async function runMain(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [MAIN, ...args], {
      cwd: REPO_ROOT,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

describe("main", () => {
  test("the entry point runs the CLI and exits 0", async () => {
    const result = await runMain(["--version"]);

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(`questionnaire-answerer ${packageJson.version}`);
  });

  test("the CLI's exit code becomes the process exit code", async () => {
    const result = await runMain(["ask"]);

    expect(result.code).toBe(EXIT_USAGE);
    expect(result.stderr).toContain("unknown command 'ask'");
  });

  test("npm run answer starts the command from main.ts", () => {
    expect(packageJson.scripts.answer).toBe("node src/main.ts answer");
    // No installable command: main.ts has no shebang, so it only runs through `node`.
    expect(packageJson).not.toHaveProperty("bin");
  });
});
