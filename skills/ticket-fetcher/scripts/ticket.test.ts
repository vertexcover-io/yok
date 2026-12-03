import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Zip, ZipPassThrough, zipSync } from "fflate";
import {
  assertPublic,
  downloadFile,
  loadApiKey,
  readZip,
  runProviderCli,
  TicketSchema,
  targetPath,
  validateTicketDir,
  writeDesignIndex,
} from "./ticket.ts";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

const downloaded = (path: string, text = "hello") => ({
  id: `a-${path}`,
  name: path,
  type: "mockup",
  source: "attachment",
  status: "downloaded",
  path,
  mimeType: "text/plain",
  bytes: Buffer.byteLength(text),
  sha256: sha(text),
});

const unavailable = {
  id: "a-x",
  name: "x.png",
  type: "screenshot",
  source: "attachment",
  status: "unavailable",
  reason: "403",
};

const ticket = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  provider: "linear",
  id: "abc",
  key: "ENG-1",
  url: "https://linear.app/x/issue/ENG-1",
  title: "Add export",
  body: "body",
  properties: { status: "Todo", labels: ["export"] },
  comments: [{ id: "c1", body: "see mockup", author: "Sam", createdAt: "2026-09-30T00:00:00Z" }],
  references: [{ url: "https://example.com", kind: "external", context: "design" }],
  assets: [],
  complete: true,
  fetchedAt: "2026-09-30T00:00:00Z",
  ...overrides,
});

describe("TicketSchema", () => {
  test("SC1: a full ticket with both asset kinds parses", () => {
    const parsed = TicketSchema.safeParse(
      ticket({ assets: [downloaded("m.png"), unavailable], complete: false }),
    );
    expect(parsed.success).toBe(true);
  });

  test.each([
    ["a bad sha256", { assets: [{ ...downloaded("m.png"), sha256: "abc" }] }],
    ["an unavailable asset carrying a path", { assets: [{ ...unavailable, path: "x.png" }] }],
  ])("SC2: rejects %s", (_label, overrides) => {
    expect(TicketSchema.safeParse(ticket(overrides)).success).toBe(false);
  });
});

describe("validateTicketDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ticket-"));
  });

  const write = (value: unknown) => writeFileSync(join(dir, "ticket.json"), JSON.stringify(value));

  test("SC4: a good bundle validates", async () => {
    writeFileSync(join(dir, "m.png"), "hello");
    write(ticket({ assets: [downloaded("m.png")] }));
    expect(await validateTicketDir(dir)).toEqual({ ok: true, path: join(dir, "ticket.json") });
  });

  const outside = (target: string) => {
    const folder = mkdtempSync(join(tmpdir(), "outside-"));
    writeFileSync(join(folder, "secret"), "hello");
    symlinkSync(join(folder, "secret"), target);
  };

  test.each([
    ["SC5: a path that leaves the folder", "no directory part", [downloaded("../m.png")], () => {}],
    ["SC6: a missing file", "(m.png): file is missing", [downloaded("m.png")], () => {}],
    [
      "SC7: a hash mismatch",
      "sha256 does not match",
      [{ ...downloaded("m.png"), bytes: 7 }],
      (d: string) => writeFileSync(join(d, "m.png"), "changed"),
    ],
    [
      "SC9: duplicate paths",
      "duplicate asset path m.png",
      [downloaded("m.png"), { ...downloaded("m.png"), id: "other" }],
      (d: string) => writeFileSync(join(d, "m.png"), "hello"),
    ],
    [
      "SC10: complete true with an unavailable asset",
      "complete must be false",
      [unavailable],
      () => {},
    ],
    [
      "SC11: a symlink pointing outside the folder",
      "file resolves outside the folder",
      [downloaded("m.png")],
      (d: string) => outside(join(d, "m.png")),
    ],
    [
      "SC12: a directory in place of a file",
      "not a regular file",
      [downloaded("m.png")],
      (d: string) => mkdirSync(join(d, "m.png")),
    ],
  ])("%s is an issue", async (_label, issue, assets, arrange) => {
    arrange(dir);
    write(ticket({ assets }));
    const result = await validateTicketDir(dir);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain(issue);
  });

  test("a bundle whose designs the design script moved to the sibling design folder still validates", async () => {
    const ticketDir = join(mkdtempSync(join(tmpdir(), "run-")), "ticket");
    mkdirSync(ticketDir);
    const page = '<link href="s.css">';
    writeFileSync(join(ticketDir, "m.png"), "hello");
    writeFileSync(join(ticketDir, "home.html"), page);
    writeFileSync(join(ticketDir, "s.css"), "a{}");
    const image = { ...downloaded("m.png"), mimeType: "image/png" };
    const mockup = { ...downloaded("home.html", page), mimeType: "text/html" };
    const sheet = { ...downloaded("s.css", "a{}"), type: "code", mimeType: "text/css" };
    writeFileSync(
      join(ticketDir, "ticket.json"),
      JSON.stringify(ticket({ assets: [image, mockup, sheet] })),
    );
    await writeDesignIndex(ticketDir, join(ticketDir, "..", "design"), []);

    expect(await validateTicketDir(ticketDir)).toEqual({
      ok: true,
      path: join(ticketDir, "ticket.json"),
    });
  });

  test("SC8: a size mismatch is the only issue, since the file is not hashed", async () => {
    writeFileSync(join(dir, "m.png"), "hello!");
    write(ticket({ assets: [downloaded("m.png")] }));
    expect(await validateTicketDir(dir)).toEqual({
      ok: false,
      issues: ["asset a-m.png (m.png): bytes is 6, not 5"],
    });
  });

  test("SC13: a missing or malformed ticket.json is an issue", async () => {
    expect((await validateTicketDir(dir)).ok).toBe(false);
    writeFileSync(join(dir, "ticket.json"), "{not json");
    expect((await validateTicketDir(dir)).ok).toBe(false);
  });
});

// The 8-byte PNG signature and an IHDR chunk carrying WIDTH, all the index reads.
const png = (width: number): Buffer => {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12);
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(100, 20);
  return head;
};

// A whole IHDR chunk, then a pHYs chunk recording PIXELS_PER_METRE, as a 2x screenshot writes it.
const densePng = (width: number, pixelsPerMetre: number): Buffer => {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4);
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(100, 12);
  const phys = Buffer.alloc(21);
  phys.writeUInt32BE(9, 0);
  phys.write("pHYs", 4);
  phys.writeUInt32BE(pixelsPerMetre, 8);
  phys.writeUInt32BE(pixelsPerMetre, 12);
  phys.writeUInt8(1, 16);
  return Buffer.concat([png(0).subarray(0, 8), ihdr, phys]);
};

const asset = (path: string, mimeType: string, type = "mockup") => ({
  ...downloaded(path),
  mimeType,
  type,
});

