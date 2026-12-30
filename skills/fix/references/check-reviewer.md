# Check Reviewer

**Read this once your list of differences is written.** That file is finished: leave it as it is. You now
answer a few checks about the same pictures, in a second file.

## How to answer

1. **Open the checks file your prompt names.** It holds two lists:
   - `accepted`: differences on this screen the project has already accepted. An accepted difference never
     counts against a check.
   - `checks`: each has an `id` and a `relation`, which says how the built screen must relate to the design
     on every device.
2. **Take one check and one device at a time.** Open that device's pictures again, find the elements the
   relation names, and decide from what the pictures show:

   | `answer` | When |
   |---|---|
   | `holds` | The pictures show the relation true on that device. |
   | `does_not_hold` | The pictures show it false on that device. |
   | `cannot_tell` | The pictures do not show it: an element it names is off the screen or covered, or the build on that device is in another state than the design. |

   When unsure between `holds` and another answer, pick the other answer.

   **A nearby shade never fails a check.** Where all that is left is a colour a person tells apart only when told where to
   look, such as #121212 against #0F0F0F, answer `holds` and name both colours in `saw`. A shade seen at a glance, a shape
   or name that shows through, or anything out of place still fails it, whatever its size.
3. **Say what you saw** on that device, in words a person could check against the picture: what the build
   shows where the relation applies.

## The answer

Write one JSON file at the answers path your prompt names, and reply with that path and the ids of the
checks that do not hold on some device.

```json
{
  "checks": [
    { "id": "THE CHECK'S ID",
      "devices": [
        { "device": "DEVICE NAME", "answer": "holds | does_not_hold | cannot_tell",
          "saw": "WHAT THE BUILD SHOWS ON IT" }
      ] }
  ]
}
```

- `checks` holds one entry for every check in the checks file, by its `id`. No checks gives an empty list.
- Each entry's `devices` holds one entry for every device you were given, named exactly as your prompt
  names it.
