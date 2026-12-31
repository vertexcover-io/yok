import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..");
const TEMPLATE = readFileSync(
  join(REPO, "skills/qa/references/proof-report-template.html"),
  "utf8",
);

// The template is one page with no module to import, so its own expressions are evaluated
// here: a test then holds the rule the page applies, and not the text it is written in.
const evaluate = (pattern, what) => {
  const source = TEMPLATE.match(pattern)?.[1];
  assert.ok(source, `the template carries ${what}`);
  return new Function(`return (${source});`)();
};

// The DESIGN guard, as a function of the island, so a test holds the rule the page applies.
const designOf = (() => {
  const source = TEMPLATE.match(/const DESIGN = ([\s\S]*?);\n/)?.[1];
  assert.ok(source, "the template carries the design block guard");
  return new Function("D", `return (${source});`);
})();
const proofMarks = evaluate(/const PROOF_MARKS = (\{[\s\S]*?\});/, "its proof marks");
const checkMarks = evaluate(/const CHECK_MARKS = (\{[\s\S]*?\});/, "its check marks");
const ratioOf = new Function(
  `${TEMPLATE.match(/const RATIOS = [\s\S]*?;\n/)?.[0]} return (${TEMPLATE.match(/const ratioOf = ([\s\S]*?\n  \});/)?.[1]});`,
)();

const island = () => {
  const m = TEMPLATE.match(
    /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/,
  );
  assert.ok(m, "the template carries a report-data island");
  return JSON.parse(m[1]);
};

// The report is one file that leaves the repo, so it cannot read the shared colours and fonts.
test("the report's copy of the colours and fonts is packages/core/src/tokens.css, word for word", () => {
  const tokens = readFileSync(join(REPO, "packages/core/src/tokens.css"), "utf8");
  assert.ok(
    TEMPLATE.includes(`<style>\n${tokens}`),
    "tokens.css changed: paste it again at the top of the template's <style>",
  );
});

// A stylesheet for the screen holds the page blank until its host answers, and behind some
// firewalls it never does.
test("the web fonts load without holding the report back", () => {
  const sheets = TEMPLATE.match(/<link rel="stylesheet"[^>]*>/g);
  assert.equal(sheets?.length, 1, "the fonts are the only stylesheet the report asks for");
  assert.match(sheets[0], / media="print" onload="this\.media='all'"/);
});

