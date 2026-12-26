# Motion Check

**Read this whole file when:** Step 6 has completed the videos on a round that is not deferred. It grades how
each screen change in a device walk's video moves: every transition passes or fails, with a contact sheet of the
frames around it that a reviewer has read.

**A transition passes when the change is animated and ends on a whole screen.** It fails on a jump, a flicker or
a screen left mid-animation. Timing, speed and easing are not judged: no reference says how long a transition
should take, and a simulator under load plays slower than a phone.

**Contents:**

- Which recordings
- Find the transitions
- Contact sheets
- Review runners
- The motion reviewer's brief
- Write the result
- Done when

## Which recordings

**Every recording a device walk filmed with the recorder**: the take and each replay on another device, whose
`.mp4` Step 6 printed `ok NN_SLUG.mp4 recorded` for. Each gets a `motion` block (*Write the result*).

**Skip two kinds, and say so** in the recording's `motion` as `{ "skipped": "REASON" }`, in plain words:

- a recording whose `record stop` reply carried a `recorderFallbackReason`: it was recorded through screenshots,
  a few frames a second, so a smooth animation reads as a jump;
- a recording whose video Step 6 built from promoted frames (its line reads `crop=`): a slideshow of still
  frames holds no motion at all.

A browser walk's recordings and an automated test's video get no motion check and no `motion` block: a web page
that replaces another has no platform animation to be held to. A recording whose ledger line already carries a
`motion` block for the same `.mp4` keeps it and is not checked again.

**Every file this check reads or writes is named by the recording's own prefix**, written PREFIX below:
`NN_SLUG` for the take, `NN_SLUG-NAME` for a replay or a part, the prefix of its video. One scenario has a
recording per device, so a file named by the scenario alone is overwritten by the next device's.

## Find the transitions

The capture loop records no action times of its own. The recorder does write each tap's and swipe's time,
`tMs` in `NN_SLUG.gesture-telemetry.json` beside the take, but those times are not used: `report-media`
shrinks each take as soon as it stops and cuts every still stretch over three seconds down to two, so after a
cut a time no longer points at the same moment of the kept video, and typed text or a result that arrives on its
own has no event at all. The changes are read from the kept video instead, by ffmpeg's scene detection:

```bash
ffmpeg -nostdin -hide_banner -i /abs/path/to/.yok/RUN/artifacts/verification/PREFIX.mp4 \
  -vf "select='gt(scene,0.02)',showinfo" -f null - 2>&1 | grep -oE 'pts_time:[0-9.]+' | cut -d: -f2
```

Each printed time, in seconds of the video, is a frame that differs from the one before it. **Changes less than
0.3 s apart are one span**, from its first change to its last. A span longer than two seconds is a scroll, a
spinner, typing or a video playing on screen, not a change from one screen to another, and is left out. Number
the spans that remain `T01`, `T02` and so on, in time order.

## Contact sheets

**One sheet per span**, from 0.3 s before its first change to 1 s after its last, ten frames a second, eight
to a row, into the staging dir:

```bash
mkdir -p /abs/path/to/.yok/RUN/verify-staging/motion
ffmpeg -nostdin -v error -y -ss FROM -to TO -i /abs/path/to/.yok/RUN/artifacts/verification/PREFIX.mp4 \
  -vf "fps=10,scale=200:-2,tile=8x4:padding=4:margin=4:color=white" -frames:v 1 \
  /abs/path/to/.yok/RUN/verify-staging/motion/PREFIX__T01.png
```

`FROM` and `TO` are seconds. A sheet holds up to 32 frames, read left to right and top to bottom; the cells after
the last frame are blank.

## Review runners

**Start one fresh reviewer per recording, all in parallel, on the Sonnet model**, or the agent's fast tier where
it cannot name a model, once its sheets exist. Each one's prompt holds exactly four things:

1. `Read FILE, its section "The motion reviewer's brief", and do what it says.`, where FILE is the path
   `yok orchestrate skill ref --path qa.motion-check` prints;
