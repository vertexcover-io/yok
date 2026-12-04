#!/usr/bin/env python3
"""Reads a Figma export (references/figma-export.md) and prints it in a form an agent can read.

  facts.py index EXPORT_DIR         the whole file at a glance: pages, screens, notes, links
  facts.py node EXPORT_DIR ID       one screen's or component's layer tree as an outline
  facts.py styles EXPORT_DIR        every style and variable with its values
"""
import json
import math
import os
import sys

TEXT_PREVIEW = 160
FORMAT = "yok-figma-export"


class NotAnExport(Exception):
    """EXPORT_DIR holds no export these scripts read."""


def manifest_of(root):
    path = os.path.join(root, "manifest.json")
    if not os.path.isfile(path):
        raise NotAnExport(f"{root} has no manifest.json: it is not a Figma export from the plugin")
    manifest = load(root, "manifest.json")
    if manifest.get("format") != FORMAT:
        raise NotAnExport(f"{root} holds a {manifest.get('format')!r} export, not {FORMAT!r}")
    return manifest


def load(root, name):
    with open(os.path.join(root, name), encoding="utf-8") as handle:
        return json.load(handle)


def safe(id_):
    return id_.replace(":", "-").replace(";", "-")


def texts(node):
    own = [node["characters"]] if node.get("characters") else []
    return own + [t for child in node.get("children", []) for t in texts(child)]


def instances(node):
    own = [node["componentId"]] if node.get("componentId") else []
    return own + [c for child in node.get("children", []) for c in instances(child)]


def centre(box):
    return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2


def gap(a, b):
    """Distance between two boxes' edges, 0 when they overlap, and the side of a that b lies on."""
    dx = max(b["x"] - (a["x"] + a["width"]), a["x"] - (b["x"] + b["width"]), 0)
    dy = max(b["y"] - (a["y"] + a["height"]), a["y"] - (b["y"] + b["height"]), 0)
    (ax, ay), (bx, by) = centre(a), centre(b)
    side = ("right of" if bx > ax else "left of") if abs(bx - ax) >= abs(by - ay) else ("below" if by > ay else "above")
    return math.hypot(dx, dy), side


def index(root):
    manifest = manifest_of(root)
    canvas = load(root, "canvas.json")
    notes = load(root, "notes.json")["notes"]
    links = load(root, "links.json")
    components = load(root, "components.json")
    out = [
        f"file: {manifest['file']}",
        f"exported_at: {manifest['exported_at']}  scope: {manifest['scope']}  annotations: {manifest['annotations']}",
        f"note label: {manifest.get('note_label', '-')}",
        f"screens: {len(manifest['screens'])}  notes: {len(notes)}  reactions: {len(links['reactions'])}  starts: {len(links['starts'])}",
        "",
        "## Canvas (per page, layer order; x,y is the absolute position)",
    ]
    boxes = {}
    for page in canvas["pages"]:
        out.append(f"page {page['id']} {page['name']}")
        for item in page["items"]:
            boxes[item["id"]] = item
            mark = "SCREEN" if item["screen"] else item["type"]
            out.append(f"  {item['id']}  {mark}  \"{item['name']}\"  {round(item['x'])},{round(item['y'])}  {round(item['width'])}x{round(item['height'])}")
    out += ["", "## Screens (id, size, page, section, components used, text)"]
    for screen in manifest["screens"]:
        tree = load(root, screen["nodes"])
        used = sorted({components.get(c, {}).get("name", c) for c in instances(tree)})
        words = " | ".join(texts(tree))
        words = words if len(words) <= TEXT_PREVIEW else words[: TEXT_PREVIEW - 1] + "…"
        out.append(f"{screen['id']}  \"{screen['name']}\"  {screen['width']}x{screen['height']}  page {screen['page']}  section {screen['section']}  png {screen['png']}")
        out.append(f"    components: {', '.join(used) or '-'}")
        out.append(f"    text: {words or '-'}")
    out += ["", "## Notes (id, kind, inside screen, where it sits from the nearest screens)"]
    screens = [boxes[s["id"]] for s in manifest["screens"] if s["id"] in boxes]
    for note in notes:
        near = sorted((gap(s, note) + (s,) for s in screens), key=lambda g: g[0])[:3]
        where = ", ".join(f"{round(d)}px {side} {s['id']} \"{s['name']}\"" for d, side, s in near)
        out.append(f"{note['id']}  {note['kind']}  inside {note['screen']}  layer \"{note['layer']}\"")
        out.append(f"    nearest: {where or '-'}")
        out.append("    text: " + note["text"].replace("\n", "\n          "))
    out += ["", "## Prototype links"]
    for start in links["starts"]:
        out.append(f"start \"{start['name']}\" at {start['node']}")
    for reaction in links["reactions"]:
        targets = [a.get("destinationId") for a in reaction["actions"] if isinstance(a, dict)]
        trigger = reaction["trigger"].get("type") if isinstance(reaction["trigger"], dict) else reaction["trigger"]
        out.append(f"{reaction['screen']} / {reaction['node']}  {trigger} -> {targets}")
    out += ["", "## Components (id, name, set, remote, instances in screens)"]
    counts = {}
    for screen in manifest["screens"]:
        for c in instances(load(root, screen["nodes"])):
            counts[c] = counts.get(c, 0) + 1
    for id_, c in sorted(components.items(), key=lambda kv: -counts.get(kv[0], 0)):
        set_name = c["set"]["name"] if c.get("set") else "-"
        out.append(f"{id_}  \"{c['name']}\"  set \"{set_name}\"  remote {c['remote']}  used {counts.get(id_, 0)}")
    return "\n".join(out)


