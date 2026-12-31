/// <reference lib="dom" />

// Draws the mermaid diagrams of every tab. viewer.html and comment-card.js both load this file as
// /assets/diagrams.js, so the page has one copy of each drawing.

type Rendered = Readonly<{
  svg: string;
  diagramType: string;
  // gives the drawing its tooltips
  bindFunctions?: (within: ShadowRoot) => void;
}>;
// LINKS go from the ids of a Gantt chart's tasks and their words to addresses.
type Drawing = Rendered & Readonly<{ links: ReadonlyMap<string, string> }>;
type Theme = "dark" | "default";
// A document is the run's own agent's; a comment or a pull request's description can be anyone's.
type Author = "agent" | "anyone";
type Mermaid = Readonly<{
  initialize: (config: Readonly<Record<string, unknown>>) => void;
  render: (id: string, source: string, container: Element) => Promise<Rendered>;
  mermaidAPI: Readonly<{
    getDiagramFromText: (
      source: string,
    ) => Promise<Readonly<{ db: Readonly<{ getLinks: () => ReadonlyMap<string, string> }> }>>;
  }>;
}>;
declare global {
  interface Window {
    mermaid?: Mermaid;
  }
}

// Pinned by its hash, as the terminal's files are: the run page opens a shell, so a changed file must
// not run. The tests serve the same release from node_modules, so bump both together.
const LIBRARY = "https://cdn.jsdelivr.net/npm/mermaid@11.17.2/dist/mermaid.min.js";
const LIBRARY_HASH = "sha384-EOXBFmc3gx5mb+vn0vPvvGqACToJD24hhacX5Yx+8NUUQrHIle/Qi5Bg9o3zKwW2";

// Where mermaid draws, with a library of its own.
type Place = {
  readonly open: () => Promise<Document>;
  opened: Promise<Document> | null;
  library: Promise<Mermaid | null> | null;
  theme: Theme | null;
  // the drawing before: mermaid keeps the settings and the links of one diagram at a time
  last: Promise<unknown>;
};

// Mermaid loads what a diagram names while it draws, and a diagram can hide an address in many ways.
// Here the browser refuses everything but the library.
const CLOSED_PAGE = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src https://cdn.jsdelivr.net; style-src 'unsafe-inline'">`;

const openClosedFrame = (): Promise<Document> =>
  new Promise((resolve) => {
    const frame = document.createElement("iframe");
    frame.srcdoc = CLOSED_PAGE;
    frame.ariaHidden = "true";
    frame.tabIndex = -1;
    frame.style.cssText =
      "position: fixed; left: -200vw; width: 800px; height: 600px; border: 0; visibility: hidden;";
    frame.onload = () => {
      if (frame.contentDocument !== null) resolve(frame.contentDocument);
    };
    document.body.append(frame);
  });

const PLACES: Readonly<Record<Author, Place>> = {
  agent: {
    open: async () => document,
    opened: null,
    library: null,
    theme: null,
    last: Promise.resolve(),
  },
  anyone: {
    open: openClosedFrame,
    opened: null,
    library: null,
    theme: null,
    last: Promise.resolve(),
  },
};

const loadMermaid = (place: Place, within: Document): Promise<Mermaid | null> => {
  place.library ??= new Promise((resolve) => {
    const script = within.createElement("script");
    script.src = LIBRARY;
    script.integrity = LIBRARY_HASH;
    script.crossOrigin = "anonymous";
    script.onload = () => resolve(within.defaultView?.mermaid ?? null);
    script.onerror = () => {
      place.library = null; // the next diagram tries again
      resolve(null);
    };
    within.head.append(script);
  });
  return place.library;
};

// The text around a diagram must not restyle its labels, which mermaid has already measured.
const OWN_TEXT = "all: initial; display: block; color: inherit; text-align: center;";
// Some diagrams take the width of the box they are drawn in.
const STAGE = `${OWN_TEXT} position: fixed; left: -200vw; width: 800px; visibility: hidden;`;

const openStage = (within: Document): HTMLElement => {
  const stage = within.createElement("div");
  stage.style.cssText = STAGE;
  within.body.append(stage);
  return stage;
};

let drawnCount = 0;

// Mermaid's own handlers for a Gantt chart's links work only for the last chart it read, and only on
// the page itself, not in a shadow root.
const listTaskLinks = async (
  mermaid: Mermaid,
  id: string,
  source: string,
): Promise<ReadonlyMap<string, string>> => {
  const { db } = await mermaid.mermaidAPI.getDiagramFromText(source);
  const links = [...db.getLinks()];
  return new Map(
    links.flatMap(([task, href]) => [
      [`${id}-${task}`, href],
      [`${id}-${task}-text`, href],
    ]),
  );
};

// Draws off to the side of the page: a panel that is closed or hidden measures nothing.
const renderDiagram = async (
  mermaid: Mermaid,
  source: string,
  stage: HTMLElement,
): Promise<Drawing | null> => {
  drawnCount += 1;
  const id = `diagram-${drawnCount}`;
  try {
    const rendered = await mermaid.render(id, source, stage);
    const isGantt = rendered.diagramType === "gantt";
    return { ...rendered, links: isGantt ? await listTaskLinks(mermaid, id, source) : new Map() };
  } catch {
    return null;
  } finally {
    stage.remove();
  }
};