// A Figma plugin export of two 375-wide screens, drawn at 2x, with an icon and the designer's notes.
const logoMakerZip = (formatVersion = 1): Buffer =>
  zipOf({
    "Logo-Maker/spec.yaml": Buffer.from(
      [
        "conventions:",
        `  format_version: ${formatVersion}`,
        "screens:",
        "  - image: screens/001-Add-Logo.png",
        "    size: [375, 812]",
        "  - image: screens/002-Chat.png",
        "    size: [375, 812]",
        "",
      ].join("\n"),
    ),
    "Logo-Maker/screens/001-Add-Logo.png": png(750),
    "Logo-Maker/screens/002-Chat.png": png(750),
    "Logo-Maker/assets/icons/x.svg": Buffer.from("<svg/>"),
    "Logo-Maker/DEV_NOTES.md": Buffer.from("# Dev notes\n"),
  });

// An export of ROOT holding one 375-wide screen, IMAGE.
const oneScreenZip = (root: string, image: string): Buffer =>
  zipOf({
    [`${root}/spec.yaml`]: Buffer.from(
      `conventions:\n  format_version: 1\nscreens:\n  - image: screens/${image}\n    size: [375, 812]\n`,
    ),
    [`${root}/screens/${image}`]: png(750),
    [`${root}/DEV_NOTES.md`]: Buffer.from("# Dev notes\n"),
  });

const LOGO_MAKER_ROWS = [
  "|  | `design/Logo-Maker/screens/001-Add-Logo.png` | 375 | Figma export `Logo-Maker` |  |",
  "|  | `design/Logo-Maker/screens/002-Chat.png` | 375 | Figma export `Logo-Maker` |  |",
];

const LOGO_MAKER_FILES = [
  "DEV_NOTES.md",
  "assets/icons/x.svg",
  "screens/001-Add-Logo.png",
  "screens/002-Chat.png",
  "spec.yaml",
];

