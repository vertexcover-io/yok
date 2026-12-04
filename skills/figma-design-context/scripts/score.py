#!/usr/bin/env python3
"""Scores a written spec.yaml against a reference spec.yaml of the same format (references/spec-format.md).

  score.py OUT_DIR REFERENCE_DIR [--frames NODE,...]

Prints JSON: frame coverage, colour, typography and radius overlap, screen, component, `use`,
`approx` and `dev_note` counts, the share of literal values in screens and components, and how
many of the reference's dev_notes the written spec holds word for word. `--frames` keeps only the screens and components
whose frames include one of those nodes, in both specs. Needs PyYAML.
"""
import json
import re
import os
import sys

import yaml

from check_spec import note_homes, squash


def load(folder):
    with open(os.path.join(folder, "spec.yaml"), encoding="utf-8") as handle:
        return yaml.safe_load(handle) or {}


def walk(value):
    """Every (key, value) pair at any depth."""
    if isinstance(value, dict):
        for key, child in value.items():
            yield key, child
            yield from walk(child)
    elif isinstance(value, list):
        for child in value:
            yield from walk(child)


def leaves(value):
    if isinstance(value, dict):
        for child in value.values():
            yield from leaves(child)
    elif isinstance(value, list):
        for child in value:
            yield from leaves(child)
    else:
        yield value


def frame_nodes(value):
    return {str(f["node"]) for key, frames in walk(value) if key == "frames" and isinstance(frames, list)
            for f in frames if isinstance(f, dict) and "node" in f}


def entries(spec, section, only):
    items = spec.get(section) or {}
    items = items if isinstance(items, dict) else {}
    return {name: entry for name, entry in items.items() if not only or frame_nodes(entry) & only}


def colours(spec):
    found = set()
    for key, value in walk((spec.get("properties") or {}).get("colors") or {}):
        if isinstance(value, str) and value.startswith("#") and key != "hex":
            found.add((value.upper(), 1))
        elif isinstance(value, dict) and isinstance(value.get("hex"), str):
            found.add((value["hex"].upper(), round(float(value.get("alpha", value.get("opacity", 1))), 2)))
    return found


WEIGHTS = {"thin": 100, "hairline": 100, "extralight": 200, "ultralight": 200, "light": 300, "regular": 400,
           "normal": 400, "book": 400, "medium": 500, "semibold": 600, "demibold": 600, "bold": 700,
           "extrabold": 800, "ultrabold": 800, "heavy": 900, "black": 900}


def weight(value):
    """A weight as its number, whether written as 600 or as a name such as Semi Bold."""
    if isinstance(value, (int, float)):
        return int(value)
    return WEIGHTS.get(re.sub(r"[^a-z]", "", str(value).lower()), str(value).lower())


def size(value):
    try:
        return round(float(value), 2)
    except (TypeError, ValueError):
        return str(value)


def typography(spec):
    group = (spec.get("properties") or {}).get("typography") or {}
    styles = [group] + [v for _, v in walk(group)]
    return {(str(s["fontFamily"]), weight(s.get("fontWeight")), size(s.get("fontSize")))
            for s in styles if isinstance(s, dict) and "fontFamily" in s}


def radii(spec):
    group = (spec.get("properties") or {}).get("radius") or {}
    values = group.values() if isinstance(group, dict) else []
    return {tuple(v) if isinstance(v, list) else v for v in values if isinstance(v, (int, float, list))}


def overlap(out, reference):
    shared = out & reference
    return {"reference": len(reference), "out": len(out), "shared": len(shared),
            "recall": round(len(shared) / len(reference), 3) if reference else None,
            "precision": round(len(shared) / len(out), 3) if out else None}


def literals(parts):
    values = [leaf for part in parts for key, value in walk(part) if key == "props"
              for leaf in leaves(value) if not isinstance(leaf, bool)]
    refs = sum(1 for v in values if isinstance(v, str) and v.startswith("$"))
    literal = len(values) - refs
    return {"literal": literal, "ref": refs, "ratio": round(literal / len(values), 3) if values else None}


def counts(spec, screens, components):
    parts = list(screens.values()) + list(components.values())
    return {"screens": len(screens), "components": len(components),
            "use": sum(1 for part in parts for key, _ in walk(part) if key == "use"),
            "approx": sum(1 for key, _ in walk(spec) if key == "approx"),
            "dev_notes": sum(1 for key, _ in walk(spec) if key == "dev_note")}


def notes(out, reference):
    """How many of the reference's dev_note texts the written spec holds word for word."""
    theirs = [squash(v) for key, v in walk(reference) if key == "dev_note" and isinstance(v, str)]
    mine = note_homes(out)
    held = sum(1 for text in theirs if any(text in home or home in text for home in mine if home))
    return {"reference": len(theirs), "held": held}


def score(out_dir, reference_dir, only=frozenset()):
    out, reference = load(out_dir), load(reference_dir)
    parts = {name: (entries(spec, "screens", only), entries(spec, "components", only)) for name, spec in (("out", out), ("reference", reference))}
    wanted = set().union(*(frame_nodes(p) for p in parts["reference"]))
    found = wanted & set().union(*(frame_nodes(p) for p in parts["out"]))
    return {
        "frames": {"reference": len(wanted), "found": len(found),
                   "coverage": round(len(found) / len(wanted), 3) if wanted else None, "missing": sorted(wanted - found)},
        "colors": overlap(colours(out), colours(reference)),
        "typography": overlap(typography(out), typography(reference)),
        "radius": overlap(radii(out), radii(reference)),
        "counts": {"out": counts(out, *parts["out"]), "reference": counts(reference, *parts["reference"])},
        "literals": {name: literals(list(s.values()) + list(c.values())) for name, (s, c) in parts.items()},
        "notes": notes(out, reference),
    }


def main(argv):
    args = list(argv[1:])
    only = set()
    if "--frames" in args:
        position = args.index("--frames")
        only = {n for n in (args[position + 1] if position + 1 < len(args) else "").split(",") if n}
        del args[position:position + 2]
    if len(args) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    print(json.dumps(score(args[0], args[1], frozenset(only)), indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