// Outside its frame a drawing would load what it still names, such as a style's picture.
const LOADS = "img, image, [src], [srcset], [poster], [background], [data]";
const LOADING_CSS = /url\((?!\s*["']?#)|image-set\(|@import|\\(?:[0-9a-f]{1,6}\s)?[\w-]*\(/i;
const loadsAnything = ({ svg }: Drawing): boolean => {
  const { content } = Object.assign(document.createElement("template"), { innerHTML: svg });
  if (content.querySelector(LOADS) !== null) return true;
  const css = [...content.querySelectorAll("style")].map((style) => style.textContent ?? "");
  // an escape can hide any word of a style sheet
  if (css.some((text) => text.includes("\\") || LOADING_CSS.test(text))) return true;
  return [...content.querySelectorAll("*")].some((node) =>
    [...node.attributes].some(
      ({ name, value }) =>
        LOADING_CSS.test(value) ||
        (/^(xlink:)?href$/.test(name) && node.localName !== "a" && !value.startsWith("#")),
    ),
  );
};

// By author, theme and source; null is a diagram that shows as code. A page that draws itself again
// puts a finished drawing straight back, with no moment of bare source between.
const finished = new Map<string, Drawing | null>();
const underway = new Map<string, Promise<void>>();

type Request = Readonly<{ key: string; author: Author; source: string; theme: Theme }>;
const finishDrawing = async ({ key, author, source, theme }: Request): Promise<void> => {
  const place = PLACES[author];
  place.opened ??= place.open();
  const within = await place.opened;
  const mermaid = await loadMermaid(place, within);
  if (mermaid !== null) {
    const turn = place.last.then(() => {
      if (theme !== place.theme) {
        mermaid.initialize({ startOnLoad: false, suppressErrorRendering: true, theme });
        place.theme = theme;
      }
      return renderDiagram(mermaid, source, openStage(within));
    });
    place.last = turn;
    const drawing = await turn;
    const isRefused = drawing !== null && author === "anyone" && loadsAnything(drawing);
    finished.set(key, isRefused ? null : drawing);
  }
  underway.delete(key);
};

const showSource = (block: Element, source: string): void => {
  const code = document.createElement("code");
  code.textContent = source;
  block.classList.remove("mermaid");
  block.replaceChildren(code);
};

const bindFunctions = (drawn: ShadowRoot, { bindFunctions, links }: Drawing): void => {
  bindFunctions?.(drawn);
  for (const [id, href] of links) {
    drawn.getElementById(id)?.addEventListener("click", () => window.open(href, "_self"));
  }
};

export const isHttps = (value: string | null): boolean => /^https:\/\//i.test(value ?? "");

// Leaves a drawing nothing that acts on the page but its https links: no tooltip words, no others.
const limitDrawing = (drawn: ShadowRoot): void => {
  for (const node of drawn.querySelectorAll("[title]")) node.removeAttribute("title");
  for (const link of drawn.querySelectorAll("a")) {
    if (isHttps(link.getAttribute("href") ?? link.getAttribute("xlink:href"))) {
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noreferrer");
      continue;
    }
    link.removeAttribute("href");
    link.removeAttribute("xlink:href");
  }
};

// A shadow root keeps the page's styles out of the labels, and lets two copies of one drawing, which
// share their ids, stand on one page.
const SHAPE = "<style>:host > svg { height: auto; }</style>";
// A comment has little room, and a diagram that scrolls there shows only a corner of itself.
const FITS = "<style>:host > svg { max-width: 100%; }</style>";
const showDrawing = (block: Element, drawing: Drawing, author: Author): void => {
  const box = document.createElement("div");
  box.style.cssText = OWN_TEXT;
  const drawn = box.attachShadow({ mode: "open" });
  drawn.innerHTML = `${SHAPE}${author === "anyone" ? FITS : ""}${drawing.svg}`;
  if (author === "agent") bindFunctions(drawn, drawing);
  else limitDrawing(drawn);
  block.replaceChildren(box);
};

// Puts a drawing in place of every marked diagram's source, once it is ready. One that cannot be
// drawn, or that anyone wrote and names something to load, becomes a plain code block. Mermaid's own
// functions write a diagram's words into the page as HTML, so only an agent's diagrams get them.
export const drawDiagrams = (within: ParentNode, author: Author): void => {
  const theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "default";
  for (const block of within.querySelectorAll("pre.mermaid")) {
    const source = block.textContent ?? "";
    const key = `${author}\n${theme}\n${source}`;
    const show = (): void => {
      const drawing = finished.get(key) ?? null;
      if (drawing === null) showSource(block, source);
      else showDrawing(block, drawing, author);
    };
    if (finished.has(key)) {
      show();
      continue;
    }
    const drawn = underway.get(key) ?? finishDrawing({ key, author, source, theme });
    underway.set(key, drawn);
    void drawn.then(show);
  }
};