describe("writeDesignIndex", () => {
  let ticketDir: string;
  let designDir: string;
  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), "design-"));
    ticketDir = join(root, "ticket");
    designDir = join(root, "design");
    mkdirSync(ticketDir);
  });

  const arrange = (files: Record<string, string | Buffer>, overrides: Record<string, unknown>) => {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(ticketDir, name), body);
    writeFileSync(join(ticketDir, "ticket.json"), JSON.stringify(ticket(overrides)));
  };

  const readIndex = () => readFileSync(join(designDir, "INDEX.md"), "utf8");
  const tableRows = () =>
    readIndex()
      .split("\n")
      .filter((line) => line.startsWith("|  |"));

  const sc1Ticket = () =>
    arrange(
      { "list.png": png(1440), "invoices.html": "<html></html>" },
      { assets: [asset("list.png", "image/png"), asset("invoices.html", "text/html")] },
    );

  test("SC1 (design): an image and an HTML mockup land in the design folder, and the index lists the image with its width", async () => {
    sc1Ticket();

    const result = await writeDesignIndex(ticketDir, designDir, []);

    expect(existsSync(join(designDir, "list.png"))).toBe(true);
    expect(readFileSync(join(designDir, "invoices", "index.html"), "utf8")).toBe("<html></html>");
    expect(tableRows()).toEqual(["|  | `design/list.png` | 1440 | attachment `list.png` |  |"]);
    expect(result).toEqual({
      index: join(designDir, "INDEX.md"),
      mockups: [join(designDir, "invoices", "index.html")],
      figma: [],
      spec: null,
      exports: [],
    });
    expect(readIndex()).not.toContain("Figma export");
  });

  test("an image and an HTML mockup leave the ticket folder: each exists once, under design/", async () => {
    sc1Ticket();

    await writeDesignIndex(ticketDir, designDir, []);

    expect(existsSync(join(ticketDir, "list.png"))).toBe(false);
    expect(existsSync(join(ticketDir, "invoices.html"))).toBe(false);
    expect(existsSync(join(designDir, "list.png"))).toBe(true);
    expect(existsSync(join(designDir, "invoices", "index.html"))).toBe(true);
  });

  test("a design file gone from both the ticket folder and its design path fails the run, naming the path", async () => {
    sc1Ticket();
    await writeDesignIndex(ticketDir, designDir, []);
    rmSync(join(designDir, "list.png"));

    await expect(writeDesignIndex(ticketDir, designDir, [])).rejects.toThrow(
      join(designDir, "list.png"),
    );
  });

  test("SC2 (design): a second run indexes the mockup shot and the Figma export the agent added, sorted by file name", async () => {
    sc1Ticket();
    await writeDesignIndex(ticketDir, designDir, []);
    writeFileSync(join(designDir, "invoices--empty.png"), png(390));
    writeFileSync(join(designDir, "figma--header.png"), png(800));

    await writeDesignIndex(ticketDir, designDir, []);

    expect(tableRows()).toEqual([
      "|  | `design/figma--header.png` | 800 | Figma export |  |",
      "|  | `design/invoices--empty.png` | 390 | HTML mockup `design/invoices/index.html` |  |",
      "|  | `design/list.png` | 1440 | attachment `list.png` |  |",
    ]);
  });

  test.each([
    ["a 2x screenshot at 144 dpi", 2880, 5669, "1440"],
    ["a 3x export at 216 dpi", 1170, 8504, "390"],
    ["a 96 dpi export", 1440, 3780, "1440"],
    ["a 300 dpi print export", 1440, 11811, "1440"],
  ])("%s is indexed at the width it was drawn for", async (_, width, pixelsPerMetre, cell) => {
    arrange(
      { "list.png": densePng(width, pixelsPerMetre) },
      { assets: [asset("list.png", "image/png")] },
    );

    await writeDesignIndex(ticketDir, designDir, []);

    expect(tableRows()).toEqual([
      `|  | \`design/list.png\` | ${cell} | attachment \`list.png\` |  |`,
    ]);
  });

  test("a .png mockup served without a Content-Type is indexed by its extension", async () => {
    arrange(
      { "home.png": png(1440), "notes.bin": "x" },
      {
        assets: [
          asset("home.png", "application/octet-stream"),
          asset("notes.bin", "application/octet-stream"),
        ],
      },
    );

    await writeDesignIndex(ticketDir, designDir, []);

    expect(tableRows()).toEqual(["|  | `design/home.png` | 1440 | attachment `home.png` |  |"]);
  });

  test("an extensionless image and an SVG mockup are each indexed, not only copied", async () => {
    arrange(
      { a1b2c3: png(1440), "logo.svg": "<svg/>" },
      { assets: [asset("a1b2c3", "image/png"), asset("logo.svg", "image/svg+xml")] },
    );

    await writeDesignIndex(ticketDir, designDir, []);

    expect(tableRows()).toEqual([
      "|  | `design/a1b2c3` | 1440 | attachment `a1b2c3` |  |",
      "|  | `design/logo.svg` |  | attachment `logo.svg` |  |",
    ]);
  });

  test("the ticket files an HTML mockup links to land beside it, once: a linked image is part of the page, not a frame", async () => {
    arrange(
      {
        "invoices.html": '<link href="styles.css?v=2"><img src=logo.png><img src="home.png">',
        "styles.css": "a{}",
        "logo.png": png(64),
        "home.png": png(1440),
        "list.png": png(1440),
      },
      {
        assets: [
          asset("invoices.html", "text/html"),
          asset("styles.css", "text/css", "code"),
          asset("logo.png", "image/png"),
          asset("home.png", "image/png"),
          asset("list.png", "image/png"),
        ],
      },
    );

    await writeDesignIndex(ticketDir, designDir, []);

    expect(readFileSync(join(designDir, "invoices", "styles.css"), "utf8")).toBe("a{}");
    expect(existsSync(join(designDir, "invoices", "logo.png"))).toBe(true);
    expect(existsSync(join(designDir, "invoices", "home.png"))).toBe(true);
    expect(existsSync(join(designDir, "invoices", "list.png"))).toBe(false);
    expect(existsSync(join(designDir, "logo.png"))).toBe(false);
    expect(existsSync(join(ticketDir, "styles.css"))).toBe(false);
    expect(tableRows()).toEqual(["|  | `design/list.png` | 1440 | attachment `list.png` |  |"]);
  });

  test("a self-contained HTML mockup's folder holds only index.html; the ticket's images stay frames", async () => {
    arrange(
      { "invoices.html": "<h1>Invoices</h1><p>see list.png</p>", "list.png": png(1440) },
      { assets: [asset("invoices.html", "text/html"), asset("list.png", "image/png")] },
    );

    await writeDesignIndex(ticketDir, designDir, []);

    expect(readdirSync(join(designDir, "invoices"))).toEqual(["index.html"]);
    expect(tableRows()).toEqual(["|  | `design/list.png` | 1440 | attachment `list.png` |  |"]);
  });

  test("a stylesheet two mockups link to sits beside each, and a second run keeps both", async () => {
    arrange(
      { "a.html": "<link href=s.css>", "b.html": "<link href=s.css>", "s.css": "a{}" },
      {
        assets: [
          asset("a.html", "text/html"),
          asset("b.html", "text/html"),
          asset("s.css", "text/css", "code"),
        ],
      },
    );

    await writeDesignIndex(ticketDir, designDir, []);
    await writeDesignIndex(ticketDir, designDir, []);

    expect(readFileSync(join(designDir, "a", "s.css"), "utf8")).toBe("a{}");
    expect(readFileSync(join(designDir, "b", "s.css"), "utf8")).toBe("a{}");
  });

  test("a ticket file named index.html beside a mockup never replaces the mockup's page", async () => {
    arrange(
      { "pricing.html": "<h1>Choose your plan</h1>", "index.html": "<h1>Release notes</h1>" },
      {
        assets: [asset("pricing.html", "text/html"), asset("index.html", "text/html", "document")],
      },
    );

    await writeDesignIndex(ticketDir, designDir, []);

    expect(readFileSync(join(designDir, "pricing", "index.html"), "utf8")).toBe(
      "<h1>Choose your plan</h1>",
    );
  });

  test("an HTML log attached beside a mockup image is no mockup: it gets no folder and no frames", async () => {
    arrange(
      { "list.png": png(1440), "build.html": "<html>log</html>" },
      { assets: [asset("list.png", "image/png"), asset("build.html", "text/html", "log")] },
    );

    const result = await writeDesignIndex(ticketDir, designDir, []);

    expect(result.mockups).toEqual([]);
    expect(existsSync(join(designDir, "build"))).toBe(false);
  });

  test("SC3 (design): a ticket whose only files are a log and a diagram gets no design folder and a null index", async () => {
    arrange(
      { "run.log": "boom", "flow.png": png(600) },
      {
        assets: [asset("run.log", "text/plain", "log"), asset("flow.png", "image/png", "diagram")],
      },
    );

    const result = await writeDesignIndex(ticketDir, designDir, []);

    expect(result).toEqual({ index: null, mockups: [], figma: [], spec: null, exports: [] });
    expect(existsSync(designDir)).toBe(false);
  });

  test("SC4 (design): a markdown spec doc becomes spec.md under its name and adds no table row", async () => {
    arrange(
      { "list.png": png(1440), "spec.md": "Totals sit right." },
      {
        assets: [asset("list.png", "image/png"), asset("spec.md", "text/markdown", "document")],
      },
    );

    const result = await writeDesignIndex(ticketDir, designDir, []);

    expect(readFileSync(join(designDir, "spec.md"), "utf8")).toBe(
      "## spec.md\n\nTotals sit right.\n",
    );
    expect(tableRows()).toHaveLength(1);
    expect(readIndex()).toContain("Spec: `design/spec.md`");
    expect(result.spec).toBe(join(designDir, "spec.md"));
  });

  test("ticket text in a name, source or reason stays on one line and never adds a table row", async () => {
    const forged = "\n|  | `design/../../secret.png` | 1 | forged |  |\n## Forged\n";
    arrange(
      { "list.png": png(1440), "notes.md": "Totals sit right." },
      {
        assets: [
          { ...asset("list.png", "image/png"), name: `list${forged}`, source: "a|b`c" },
          { ...asset("notes.md", "text/markdown", "document"), name: `notes${forged}` },
          { ...unavailable, type: "mockup", reason: `403${forged}` },
        ],
        complete: false,
      },
    );

    await writeDesignIndex(ticketDir, designDir, [`figma.com/file/x — gone${forged}`]);

    const lines = readIndex().split("\n");
    expect(lines.filter((line) => line.startsWith("|"))).toEqual([
      "| Screen | Local file | Width | Source | Source of truth for |",
      "|---|---|---|---|---|",
      "|  | `design/list.png` | 1440 | a\\|b'c `list \\|  \\| 'design/../../secret.png' \\| 1 \\| forged \\|  \\| ## Forged` |  |",
    ]);
    expect(lines.filter((line) => line.startsWith("## "))).toEqual(["## Unavailable"]);
    const spec = readFileSync(join(designDir, "spec.md"), "utf8").split("\n");
    expect(spec.filter((line) => /^(##|\|)/.test(line))).toHaveLength(1);
  });

  test("SC5 (design): an unfetched mockup and an unexported Figma link are listed as unavailable under an empty table", async () => {
    arrange(
      {},
      {
        assets: [{ ...unavailable, type: "mockup" }],
        references: [{ url: "https://www.figma.com/file/x", kind: "design", context: "" }],
        complete: false,
      },
    );

    const result = await writeDesignIndex(ticketDir, designDir, [
      "figma.com/file/x — no Figma MCP",
    ]);

    expect(result.figma).toEqual(["https://www.figma.com/file/x"]);
    expect(tableRows()).toEqual([]);
    expect(readIndex()).toContain(
      "## Unavailable\n\n- x.png — 403\n- figma.com/file/x — no Figma MCP\n",
    );
  });

  const exportLine =
    "Figma export `Logo-Maker`: `design/Logo-Maker/spec.yaml` · `design/Logo-Maker/DEV_NOTES.md`";

  const recorded = (path: string, mimeType: string, body: Buffer, type = "mockup") => ({
    ...asset(path, mimeType, type),
    bytes: body.length,
    sha256: createHash("sha256").update(body).digest("hex"),
  });

  test("a ticket zip with no FOLDER/spec.yaml is left in the ticket folder and the rest is indexed; passed with --zip it is refused", async () => {
    const [list, logs] = [png(1440), zipOf({ "logs/server.log": Buffer.from("boom") })];
    arrange(
      { "list.png": list, "logs.zip": logs },
      {
        assets: [
          recorded("list.png", "image/png", list),
          recorded("logs.zip", "application/zip", logs, "log"),
        ],
      },
    );

    const result = await writeDesignIndex(ticketDir, designDir, []);
    const refused = String(
      await writeDesignIndex(null, designDir, [], [join(ticketDir, "logs.zip")]).catch(
        (e: unknown) => e,
      ),
    );

    expect(tableRows()).toEqual(["|  | `design/list.png` | 1440 | attachment `list.png` |  |"]);
    expect(result.exports).toEqual([]);
    expect(readdirSync(designDir).sort()).toEqual(["INDEX.md", "list.png"]);
    expect(existsSync(join(ticketDir, "logs.zip"))).toBe(true);
    expect(refused).toContain("logs.zip");
    expect(refused).toContain("not a Figma design export");
  });

  test("SC27: a ticket's design zip is unpacked whole and its screens indexed at their frame width, the same on a second run", async () => {
    const [list, zip] = [png(1440), logoMakerZip()];
    arrange(
      { "list.png": list, "export.zip": zip },
      {
        assets: [
          recorded("list.png", "image/png", list),
          recorded("export.zip", "application/zip", zip),
        ],
      },
    );

    const result = await writeDesignIndex(ticketDir, designDir, []);
    const first = readIndex();
    await writeDesignIndex(ticketDir, designDir, []);

    const unpacked = readdirSync(join(designDir, "Logo-Maker"), {
      recursive: true,
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        join(entry.parentPath, entry.name).slice(join(designDir, "Logo-Maker/").length),
      )
      .sort();
    expect(unpacked).toEqual(LOGO_MAKER_FILES);
    expect(existsSync(join(ticketDir, "export.zip"))).toBe(true);
    expect(await validateTicketDir(ticketDir)).toEqual({
      ok: true,
      path: join(ticketDir, "ticket.json"),
    });
    expect(tableRows()).toEqual([
      "|  | `design/list.png` | 1440 | attachment `list.png` |  |",
      ...LOGO_MAKER_ROWS,
    ]);
    expect(first).toContain(`\n\n${exportLine}\n`);
    expect(result.exports).toEqual([join(designDir, "Logo-Maker", "spec.yaml")]);
    expect(readIndex()).toBe(first);
  });

  test("an EXPORT.ZIP on the ticket and a second export passed with --zip are both unpacked and indexed", async () => {
    const zip = logoMakerZip();
    arrange({ "EXPORT.ZIP": zip }, { assets: [recorded("EXPORT.ZIP", "application/zip", zip)] });
    const onboarding = join(ticketDir, "..", "onboarding.zip");
    writeFileSync(onboarding, oneScreenZip("Onboarding", "001-Welcome.png"));

    const result = await writeDesignIndex(ticketDir, designDir, [], [onboarding]);

    expect(result.exports).toEqual([
      join(designDir, "Logo-Maker", "spec.yaml"),
      join(designDir, "Onboarding", "spec.yaml"),
    ]);
    expect(tableRows()).toEqual([
      ...LOGO_MAKER_ROWS,
      "|  | `design/Onboarding/screens/001-Welcome.png` | 375 | Figma export `Onboarding` |  |",
    ]);
  });

  test("two exports of one Figma file each get a folder, the later one suffixed -2, the same on a second run", async () => {
    const [older, newer] = [logoMakerZip(), oneScreenZip("Logo-Maker", "003-Settings.png")];
    arrange(
      { "export.zip": older, "export-2.zip": newer },
      {
        assets: [
          recorded("export.zip", "application/zip", older),
          recorded("export-2.zip", "application/zip", newer),
        ],
      },
    );

    const result = await writeDesignIndex(ticketDir, designDir, []);
    const first = readIndex();
    await writeDesignIndex(ticketDir, designDir, []);

    expect(result.exports).toEqual([
      join(designDir, "Logo-Maker", "spec.yaml"),
      join(designDir, "Logo-Maker-2", "spec.yaml"),
    ]);
    expect(readdirSync(join(designDir, "Logo-Maker-2", "screens"))).toEqual(["003-Settings.png"]);
    expect(tableRows()).toEqual([
      ...LOGO_MAKER_ROWS,
      "|  | `design/Logo-Maker-2/screens/003-Settings.png` | 375 | Figma export `Logo-Maker-2` |  |",
    ]);
    expect(readIndex()).toBe(first);
  });

  test("a zip passed with --zip keeps its own folder name; a ticket attachment of the same export goes to -2", async () => {
    const attached = logoMakerZip();
    arrange(
      { "export.zip": attached },
      { assets: [recorded("export.zip", "application/zip", attached)] },
    );
    const named = join(ticketDir, "..", "named.zip");
    writeFileSync(named, oneScreenZip("Logo-Maker", "003-Settings.png"));

    await writeDesignIndex(ticketDir, designDir, [], [named]);

    expect(readdirSync(join(designDir, "Logo-Maker", "screens"))).toEqual(["003-Settings.png"]);
    expect(readdirSync(join(designDir, "Logo-Maker-2", "screens")).sort()).toEqual([
      "001-Add-Logo.png",
      "002-Chat.png",
    ]);
  });

  test("a -2 suffix never takes another zip's own folder: the second copy of an export goes to -3", async () => {
    const zips = {
      "a.zip": oneScreenZip("Logo-Maker", "001-A.png"),
      "b.zip": oneScreenZip("Logo-Maker", "001-B.png"),
      "c.zip": oneScreenZip("Logo-Maker-2", "001-C.png"),
    };
    arrange(zips, {
      assets: Object.entries(zips).map(([name, body]) => recorded(name, "application/zip", body)),
    });

    await writeDesignIndex(ticketDir, designDir, []);

    const screens = (folder: string) => readdirSync(join(designDir, folder, "screens"));
    expect([screens("Logo-Maker"), screens("Logo-Maker-2"), screens("Logo-Maker-3")]).toEqual([
      ["001-A.png"],
      ["001-C.png"],
      ["001-B.png"],
    ]);
  });

  test("a zip whose folder would land on a mockup or on a folder added by hand is refused, and nothing is deleted", async () => {
    const page = "<html></html>";
    arrange({ "invoices.html": page }, { assets: [asset("invoices.html", "text/html")] });
    const onMockup = join(ticketDir, "..", "invoices.zip");
    writeFileSync(onMockup, oneScreenZip("invoices", "001-A.png"));
    mkdirSync(join(designDir, "notes"), { recursive: true });
    writeFileSync(join(designDir, "notes", "keep.md"), "mine");
    const onNotes = join(ticketDir, "..", "notes.zip");
    writeFileSync(onNotes, oneScreenZip("notes", "001-A.png"));

    const mockupRefused = String(
      await writeDesignIndex(ticketDir, designDir, [], [onMockup]).catch((e: unknown) => e),
    );
    const notesRefused = String(
      await writeDesignIndex(null, designDir, [], [onNotes]).catch((e: unknown) => e),
    );

    expect(mockupRefused).toContain(`${onMockup}: its folder invoices`);
    expect(notesRefused).toContain(`${onNotes}: its folder notes`);
    expect(readFileSync(join(designDir, "notes", "keep.md"), "utf8")).toBe("mine");
    expect(existsSync(join(designDir, "invoices"))).toBe(false);
  });

  test("a folder added by hand that holds its own spec.yaml is no export: a zip of that name is refused, nothing is deleted, and a run with no zip still indexes", async () => {
    mkdirSync(join(designDir, "notes"), { recursive: true });
    writeFileSync(join(designDir, "notes", "spec.yaml"), "title: my notes\n");
    const onNotes = join(ticketDir, "..", "notes.zip");
    writeFileSync(onNotes, oneScreenZip("notes", "001-A.png"));

    const refused = String(
      await writeDesignIndex(null, designDir, [], [onNotes]).catch((e: unknown) => e),
    );
    const rerun = await writeDesignIndex(null, designDir, [], []);

    expect(refused).toContain(`${onNotes}: its folder notes`);
    expect(readdirSync(join(designDir, "notes"))).toEqual(["spec.yaml"]);
    expect(rerun.exports).toEqual([]);
  });

  test("a zip that fails part way leaves the earlier export whole, and a half-written folder left by a crash is no export", async () => {
    const older = join(ticketDir, "older.zip");
    writeFileSync(older, logoMakerZip());
    await writeDesignIndex(null, designDir, [], [older]);
    const before = readIndex();
    const broken = declaring(
      {
        "Logo-Maker/spec.yaml": Buffer.from(SPEC_YAML),
        "Logo-Maker/DEV_NOTES.md": Buffer.from("x".repeat(100)),
      },
      [SPEC_YAML.length, 2],
    );
    const brokenPath = join(ticketDir, "broken.zip");
    writeFileSync(brokenPath, broken);
    mkdirSync(join(designDir, ".Other.partial"), { recursive: true });
    writeFileSync(join(designDir, ".Other.partial", "spec.yaml"), SPEC_YAML);

    const refused = String(
      await writeDesignIndex(null, designDir, [], [brokenPath]).catch((e: unknown) => e),
    );
    const rerun = await writeDesignIndex(null, designDir, [], []);

    expect(refused).toContain("larger than 2 bytes");
    expect(readdirSync(join(designDir, "Logo-Maker", "screens")).sort()).toEqual([
      "001-Add-Logo.png",
      "002-Chat.png",
    ]);
    expect(rerun.exports).toEqual([join(designDir, "Logo-Maker", "spec.yaml")]);
    expect(readIndex()).toBe(before);
  });

  test("a newer zip of one export replaces its folder, leaving no stale screen, and a run with no zip keeps it", async () => {
    const [older, newer] = [join(ticketDir, "older.zip"), join(ticketDir, "newer.zip")];
    writeFileSync(older, logoMakerZip());
    writeFileSync(newer, oneScreenZip("Logo-Maker", "003-Settings.png"));

    await writeDesignIndex(null, designDir, [], [older]);
    await writeDesignIndex(null, designDir, [], [newer]);
    const replaced = readIndex();
    await writeDesignIndex(null, designDir, [], []);

    expect(readdirSync(join(designDir, "Logo-Maker", "screens"))).toEqual(["003-Settings.png"]);
    expect(readIndex()).toBe(replaced);
  });

  test("a ticket zip with no FOLDER/spec.yaml is skipped by its names alone, never inflated", async () => {
    const logs = declaring({ "logs/server.log": Buffer.from("x".repeat(100)) }, [2]);
    arrange(
      { "logs.zip": logs },
      { assets: [recorded("logs.zip", "application/zip", logs, "log")] },
    );

    const result = await writeDesignIndex(ticketDir, designDir, []);

    expect(result).toEqual({ index: null, mockups: [], figma: [], spec: null, exports: [] });
  });

  test("ticket zips with no FOLDER/spec.yaml in a zip method or size yok does not unpack are left alone; passed with --zip they are refused", async () => {
    const bzip2 = zipOf({ "logs/server.log": Buffer.from("boom") });
    bzip2.writeUInt16LE(12, centralDirectory(bzip2) + 10);
    const huge = declaring({ "dump/core": Buffer.from("x") }, [3 * 1024 ** 3]);
    const list = png(1440);
    arrange(
      { "list.png": list, "logs.zip": bzip2, "dump.zip": huge },
      {
        assets: [
          recorded("list.png", "image/png", list),
          recorded("logs.zip", "application/zip", bzip2, "log"),
          recorded("dump.zip", "application/zip", huge, "log"),
        ],
      },
    );

    const result = await writeDesignIndex(ticketDir, designDir, []);
    const refused = await Promise.all(
      ["logs.zip", "dump.zip"].map(async (name) =>
        String(
          await writeDesignIndex(null, designDir, [], [join(ticketDir, name)]).catch(
            (e: unknown) => e,
          ),
        ),
      ),
    );

    expect(tableRows()).toEqual(["|  | `design/list.png` | 1440 | attachment `list.png` |  |"]);
    expect(result.exports).toEqual([]);
    expect(refused.map((error) => error.includes("not a Figma design export"))).toEqual([
      true,
      true,
    ]);
  });

  test("two zips that together declare more than 2 GiB are refused before either is written", async () => {
    const big = (root: string) =>
      declaring(
        {
          [`${root}/spec.yaml`]: Buffer.from(SPEC_YAML),
          [`${root}/DEV_NOTES.md`]: Buffer.from("x"),
        },
        [SPEC_YAML.length, 1.5 * 1024 ** 3],
      );
    const [one, two] = [join(ticketDir, "one.zip"), join(ticketDir, "two.zip")];
    writeFileSync(one, big("One"));
    writeFileSync(two, big("Two"));

    const refused = String(
      await writeDesignIndex(null, designDir, [], [one, two]).catch((e: unknown) => e),
    );

    expect(refused).toContain("more than 2 GiB");
    expect(existsSync(designDir)).toBe(false);
  });

  test("SC28: a zip from a plain prompt is indexed with no ticket, and format version 2 is refused naming the zip's spec.yaml, before any file is written", async () => {
    const zipPath = join(ticketDir, "export.zip");
    writeFileSync(zipPath, logoMakerZip());
    const newerZip = join(ticketDir, "newer.zip");
    writeFileSync(newerZip, logoMakerZip(2));
    const newerDesignDir = join(ticketDir, "..", "newer-design");

    const result = await writeDesignIndex(null, designDir, [], [zipPath]);
    const refused = String(
      await writeDesignIndex(null, newerDesignDir, [], [newerZip]).catch((e: unknown) => e),
    );

    expect(tableRows()).toEqual(LOGO_MAKER_ROWS);
    expect(result.figma).toEqual([]);
    expect(result.mockups).toEqual([]);
    expect(refused).toContain(`${newerZip}: Logo-Maker/spec.yaml`);
    expect(refused).toContain("format_version");
    expect(existsSync(newerDesignDir)).toBe(false);
  });
});

const SPEC_YAML = "conventions:\n  format_version: 1\nscreens: []\n";

// fflate is the zip library the Figma plugin writes its zip with. Level 0 stores an entry and
// any other level deflates it.
const zipOf = (files: Record<string, Uint8Array | [Uint8Array, { level: 0 | 6 }]>): Buffer =>
  Buffer.from(zipSync(files));

// A zip holding ENTRIES in order, a path listed twice included, as zipSync cannot write.
const zipOfEntries = (entries: readonly (readonly [string, Uint8Array])[]): Buffer => {
  const chunks: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error !== null) throw error;
    chunks.push(chunk);
  });
  for (const [path, data] of entries) {
    const entry = new ZipPassThrough(path);
    zip.add(entry);
    entry.push(data, true);
  }
  zip.end();
  return Buffer.concat(chunks);
};

