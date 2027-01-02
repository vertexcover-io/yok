(() => {
  "use strict";
  const LEVELS = ["skim", "tour", "deep-dive"];
  const root = document.documentElement;
  const all = (selector, scope = document) => Array.from(scope.querySelectorAll(selector));

  // Folds: every top-level section with a heading gets a button in its head that hides the rest
  // of it. The stylesheet hides only under the class folded, which is set here.
  const make = (tag, className, text = "") => {
    const made = document.createElement(tag);
    made.className = className;
    made.textContent = text;
    return made;
  };
  const sections = all("main > section[id]").filter((each) => each.querySelector(":scope > h2"));
  const parts = sections;
  const chapters = all("section.chapter[id]").filter((each) => each.firstElementChild);
  const titles = new Map();
  for (const chapter of chapters) {
    const number = chapter.querySelector(".number");
    const title = (chapter.querySelector("h3") || chapter.firstElementChild).textContent.trim();
    titles.set(chapter, number ? `${number.textContent.trim()} ${title}` : title);
  }
  // a section's number is its place among the sections the level shown holds, so show() writes it
  const numbers = new Map();
  const foldAll = make("button", "fold-all");
  const isFolded = (part) => part.classList.contains("folded");
  const setFolded = (part, folded) => {
    part.classList.toggle("folded", folded);
    part.querySelector(":scope > .fold-head > .fold").setAttribute("aria-expanded", String(!folded));
    foldAll.textContent = parts.every(isFolded) ? "Unfold all" : "Fold all";
  };
  for (const part of parts) {
    const head = part.querySelector(":scope > h2, :scope > header") || part.firstElementChild;
    const heading = head.matches("h2, h3") ? head : head.querySelector("h2, h3") || head;
    const title = heading.textContent.trim();
    const button = make("button", "fold");
    titles.set(part, title);
    button.setAttribute("aria-label", title);
    button.addEventListener("click", () => setFolded(part, !isFolded(part)));
    numbers.set(part, make("span", "section-number"));
    heading.prepend(numbers.get(part));
    head.classList.add("fold-head");
    head.prepend(button);
  }
  foldAll.addEventListener("click", () => {
    const fold = !parts.every(isFolded);
    for (const part of parts) setFolded(part, fold);
    mark();
  });

  // The contents list: one link per section, the chapters under the section that holds them. It
  // lists what the level shown holds, and marks the section at the top of the window.
  const contents = make("nav", "contents");
  const toggle = make("button", "contents-toggle", "Contents");
  const entries = [];
  const listParts = (members) => {
    const list = make("ol", "");
    for (const part of members) {
      const item = make("li", "");
      const link = make("a", "", titles.get(part));
      const inside = chapters.filter((each) => each !== part && part.contains(each));
      link.href = `#${part.id}`;
      item.append(link);
      entries.push({ part, item, link });
      if (inside.length > 0) item.append(listParts(inside));
      list.append(item);
    }
    return list;
  };
  const openContents = (open) => {
    contents.classList.toggle("open", open);
    toggle.setAttribute("aria-expanded", String(open));
  };
  const mark = () => {
    const shown = entries.filter(({ part }) => part.getClientRects().length > 0);
    const atEnd = scrollY > 0 && innerHeight + scrollY >= root.scrollHeight - 2;
    const reading = shown.findLast(({ part }) => part.getBoundingClientRect().top <= 120);
    const current = atEnd ? shown.at(-1) : reading;
    for (const { link } of entries) {
      if (current && current.link === link) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    }
  };
  const bar = document.querySelector(".levels");
  if (bar && sections.length > 0) {
    const tools = make("div", "page-tools");
    contents.setAttribute("aria-label", "Contents");
    contents.append(listParts(sections));
    contents.addEventListener("click", () => openContents(false));
    toggle.addEventListener("click", () => openContents(!contents.classList.contains("open")));
    openContents(false);
    tools.append(toggle, foldAll);
    bar.append(tools, contents);
    root.classList.add("has-contents");
    addEventListener("scroll", mark, { passive: true });
  }

  // The level switch: a section of a deeper level is hidden by the stylesheet, and a fold opens
  // from the level its data-open-at names. Every section starts open. The level is not stored; the
  // page opens at the skim.
  const show = (level) => {
    root.dataset.show = level;
    const rank = LEVELS.indexOf(level);
    for (const button of all(".levels [data-show]")) {
      button.setAttribute("aria-pressed", String(button.dataset.show === level));
    }
    for (const fold of all("details[data-open-at]")) {
      fold.open = rank >= LEVELS.indexOf(fold.dataset.openAt);
    }
    for (const part of parts) setFolded(part, false);
    let count = 0;
    for (const section of sections) {
      if (LEVELS.indexOf(section.dataset.level) <= rank) count += 1;
      numbers.get(section).textContent = `${count}. `;
    }
    for (const { part, item, link } of entries) {
      item.hidden = LEVELS.indexOf(part.dataset.level) > rank;
      if (numbers.has(part)) link.textContent = numbers.get(part).textContent + titles.get(part);
    }
    mark();
  };
  for (const button of all(".levels [data-show]")) {
    const level = button.dataset.show;
    button.hidden = level !== "skim" && !document.querySelector(`[data-level="${level}"]`);
    button.addEventListener("click", () => show(level));
  }
  show("skim");

  // The chapters: a strip of one tile per chapter over the one chapter chosen, in reading order or
  // with the most risk first, beside a map of the pieces when the page draws one. Everything here
  // is worked out from what the page already holds; without the script the chapters stay stacked.
  const EFFORTS = ["read with care", "normal read", "quick read", "skim"];
  const home = chapters.length > 0 ? chapters[0].parentElement : null;
  const tiles = new Map();
  const strip = make("div", "chapter-strip");
  const where = make("span", "label");
  const reviewedCount = make("span", "chapter-reviewed");
  const map = home ? home.querySelector(".chapter-map") : null;
  const pieces = map ? all("[data-chapter]", map) : [];
  const reviewKey = `explain-change:reviewed:${location.pathname}`;
  const reviewed = new Set();
  try {
    for (const id of JSON.parse(localStorage.getItem(reviewKey) || "[]")) reviewed.add(id);
  } catch {
    // a browser that keeps nothing still shows the ticks of this visit
  }
  let byRisk = false;
  let chosen = null;
  const pointingAt = (chapter, selector) =>
    all(selector).filter((item) => item.querySelector(`a[href="#${chapter.id}"]`));
  const ranked = all("ol.look > li");
  const facts = new Map(
    chapters.map((chapter, index) => {
      const counts = chapter.querySelector(".counts");
      const look = pointingAt(chapter, "ol.look > li");
      const open = pointingAt(chapter, "ul.open > li");
      const effort = EFFORTS.indexOf(chapter.dataset.effort);
      return [
        chapter,
        {
          index,
          look,
          open,
          lookAt: look.length > 0 ? ranked.indexOf(look[0]) : ranked.length,
          effort: effort === -1 ? EFFORTS.length : effort,
          openCount: open.length + pointingAt(chapter, ".finding").length,
          files: Number(counts ? counts.dataset.files : 0),
          lines: counts ? Number(counts.dataset.added) + Number(counts.dataset.removed) : 0,
          delta: counts ? `+${counts.dataset.added} −${counts.dataset.removed}` : "",
        },
      ];
    }),
  );
  const listChapters = () => {
    if (!byRisk) return chapters;
    return chapters.toSorted((one, other) => {
      const a = facts.get(one);
      const b = facts.get(other);
      return a.lookAt - b.lookAt || a.effort - b.effort || b.openCount - a.openCount || a.index - b.index;
    });
  };
  const drawStrip = () => {
    const order = listChapters();
    const done = chapters.filter((chapter) => reviewed.has(chapter.id)).length;
    reviewedCount.textContent = `${done} of ${chapters.length} reviewed`;
    strip.replaceChildren();
    for (const chapter of order) {
      const tile = tiles.get(chapter);
      // the arrows say "read this, then that", which only reading order means
      if (!byRisk && strip.children.length > 0) strip.append(make("span", "chapter-arrow", "→"));
      tile.classList.toggle("done", reviewed.has(chapter.id));
      tile.querySelector(".tile-mark").textContent = reviewed.has(chapter.id) ? " ✓" : "";
      tile.setAttribute("aria-pressed", String(chapter === chosen));
      strip.append(tile);
    }
    if (home) home.querySelector(".chapter-open").append(...order);
  };
  const choose = (chapter) => {
    chosen = chapter;
    for (const each of chapters) each.classList.toggle("chosen", each === chapter);
    for (const [each, tile] of tiles) tile.setAttribute("aria-pressed", String(each === chapter));
    for (const piece of pieces) {
      const on = `chapter-${piece.dataset.chapter}` === chapter.id;
      piece.classList.toggle("lit", on);
      piece.setAttribute("aria-pressed", String(on));
    }
    const placed = pieces.some((piece) => `chapter-${piece.dataset.chapter}` === chapter.id);
    where.textContent = placed ? "Where it sits" : "Not a piece of the feature";
  };
  if (home) {
    const largest = Math.max(1, ...chapters.map((chapter) => facts.get(chapter).lines));
    for (const chapter of chapters) {
      const { look, open, openCount, files, lines, delta, index } = facts.get(chapter);
      const number = chapter.querySelector(".number");
      const tile = make("button", "tile");
      const size = make("span", "tile-size");
      const bar = make("i", "");
      const head = make("span", "tile-number", number ? number.textContent.trim() : String(index + 1));
      const flags = [
        look.length > 0 ? `${look.length} look here` : "",
        openCount > 0 ? `${openCount} open` : "",
      ].filter(Boolean);
      bar.style.width = `${Math.max(3, Math.round((lines / largest) * 100))}%`;
      size.append(bar);
      head.append(make("span", "tile-mark"));
      tile.append(
        head,
        make("span", "tile-name", (chapter.querySelector("h3") || chapter).textContent.trim()),
        make("span", "chip", chapter.dataset.effort || ""),
        size,
        make("span", "tile-meta", `${files} file${files === 1 ? "" : "s"} · ${delta}`),
      );
      if (flags.length > 0) tile.append(make("span", "tile-meta", flags.join(" · ")));
      if (chapter.dataset.effort === "read with care") tile.classList.add("care");
      tile.addEventListener("click", () => {
        choose(chapter);
        if (home.classList.contains("all")) chapter.scrollIntoView({ block: "start" });
      });
      tiles.set(chapter, tile);

      // what points at the chapter, copied from the page's own lists so that each is written once
      const copy = (label, items) => {
        if (items.length === 0) return [];
        const list = make("ul", "");
        for (const item of items) {
          const copied = item.cloneNode(true);
          for (const each of [copied, ...all("[id]", copied)]) each.removeAttribute("id");
          for (const own of all(`a[href="#${chapter.id}"]`, copied)) own.remove();
          list.append(copied);
        }
        return [make("span", "label", label), list];
      };
      const copies = [...copy("Look here", look), ...copy("Open here", open)];
      if (copies.length > 0) {
        const flagged = make("div", "chapter-flags");
        const after = all(":scope > dl, :scope > header", chapter).at(-1) || chapter.firstElementChild;
        flagged.append(...copies);
        after.after(flagged);
      }

      const tick = make("label", "chapter-tick");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = reviewed.has(chapter.id);
      box.addEventListener("change", () => {
        if (box.checked) reviewed.add(chapter.id);
        else reviewed.delete(chapter.id);
        try {
          localStorage.setItem(reviewKey, JSON.stringify([...reviewed]));
        } catch {
          // the tick still shows for this visit
        }
        drawStrip();
      });
      tick.append(box, "Reviewed");
      (chapter.querySelector(":scope > header") || chapter.firstElementChild).append(tick);
      chapter.style.setProperty("--reading-order", String(index));
    }

    const tools = make("div", "chapter-tools");
    const sort = make("div", "chapter-sort");
    const inReading = make("button", "", "Reading order");
    const inRisk = make("button", "", "Most risk first");
    const showAll = make("button", "chapter-all", "Show all chapters");
    const setOrder = (risk) => {
      byRisk = risk;
      inReading.setAttribute("aria-pressed", String(!risk));
      inRisk.setAttribute("aria-pressed", String(risk));
      drawStrip();
    };
    inReading.addEventListener("click", () => setOrder(false));
    inRisk.addEventListener("click", () => setOrder(true));
    showAll.setAttribute("aria-pressed", "false");
    showAll.addEventListener("click", () => {
      const every = home.classList.toggle("all");
      showAll.setAttribute("aria-pressed", String(every));
    });
    sort.setAttribute("role", "group");
    sort.setAttribute("aria-label", "Order of the chapters");
    sort.append(inReading, inRisk);
    tools.append(sort, showAll, reviewedCount);
    strip.setAttribute("role", "group");
    strip.setAttribute("aria-label", "Chapters");
    strip.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      const row = all("button", strip);
      const to = row.indexOf(document.activeElement) + (event.key === "ArrowRight" ? 1 : -1);
      if (!row[to]) return;
      event.preventDefault();
      row[to].focus();
    });

    const panel = make("div", "chapter-panel");
    const shown = make("div", "chapter-open");
    chapters[0].before(tools, strip, panel);
    if (map) {
      const aside = make("aside", "chapter-where");
      aside.append(where, map);
      panel.append(aside);
      for (const piece of pieces) {
        const target = document.getElementById(`chapter-${piece.dataset.chapter}`);
        if (!target) continue;
        piece.setAttribute("tabindex", "0");
        piece.setAttribute("role", "button");
        piece.addEventListener("click", () => choose(target));
        piece.addEventListener("keydown", (event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          choose(target);
        });
      }
    }
    panel.append(shown);
    home.classList.add("stripped");
    choose(chapters.find((chapter) => chapter.dataset.effort === "read with care") || chapters[0]);
    setOrder(false);
  }

  // A link to an id shows the level that holds it, chooses the chapter and opens every fold around
  // it, then scrolls there.
  const reveal = (id) => {
    const target = id ? document.getElementById(id) : null;
    if (!target) return;
    const around = [];
    for (let node = target; node; node = node.parentElement) around.push(node);
    const rank = Math.max(
      LEVELS.indexOf(root.dataset.show),
      ...around.map((node) => LEVELS.indexOf(node.dataset.level)),
    );
    // show resets every fold, so the folds around the target open after it
    if (LEVELS[rank] !== root.dataset.show) show(LEVELS[rank]);
    for (const node of around) {
      if (node.tagName === "DETAILS") node.open = true;
      if (parts.includes(node)) setFolded(node, false);
      if (chapters.includes(node)) choose(node);
    }
    target.scrollIntoView({ block: "start" });
  };
  const revealHash = () => reveal(decodeURIComponent(location.hash.slice(1)));
  addEventListener("hashchange", revealHash);
  document.addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
    if (link && link.getAttribute("href") === location.hash) reveal(location.hash.slice(1));
  });
  revealHash();

  // A note marks the line it is pinned to, and points at it while the pointer is on the note.
  for (const note of all(".hunk .notes [data-line]")) {
    const line = note.dataset.line;
    const pin = line.startsWith("-") ? `[data-old="${line.slice(1)}"]` : `[data-new="${line}"]`;
    const row = note.closest(".hunk").querySelector(`.line${pin}`);
    if (!row) continue;
    row.classList.add("pinned");
    note.addEventListener("pointerenter", () => row.classList.add("at"));
    note.addEventListener("pointerleave", () => row.classList.remove("at"));
  }

  // The step-through: one story at a time and one step of it, with the step's boxes lit and its
  // view shown. The stylesheet hides the other steps and views only under the class added here.
  for (const stepper of all(".stepper")) {
    const lists = all("ol.steps", stepper).filter((each) => each.children.length > 0);
    const picks = all(".branches [data-branch]", stepper);
    const views = all(".view[data-view]", stepper);
    if (lists.length === 0) continue;
    let list = lists[0];
    let step = 0;
    const nav = document.createElement("div");
    const back = document.createElement("button");
    const dots = document.createElement("div");
    const next = document.createElement("button");
    const count = document.createElement("span");
    nav.className = "stepper-nav";
    dots.className = "stepper-dots";
    back.textContent = "Back";
    next.textContent = "Next";
    count.setAttribute("aria-live", "polite");
    nav.append(back, dots, next, count);
    list.before(nav);
    stepper.classList.add("playing");
    const draw = () => {
      const items = all(":scope > li", list);
      const lit = new Set((items[step].dataset.lit || "").split(/\s+/));
      // a step that names no view keeps the view of the step before it
      const named = items.slice(0, step + 1).findLast((item) => item.dataset.view);
      for (const box of all("[data-box]", stepper)) {
        box.classList.toggle("lit", lit.has(box.dataset.box));
      }
      for (const view of views) {
        view.classList.toggle("current", Boolean(named) && view.dataset.view === named.dataset.view);
      }
      for (const other of lists) {
        other.hidden = other !== list;
        for (const item of all(":scope > li", other)) item.removeAttribute("aria-current");
      }
      items[step].setAttribute("aria-current", "step");
      for (const pick of picks) {
        pick.setAttribute("aria-pressed", String(pick.dataset.branch === list.dataset.branch));
      }
      if (dots.children.length !== items.length) {
        dots.replaceChildren(
          ...items.map((_, index) => {
            const dot = document.createElement("button");
            dot.textContent = String(index + 1);
            dot.setAttribute("aria-label", `Step ${index + 1}`);
            dot.addEventListener("click", () => go(index));
            return dot;
          }),
        );
      }
      Array.from(dots.children).forEach((dot, index) => {
        if (index === step) dot.setAttribute("aria-current", "step");
        else dot.removeAttribute("aria-current");
      });
      count.textContent = `Step ${step + 1} of ${items.length}`;
      back.setAttribute("aria-disabled", String(step === 0));
      next.setAttribute("aria-disabled", String(step === items.length - 1));
    };
    const go = (to) => {
      step = Math.min(list.children.length - 1, Math.max(0, to));
      draw();
    };
    back.addEventListener("click", () => go(step - 1));
    next.addEventListener("click", () => go(step + 1));
    for (const pick of picks) {
      pick.addEventListener("click", () => {
        list = lists.find((other) => other.dataset.branch === pick.dataset.branch) || list;
        go(0);
      });
    }
    stepper.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      event.preventDefault();
      go(step + (event.key === "ArrowRight" ? 1 : -1));
      if (dots.contains(document.activeElement)) dots.children[step].focus();
    });
    draw();
  }
  // A labelled bar gets a key under it, since a label under a thin part runs into its neighbour.
  for (const bar of all(".bar.labelled")) {
    const key = document.createElement("ul");
    key.className = "bar-key";
    for (const part of bar.children) {
      const item = document.createElement("li");
      const swatch = document.createElement("i");
      swatch.style.background = getComputedStyle(part).backgroundColor;
      item.append(swatch, part.dataset.label || "");
      key.append(item);
    }
    bar.classList.add("keyed");
    bar.after(key);
  }
})();
