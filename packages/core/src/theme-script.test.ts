import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { THEME_SCRIPT } from "./theme-script.ts";

type Mode = "light" | "dark";
type Page = Readonly<{ yokTheme?: Readonly<{ isDark: () => boolean; toggle: () => void }> }>;

// A page in a browser on a computer set to COMPUTER, with SAVED as the choice made there before.
const openPage = (computer: Mode, saved: string | null, { storageThrows = false } = {}) => {
  const media = Object.assign(new EventTarget(), { matches: computer === "dark" });
  const stored = new Map(saved === null ? [] : [["yok:theme", saved]]);
  const reach = (): Map<string, string> => {
    if (storageThrows) throw new Error("storage is blocked");
    return stored;
  };
  const root: { dataset: { theme?: string } } = { dataset: {} };
  const document = Object.assign(new EventTarget(), { documentElement: root });
  const events = new EventTarget();
  const window: Page = {};
  const told: string[] = [];
  const shown = (): Mode => (window.yokTheme?.isDark() ? "dark" : "light");
  document.addEventListener("yok:theme", () => told.push(shown()));
  runInNewContext(THEME_SCRIPT, {
    window,
    document,
    matchMedia: () => media,
    localStorage: {
      getItem: (key: string) => reach().get(key) ?? null,
      setItem: (key: string, value: string) => reach().set(key, value),
      removeItem: (key: string) => reach().delete(key),
    },
    addEventListener: events.addEventListener.bind(events),
    Event,
  });
  // what the page told its own scripts while it opened is no change of its mode
  told.length = 0;
  return {
    shown,
    told,
    theme: () => root.dataset.theme,
    saved: () => stored.get("yok:theme"),
    press: () => window.yokTheme?.toggle(),
    setComputer: (mode: Mode) => {
      media.matches = mode === "dark";
      media.dispatchEvent(new Event("change"));
    },
    // a press on another page of yok, which this one hears of only with a storage event
    saveElsewhere: (choice: Mode) => stored.set("yok:theme", choice),
    hear: (event: "storage" | "pageshow", fields: object) =>
      events.dispatchEvent(Object.assign(new Event(event), fields)),
  };
};

test.each([
  { computer: "dark", saved: null, shown: "light", kept: "light" },
  { computer: "light", saved: null, shown: "dark", kept: "dark" },
  { computer: "dark", saved: "light", shown: "dark", kept: undefined },
  { computer: "light", saved: "dark", shown: "light", kept: undefined },
  { computer: "dark", saved: "dark", shown: "light", kept: "light" },
] as const)(
  "on a computer set to $computer with $saved saved, a press shows $shown and leaves $kept saved",
  ({ computer, saved, shown, kept }) => {
    const page = openPage(computer, saved);
    page.press();
    expect([page.shown(), page.saved(), page.theme()]).toEqual([shown, kept, kept]);
    expect(page.told).toEqual([shown]);
  },
);

test("a saved choice holds when the computer changes its mode, and without one the page follows it", () => {
  const chosen = openPage("dark", "light");
  chosen.setComputer("light");
  chosen.setComputer("dark");
  expect([chosen.shown(), chosen.told]).toEqual(["light", []]);

  const following = openPage("dark", null);
  following.setComputer("light");
  expect([following.shown(), following.told]).toEqual(["light", ["light"]]);
});

test("a page that may not use the browser's storage opens in the computer's mode, and a press still changes it", () => {
  const page = openPage("dark", null, { storageThrows: true });
  expect(page.shown()).toBe("dark");
  page.press();
  expect(page.shown()).toBe("light");
  page.press();
  expect(page.shown()).toBe("dark");
});

test("a page the Back button brings back as it was shows the choice made since", () => {
  const page = openPage("dark", null);
  page.saveElsewhere("light");
  page.hear("pageshow", { persisted: false });
  expect(page.shown()).toBe("dark");
  page.hear("pageshow", { persisted: true });
  expect([page.shown(), page.told]).toEqual(["light", ["light"]]);
});

test("a press in another tab shows here too, and another key saved there changes nothing", () => {
  const page = openPage("dark", null);
  page.saveElsewhere("light");
  page.hear("storage", { key: "yok-viewer:other" });
  expect(page.shown()).toBe("dark");
  page.hear("storage", { key: "yok:theme" });
  expect(page.shown()).toBe("light");
});

test("a saved word that is neither light nor dark counts as no choice", () => {
  const page = openPage("dark", "blue");
  expect([page.shown(), page.theme()]).toEqual(["dark", undefined]);
});