// The central directory starts at the offset its end record holds at byte 16.
const centralDirectory = (zip: Buffer): number =>
  zip.readUInt32LE(zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 16);

// The zip of FILES whose central-directory records declare SIZES unpacked bytes, in order.
const declaring = (
  files: Record<string, Uint8Array | [Uint8Array, { level: 0 | 6 }]>,
  sizes: readonly number[],
): Buffer => {
  const zip = zipOf(files);
  const next = (offset: number): number =>
    offset + 46 + zip.readUInt16LE(offset + 28) + zip.readUInt16LE(offset + 30);
  sizes.reduce((offset, size) => {
    zip.writeUInt32LE(size, offset + 24);
    return next(offset);
  }, centralDirectory(zip));
  return zip;
};

describe("readZip", () => {
  const spec = Buffer.from(SPEC_YAML);
  const image = png(750);
  const pluginZip = () =>
    zipOf({
      "Root/spec.yaml": [spec, { level: 6 }],
      "Root/screens/001-A.png": [image, { level: 0 }],
      "Root/assets/": new Uint8Array(0),
    });

  test("SC25: a deflated and a stored entry read back byte for byte with no directory entry; other bytes or an unknown method are refused", () => {
    expect([...readZip(pluginZip())].map((e) => [e.path, e.data])).toEqual([
      ["Root/spec.yaml", spec],
      ["Root/screens/001-A.png", image],
    ]);

    expect(() => [...readZip(Buffer.from("not a zip"))]).toThrow("not a zip file");

    const patched = pluginZip();
    patched.writeUInt16LE(12, centralDirectory(patched) + 10);
    expect(() => [...readZip(patched)]).toThrow("method 12");
  });

  test("entries are inflated one at a time, as they are read, so a zip is never held unpacked whole", () => {
    const zip = declaring(
      { "Root/spec.yaml": [spec, { level: 6 }], "Root/DEV_NOTES.md": Buffer.from("x".repeat(100)) },
      [spec.length, 2],
    );
    const entries = readZip(zip);

    expect(entries.next().value).toEqual({ path: "Root/spec.yaml", data: spec });
    expect(() => entries.next()).toThrow("larger than 2 bytes");
  });

  test("a zip of 60,000 entries reads every one, not a stack overflow", () => {
    const files = Object.fromEntries(
      Array.from({ length: 60_000 }, (_, i) => [`Root/screens/${i}.png`, new Uint8Array([1])]),
    );

    expect([...readZip(zipOf(files))]).toHaveLength(60_000);
  });
});