def image_files(root):
    """Each image fill's file, by its Figma hash, so an outline can name the file to copy."""
    folder = os.path.join(root, "images")
    names = os.listdir(folder) if os.path.isdir(folder) else []
    return {os.path.splitext(name)[0]: f"images/{name}" for name in names}


def describe(node, styles, variables, components, images=None):
    parts = [node["type"], f"\"{node['name']}\"", f"{round(node['width'])}x{round(node['height'])}", f"@{round(node['x'])},{round(node['y'])}"]
    for key in ("fillStyleId", "strokeStyleId", "effectStyleId", "textStyleId"):
        if key in node:
            parts.append(f"{key[:-7]}=style \"{styles.get(node[key], {}).get('name', node[key])}\"")
    for field, var in node.get("boundVariables", {}).items():
        parts.append(f"{field}=var \"{variables.get(var, {}).get('name', var)}\"")
    for key in ("fills", "strokes", "effects"):
        if node.get(key):
            parts.append(f"{key}={compact(node[key], styles, variables)}")
    for key in ("cornerRadius", "rectangleCornerRadii", "strokeWeight", "opacity", "layoutMode", "itemSpacing",
                "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "primaryAxisAlignItems",
                "counterAxisAlignItems", "layoutSizingHorizontal", "layoutSizingVertical", "constraints", "clipsContent"):
        if key in node:
            parts.append(f"{key}={json.dumps(node[key], separators=(',', ':'))}")
    if node.get("characters"):
        parts.append(f"text={json.dumps(node['characters'], ensure_ascii=False)}")
        parts.append(f"segments={compact(node.get('segments', []), styles, variables)}")
    if node.get("svg"):
        parts.append(f"svg={node['svg']}")
    for paint in node.get("fills") or []:
        if isinstance(paint, dict) and paint.get("imageHash") in (images or {}):
            parts.append(f"image={images[paint['imageHash']]}")
    if node.get("componentId"):
        parts.append(f"instance of \"{components.get(node['componentId'], {}).get('name', node['componentId'])}\" ({node['componentId']})")
        if node.get("componentProperties"):
            parts.append(f"props={json.dumps(node['componentProperties'], separators=(',', ':'), ensure_ascii=False)}")
        if node.get("overrides"):
            parts.append(f"overrides={compact(node['overrides'], styles, variables)}")
    if node.get("reactions"):
        parts.append(f"reactions={json.dumps(node['reactions'], separators=(',', ':'))}")
    return f"{node['id']}  " + "  ".join(parts)


def named(value, styles, variables):
    """The value with each variable and style id inside it replaced by `var NAME` or `style NAME`."""
    if isinstance(value, dict):
        return {k: (f"var {variables[v]['name']}" if k != "id" and isinstance(v, str) and v in variables
                    else f"style {styles[v]['name']}" if k.endswith("StyleId") and isinstance(v, str) and v in styles
                    else named(v, styles, variables)) for k, v in value.items()}
    if isinstance(value, list):
        return [named(v, styles, variables) for v in value]
    return value


def compact(value, styles, variables):
    return json.dumps(named(value, styles, variables), separators=(",", ":"), ensure_ascii=False)


def outline(node, styles, variables, components, depth=0, images=None):
    lines = ["  " * depth + describe(node, styles, variables, components, images)]
    for child in node.get("children", []):
        lines += outline(child, styles, variables, components, depth + 1, images)
    return lines


def node(root, id_):
    styles = load(root, "styles.json")
    variables = load(root, "variables.json")["variables"]
    components = load(root, "components.json")
    if id_ in components:
        tree = components[id_]["node"]
    else:
        tree = load(root, os.path.join("nodes", f"{safe(id_)}.json"))
    return "\n".join(outline(tree, styles, variables, components, images=image_files(root)))


def styles_and_variables(root):
    styles = load(root, "styles.json")
    variables = load(root, "variables.json")
    out = ["## Styles (id, type, name, value)"]
    for id_, style in styles.items():
        out.append(f"{id_}  {style['type']}  \"{style['name']}\"  {json.dumps(style['value'], separators=(',', ':'), ensure_ascii=False)}")
    out.append("")
    out.append("## Variables (id, collection, name, value per mode)")
    collections = variables["collections"]
    for id_, var in variables["variables"].items():
        collection = collections.get(var["collection"], {})
        modes = {m["id"]: m["name"] for m in collection.get("modes", [])}
        values = {modes.get(k, k): v for k, v in var["valuesByMode"].items()}
        out.append(f"{id_}  \"{collection.get('name', var['collection'])}\"  \"{var['name']}\"  {json.dumps(values, separators=(',', ':'), ensure_ascii=False)}")
    return "\n".join(out)


def main(argv):
    try:
        return run(argv)
    except NotAnExport as error:
        print(error, file=sys.stderr)
        return 1


def run(argv):
    if len(argv) >= 3 and argv[1] == "index":
        print(index(argv[2]))
    elif len(argv) >= 4 and argv[1] == "node":
        print(node(argv[2], argv[3]))
    elif len(argv) >= 3 and argv[1] == "styles":
        print(styles_and_variables(argv[2]))
    else:
        print(__doc__, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
