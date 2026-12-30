/// <reference lib="dom" />
import type { AskedQuestion } from "@yok/sdk";
import { fetchSignedIn, formatElapsed, formatStart, lineIcon } from "./page-shared.ts";

// The form on a run's Overview that answers the agent's question. viewer.html loads this file as
// /assets/question-form.js.

// What a person picked for one question; own holds their words once "Something else" is picked.
export type Picked = Readonly<{ labels: readonly string[]; own: string | null }>;

export const isAnswered = ({ labels, own }: Picked): boolean =>
  own === null ? labels.length > 0 : own.trim() !== "";

// Several labels are joined as Claude's own menu joins them.
export const joinAnswer = ({ labels, own }: Picked): string =>
  [...labels, ...(own === null ? [] : [own.trim()])].join(", ");

// The next question after AT with no answer yet, going round to the first; undefined when none.
export const findNextOpen = (picked: readonly Picked[], at: number): number | undefined =>
  picked
    .map((_, step) => (at + 1 + step) % picked.length)
    .find((i) => i !== at && !isAnswered(picked[i] ?? { labels: [], own: null }));

export const nameMainButton = (picked: readonly Picked[], at: number): string => {
  if (findNextOpen(picked, at) !== undefined) return "Next question";
  return picked.length > 1 ? "Send answers" : "Send answer";
};

export type FormQuestion = Readonly<{
  runId: string;
  toolUseId: string;
  questions: readonly AskedQuestion[];
  since: string;
  // when yok answers by itself; null when it waits for a person
  autoReplyAt: string | null;
  // somebody's answer is on its way to the agent
  isSent: boolean;
}>;
export type FormActions = Readonly<{ openTerminal: () => void; say: (text: string) => void }>;

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  fields: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: readonly (Node | string)[]
): HTMLElementTagNameMap[K] => {
  const node = Object.assign(document.createElement(tag), fields);
  node.append(...children);
  return node;
};

const OWN_WORDS = "Something else";

const drawChoice = (type: "radio" | "checkbox", name: string, label: string, about: string) =>
  el(
    "label",
    { className: "ask-option" },
    el("input", { type, name, value: label }),
    el("span", { className: "ask-label", textContent: label }),
    ...(about === "" ? [] : [el("small", { textContent: about })]),
  );

const drawQuestion = (asked: AskedQuestion, i: number): HTMLFieldSetElement => {
  const type = asked.multiSelect === true ? "checkbox" : "radio";
  const name = `question-${i}`;
  const own = drawChoice(type, name, OWN_WORDS, "");
  own.classList.add("ask-own");
  const words = el("textarea", { className: "field", rows: 2, hidden: true });
  words.setAttribute("aria-label", `Your answer to: ${asked.question}`);
  own.append(words);
  const options = asked.options.map((label, at) =>
    drawChoice(type, name, label, asked.descriptions?.[at] ?? ""),
  );
  return el("fieldset", {}, el("legend", { textContent: asked.question }), ...options, own);
};

const readPicked = (fieldset: HTMLFieldSetElement): Picked => {
  const ticked = [...fieldset.querySelectorAll<HTMLInputElement>("input:checked")];
  const isOwn = (input: HTMLInputElement): boolean => input.closest(".ask-own") !== null;
  return {
    labels: ticked.filter((input) => !isOwn(input)).map((input) => input.value),
    own: ticked.some(isOwn) ? (fieldset.querySelector("textarea")?.value ?? "") : null,
  };
};

type Parts = Readonly<{
  form: HTMLFormElement;
  tabs: readonly HTMLButtonElement[];
  fieldsets: readonly HTMLFieldSetElement[];
  main: HTMLButtonElement;
}>;

const TAB_STEPS: Readonly<Record<string, number>> = { ArrowRight: 1, ArrowLeft: -1 };

const findShown = ({ fieldsets }: Parts): number => fieldsets.findIndex(({ hidden }) => !hidden);

// Draws what follows from the picks: the open question, the check marks, the main button.
const showQuestion = ({ form, tabs, fieldsets, main }: Parts, at: number): void => {
  const picked = fieldsets.map(readPicked);
  for (const [i, fieldset] of fieldsets.entries()) {
    fieldset.hidden = i !== at;
    const words = fieldset.querySelector("textarea");
    if (words !== null) words.hidden = picked[i]?.own === null;
  }
  for (const [i, tab] of tabs.entries()) {
    const isDone = isAnswered(picked[i] ?? { labels: [], own: null });
    tab.setAttribute("aria-selected", String(i === at));
    tab.tabIndex = i === at ? 0 : -1;
    tab.classList.toggle("is-answered", isDone);
    tab.querySelector(".ask-done")?.toggleAttribute("hidden", !isDone);
  }
  const isBusy = form.dataset.sending !== undefined;
  main.textContent = nameMainButton(picked, at);
  main.disabled = isBusy || !isAnswered(picked[at] ?? { labels: [], own: null });
  main.setAttribute("aria-busy", String(isBusy));
  for (const fieldset of fieldsets) fieldset.disabled = isBusy;
};

