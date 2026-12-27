import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const DEFAULT_DIST = join(import.meta.dir, "dist");

const bundle = async (entry: string): Promise<string> => {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, entry)],
    format: "iife",
    target: "browser",
    minify: true,
  });
  const [output] = result.outputs;
  if (!result.success || output === undefined) {
    throw new AggregateError(result.logs, `bundling ${entry} failed`);
  }
  return output.text();
};

export const build = async (dist: string = DEFAULT_DIST): Promise<void> => {
  await mkdir(dist, { recursive: true });
  const [code, ui, runCode, page] = await Promise.all([
    bundle("code.ts"),
    bundle("ui.ts"),
    bundle("run-code.ts"),
    readFile(join(import.meta.dir, "ui.html"), "utf8"),
  ]);
  // A `</script` inside the bundle would end the inline script early.
  const script = `<script>${ui.replaceAll("</script", "<\\/script")}</script>`;
  await Promise.all([
    writeFile(join(dist, "code.js"), code),
    writeFile(
      join(dist, "ui.html"),
      page.replace("<!-- ui.js -->", () => script),
    ),
    writeFile(join(dist, "run-code.js"), runCode),
  ]);
};

if (import.meta.main) await build();
