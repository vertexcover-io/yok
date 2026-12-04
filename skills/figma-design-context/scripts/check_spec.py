#!/usr/bin/env python3
"""Checks a design-context folder: its spec.yaml against the format, and its files against the spec.

  check_spec.py OUT_DIR

Prints `ok`, or one problem per line and exits 1. Needs PyYAML.
"""
import os
import re
import sys

import yaml

# The format's sections in order; a design with nothing for an optional one leaves it out.
SECTIONS = {"meta": True, "conventions": True, "properties": True, "assets": True, "components": True,
            "screens": True, "integrations": False, "flows": True, "api": False}
POINTER = re.compile(r"^\s*(see\s+)?api\.[A-Za-z0-9_.]+\s*$")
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


def squash(text):
    return " ".join(text.split())


def check(out):
    problems = []
    try:
        with open(os.path.join(out, "spec.yaml"), encoding="utf-8") as handle:
            spec = yaml.safe_load(handle)
    except (OSError, yaml.YAMLError) as error:
        return [f"spec.yaml does not load: {error}"]
    if not isinstance(spec, dict):
        return ["spec.yaml is not a mapping"]
    problems += [f"spec.yaml has no `{s}` section" for s, required in SECTIONS.items() if required and s not in spec]
    problems += [f"spec.yaml has a `{s}` section the format does not define" for s in spec if s not in SECTIONS]
    # conventions describes the syntax in prose, so its placeholders are not references.
    body = {k: v for k, v in spec.items() if k != "conventions"}

    properties = spec.get("properties") or {}
    assets = spec.get("assets") or {}
    targets = {group: set((properties.get(group) or {}).keys()) for group in properties}
    targets["icons"] = set((assets.get("icons") or {}).keys())
    targets["images"] = set((assets.get("images") or {}).keys())
    for text in strings(body):
        for group, name in REF.findall(text):
            if group not in targets:
                problems.append(f"${group}.{name}: no group `{group}` in properties or assets")
            elif name not in targets[group]:
                problems.append(f"${group}.{name}: no such entry")

    components = set((spec.get("components") or {}).keys())
    for path, key, value in walk(body):
        if key == "use" and isinstance(value, str) and value not in components:
            problems.append(f"{path}: use `{value}` names no component")

    framed = {}
    frame_files = set()
    for path, key, value in walk(spec):
        if key != "frames" or not isinstance(value, list):
            continue
        for i, frame in enumerate(value):
            if not isinstance(frame, dict) or not {"file", "node", "size", "shows"} <= frame.keys():
                problems.append(f"{path}.frames[{i}]: needs file, node, size and shows")
                continue
            node = str(frame["node"])
            if node in framed:
                problems.append(f"frame {node} is in two frames lists: {framed[node]} and {path}")
            framed[node] = path
            frame_files.add(frame["file"])
            if not os.path.isfile(os.path.join(out, frame["file"])):
                problems.append(f"{path}.frames[{i}]: {frame['file']} is missing")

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

    # A note's words live in one place: the same dev_note or api text twice is a repeat.
    seen = {}
    for path, key, value in walk(spec):
        if key == "dev_note" and isinstance(value, str) and not POINTER.match(value):
            text = squash(value)
            if text in seen:
                problems.append(f"{path}: dev_note repeats the one at {seen[text]}")
            seen.setdefault(text, path)
    return problems


def main(argv):
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    problems = check(argv[1])
    print("\n".join(problems) if problems else "ok")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
