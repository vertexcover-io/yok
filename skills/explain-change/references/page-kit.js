(() => {
  "use strict";
  const LEVELS = ["skim", "tour", "deep-dive"];
  const root = document.documentElement;
  const all = (selector, scope = document) => Array.from(scope.querySelectorAll(selector));

  // The level switch: a section of a deeper level is hidden by the stylesheet, and a fold opens
  // from the level its data-open-at names. Nothing is stored; the page opens at the skim.
  const show = (level) => {
    root.dataset.show = level;
    const rank = LEVELS.indexOf(level);
    for (const button of all(".levels [data-show]")) {
      button.setAttribute("aria-pressed", String(button.dataset.show === level));
    }
    for (const fold of all("details[data-open-at]")) {
      fold.open = rank >= LEVELS.indexOf(fold.dataset.openAt);
    }
  };
  for (const button of all(".levels [data-show]")) {
    button.hidden = !document.querySelector(`[data-level="${button.dataset.show}"]`);
    button.addEventListener("click", () => show(button.dataset.show));
  }
  show("skim");

  // A link to an id shows the level that holds it, opens every fold around it, then scrolls there.
  const reveal = (id) => {
    const target = id ? document.getElementById(id) : null;
    if (!target) return;
    let rank = LEVELS.indexOf(root.dataset.show);
    for (let node = target; node; node = node.parentElement) {
      if (node.tagName === "DETAILS") node.open = true;
      rank = Math.max(rank, LEVELS.indexOf(node.dataset.level));
    }
    if (LEVELS[rank] !== root.dataset.show) show(LEVELS[rank]);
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

  // The step-through: one list of steps at a time, the current step marked and its boxes lit.
  for (const stepper of all(".stepper")) {
    const lists = all("ol.steps", stepper);
    const picks = all(".branches [data-branch]", stepper);
    if (lists.length === 0) continue;
    let list = lists[0];
    let step = 0;
    const nav = document.createElement("div");
    const back = document.createElement("button");
    const count = document.createElement("span");
    const next = document.createElement("button");
    nav.className = "stepper-nav";
    back.textContent = "Back";
    next.textContent = "Next";
    count.setAttribute("aria-live", "polite");
    nav.append(back, count, next);
    list.before(nav);
    const draw = () => {
      const items = all(":scope > li", list);
      const lit = new Set((items[step].dataset.lit || "").split(/\s+/));
      for (const box of all("[data-box]", stepper)) {
        box.classList.toggle("lit", lit.has(box.dataset.box));
      }
      for (const other of lists) {
        other.hidden = other !== list;
        for (const item of all(":scope > li", other)) item.removeAttribute("aria-current");
      }
      items[step].setAttribute("aria-current", "step");
      for (const pick of picks) {
        pick.setAttribute("aria-pressed", String(pick.dataset.branch === list.dataset.branch));
      }
      count.textContent = `Step ${step + 1} of ${items.length}`;
      back.disabled = step === 0;
      next.disabled = step === items.length - 1;
    };
    const move = (by) => {
      step = Math.min(list.children.length - 1, Math.max(0, step + by));
      draw();
    };
    back.addEventListener("click", () => move(-1));
    next.addEventListener("click", () => move(1));
    for (const pick of picks) {
      pick.addEventListener("click", () => {
        list = lists.find((other) => other.dataset.branch === pick.dataset.branch) || list;
        step = 0;
        draw();
      });
    }
    for (const other of lists) {
      other.addEventListener("click", (event) => {
        const item = event.target instanceof Element ? event.target.closest("li") : null;
        if (!item || event.target.closest("a")) return;
        step = Array.from(other.children).indexOf(item);
        draw();
      });
    }
    stepper.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      event.preventDefault();
      move(event.key === "ArrowRight" ? 1 : -1);
    });
    draw();
  }
})();