test("every scaffold url is a bare path, never a host", () => {
  const d = island();
  const urls = [
    ...d.scenarios.map((s) => s.url),
    ...d.scenarios.flatMap((s) => (s.steps ?? []).map((x) => x.url)),
  ].filter(Boolean);

  assert.ok(urls.length > 0, "the scaffold demonstrates the url field");
  for (const u of urls) {
    assert.equal(typeof u, "string", `url is a string, got ${typeof u}`);
    assert.doesNotMatch(u, /^[a-z]+:\/\//i, `${u} carries a host`);
  }
});

// The design page hangs off one top-level key. A guard reading a different key
// than the scaffold writes renders nothing, silently.
test("the renderer and the scaffold agree on the design key, and the page shows only with frames", () => {
  const shows = (D) => Boolean(designOf(D));
  assert.ok(island().design.frames.length > 0);
  assert.equal(shows(island()), true);
  assert.equal(shows({ design: { frames: [] } }), true);
  assert.equal(shows({ design: {} }), false);
  assert.equal(shows({}), false);
  assert.match(TEMPLATE, /\['design', L\.design, DESIGN \? DESIGN\.frames\.length : 0/);
  assert.match(TEMPLATE, /else if \(id === 'design'\) drawDesign\(\)/);
});

// The design page reads the keys the scaffold writes: the pair or the frame, the
// screen it groups by, the bugs that fail it, and what differs, listed per screen.
test("the design scaffold demonstrates every documented field of a frame, a bug, what differs, an approval, a dropped bug and an open question", () => {
  const d = island().design;
  assert.deepEqual(Object.keys(d), ["round", "fidelity", "frames", "bugs", "differs", "approved", "dropped", "needsRule"]);
  assert.deepEqual(Object.keys(d.frames[0]), [
    "frame",
    "device",
    "screen",
    "status",
    "build",
    "pair",
    "review",
    "carried",
    "bugs",
  ]);
  assert.deepEqual(Object.keys(d.frames[1]), [
    "frame",
    "device",
    "screen",
    "status",
    "tried",
    "stopped",
  ]);
  assert.deepEqual(Object.keys(d.bugs[0]), ["id", "summary", "trigger", "hint", "frames", "covers", "devices"]);
  assert.deepEqual(Object.keys(d.bugs[0].devices), ["seenOn", "mustHoldOn"]);
  assert.deepEqual(Object.keys(d.differs[0]), ["screen", "items"]);
  assert.deepEqual(Object.keys(d.bugs[0].covers[0]), ["frame", "device", "differences"]);
  assert.deepEqual(Object.keys(d.approved[0]), ["text", "approvedBy", "covers"]);
  assert.deepEqual(Object.keys(d.dropped[0]), ["id", "summary", "reason", "covers"]);
  assert.deepEqual(Object.keys(d.needsRule[0]), ["id", "screen", "region", "question", "saw", "checked", "covers"]);
  for (const key of ["f.pair", "f.frame", "f.device", "f.screen", "f.bugs", "DESIGN.bugs", "f.stopped", "DESIGN.differs", "DESIGN.approved", "DESIGN.dropped", "QUESTIONS"])
    assert.ok(TEMPLATE.includes(key), key);
});

// A bug fails the frame only on the devices whose reviews it covers: a title clipped on the small
// phone does not fail the same frame on the tablet.
test("a design bug marks only the frame-and-device entries its covers name", () => {
  const source = TEMPLATE.match(/const frameBugs = ([\s\S]*?\]\)\]);\n/)?.[1];
  assert.ok(source, "the template carries frameBugs");
  const DESIGN = {
    bugs: [{ id: "D1", frames: ["design/a.png"], covers: [{ frame: "design/a.png", device: "iPhone SE (3rd generation)", differences: ["d1"] }] }],
  };
  const frameBugs = new Function("DESIGN", `return (${source});`)(DESIGN);
  assert.deepEqual(frameBugs({ frame: "design/a.png", device: "iPhone SE (3rd generation)" }), ["D1"]);
  assert.deepEqual(frameBugs({ frame: "design/a.png", device: "iPad Air 13-inch (M3)" }), []);
});

// The motion list shows each transition with its mark, opens when one failed, and a skipped
// recording says why.
test("a recording's motion block marks each transition and says why one was skipped", () => {
  const source = TEMPLATE.match(/function motionBlock\(r\) \{[\s\S]*?\n  \}\n/)?.[0];
  assert.ok(source, "the template carries motionBlock");
  const node = (tag) => ({
    tag,
    children: [],
    text: "",
    appendChild(child) {
      this.children.push(child);
    },
  });
  const el = (tag, _c, text) => Object.assign(node(tag), { text: text ?? "" });
  const lengthOf = (secs) => `${Math.round(secs)} s`;
  const motionBlock = new Function("el", "lengthOf", `${source} return motionBlock;`)(el, lengthOf);

  const checked = motionBlock({
    motion: {
      transitions: [
        { at: 4.2, from: "Home", to: "Mockup", result: "pass" },
        { at: 9.8, from: "Mockup", to: "Result", result: "fail", saw: "the result appears at once" },
      ],
    },
  });
  const items = checked.children[1].children.map((li) => li.text);
  assert.equal(checked.open, true);
  assert.equal(checked.children[0].text, "Motion: 1 of 2 transitions not smooth");
  assert.deepEqual(items, [
    "✓ Home → Mockup (at 4 s)",
    "✕ Mockup → Result (at 10 s): the result appears at once",
  ]);
  assert.equal(motionBlock({ motion: { skipped: "recorded through screenshots" } }).text,
    "Motion not checked: recorded through screenshots");
  assert.equal(motionBlock({}), null);
});