describe("writeDesignIndex with --zip", () => {
  const spec = Buffer.from(SPEC_YAML);
  const text = Buffer.from("x");

  test("every kind of file the plugin writes is unpacked", async () => {
    const files = [
      "spec.yaml",
      "DEV_NOTES.md",
      "screens/001-A.png",
      "assets/icons/x.svg",
      ...["png", "jpg", "gif", "webp", "bin"].map((ext) => `assets/images/abc.${ext}`),
    ];
    const root = mkdtempSync(join(tmpdir(), "unpack-"));
    const zipPath = join(root, "export.zip");
    writeFileSync(
      zipPath,
      zipOf(Object.fromEntries(files.map((f) => [`Root/${f}`, f === "spec.yaml" ? spec : text]))),
    );

    await writeDesignIndex(null, join(root, "design"), [], [zipPath]);

    expect(files.filter((f) => !existsSync(join(root, "design", "Root", f)))).toEqual([]);
  });

  const oversized = () =>
    declaring(
      { "Root/spec.yaml": spec, "Root/a.txt": text, "Root/b.txt": text },
      [0xffffffff, 0xffffffff, 0xffffffff],
    );

  test.each([
    [
      "a path that climbs out",
      () => zipOf({ "Root/spec.yaml": spec, "Root/../../evil.txt": text }),
      "one folder of plain file names",
    ],
    [
      "two top folders",
      () => zipOf({ "A/spec.yaml": spec, "B/spec.yaml": spec }),
      "one folder of plain file names",
    ],
    ["no spec.yaml", () => zipOf({ "Root/readme.txt": text }), "not a Figma design export"],
    [
      "a hidden file",
      () => zipOf({ "Root/spec.yaml": spec, "Root/.hidden": text }),
      "one folder of plain file names",
    ],
    [
      "a CLAUDE.md a later agent could load",
      () => zipOf({ "Root/spec.yaml": spec, "Root/CLAUDE.md": text }),
      "holds only spec.yaml, DEV_NOTES.md",
    ],
    [
      "a script among the images",
      () => zipOf({ "Root/spec.yaml": spec, "Root/assets/images/run.sh": text }),
      "holds only spec.yaml, DEV_NOTES.md",
    ],
    ["declared sizes past 2 GiB", oversized, "the zip unpacks to more than 2 GiB"],
    ["no DEV_NOTES.md", () => zipOf({ "Root/spec.yaml": spec }), "Root/DEV_NOTES.md is missing"],
    [
      "a screen its spec.yaml names but does not hold",
      () =>
        zipOf({
          "Root/spec.yaml": Buffer.from(
            "conventions:\n  format_version: 1\nscreens:\n  - image: screens/001-A.png\n    size: [375, 812]\n",
          ),
          "Root/DEV_NOTES.md": text,
        }),
      "Root/screens/001-A.png: spec.yaml names this screen",
    ],
    [
      "one path twice",
      () =>
        zipOfEntries([
          ["Root/spec.yaml", spec],
          ["Root/DEV_NOTES.md", text],
          ["Root/DEV_NOTES.md", Buffer.from("other")],
        ]),
      "Root/DEV_NOTES.md: the zip holds this path twice",
    ],
    [
      "three 1 GiB entries, each under the cap alone",
      () =>
        declaring({ "Root/spec.yaml": spec, "Root/a.txt": text, "Root/b.txt": text }, [
          1024 ** 3,
          1024 ** 3,
          1024 ** 3,
        ]),
      "the zip unpacks to more than 2 GiB",
    ],
    [
      "a deflated entry that inflates past its declared size",
      () =>
        declaring({ "Root/spec.yaml": spec, "Root/DEV_NOTES.md": Buffer.from("x".repeat(100)) }, [
          spec.length,
          2,
        ]),
      "larger than 2 bytes",
    ],
    [
      "a stored entry declaring more bytes than it holds",
      () =>
        declaring({ "Root/spec.yaml": spec, "Root/screens/a.png": [png(10), { level: 0 }] }, [
          spec.length,
          1_000_000,
        ]),
      "a stored entry's sizes differ",
    ],
  ])(
    "SC26: a zip with %s is refused, naming the zip, and nothing is written",
    async (_, build, reason) => {
      const root = mkdtempSync(join(tmpdir(), "unpack-"));
      const zipPath = join(root, "export.zip");
      writeFileSync(zipPath, build());
      const designDir = join(root, "run", "design");
      mkdirSync(designDir, { recursive: true });

      const error = await writeDesignIndex(null, designDir, [], [zipPath]).catch((e: unknown) => e);

      expect(String(error)).toContain(zipPath);
      expect(String(error)).toContain(reason);
      expect(readdirSync(designDir)).toEqual([]);
      expect(readdirSync(root).sort()).toEqual(["export.zip", "run"]);
      expect(readdirSync(join(root, "run"))).toEqual(["design"]);
    },
  );
});