const setSending = (parts: Parts, isSending: boolean): void => {
  if (isSending) parts.form.dataset.sending = "";
  else delete parts.form.dataset.sending;
  showQuestion(parts, findShown(parts));
};

const sendAnswers = async (
  parts: Parts,
  { runId, toolUseId }: FormQuestion,
  say: FormActions["say"],
): Promise<void> => {
  const answers = parts.fieldsets.map(readPicked).map(joinAnswer);
  setSending(parts, true);
  const res = await fetchSignedIn(
    `/runs/${encodeURIComponent(runId)}/questions/${encodeURIComponent(toolUseId)}/answers`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers }),
    },
  ).catch(() => null);
  // the form goes once the stream says the agent has the answers
  if (res?.ok) return;
  setSending(parts, false);
  say(res === null ? "The server is not reachable." : await res.text());
};

const drawTab = ({ header }: AskedQuestion, i: number): HTMLButtonElement => {
  const done = el("span", { className: "ask-done", hidden: true });
  done.append(
    lineIcon("check"),
    el("span", { className: "visually-hidden", textContent: "answered" }),
  );
  const tab = el("button", { type: "button", className: "tab" }, header || `Question ${i + 1}`);
  tab.append(done);
  tab.setAttribute("role", "tab");
  return tab;
};

const drawForm = (asked: FormQuestion, { openTerminal, say }: FormActions): HTMLFormElement => {
  const fieldsets = asked.questions.map(drawQuestion);
  const tabs = asked.questions.length > 1 ? asked.questions.map(drawTab) : [];
  const main = el("button", { type: "submit", className: "button primary" });
  const terminal = el("button", {
    type: "button",
    className: "button",
    textContent: "Open terminal",
    onclick: openTerminal,
  });
  const strip = el("div", { className: "tabs" }, ...tabs);
  strip.setAttribute("role", "tablist");
  const form = el(
    "form",
    { className: "ask-form" },
    ...(tabs.length === 0 ? [] : [strip]),
    ...fieldsets,
    el("div", { className: "ask-end" }, main, terminal, el("span", { className: "ask-waited" })),
  );
  form.dataset.call = asked.toolUseId;
  form.setAttribute("aria-label", "Answer the agent");
  const parts = { form, tabs, fieldsets, main };
  for (const [i, tab] of tabs.entries()) {
    tab.onclick = () => showQuestion(parts, i);
    tab.onkeydown = ({ key }) => {
      const step = TAB_STEPS[key];
      if (step === undefined) return;
      const to = (i + step + tabs.length) % tabs.length;
      showQuestion(parts, to);
      tabs[to]?.focus();
    };
  }
  form.onchange = ({ target }) => {
    const own = target instanceof HTMLInputElement && target.checked && target.closest(".ask-own");
    if (own) own.querySelector("textarea")?.focus();
  };
  form.oninput = () => showQuestion(parts, findShown(parts));
  form.onsubmit = (event) => {
    event.preventDefault();
    const at = findShown(parts);
    const next = findNextOpen(fieldsets.map(readPicked), at);
    if (next === undefined) return void sendAnswers(parts, asked, say);
    showQuestion(parts, next);
    fieldsets[next]?.querySelector("input")?.focus();
  };
  showQuestion(parts, 0);
  return form;
};

const describeWait = ({ since, autoReplyAt }: FormQuestion, now: Date): string => {
  const waited = `Waiting ${formatElapsed(now.getTime() - Date.parse(since))}`;
  if (autoReplyAt === null) return waited;
  return `${waited} · yok replies at ${formatStart(new Date(autoReplyAt), now)} if nobody answers`;
};

// Draws the form once for each question the agent asks, so what a person picked and typed stays;
// later calls change only the wait it tells and whether an answer is on its way. Null hides the form
// and keeps it, since the run can look gone for a moment; another question's form takes its place.
export const drawQuestionForm = (
  host: HTMLElement,
  asked: FormQuestion | null,
  actions: FormActions,
): void => {
  host.hidden = asked === null;
  if (asked === null) return;
  const shown = host.querySelector<HTMLFormElement>("form");
  const isSame = shown?.dataset.call === asked.toolUseId;
  const form = shown !== null && isSame ? shown : drawForm(asked, actions);
  if (form !== shown) host.replaceChildren(form);
  // another person's answer shuts the form too
  form.toggleAttribute("inert", asked.isSent);
  const waited = form.querySelector(".ask-waited");
  const text = describeWait(asked, new Date());
  if (waited !== null && waited.textContent !== text) waited.textContent = text;
};
