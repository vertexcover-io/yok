// Light or dark, for every page yok serves and the plan page. It goes in a page's head before any
// stylesheet, so the page never paints the wrong colours first. The choice a person made in this
// browser stands as data-theme on the root; with none, the page follows the computer. A page hears of
// each change of its mode, in this tab, another one or the computer's settings, as "yok:theme".
export const THEME_SCRIPT = `window.yokTheme = (() => {
  const KEY = "yok:theme";
  const root = document.documentElement;
  const computer = matchMedia("(prefers-color-scheme: dark)");
  const isDark = () => (root.dataset.theme ? root.dataset.theme === "dark" : computer.matches);
  let wasDark = null;
  const tell = () => {
    if (isDark() === wasDark) return;
    wasDark = isDark();
    document.dispatchEvent(new Event("yok:theme"));
  };
  const show = (choice) => {
    if (choice === "light" || choice === "dark") root.dataset.theme = choice;
    else delete root.dataset.theme;
    tell();
  };
  const showSaved = () => {
    let saved = null;
    try { saved = localStorage.getItem(KEY); } catch {}
    show(saved);
  };
  // a press that lands on the computer's own setting clears the choice
  const toggle = () => {
    const wanted = isDark() ? "light" : "dark";
    const choice = isDark() === computer.matches ? wanted : null;
    try {
      if (choice === null) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, choice);
    } catch {}
    show(choice);
  };
  showSaved();
  computer.addEventListener("change", tell);
  addEventListener("storage", ({ key }) => { if (key === KEY) showSaved(); });
  // the Back button can bring back a page as it was before a press on another one
  addEventListener("pageshow", ({ persisted }) => { if (persisted) showSaved(); });
  return { isDark, toggle };
})();`;
