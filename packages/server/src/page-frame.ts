import { THEME_SCRIPT, TOKENS } from "@yok/core";
import { VERSION } from "@yok/sdk/internal";
import { html, raw } from "hono/html";
import PARTS_CSS from "./parts.css" with { type: "text" };
import THEME_CSS from "./theme.css" with { type: "text" };

const THEME = `${TOKENS}${THEME_CSS}`;

export type MenuItem = "home" | "chats" | "runs" | "automations" | "integrations" | "settings";

// 24×24 line icons, drawn in the link's text colour.
const LINKS: readonly Readonly<{ item: MenuItem; href: string; word: string; icon: string }>[] = [
  { item: "home", href: "/", word: "Home", icon: '<path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z"/>' },
  {
    item: "chats",
    href: "/chats",
    word: "Chats",
    icon: '<path d="M4 5h16v11H10l-5 4v-4H4z"/>',
  },
  { item: "runs", href: "/runs", word: "Runs", icon: '<path d="M5 6h14M5 12h14M5 18h9"/>' },
  {
    item: "automations",
    href: "/automations",
    word: "Automations",
    icon: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  },
  {
    item: "integrations",
    href: "/integrations",
    word: "Integrations",
    icon: '<path d="M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0zM12 16v5"/>',
  },
  {
    item: "settings",
    href: "/settings",
    word: "Settings",
    icon: '<path d="M4 7h9M19 7h1M4 17h3M13 17h7"/><circle cx="16" cy="7" r="2.5"/><circle cx="10" cy="17" r="2.5"/>',
  },
];

// The links that count what waits for the person, by the count's id.
const BADGES: Partial<Readonly<Record<MenuItem, string>>> = {
  home: "needsBadge",
  chats: "chatsBadge",
};

const BRAND_MARK =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="factory" d="M2 21V10.5L8.5 6v4.5L15 6v4.5L22 6v15z"/><path class="prompt" d="m7 13 3 2.5L7 18M12.5 18H17"/></svg>';

const brand = (after = ""): string =>
  `<div class="side-brand"><a href="/">${BRAND_MARK}<span>yok</span></a>${after}</div>`;
export const BRAND = brand();

// Runs while the page is still being read, so a folded menu never shows open first.
const FOLD_SCRIPT = `{
  const button = document.getElementById("foldMenu");
  const show = (folded) => {
    document.documentElement.classList.toggle("menu-folded", folded);
    button.setAttribute("aria-expanded", String(!folded));
    button.title = folded ? "Expand menu" : "Collapse menu";
    button.setAttribute("aria-label", button.title);
  };
  button.addEventListener("click", () => {
    const folded = !document.documentElement.classList.contains("menu-folded");
    show(folded);
    try { localStorage.setItem("yok:menu", folded ? "folded" : "open"); } catch {}
  });
  try { show(localStorage.getItem("yok:menu") === "folded"); } catch {}
}`;

const SUN =
  '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"/>';
const MOON = '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>';

// The button names the mode a press gives.
const THEME_BUTTON_SCRIPT = `{
  const button = document.getElementById("switchTheme");
  const show = () => {
    const isDark = yokTheme.isDark();
    button.title = isDark ? "Light mode" : "Dark mode";
    button.setAttribute("aria-label", button.title);
    button.querySelector("span").textContent = button.title;
    button.querySelector(".sun").toggleAttribute("hidden", !isDark);
    button.querySelector(".moon").toggleAttribute("hidden", isDark);
  };
  button.addEventListener("click", yokTheme.toggle);
  document.addEventListener("yok:theme", show);
  show();
}`;

const menu = (active: MenuItem, gated: boolean): string => {
  const links = LINKS.map(({ item, href, word, icon }) => {
    const current = item === active ? ' aria-current="page"' : "";
    const settings = item === "settings" ? ` id="settingsLink"${gated ? "" : " hidden"}` : "";
    const badgeId = BADGES[item];
    const badge =
      badgeId === undefined ? "" : `<span class="side-badge" id="${badgeId}" hidden></span>`;
    return `<a href="${href}" title="${word}"${settings}${current}><svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg><span>${word}</span>${badge}</a>`;
  });
  return `<nav class="side" aria-label="Main">
${brand(`<span class="version">v${VERSION}</span>`)}
<div class="side-links">${links.join("")}</div>
<button type="button" class="side-button" id="switchTheme"><svg class="sun" viewBox="0 0 24 24" aria-hidden="true">${SUN}</svg><svg class="moon" viewBox="0 0 24 24" aria-hidden="true">${MOON}</svg><span></span></button>
<button type="button" class="side-button" id="foldMenu" aria-label="Collapse menu" aria-expanded="true" title="Collapse menu"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 7l-5 5 5 5M19 5v14"/></svg><span>Collapse</span></button>
<a class="side-person" id="person" href="/settings" hidden><span class="initials" id="personInitials" aria-hidden="true"></span><span class="who"><span id="personName"></span><span class="login" id="personLogin"></span></span></a>
</nav>
<script>${THEME_BUTTON_SCRIPT}
${FOLD_SCRIPT}</script>`;
};

// Fills a page file's slots. With no sign-in the Settings link is hidden; page-shared.ts shows
// it once /api/me names a person.
export const renderPage = (html: string, active: MenuItem, gated: boolean): string =>
  html
    .replace("/* {{THEME_SCRIPT}} */", () => THEME_SCRIPT)
    .replace("/* {{THEME}} */", () => THEME)
    .replace("/* {{PARTS}} */", () => PARTS_CSS)
    .replace("<!-- {{MENU}} -->", () => menu(active, gated));

// The start of a page the server writes whole, up to its body; a page file has its own.
export const pageHead = (title: string, style = "") => html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · yok</title>
<script>${raw(THEME_SCRIPT)}</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Marcellus&family=Jost:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap">
<style>${raw(THEME)}
${raw(style)}</style></head>`;

export type FramedPage = Readonly<{
  title: string;
  item: MenuItem;
  gated: boolean;
  style: string;
  body: ReturnType<typeof html>;
}>;

// A page the server writes whole, with the menu beside it. Each time in it reads in UTC until the
// script puts it in the reader's own zone.
export const framePage = ({ title, item, gated, style, body }: FramedPage) =>
  html`${pageHead(title, style)}
<body><div class="frame">${raw(menu(item, gated))}<main class="page"><header class="page-head"><h1>${title}</h1></header>${body}</main></div>
<script type="module">
import { formatZoned, mountFrame } from "/assets/shared.js";
for (const node of document.querySelectorAll("time")) {
  const { day, time } = formatZoned(new Date(node.dateTime), new Date());
  node.textContent = day + " " + time;
}
mountFrame();
</script></body></html>`;
