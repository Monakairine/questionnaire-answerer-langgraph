import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { ExcludedDocument, KnowledgeBase, Section } from "../types.ts";

const CURRENT = "current";

const TITLE = /^#\s+(?<title>.+?)\s*$/;
const HEADING = /^##\s+(?<heading>.+?)\s*$/;
const METADATA = /^(?<key>[A-Za-z][A-Za-z ]*?)\s*:\s*(?<value>.+?)\s*$/;

export interface ParsedDocument {
  name: string;
  title: string | null;
  /** Header lines before the first `##`, keys lowercased (`status`, `replaced by`, …). */
  metadata: Map<string, string>;
  /** `[heading, verbatim text]` pairs, in document order. */
  sections: [string, string][];
  warnings: string[];
}

export async function loadKnowledgeBase(kbDir: string): Promise<KnowledgeBase> {
  const entries = await readdir(kbDir, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
  if (names.length === 0) throw new Error(`no Markdown documents found in ${kbDir}`);

  const files = await Promise.all(
    names.map(async (name) => ({ name, markdown: await readFile(path.join(kbDir, name), "utf8") })),
  );
  const documents = files.map(({ name, markdown }) => parseDocument(name, markdown));
  return { ...selectEligible(documents), version: knowledgeBaseVersion(files) };
}

/**
 * A sha256 of every `.md` file read, archived ones included, so editing any document or its
 * `Status` gives a new version. The trace records it to show which knowledge base produced the answers.
 */
export function knowledgeBaseVersion(files: { name: string; markdown: string }[]): string {
  const hash = createHash("sha256");
  for (const { name, markdown } of files) hash.update(`${name}\0${markdown}\0`);
  return `sha256:${hash.digest("hex")}`;
}

export function parseDocument(name: string, markdown: string): ParsedDocument {
  let title: string | null = null;
  const metadata = new Map<string, string>();
  const sections: [string, string[]][] = [];
  const warnings: string[] = [];

  for (const line of markdown.split(/\r\n|\r|\n/)) {
    const heading = HEADING.exec(line)?.groups?.["heading"];
    if (heading !== undefined) {
      sections.push([heading, []]);
      continue;
    }
    const current = sections.at(-1);
    if (current) {
      current[1].push(line);
      continue;
    }
    const titleMatch: string | undefined =
      title === null ? TITLE.exec(line)?.groups?.["title"] : undefined;
    const meta = METADATA.exec(line)?.groups;
    if (titleMatch !== undefined) {
      title = titleMatch;
    } else if (meta?.["key"] && meta["value"]) {
      metadata.set(meta["key"].trim().toLowerCase(), meta["value"]);
    } else if (line.trim()) {
      warnings.push(
        `${name}: text before the first section is ignored: ${JSON.stringify(line.trim())}`,
      );
    }
  }

  return {
    name,
    title,
    metadata,
    sections: sections.map(([heading, lines]) => [heading, lines.join("\n").trim()]),
    warnings,
  };
}

/** Shown as the status of an excluded document that has no `Status` header. */
export const NO_STATUS = "(no Status header)";

/**
 * Documents that are not Current are dropped here, before any index exists, so they can never be
 * cited. A document with no `Status` header is dropped too: nothing says it is still valid.
 */
export function selectEligible(documents: ParsedDocument[]): KnowledgeBase {
  const sections: Section[] = [];
  const excluded: ExcludedDocument[] = [];
  const warnings: string[] = [];

  for (const document of documents) {
    warnings.push(...document.warnings);
    const status = document.metadata.get("status");
    if (status?.toLowerCase() !== CURRENT) {
      if (status === undefined) warnings.push(`${document.name}: no Status header; excluded`);
      excluded.push(
        ExcludedDocument.parse({
          doc: document.name,
          status: status ?? NO_STATUS,
          replacedBy: document.metadata.get("replaced by") ?? null,
        }),
      );
      continue;
    }
    if (document.sections.length === 0) {
      warnings.push(`${document.name}: no '## ' sections; nothing to index`);
    }
    sections.push(...toSections(document, status, warnings));
  }

  return KnowledgeBase.parse({ sections, excluded, warnings });
}

function toSections(document: ParsedDocument, status: string, warnings: string[]): Section[] {
  const seen = new Set<string>();
  return document.sections.map(([original, text]) => {
    // Preserve every section while disambiguating duplicate citation IDs.
    let heading = original;
    for (let n = 2; seen.has(heading); n++) heading = `${original} (${String(n)})`;
    if (heading !== original) {
      warnings.push(
        `${document.name}: duplicate heading ${JSON.stringify(original)} renamed ${JSON.stringify(heading)}`,
      );
    }
    seen.add(heading);
    return Section.parse({
      id: `${document.name}#${heading}`,
      doc: document.name,
      docTitle: document.title,
      heading,
      text,
      docStatus: status,
      effective: document.metadata.get("effective") ?? null,
    });
  });
}
