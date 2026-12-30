# Clean up the design frames

`ticket-fetcher` lists every image of the ticket in `.yok/RUN/artifacts/design/INDEX.md` and copies every
written rule into `design/spec.md`, whatever they show. The first stage that works from the task does this
once, so the stages after it build and check only what is a screen to build.

Open every frame `INDEX.md` lists and `design/spec.md`, then edit those two files and nothing else:

1. **Name each frame.** Fill its row's `Screen` with the screen and its viewport, and its `Source of truth
   for` with what the frame settles.
2. **Correct each width.** Set the row's `Width` to the viewport width the frame was drawn for, where the
   cell gives another.
3. **Delete each row whose image is not a screen to build**, such as a picture of the fault the ticket
   reports.
4. **Keep the rules for this build.** Keep in `spec.md` the sections that state rules for what this build
   draws, word for word, and delete the rest.
