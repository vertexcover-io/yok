import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod";
import { parseJson } from "./contracts.ts";
import { parseYaml } from "./files.ts";

// How planning, the plan page and qa read the design export's frames and the plan's claims on them.
// All import this one copy, so no two stages disagree on what a frame or a claim is.

export type DesignFrame = Readonly<{ frame: string; width: string }>;

// The `design/FILE` path in each table row of design/INDEX.md, and the Width cell after it.
export const indexedFrames = (index: string): readonly DesignFrame[] =>
  index
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .flatMap((line) => {
      const match = line.match(/`(design\/[^`]+)`\s*\|\s*(\d*)/);
      return match?.[1] === undefined ? [] : [{ frame: match[1], width: match[2] ?? "" }];
    });

// A frame may be listed under several screens; its first entry stands.
const uniqueFrames = (frames: readonly DesignFrame[]): readonly DesignFrame[] =>
  frames.filter(({ frame }, i) => frames.findIndex((other) => other.frame === frame) === i);

const SpecFrameSchema = z.looseObject({
  file: z.string(),
  size: z.array(z.number()).optional(),
});

const specEntries = (value: unknown): readonly unknown[] => {
  if (Array.isArray(value)) return value.flatMap(specEntries);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === "frames" && Array.isArray(child) ? child : specEntries(child),
  );
};

// Every entry of a `frames:` list at any depth of an export's spec.yaml, each file once. The file
// also lists icons and images by `file:`, which are no frames.
export const specFrames = (spec: string): readonly DesignFrame[] => {
  const yaml = parseYaml(spec, "design/spec.yaml");
  if (!yaml.ok) throw new Error(yaml.error);
  return uniqueFrames(
    specEntries(yaml.value).flatMap((entry) => {
      const frame = SpecFrameSchema.safeParse(entry).data;
      return frame === undefined
        ? []
        : [{ frame: `design/${frame.file}`, width: String(frame.size?.[0] ?? "") }];
    }),
  );
};

const ManifestSchema = z.looseObject({
  screens: z.array(z.looseObject({ png: z.string(), width: z.number().optional() })),
});

// The screens of a Figma plugin export's manifest.json.
const manifestFrames = (manifest: string): readonly DesignFrame[] => {
  const json = parseJson(manifest);
  if (!json.ok) throw new Error(`design/manifest.json: ${json.error}`);
  return uniqueFrames(
    ManifestSchema.parse(json.value).screens.map(({ png, width }) => ({
      frame: `design/${png}`,
      width: String(width ?? ""),
    })),
  );
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A step that builds to the frame at the width the index gives it; a frame the index gives no
// width needs none. The phrase may wrap or start with a capital.
export const isBuiltTo = ({ frame, width }: DesignFrame, plan: string): boolean =>
  new RegExp(
    `build\\s+to\\s+${escapeRegExp(frame)}(?![\\w./-])${width === "" ? "" : `\\s+at\\s+${width}px\\b`}`,
    "i",
  ).test(plan);

// A "not built" line that gives a reason. It may wrap after the dash or start with a capital, but
// the dash sits on the frame's line and the reason on the colon's, so neither a bullet below the
// frame nor the line after a bare "not built:" is borrowed.
export const isNotBuilt = (frame: string, plan: string): boolean =>
  new RegExp(`${escapeRegExp(frame)}[ \\t]*[—-]\\s*not\\s+built:[ \\t]*\\S`, "i").test(plan);

const readOptional = (path: string): Promise<string | undefined> =>
  readFile(path, "utf8").catch(() => undefined);

const FRAME_SOURCES = [
  { source: "design/INDEX.md", framesIn: indexedFrames },
  { source: "design/spec.yaml", framesIn: specFrames },
  { source: "design/manifest.json", framesIn: manifestFrames },
] as const;

export type DesignFrameList = Readonly<{ source: string; frames: readonly DesignFrame[] }>;

// The design's frames, from the first of INDEX.md, spec.yaml and manifest.json that names any;
// undefined when the run has no design. A list that cannot be read throws, so a broken export is
// never taken for a run with no design.
export const readDesignFrames = async (
  artifactsDir: string,
): Promise<DesignFrameList | undefined> => {
  const lists = await Promise.all(
    FRAME_SOURCES.map(async ({ source, framesIn }) => ({
      source,
      framesIn,
      text: await readOptional(join(artifactsDir, source)),
    })),
  );
  for (const { source, framesIn, text } of lists) {
    const frames = text === undefined ? [] : framesIn(text);
    if (frames.length > 0) return { source, frames };
  }
  return undefined;
};

export type MarkdownTable = Readonly<{
  header: readonly string[];
  rows: readonly (readonly string[])[];
}>;

const tableCells = (line: string): readonly string[] =>
  line
    .trim()
    .split(/(?<!\\)\|/)
    .slice(1, -1)
    .map((cell) => cell.replaceAll("`", "").trim());

const isSeparator = (line: string): boolean => /^\|[\s:|-]+\|$/.test(line.trim());

// Every markdown table in the text: runs of lines that open with a pipe.
export const markdownTables = (text: string): readonly MarkdownTable[] =>
  text
    .split(/\n(?!\|)/)
    .map((block) => block.split("\n").filter((line) => line.startsWith("|") && !isSeparator(line)))
    .filter((lines) => lines.length > 0)
    .map((lines) => ({
      header: tableCells(lines[0] ?? ""),
      rows: lines.slice(1).map(tableCells),
    }));

export type PlanFrameRow = DesignFrame &
  Readonly<{ screen: string; route: string; built: boolean }>;
export type PlanFrameTable = Readonly<{
  columns: readonly string[];
  rows: readonly PlanFrameRow[];
}>;

// plan.md's "## Design Frames" table; undefined when the plan has no such section. A File cell may
// go on to "— not built: REASON", which `built` reports.
export const planFrameTable = (plan: string): PlanFrameTable | undefined => {
  const section = plan.split(/^## Design Frames[ \t]*$/m)[1]?.split(/^## /m)[0];
  if (section === undefined) return undefined;
  const { header: columns, rows } = markdownTables(section)[0] ?? { header: [], rows: [] };
  return {
    columns,
    rows: rows.map((row) => {
      const cell = (column: string): string => row[columns.indexOf(column)] ?? "";
      const file = cell("File");
      const frame = /design\/[^\s—]+/.exec(file)?.[0] ?? file;
      return {
        frame,
        screen: cell("Screen"),
        width: cell("Width"),
        route: cell("Route"),
        built: !isNotBuilt(frame, file),
      };
    }),
  };
};

// plan.md and every phases/*.md under ARTIFACTS_DIR as one text, backticks dropped so a claim
// reads the same whether or not its path is code-formatted.
export const readPlanText = async (artifactsDir: string): Promise<string> => {
  const phaseFiles = await readdir(join(artifactsDir, "phases")).catch((): string[] => []);
  const paths = [
    join(artifactsDir, "plan.md"),
    ...phaseFiles
      .filter((file) => file.endsWith(".md"))
      .map((file) => join(artifactsDir, "phases", file)),
  ];
  return (await Promise.all(paths.map(readOptional))).join("\n").replaceAll("`", "");
};