// The design writes in sentence case. A verdict in capitals is a word of the data, and any other
// words a run wrote stay as they are.
test("a verdict in capitals reads in sentence case, and one that is not stays as written", () => {
  const sentence = evaluate(/const sentence = (.*);\n/, "its sentence case");
  assert.equal(sentence("PASS"), "Pass");
  assert.equal(sentence("NOT VERIFIED"), "Not verified");
  assert.equal(sentence("PASS on iOS"), "PASS on iOS");
});

// Only a proof that says it holds, and a check that says it passed, shows the pass mark; one the
// run never reached must not read as one that passed.
const markRows = [
  {
    name: "a proof gets the pass mark only when holds is true",
    marks: proofMarks,
    pass: ["true", "✓"],
    others: { false: "✕" },
    fallback: /PROOF_MARKS\[String\(pr\.holds\)\] \|\| PROOF_MARKS\.unset/,
  },
  {
    name: "a check gets the pass mark only when its result is pass",
    marks: checkMarks,
    pass: ["pass", "✓"],
    others: { fail: "✕", warn: "!" },
    fallback: /CHECK_MARKS\[c\.result\] \|\| CHECK_MARKS\.unset/,
  },
];
for (const { name, marks, pass, others, fallback } of markRows) {
  test(name, () => {
    assert.equal(marks[pass[0]].text, pass[1]);
    for (const [key, text] of Object.entries(others)) assert.equal(marks[key].text, text);
    assert.notEqual(marks.unset.text, pass[1]);
    assert.match(TEMPLATE, fallback);
  });
}

// The renderers read the same keys the scaffold writes; a drift between them
// renders an empty section.
test("the scaffold demonstrates every documented field of a step, a check, a recording and a proof", () => {
  const s = island().scenarios[0];
  assert.deepEqual(Object.keys(s.steps[0]), ["when", "checks"]);
  assert.deepEqual(Object.keys(s.steps[0].checks[0]), ["text", "req", "result", "proofs"]);
  assert.deepEqual(Object.keys(s.recordings[0]), [
    "label",
    "kind",
    "device",
    "browser",
    "video",
    "frames",
    "motion",
  ]);
  assert.deepEqual(
    [...new Set(s.recordings[0].motion.transitions.flatMap((t) => Object.keys(t)))],
    ["at", "from", "to", "result", "saw"],
  );
  // a proof is a picture or a reading, never both, so the fields are spread over its proofs
  assert.deepEqual([...new Set(s.proofs.flatMap((p) => Object.keys(p)))].sort(), [
    "claim",
    "found",
    "holds",
    "id",
    "image",
    "label",
    "raw",
  ]);
  assert.match(TEMPLATE, /s\.steps\.forEach/);
  assert.match(TEMPLATE, /s\.recordings\.forEach/);
});

// The rail lists the primary journeys first, then each group the scenarios name.
test("the scaffold shows a primary journey and a named group, and the rail reads both", () => {
  const groups = island().scenarios.map((s) => s.group);
  const named = groups.slice(groups.lastIndexOf("journey") + 1);
  assert.equal(groups[0], "journey");
  assert.ok(named.length > 0);
  assert.ok(named.every((g) => typeof g === "string" && g !== "" && g !== "journey"));
  assert.match(TEMPLATE, /s\.group === 'journey' \? JOURNEYS : s\.group/);
});

// A check that cites an id no proof carries shows no pill, silently.
test("every proof the scaffold's checks cite is one of that scenario's proofs", () => {
  for (const s of island().scenarios) {
    const ids = (s.proofs ?? []).map((p) => p.id);
    const checks = (s.steps ?? []).flatMap((x) => x.checks);
    for (const id of checks.flatMap((c) => c.proofs ?? [])) assert.ok(ids.includes(id), id);
  }
});

// A recording's shape is read off its video, and named the way a person would name it.
test("a video's shape reads as the nearest familiar ratio, else as a number", () => {
  assert.equal(ratioOf(1440, 900), "16:10");
  assert.equal(ratioOf(1280, 720), "16:9");
  assert.equal(ratioOf(1170, 2532), "9:19.5");
  assert.equal(ratioOf(640, 900), "0.71:1");
});
