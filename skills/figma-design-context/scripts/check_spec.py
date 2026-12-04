#!/usr/bin/env python3
"""Checks a design-context folder against the Figma export it was written from.

  check_spec.py OUT_DIR EXPORT_DIR

Prints `ok`, or one problem per line and exits 1. Needs PyYAML.
"""
import json
import os
import re
import sys

import yaml

SECTIONS = ("meta", "conventions", "properties", "assets", "components", "screens", "notes", "open_questions")
REF = re.compile(r"\$([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z0-9_]+)")


def walk(value, path=""):
    """Every (path, key, value) in a YAML tree, so checks can look at any field anywhere."""
    if isinstance(value, dict):
        for key, child in value.items():
            yield path, key, child
            yield from walk(child, f"{path}.{key}" if path else str(key))
    elif isinstance(value, list):
        for i, child in enumerate(value):
            yield from walk(child, f"{path}[{i}]")


def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for child in value.values():
            yield from strings(child)
    elif isinstance(value, list):
        for child in value:
            yield from strings(child)


def load_json(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def check(out, export):
    problems = []
    try:
        with open(os.path.join(out, "spec.yaml"), encoding="utf-8") as handle:
            spec = yaml.safe_load(handle)
    except (OSError, yaml.YAMLError) as error:
        return [f"spec.yaml does not load: {error}"]
    if not isinstance(spec, dict):
        return ["spec.yaml is not a mapping"]
    problems += [f"spec.yaml has no `{s}` section" for s in SECTIONS if s not in spec]

    properties = spec.get("properties") or {}
    assets = spec.get("assets") or {}
    targets = {group: set((properties.get(group) or {}).keys()) for group in properties}
    targets["icons"] = set((assets.get("icons") or {}).keys())
    targets["images"] = set((assets.get("images") or {}).keys())
    for text in strings(spec):
        for group, name in REF.findall(text):
            if group not in targets:
                problems.append(f"${group}.{name}: no group `{group}` in properties or assets")
            elif name not in targets[group]:
                problems.append(f"${group}.{name}: no such entry")

    components = set((spec.get("components") or {}).keys())
    for path, key, value in walk(spec):
        if key == "use" and isinstance(value, str) and value not in components:
            problems.append(f"{path}: use `{value}` names no component")

    framed = set()
    frame_files = set()
    for path, key, value in walk(spec):
        if key != "frames" or not isinstance(value, list):
            continue
        for i, frame in enumerate(value):
            if not isinstance(frame, dict) or not {"file", "node", "size", "shows"} <= frame.keys():
                problems.append(f"{path}.frames[{i}]: needs file, node, size and shows")
                continue
            framed.add(str(frame["node"]))
            frame_files.add(frame["file"])
            if not os.path.isfile(os.path.join(out, frame["file"])):
                problems.append(f"{path}.frames[{i}]: {frame['file']} is missing")

    manifest = load_json(os.path.join(export, "manifest.json"))
    left_out = {str(item.get("node")) for item in (spec.get("meta") or {}).get("left_out") or [] if isinstance(item, dict)}
    for screen in manifest["screens"]:
        if screen["id"] not in framed and screen["id"] not in left_out:
            problems.append(f"screen {screen['id']} \"{screen['name']}\" is in no frames list and not in meta.left_out")
    for name in sorted(os.listdir(os.path.join(out, "screens"))) if os.path.isdir(os.path.join(out, "screens")) else []:
        if f"screens/{name}" not in frame_files:
            problems.append(f"screens/{name} is in no frames list")

    for group in ("icons", "images"):
        listed = set()
        for name, entry in (assets.get(group) or {}).items():
            if isinstance(entry, dict) and "file" in entry:
                listed.add(entry["file"])
                if not os.path.isfile(os.path.join(out, entry["file"])):
                    problems.append(f"assets.{group}.{name}: {entry['file']} is missing")
        folder = os.path.join(out, "assets", group)
        for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
            if f"assets/{group}/{name}" not in listed:
                problems.append(f"assets/{group}/{name} is in no assets.{group} entry")

    notes = load_json(os.path.join(export, "notes.json"))["notes"]
    written = {str(n.get("id")): n for n in spec.get("notes") or [] if isinstance(n, dict)}
    for note in notes:
        entry = written.get(note["id"])
        if entry is None:
            problems.append(f"note {note['id']} is not in spec.yaml notes")
        elif entry.get("text") != note["text"]:
            problems.append(f"note {note['id']}: text differs from the export")
    return problems


def main(argv):
    if len(argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    problems = check(argv[1], argv[2])
    print("\n".join(problems) if problems else "ok")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
