# Naming a design frame

Read this before a plan, a phase file, a report or a question to the user points at a design frame.

The user knows the screens, not the export's numbers. A frame's file number exists only in the
export, its node id cannot be searched in Figma, and a Figma file often gives many frames the same
name. So a frame is named by three things, each labelled:

| Part | What it is | Source, first that exists |
|---|---|---|
| screen | the place in the product | the screen's name in `design/spec.yaml`, in plain words · the frame's `Screen` cell in `design/INDEX.md` · the picture |
| state | what is different about this frame | the frame's `shows` text in `design/spec.yaml` · the picture |
| Figma frame name | what the designer called it | `screens[].name` in `design/manifest.json`, matched by the frame's node id · the frame's file name without its leading number and extension |

When the export covers more than one page, the screen line starts with the page: `Screen: PAGE › SCREEN`.

## In a question

A question opens with a header that lists its frames, each on a line of its own, then an empty
line, then the question. The frame is never named inside the question's sentence.

```
Screen: Choose Mockup
Frame A: Additional Details open and empty (Figma frame "AI Creation Screen UI")
  see http://localhost:51391/runs/r-1a2b3c4d/raw/artifacts/design/screens/12-11025.png
Frame B: Additional Details filled in (Figma frame "AI Creation Screen UI")
  see http://localhost:51391/runs/r-1a2b3c4d/raw/artifacts/design/screens/12-11258.png

A draws the whole screen grey (#212121). B draws it near-black (#0F0F0F), like every other
frame of this screen. Which should the app follow?
```

- **Every frame line is followed by a `see` line: a link that opens the frame's picture.** A name
  tells the user which frame is meant; only the picture lets them judge it. In a yok run the link is
  `http://localhost:PORT/runs/RUN_ID/raw/artifacts/design/FILE`, where PORT is the content of
  `$YOK_HOME/server.port`, RUN_ID is `$YOK_RUN_ID` and FILE is the frame's path inside the design
  folder, such as `screens/12-11025.png`. Fetch one link before you ask, and when it does not answer
  with the picture, or outside a run, use the picture's absolute path as `file:///ABSOLUTE/PATH`.

- **Letter the frames** `Frame A`, `Frame B`, in the order the question uses them. A question about
  one frame has a single `Frame:` line, with no letter.
- **The question and its options say `A` and `B`**, or `the frame`: "Always #0F0F0F, as in B".
- **Frames of two screens** get one `Screen:` line each, with that screen's frames under it.
- **No bare file path and no node id in a question.** The `see` link is the only place a file
  appears.
- **Name each frame so that only one frame fits.** When the state you would write also fits
  another frame of the screen, add the detail that sets this one apart: "field closed, no tile
  picked", not "field closed".
- **Each question carries its own header.** The user may see one question at a time, so a letter
  never refers back to another question.

## In a plan, a phase file or a report

Name the frame in the sentence as *screen: state*, in italics: "*Choose Mockup: Additional Details
open and empty* draws the screen grey." The Figma frame name goes in the table that lists the
frames, in the `Screen` cell after the state: `Choose Mockup: Additional Details open and empty
("AI Creation Screen UI")`.

A file path or node id stays where a script or a picture needs it: a table's `File` cell, an image
link, a `node` field. Those are for tools; the name is for the reader.

## Rules for both

- **Never name a frame by a number alone**: not its file number (`frame 066`), not its node id
  (`12:11025`), not its file path.
- **Two frames that show the same thing still read differently.** When two states would read the
  same, add the one detail that tells them apart.