describe("assertPublic", () => {
  test.each([
    ["IPv6 loopback", "https://[::1]/x"],
    ["IPv4-mapped loopback", "https://[::ffff:127.0.0.1]/x"],
    ["IPv4-compatible loopback", "https://[::7f00:1]/x"],
    ["NAT64 loopback", "https://[64:ff9b::7f00:1]/x"],
    ["unique-local IPv6", "https://[fd00::1]/x"],
    ["link-local IPv4", "https://169.254.169.254/x"],
  ])("refuses %s", (_label, url) => {
    expect(() => assertPublic(new URL(url))).toThrow("a local or private address");
  });

  test("allows a public IPv6 address", () => {
    expect(() => assertPublic(new URL("https://[2606:4700::1111]/x"))).not.toThrow();
  });
});

describe("loadApiKey", () => {
  test("throws naming the variable when neither the project .env nor the environment sets it", async () => {
    const root = mkdtempSync(join(tmpdir(), "ticket-env-"));
    await expect(loadApiKey(root, "YOK_TEST_UNSET_API_KEY")).rejects.toThrow(
      "YOK_TEST_UNSET_API_KEY is not set",
    );
  });
});

describe("targetPath", () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-target-"));

  test.each([
    "../escape.png",
    "sub/x.png",
    ".hidden",
    "",
    "home`mobile.png",
    "a|b.png",
    "a\nb.png",
  ])("refuses the unsafe name %p", async (name) => {
    await expect(targetPath({ dir, name })).rejects.toThrow("unsafe file name");
  });

  test("refuses a name that already exists in DIR", async () => {
    writeFileSync(join(dir, "keep.txt"), "original");
    await expect(targetPath({ dir, name: "keep.txt" })).rejects.toThrow("exists");
  });
});

