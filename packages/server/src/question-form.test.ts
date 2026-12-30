import { describe, expect, test } from "bun:test";
import {
  findNextOpen,
  isAnswered,
  joinAnswer,
  nameMainButton,
  type Picked,
} from "./question-form.ts";

const NONE: Picked = { labels: [], own: null };
const ONE: Picked = { labels: ["Postgres"], own: null };
const BLANK: Picked = { labels: [], own: "  \n" };

describe("answering a question on Overview: the form's main button", () => {
  test.each<[string, readonly Picked[], number, number | undefined, string]>([
    ["one question, unanswered", [NONE], 0, undefined, "Send answer"],
    ["one question, answered", [ONE], 0, undefined, "Send answer"],
    ["none of three, from the first", [NONE, NONE, NONE], 0, 1, "Next question"],
    ["none of three, from the last", [NONE, NONE, NONE], 2, 0, "Next question"],
    ["all but the second of three, from the first", [ONE, NONE, ONE], 0, 1, "Next question"],
    ["all but the second of three, from the last", [ONE, NONE, ONE], 2, 1, "Next question"],
    ["all of three, from the first", [ONE, ONE, ONE], 0, undefined, "Send answers"],
    ["all of three, from the last", [ONE, ONE, ONE], 2, undefined, "Send answers"],
    ["one of two, the other with blank own words", [ONE, BLANK], 0, 1, "Next question"],
  ])(
    "SC7: with %s answered, it goes to the next open question or sends",
    (_label, picked, at, next, name) => {
      expect([findNextOpen(picked, at), nameMainButton(picked, at)]).toEqual([next, name]);
    },
  );

  test.each<[boolean, string, Picked]>([
    [false, "nothing picked", NONE],
    [true, "a label", ONE],
    [false, "Something else with blank words", BLANK],
    [false, "a label and Something else with blank words", { labels: ["Postgres"], own: " " }],
    [true, "Something else with words", { labels: [], own: "Redis" }],
  ])("SC7: it is %p that a question is answered by %s", (answered, _label, picked) => {
    expect(isAnswered(picked)).toBe(answered);
  });

  test("SC7: two labels and own words are one answer, joined as Claude's menu joins them", () => {
    expect(joinAnswer({ labels: ["Postgres", "SQLite"], own: " Redis \n" })).toBe(
      "Postgres, SQLite, Redis",
    );
    expect(joinAnswer({ labels: ["Postgres", "SQLite"], own: null })).toBe("Postgres, SQLite");
  });
});