2. the absolute path of each sheet, in order, each with its span's first and last change in seconds;
3. the platform, `ios` or `android`;
4. the absolute path to write its answer at: `verify-staging/motion/PREFIX.motion.json`.

**Give it nothing else**: not the scenario, the steps or what the flow should show. A reviewer told where the
screens change and what they should be judges what it was told, not what it sees.

## The motion reviewer's brief

**You are given contact sheets cut from one screen recording of a phone or tablet app.** Each sheet is the
stretch of video around one change on screen, ten frames a second, read left to right and top to bottom, from
just before the change to about a second after it. Blank cells after the last frame are padding.

For each sheet, in order:

1. **Say what changes**, in a few words: from which screen or state to which, as the pictures show it.
2. **Say whether it is a transition**: one screen or a sheet, dialog or menu replacing or covering another. A
   change inside one screen (text or a number updating, a toggle, a list scrolling, a keyboard key, a spinner,
   a picture loading in place) is `not a transition` and is not graded.
3. **Grade a transition `pass` or `fail`.** It passes when the change shows across frames between the old screen
   and the new, the way the platform moves it (sliding, fading, rising, growing), and the last frames show one
   whole screen at rest. It fails on:
   - **`jump`**: the old screen, then the new one, with no frame between, where the platform animates that
     change: a screen pushed or popped, a sheet, dialog or full-screen view presented or dismissed. A change the
     platform makes at once, such as switching tabs, is no jump;
   - **`flicker`**: a frame of something else between the old screen and the new: a blank or black frame, the
     old screen coming back, a layout that is neither, content drawn and then redrawn;
   - **`mid-animation`**: the last frames show the screen still part moved, faded, scaled or overlapping the one
     it replaces.

   A quick animation may show in only one or two frames between the two screens; that is still animated. Do not
   judge how long it takes, how fast it moves or its easing.

Write one JSON file at the path you were given, and reply with that path and the number of failed transitions:

```json
{
  "sheets": [
    { "sheet": "NN_SLUG__T01.png", "change": "WHAT CHANGES, FROM WHAT TO WHAT", "transition": true,
      "result": "pass | fail", "problem": "jump | flicker | mid-animation", "saw": "WHAT THE FRAMES SHOW" }
  ]
}
```

`problem` and `saw` are only on a `fail`. A sheet that is no transition has `"transition": false` and no
`result`.

## Write the result

**Each recording's `motion` lists its transitions**, in time order, each with the second it starts at, the
screens it goes from and to in the product's words, and its result:

```json
"motion": {
  "transitions": [
    { "at": 12.4, "from": "THE SCREEN BEFORE", "to": "THE SCREEN AFTER", "result": "pass" },
    { "at": 31.0, "from": "THE SCREEN BEFORE", "to": "THE SCREEN AFTER", "result": "fail",
      "saw": "WHAT THE FRAMES SHOW, IN PLAIN WORDS" }
  ]
}
```

A recording with no transition at all has an empty `transitions`; one skipped has `{ "skipped": "REASON" }`.

**A failed transition is a failed check**, so it lands in the round's `bugs[]` like any other. Add it under the
step whose action led to the screen it was going to, with `text` `The screen moves smoothly from FROM to TO`, the
`req` of that step's other checks, `result` `fail`, `saw` the reviewer's `saw` in plain words, and one proof:
the sheet moved to `screenshots/PREFIX.motion-T01.png` as its `image`, its `claim` saying what the frames
show. The scenario becomes `FAILURE`, and its bug, `reachedBy` and `origin` follow as for any failed check.

**Append a ledger line per scenario** whose recordings gained a `motion` block or whose checks gained a failed
transition, every other field as the line it supersedes had it, `round` and `commits` copied across. Then derive
the verdict again: a `FAIL` with rounds left makes this round a deferred one after all, and it goes to Step 8.

## Done when

Every device walk recording Step 6 kept a recorded `.mp4` for has a `motion` block in the ledger's last line for
its scenario, listing each transition with `pass` or `fail`, or `skipped` with its reason; every failed
transition is a `fail` check citing its sheet; and the verdict has been derived again.