const ASSET_BYTES = "binary-bytes";
const requests: string[] = [];
const server = Bun.serve({
  port: 0,
  fetch(req): Response {
    const url = new URL(req.url);
    requests.push(url.pathname);
    if (url.pathname === "/asset") {
      return new Response(ASSET_BYTES, { headers: { "content-type": "image/png; charset=x" } });
    }
    if (url.pathname === "/redirect") {
      return new Response(null, { status: 302, headers: { location: `${base}/asset` } });
    }
    return new Response("no", { status: 403 });
  },
});
afterAll(() => server.stop(true));
const base = `http://${server.hostname}:${server.port}`;

// Promises 100 bytes, sends 7, then drops the connection; Bun.serve cannot cut a body short.
const truncating = createServer((socket) => {
  socket.once("data", () => {
    socket.write("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\npartial");
    setTimeout(() => socket.destroy(), 20);
  });
});
await new Promise<void>((resolve) => truncating.listen(0, "127.0.0.1", resolve));
const truncatingAddress = truncating.address();
if (truncatingAddress === null || typeof truncatingAddress === "string") throw new Error("no port");
const truncatingOrigin = `http://127.0.0.1:${truncatingAddress.port}`;
afterAll(() => truncating.close());

const withFetchStub = async (
  replies: readonly Response[],
  run: () => Promise<unknown>,
): Promise<Request[]> => {
  const real = globalThis.fetch;
  const calls: Request[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    calls.push(new Request(String(input instanceof Request ? input.url : input), init));
    const reply = replies[calls.length - 1];
    if (reply === undefined) throw new Error("unexpected extra request");
    return Promise.resolve(reply);
  }) as typeof fetch;
  try {
    await run().catch(() => undefined);
  } finally {
    globalThis.fetch = real;
  }
  return calls;
};

const redirect = (to: string): Response =>
  new Response(null, { status: 302, headers: { location: to } });

describe("downloadFile", () => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-download-"));
  const local = (path: string, name: string) => ({
    url: new URL(`${base}${path}`),
    headers: {},
    path: join(dir, name),
    allowedOrigin: base,
  });
  const publicFile = (name: string) => ({
    url: new URL("https://files.example.com/x"),
    headers: { authorization: "secret-key" },
    path: join(dir, name),
  });

  test("streams the bytes to the path and reports size, hash and type", async () => {
    expect(await downloadFile(local("/asset", "a.png"))).toEqual({
      path: join(dir, "a.png"),
      bytes: ASSET_BYTES.length,
      sha256: createHash("sha256").update(ASSET_BYTES).digest("hex"),
      mimeType: "image/png",
    });
    expect(readFileSync(join(dir, "a.png"), "utf8")).toBe(ASSET_BYTES);
  });

  test("fails on an HTTP error without creating the file", async () => {
    await expect(downloadFile(local("/denied", "denied.bin"))).rejects.toThrow("403");
    expect(existsSync(join(dir, "denied.bin"))).toBe(false);
  });

  test("a body cut short leaves no partial file behind for the retry to trip on", async () => {
    const cut = { url: new URL(`${truncatingOrigin}/x`), headers: {}, path: join(dir, "cut.bin") };
    await expect(downloadFile({ ...cut, allowedOrigin: truncatingOrigin })).rejects.toThrow();
    expect(existsSync(join(dir, "cut.bin"))).toBe(false);
  });

  test("refuses a local address outside the allowed origin, sending no request", async () => {
    const before = requests.length;
    const { allowedOrigin: _, ...download } = local("/asset", "local.png");
    await expect(downloadFile(download)).rejects.toThrow("refusing");
    expect(requests.length).toBe(before);
    expect(existsSync(join(dir, "local.png"))).toBe(false);
  });

  test("refuses a redirect to a loopback address, even from the allowed origin", async () => {
    await expect(downloadFile(local("/redirect", "r1.bin"))).rejects.toThrow("refusing");
    expect(existsSync(join(dir, "r1.bin"))).toBe(false);
  });

  test("follows a redirect to a public https host without the headers", async () => {
    let result: unknown;
    const calls = await withFetchStub(
      [redirect("https://cdn.example.com/signed"), new Response("ok")],
      async () => {
        result = await downloadFile(publicFile("r2.bin"));
      },
    );
    expect(calls.map((c) => c.url)).toEqual([
      "https://files.example.com/x",
      "https://cdn.example.com/signed",
    ]);
    expect(calls[0]?.headers.get("authorization")).toBe("secret-key");
    expect(calls[1]?.headers.get("authorization")).toBeNull();
    expect(result).toMatchObject({ bytes: 2 });
  });

  test.each([
    ["a private address", "https://169.254.169.254/latest"],
    ["plain http", "http://example.com/a"],
  ])("refuses a redirect to %s", async (_label, to) => {
    const calls = await withFetchStub([redirect(to)], async () => {
      await expect(downloadFile(publicFile("r3.bin"))).rejects.toThrow("refusing");
    });
    expect(calls).toHaveLength(1);
    expect(existsSync(join(dir, "r3.bin"))).toBe(false);
  });

  test("gives up after too many hops", async () => {
    const loop = Array.from({ length: 10 }, () => redirect("https://example.com/next"));
    const calls = await withFetchStub(loop, async () => {
      await expect(downloadFile(publicFile("r5.bin"))).rejects.toThrow("too many redirects");
    });
    expect(calls.length).toBeLessThan(10);
    expect(existsSync(join(dir, "r5.bin"))).toBe(false);
  });
});

describe("runProviderCli", () => {
  test("prints the result as JSON, or prints the error and sets exit code 1", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    const exitCode = process.exitCode;
    try {
      await runProviderCli(async (cwd, argv) => ({ cwd, argv }), ["issue", "ENG-1"]);
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({ cwd: process.cwd(), argv: ["issue", "ENG-1"] }),
      );
      expect(process.exitCode).not.toBe(1);

      await runProviderCli(() => Promise.reject(new Error("boom")), []);
      expect(error).toHaveBeenCalledWith(new Error("boom"));
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = exitCode;
      log.mockRestore();
      error.mockRestore();
    }
  });
});

const CLI = join(import.meta.dir, "../../../packages/cli/src/index.ts");
const runSkillScript = (script: string, args: readonly string[]) =>
  spawnSync("bun", ["--no-env-file", CLI, "orchestrate", "skill", "run", script, ...args], {
    encoding: "utf8",
    env: { ...process.env, YOK_RUN_ID: undefined },
  });

describe("yok orchestrate skill run ticket-fetcher.design", () => {
  test("SC6 (design): design TICKET_DIR DESIGN_DIR prints the index JSON and exits 0, and a missing DESIGN_DIR prints the usage and exits 1", () => {
    const root = mkdtempSync(join(tmpdir(), "design-cli-"));
    const ticketDir = join(root, "ticket");
    mkdirSync(ticketDir);
    writeFileSync(join(ticketDir, "list.png"), png(1440));
    writeFileSync(
      join(ticketDir, "ticket.json"),
      JSON.stringify(ticket({ assets: [asset("list.png", "image/png")] })),
    );
    const designDir = join(root, "design");

    const passed = runSkillScript("ticket-fetcher.design", [
      "design",
      ticketDir,
      designDir,
      "--unavailable",
      "x — y",
    ]);
    const failed = runSkillScript("ticket-fetcher.design", ["design", ticketDir]);

    expect(passed.status).toBe(0);
    expect(JSON.parse(passed.stdout)).toEqual({
      index: join(designDir, "INDEX.md"),
      mockups: [],
      figma: [],
      spec: null,
      exports: [],
    });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("usage:");
  });

  test("SC30: design takes --zip with or without a ticket folder, refuses one folder with no zip, and names a missing zip", () => {
    const root = mkdtempSync(join(tmpdir(), "design-cli-"));
    const zipPath = join(root, "export.zip");
    writeFileSync(zipPath, logoMakerZip());
    const ticketDir = join(root, "ticket");
    mkdirSync(ticketDir);
    writeFileSync(join(ticketDir, "list.png"), png(1440));
    writeFileSync(
      join(ticketDir, "ticket.json"),
      JSON.stringify(ticket({ assets: [asset("list.png", "image/png")] })),
    );
    const [promptDesign, ticketDesign] = [join(root, "prompt-design"), join(root, "ticket-design")];
    const run = (...args: readonly string[]) =>
      runSkillScript("ticket-fetcher.design", ["design", ...args]);

    const zipOnly = run(promptDesign, "--zip", zipPath);
    const noZip = run(promptDesign);
    const withTicket = run(ticketDir, ticketDesign, "--zip", zipPath);
    const missing = run(join(root, "missing-design"), "--zip", join(root, "missing.zip"));

    expect(zipOnly.status).toBe(0);
    expect(JSON.parse(zipOnly.stdout).exports).toEqual([
      join(promptDesign, "Logo-Maker", "spec.yaml"),
    ]);
    expect(noZip.status).toBe(1);
    expect(noZip.stderr).toContain("usage:");
    expect(withTicket.status).toBe(0);
    expect(
      readFileSync(join(ticketDesign, "INDEX.md"), "utf8")
        .split("\n")
        .filter((line) => line.startsWith("|  |")),
    ).toEqual(["|  | `design/list.png` | 1440 | attachment `list.png` |  |", ...LOGO_MAKER_ROWS]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("missing.zip");
  });
});

describe("yok orchestrate skill run ticket-fetcher.validate", () => {
  const validate = (dir: string) => runSkillScript("ticket-fetcher.validate", ["validate", dir]);

  test("SC52: a valid bundle prints ok and exits 0, and one listing a missing asset prints its issues and exits 1", () => {
    const good = mkdtempSync(join(tmpdir(), "ticket-"));
    writeFileSync(join(good, "m.png"), "hello");
    writeFileSync(
      join(good, "ticket.json"),
      JSON.stringify(ticket({ assets: [downloaded("m.png")] })),
    );
    const broken = mkdtempSync(join(tmpdir(), "ticket-"));
    writeFileSync(
      join(broken, "ticket.json"),
      JSON.stringify(ticket({ assets: [downloaded("m.png")] })),
    );

    const passed = validate(good);
    const failed = validate(broken);

    expect(passed.status).toBe(0);
    expect(JSON.parse(passed.stdout)).toEqual({ ok: true, path: join(good, "ticket.json") });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("m.png");
  });
});
