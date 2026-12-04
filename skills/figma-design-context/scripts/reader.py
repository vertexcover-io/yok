#!/usr/bin/env python3
"""Reads a Figma export (references/figma-export.md) and prints what it records, nothing guessed.

  reader.py overview EXPORT_DIR      the file at a glance: canvas, screens, notes, connectors, links, components
  reader.py outline EXPORT_DIR ID    one screen's or component's layer tree, with measured alignment
  reader.py diff EXPORT_DIR A B      what differs between two screens' (or components') layer trees
  reader.py tokens EXPORT_DIR        styles, variables, and unbound values used 3+ times (every gradient)

Values print as `$style.NAME` or `$var.NAME` where Figma binds them, else as Figma's literal. A
solid colour is `#RRGGBB`, with `@OPACITY` when below 1. Numbers keep two decimals.
"""
import json
import math
import os
import re
import sys
from collections import Counter
from dataclasses import dataclass
from typing import Any, Iterator, Optional

FORMAT = "yok-figma-export"
TEXT_PREVIEW = 60
NAME_PREVIEW = 40
SCREEN_LIST = 5
NEAREST = 3
ADDED_LINES = 15
RAW_MIN_USES = 3
EXAMPLES = 3
GROUP_TYPES = ("GROUP", "BOOLEAN_OPERATION")
CONNECTOR_TYPES = ("LINE", "CONNECTOR")
THIN = 24  # a top-level VECTOR at most this many px across one axis reads as a drawn line or arrow
NODE_SKIP = frozenset(("id", "name", "type", "x", "y", "width", "height", "children", "componentId",
                       "componentProperties", "overrides", "rotation", "boundVariables"))
SPACING_FIELDS = ("itemSpacing", "counterAxisSpacing", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft")
STYLE_OF = {"fills": "fillStyleId", "strokes": "strokeStyleId", "effects": "effectStyleId"}
FONT_FIELDS = ("fontFamily", "fontStyle", "fontWeight", "fontSize", "lineHeight", "letterSpacing", "textCase",
               "textDecoration")

Node = dict[str, Any]


class NotAnExport(Exception):
    """EXPORT_DIR holds no export this reader reads."""


class NotFound(Exception):
    """An id names no screen or component in the export."""


@dataclass(frozen=True)
class Export:
    root: str
    manifest: dict
    styles: dict
    variables: dict
    components: dict
    style_refs: dict
    var_refs: dict
    images: dict
    icons: dict


# ---------- loading ----------

def load(root: str, name: str) -> Any:
    with open(os.path.join(root, name), encoding="utf-8") as handle:
        return json.load(handle)


def manifest_of(root: str) -> dict:
    if not os.path.isfile(os.path.join(root, "manifest.json")):
        raise NotAnExport(f"{root} has no manifest.json: it is not a Figma export from the plugin")
    manifest = load(root, "manifest.json")
    if manifest.get("format") != FORMAT:
        raise NotAnExport(f"{root} holds a {manifest.get('format')!r} export, not {FORMAT!r}")
    return manifest


def open_export(root: str) -> Export:
    manifest = manifest_of(root)
    styles = load(root, "styles.json")
    variables = load(root, "variables.json")
    return Export(root, manifest, styles, variables, load(root, "components.json"), named_refs(styles, "style"),
                  named_refs(variables.get("variables", {}), "var"), image_files(root), icon_files(root))


def image_files(root: str) -> dict:
    """Each image fill's file, by its Figma hash."""
    folder = os.path.join(root, "images")
    names = sorted(os.listdir(folder)) if os.path.isdir(folder) else []
    return {os.path.splitext(name)[0]: f"images/{name}" for name in names}


def icon_files(root: str) -> dict:
    """Each icons/ file mapped to the first file that draws the same thing once each file's own layer id is blanked."""
    folder = os.path.join(root, "icons")
    first: dict = {}
    aliases = {}
    for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
        with open(os.path.join(folder, name), encoding="utf-8", errors="replace") as handle:
            text = handle.read()
        stem = os.path.splitext(name)[0]
        for variant in {stem, stem.replace("-", "_"), stem.replace("-", ":")}:
            text = text.replace(variant, "ID")
        aliases[f"icons/{name}"] = first.setdefault(text, f"icons/{name}")
    return aliases


def screen_trees(ex: Export) -> dict:
    return {s["id"]: load(ex.root, s["nodes"]) for s in ex.manifest["screens"]}


def tree_of(ex: Export, id_: str) -> Node:
    if id_ in ex.components and ex.components[id_].get("node"):
        return ex.components[id_]["node"]
    screen = next((s for s in ex.manifest["screens"] if s["id"] == id_), None)
    if screen:
        return load(ex.root, screen["nodes"])
    raise NotFound(f"{id_} is neither a screen in manifest.json nor a component in components.json")


def walk(node: Node, parent: Optional[Node] = None) -> Iterator[tuple[Node, Optional[Node]]]:
    yield node, parent
    for child in node.get("children", []):
        yield from walk(child, node)


def size(node: Node) -> int:
    return 1 + sum(size(child) for child in node.get("children", []))


# ---------- values ----------

def num(value: float) -> float:
    """A Figma number with at most the two decimals Figma shows, an int when whole."""
    rounded = round(value, 2)
    return int(rounded) if rounded == int(rounded) else rounded


def id_tail(id_: str) -> str:
    """The node part of a library style or variable id: `S:hash,12:3` and `VariableID:hash/12:3` give `12:3`."""
    return re.split(r"[,/]", id_)[-1]


def named_refs(items: dict, prefix: str) -> dict:
    """`$style.NAME` / `$var.NAME` for each id, quoted when the name has spaces, suffixed when it repeats."""
    counts = Counter(item["name"] for item in items.values())
    tails = Counter((item["name"], id_tail(id_)) for id_, item in items.items())

    def ref(id_: str, name: str) -> str:
        if counts[name] > 1:
            name += "#" + (id_tail(id_) if tails[(name, id_tail(id_))] == 1 else id_)
        return f"${prefix}.{name}" if re.fullmatch(r"[\w/.#:-]+", name) else f'${prefix}."{name}"'
    return {id_: ref(id_, item["name"]) for id_, item in items.items()}


def rounded(value: Any) -> Any:
    if isinstance(value, float):
        return num(value)
    if isinstance(value, dict):
        return {k: rounded(v) for k, v in value.items()}
    if isinstance(value, list):
        return [rounded(v) for v in value]
    return value


def named(value: Any, ex: Export, key: str = "") -> Any:
    """The value with each variable id inside it replaced by its `$var` ref and each style id by its `$style` ref."""
    if isinstance(value, dict):
        return {k: named(v, ex, k) for k, v in value.items()}
    if isinstance(value, list):
        return [named(v, ex, key) for v in value]
    if isinstance(value, str) and key != "id":
        if value in ex.var_refs:
            return ex.var_refs[value]
        if key.endswith("StyleId") and value in ex.style_refs:
            return ex.style_refs[value]
    return value


def lit(value: Any, ex: Export) -> str:
    shown = rounded(named(value, ex))
    return shown if isinstance(shown, str) else json.dumps(shown, separators=(",", ":"), ensure_ascii=False)


def colour(hex_: str, opacity: Optional[float]) -> str:
    return hex_ + (f"@{num(opacity)}" if opacity is not None and opacity < 1 else "")


def paint(p: dict, ex: Export) -> str:
    shown = paint_body(p, ex)
    return f"hidden({shown})" if p.get("visible") is False else shown


def paint_body(p: dict, ex: Export) -> str:
    plain = {k: v for k, v in p.items() if k != "visible"}
    bound = (p.get("boundVariables") or {}).get("color")
    if bound and set(plain) <= {"type", "color", "opacity", "boundVariables"}:
        return colour(ex.var_refs.get(bound, bound), p.get("opacity"))
    if p.get("type") == "SOLID" and isinstance(p.get("color"), str) and set(plain) <= {"type", "color", "opacity"}:
        return colour(p["color"], p.get("opacity"))
    if p.get("type") == "IMAGE" and set(plain) <= {"type", "imageHash", "scaleMode"}:
        return f"image={ex.images.get(p.get('imageHash'), 'images/' + str(p.get('imageHash')))} {p.get('scaleMode', '')}".strip()
    return lit(plain, ex)


def paints(values: list, ex: Export) -> str:
    return ",".join(paint(p, ex) if isinstance(p, dict) else lit(p, ex) for p in values)


def unit(value: Any) -> str:
    if not isinstance(value, dict):
        return json.dumps(rounded(value))
    if value.get("unit") == "AUTO":
        return "auto"
    return f"{num(value.get('value', 0))}{'%' if value.get('unit') == 'PERCENT' else 'px'}"


def font(seg: dict) -> str:
    """A segment's font settings in one string: `"FAMILY STYLE" weight=W size=S lh=… ls=… case=… decoration=…`."""
    parts = [f"\"{seg.get('fontFamily', '?')} {seg.get('fontStyle', '?')}\""]
    parts += [f"weight={num(seg['fontWeight'])}"] if "fontWeight" in seg else []
    parts += [f"size={num(seg['fontSize'])}"] if "fontSize" in seg else []
    parts += [f"lh={unit(seg['lineHeight'])}"] if "lineHeight" in seg else []
    if "letterSpacing" in seg and (seg["letterSpacing"] or {}).get("value"):
        parts.append(f"ls={unit(seg['letterSpacing'])}")
    parts += [f"case={seg['textCase']}"] if seg.get("textCase") not in (None, "ORIGINAL") else []
    parts += [f"decoration={seg['textDecoration']}"] if seg.get("textDecoration") not in (None, "NONE") else []
    return " ".join(parts)


def segment(seg: dict, ex: Export) -> str:
    style = seg.get("textStyleId")
    parts = [ex.style_refs.get(style, style) if style else font(seg)]
    if seg.get("fillStyleId"):
        parts.append("color=" + ex.style_refs.get(seg["fillStyleId"], seg["fillStyleId"]))
    elif seg.get("fills"):
        parts.append("color=" + paints(seg["fills"], ex))
    parts += [f"{k}={ex.var_refs.get(v, v) if isinstance(v, str) else lit(v, ex)}" for k, v in (seg.get("boundVariables") or {}).items()]
    known = set(FONT_FIELDS) | {"start", "end", "textStyleId", "fillStyleId", "fills", "boundVariables"}
    parts += [f"{k}={lit(v, ex)}" for k, v in seg.items() if k not in known]
    return " ".join(parts)


def segments(segs: list, ex: Export) -> str:
    if len(segs) == 1:
        return segment(segs[0], ex)
    return "[" + "; ".join(f"{s.get('start')}-{s.get('end')} {segment(s, ex)}" for s in segs) + "]"


def component_name(ex: Export, id_: str) -> str:
    component = ex.components.get(id_)
    if not component:
        return "?"
    return f"{component['set']['name']} / {component['name']}" if component.get("set") else component["name"]


def attrs(fields: dict, ex: Export, skip: frozenset = NODE_SKIP) -> dict:
    """The node-shaped fields as display strings, keyed by field; a bound value prints as its ref."""
    bound = fields.get("boundVariables") or {}
    if fields.get("segments"):
        skip = skip | {"fills", "fillStyleId"}  # a text layer's paints are its segments' colours
    out: dict = {}
    for key, value in fields.items():
        if key in skip or key in bound:
            continue
        if key in STYLE_OF:
            style = fields.get(STYLE_OF[key])
            out[key] = ex.style_refs.get(style, style) if style else (
                paints(value, ex) if key != "effects" else ",".join(lit(e, ex) for e in value))
        elif key.endswith("StyleId"):
            if not any(fields.get(f) for f, s in STYLE_OF.items() if s == key):
                out[key[:-2]] = ex.style_refs.get(value, value)
        elif key == "characters":
            out["text"] = json.dumps(value, ensure_ascii=False)
        elif key == "segments":
            out["font"] = segments(value, ex)
        elif key == "componentId":
            out["swap"] = f"{component_name(ex, value)} ({value})"
        elif key == "constraints" and isinstance(value, dict):
            out[key] = f"{value.get('horizontal')},{value.get('vertical')}"
        elif key == "svg":
            out["svg"] = ex.icons.get(value, value)
        else:
            out[key] = lit(value, ex)
    for field, var in bound.items():
        out[field] = ex.var_refs.get(var, var) if isinstance(var, str) else lit(var, ex)
    return out


# ---------- outline ----------

def visual_box(node: Node) -> tuple[float, float, float, float]:
    """x, y, width, height of the layer's axis-aligned bounding box in its parent's coordinates."""
    x, y, w, h = node["x"], node["y"], node["width"], node["height"]
    if not node.get("rotation"):
        return x, y, w, h
    r = math.radians(node["rotation"])
    c, s = math.cos(r), math.sin(r)
    xs = [x + u * c + v * s for u, v in ((0, 0), (w, 0), (0, h), (w, h))]
    ys = [y - u * s + v * c for u, v in ((0, 0), (w, 0), (0, h), (w, h))]
    return min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)


def alignment(node: Node, parent: Optional[Node]) -> str:
    """Measured facts about where the layer sits in its parent: centred, filling, and its distance to each edge."""
    if parent is None:
        return ""
    x, y, w, h = visual_box(node)
    if parent["type"] in GROUP_TYPES:
        x, y = x - parent["x"], y - parent["y"]
    pw, ph = parent["width"], parent["height"]
    left, right, top, bottom = x, pw - x - w, y, ph - y - h
    flags = [name for name, true in (("centeredX", abs(x + w / 2 - pw / 2) <= 1), ("centeredY", abs(y + h / 2 - ph / 2) <= 1),
                                     ("fillsWidth", abs(left) <= 1 and abs(right) <= 1),
                                     ("fillsHeight", abs(top) <= 1 and abs(bottom) <= 1)) if true]
    return " ".join(flags + [f"left={num(left)} right={num(right)} top={num(top)} bottom={num(bottom)}"])


def placement(node: Node) -> dict:
    out = {"size": f"{num(node['width'])}x{num(node['height'])}", "at": f"{num(node['x'])},{num(node['y'])}"}
    if node.get("rotation"):
        x, y, w, h = visual_box(node)
        out["rotation"] = str(num(node["rotation"]))
        out["bbox(computed)"] = f"{num(w)}x{num(h)} at {num(x)},{num(y)}"
    return out


def override_key(node: Node, override_id: str) -> str:
    if override_id == node["id"]:
        return "override self"
    prefix = f"I{node['id']};"
    return "override " + (override_id[len(prefix):] if override_id.startswith(prefix) else override_id)


def layer_fields(node: Node, ex: Export) -> dict:
    """Every compared fact about one layer: placement, its own fields, props and each override."""
    out = {**placement(node), **attrs(node, ex)}
    if node.get("componentProperties"):
        out["props"] = lit(node["componentProperties"], ex)
    for override in node.get("overrides") or []:
        out[override_key(node, override["id"])] = " ".join(f"{k}={v}" for k, v in attrs(override["fields"], ex, frozenset()).items())
    return out


def head(node: Node, ex: Export) -> str:
    if node.get("componentId"):
        return f'{node["id"]} {node["type"]} of {component_name(ex, node["componentId"])} ({node["componentId"]}) "{node["name"]}"'
    return f'{node["id"]} {node["type"]} "{node["name"]}"'


def layer_lines(node: Node, parent: Optional[Node], ex: Export, depth: int) -> list:
    shown = layer_fields(node, ex)
    main = " ".join([shown["size"], "at " + shown["at"]] + [f"{k}={v}" for k, v in shown.items()
                                                            if k not in ("size", "at") and not k.startswith("override ")])
    align = alignment(node, parent)
    pad = "  " * depth
    return ([pad + head(node, ex) + " " + main + (f" | {align}" if align else "")]
            + [pad + "  " + f"{k}: {v}" for k, v in shown.items() if k.startswith("override ")])


def outline_lines(node: Node, ex: Export, parent: Optional[Node] = None, depth: int = 0) -> list:
    lines = layer_lines(node, parent, ex, depth)
    for child in node.get("children", []):
        lines += outline_lines(child, ex, node, depth + 1)
    return lines


def outline(root: str, id_: str) -> str:
    ex = open_export(root)
    tree = tree_of(ex, id_)
    if id_ in ex.components:
        c = ex.components[id_]
        title = f"component {id_} \"{c['name']}\" set {json.dumps((c.get('set') or {}).get('name'))} remote {c.get('remote')}"
        title += f" properties {lit((c.get('set') or {}).get('properties') or c.get('properties') or {}, ex)}"
    else:
        screen = next(s for s in ex.manifest["screens"] if s["id"] == id_)
        title = f"screen {id_} \"{screen['name']}\" page {screen['page']} png {screen['png']}"
    legend = ("each line: id TYPE \"name\" WxH at x,y (Figma's, relative to the parent as Figma gives it) fields"
              " | measured position in the parent (group children measured from the group's box)")
    return "\n".join([title, legend] + outline_lines(tree, ex))


# ---------- diff ----------

def clean_name(name: str) -> str:
    return re.sub(r"\s*\d+(\.\d+)?", "", name).strip()


def signature(node: Node, memo: dict) -> str:
    """The layer's structure: type, digit-free name, layout settings and its children's signatures."""
    if node["id"] not in memo:
        layout = tuple(node.get(k) for k in ("layoutMode", "primaryAxisAlignItems", "counterAxisAlignItems", "layoutWrap") + SPACING_FIELDS)
        memo[node["id"]] = repr((node["type"], clean_name(node["name"]), layout, node.get("componentId"), bool(node.get("svg")),
                                 tuple(signature(c, memo) for c in node.get("children", []))))
    return memo[node["id"]]


def keyed(children: list) -> dict:
    seen: Counter = Counter()
    out = {}
    for child in children:
        key = (child["type"], child["name"])
        out[key + (seen[key],)] = child
        seen[key] += 1
    return out


def match_children(a: Node, b: Node, memo: dict) -> tuple[list, list, list]:
    """Pairs children by (type, name, nth of that pair), then the rest by same structure; returns pairs, added, removed."""
    a_keyed, b_keyed = keyed(a.get("children", [])), keyed(b.get("children", []))
    pairs = [(a_keyed[k], b_keyed[k]) for k in b_keyed if k in a_keyed]
    used_a, used_b = {x["id"] for x, _ in pairs}, {y["id"] for _, y in pairs}
    for y in b.get("children", []):
        if y["id"] in used_b:
            continue
        twin = next((x for x in a.get("children", []) if x["id"] not in used_a and signature(x, memo) == signature(y, memo)), None)
        if twin:
            pairs.append((twin, y))
            used_a.add(twin["id"])
            used_b.add(y["id"])
    added = [y for y in b.get("children", []) if y["id"] not in used_b]
    removed = [x for x in a.get("children", []) if x["id"] not in used_a]
    return pairs, added, removed


def changes(a: Node, b: Node, ex: Export, memo: dict, root: bool = True) -> list:
    old, new = layer_fields(a, ex), layer_fields(b, ex)
    if root:
        old.pop("at"), new.pop("at")
    found = [{"kind": "text" if key == "text" else "change", "a": a, "b": b, "field": key, "old": old.get(key), "new": new.get(key)}
             for key in list(old) + [k for k in new if k not in old] if old.get(key) != new.get(key)]
    pairs, added, removed = match_children(a, b, memo)
    found += [{"kind": "added", "node": child, "parent": b} for child in added]
    found += [{"kind": "removed", "node": child, "parent": a} for child in removed]
    for x, y in pairs:
        found += changes(x, y, ex, memo, False)
    return found


def change_lines(found: list, ex: Export) -> list:
    lines = []
    for c in found:
        if c["kind"] in ("change", "text"):
            lines.append(f'~ {c["b"]["id"]} "{c["b"]["name"]}" (A {c["a"]["id"]}) {c["field"]}: {c["old"]} -> {c["new"]}')
        elif c["kind"] == "added":
            sub = outline_lines(c["node"], ex, c["parent"])
            lines.append(f'+ {c["node"]["id"]} under {c["parent"]["id"]} ({size(c["node"])} layers):')
            lines += ["    " + text for text in sub[:ADDED_LINES]]
            lines += [f"    … {len(sub) - ADDED_LINES} more lines (outline {c['node']['id']} is not a screen; see B's outline)"] if len(sub) > ADDED_LINES else []
        else:
            n = c["node"]
            lines.append(f'- {n["id"]} {n["type"]} "{n["name"]}" under {c["parent"]["id"]} ({size(n)} layers)')
    return lines


def diff(root: str, a_id: str, b_id: str) -> str:
    ex = open_export(root)
    a, b = tree_of(ex, a_id), tree_of(ex, b_id)
    found = changes(a, b, ex, {})
    fields = [c for c in found if c["kind"] in ("change", "text")]
    added = [c for c in found if c["kind"] == "added"]
    removed = [c for c in found if c["kind"] == "removed"]
    summary = (f"size: {len(fields)} changed fields ({sum(c['kind'] == 'text' for c in fields)} text) on "
               f"{len({c['b']['id'] for c in fields})} layers, +{len(added)} subtrees ({sum(size(c['node']) for c in added)} layers), "
               f"-{len(removed)} subtrees ({sum(size(c['node']) for c in removed)} layers)")
    header = [f'diff A {a_id} "{a["name"]}" ({size(a)} layers) -> B {b_id} "{b["name"]}" ({size(b)} layers)', summary,
              "layers match by (type, name, nth among same-typed same-named siblings), then by identical structure"]
    return "\n".join(header + change_lines(found, ex))


# ---------- tokens ----------

def stroke_weight(node: Node) -> Any:
    sides = [node.get(f"stroke{s}Weight") for s in ("Top", "Right", "Bottom", "Left")]
    return [num(s) for s in sides] if all(s is not None for s in sides) else num(node["strokeWeight"])


def paint_uses(values: list, ex: Export) -> list:
    out = []
    for p in values or []:
        if not isinstance(p, dict) or p.get("visible") is False or (p.get("boundVariables") or {}).get("color"):
            continue
        if p.get("type") == "SOLID" and isinstance(p.get("color"), str):
            out.append(("color", colour(p["color"], p.get("opacity"))))
        elif str(p.get("type", "")).startswith("GRADIENT"):
            out.append(("gradient", paint(p, ex)))
    return out


def raw_uses(fields: dict, ex: Export) -> list:
    """Each (kind, value) on a node-shaped dict that no style or variable binds."""
    bound = fields.get("boundVariables") or {}
    uses = []
    for key, style in (("fills", "fillStyleId"), ("strokes", "strokeStyleId")):
        if not fields.get(style):
            uses += paint_uses(fields.get(key), ex)
    for seg in fields.get("segments") or []:
        if not seg.get("textStyleId"):
            uses.append(("type", font(seg)))
        if not seg.get("fillStyleId"):
            uses += paint_uses(seg.get("fills"), ex)
    if not any(k.endswith("Radius") for k in bound):
        uses += [("radius", lit(fields[k], ex)) for k in ("cornerRadius", "rectangleCornerRadii") if fields.get(k)]
    uses += [("spacing", lit(fields[f], ex)) for f in SPACING_FIELDS if f in fields and f not in bound]
    if fields.get("strokes") and "strokeWeight" in fields and "strokeWeight" not in bound:
        uses.append(("stroke weight", lit(stroke_weight(fields), ex)))
    if not fields.get("effectStyleId"):
        uses += [("blur" if "BLUR" in e.get("type", "") else "shadow", lit({k: v for k, v in e.items() if k != "visible"}, ex))
                 for e in fields.get("effects") or [] if not e.get("boundVariables") and e.get("visible") is not False]
    return uses


def tokens(root: str) -> str:
    ex = open_export(root)
    trees = list(screen_trees(ex).values()) + [c["node"] for c in ex.components.values() if c.get("node")]
    counts: Counter = Counter()
    examples: dict = {}
    for tree in trees:
        for node, _ in walk(tree):
            for fields in [node] + [o["fields"] for o in node.get("overrides") or []]:
                for use in raw_uses(fields, ex):
                    counts[use] += 1
                    seen = examples.setdefault(use, [])
                    if len(seen) < EXAMPLES and node["id"] not in seen:
                        seen.append(node["id"])
    collections = ex.variables.get("collections", {})
    out = ["## Styles (ref, type, value)"]
    out += [f"{ex.style_refs[id_]}  {s['type']}  {lit(s['value'], ex)}" for id_, s in ex.styles.items()]
    out += ["", "## Variables (ref, type, collection, value per mode)"]
    for id_, v in ex.variables.get("variables", {}).items():
        collection = collections.get(v["collection"], {})
        modes = {m["id"]: m["name"] for m in collection.get("modes", [])}
        values = {modes.get(m, m): (ex.var_refs.get(val["alias"], val["alias"]) if isinstance(val, dict) and "alias" in val else val)
                  for m, val in v["valuesByMode"].items()}
        out.append(f"{ex.var_refs[id_]}  {v['type']}  \"{collection.get('name', v['collection'])}\"  {lit(values, ex)}")
    out += ["", f"## Raw values (bound to no style or variable; used at least {RAW_MIN_USES} times, every gradient whatever its count;"
                " counted over screens, components and instance overrides; hidden paints and effects left out)"]
    kinds = ("color", "gradient", "type", "radius", "spacing", "stroke weight", "shadow", "blur")
    for kind in kinds:
        entries = sorted(((n, value) for (k, value), n in counts.items() if k == kind and (n >= RAW_MIN_USES or kind == "gradient")),
                         key=lambda e: (-e[0], e[1]))
        out.append(f"### {kind} ({len(entries)})")
        out += [f"×{n}  {value}  e.g. {', '.join(examples[(kind, value)])}" for n, value in entries]
    return "\n".join(out)


# ---------- overview ----------

def texts(node: Node) -> list:
    return [n["characters"] for n, _ in walk(node) if n.get("characters")]


def centre(box: dict) -> tuple[float, float]:
    return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2


def gap(a: dict, b: dict) -> tuple[float, str]:
    """Distance between two boxes' edges, 0 when they overlap, and the side of a that b lies on."""
    dx = max(b["x"] - (a["x"] + a["width"]), a["x"] - (b["x"] + b["width"]), 0)
    dy = max(b["y"] - (a["y"] + a["height"]), a["y"] - (b["y"] + b["height"]), 0)
    (ax, ay), (bx, by) = centre(a), centre(b)
    side = ("right of" if bx > ax else "left of") if abs(bx - ax) >= abs(by - ay) else ("below" if by > ay else "above")
    return math.hypot(dx, dy), side


def nearest(box: dict, screens: list, count: int = NEAREST) -> list:
    ranked = sorted(((gap(s, box), s) for s in screens), key=lambda pair: pair[0][0])[:count]
    return [(round(d), side, s) for (d, side), s in ranked]


def short(text: str) -> str:
    text = text.replace("\n", " ")
    return text if len(text) <= NAME_PREVIEW else text[: NAME_PREVIEW - 1] + "…"


def near_text(found: list) -> str:
    return ", ".join(f"{d}px {side} {s['id']} \"{s['name']}\"" for d, side, s in found) or "-"


def ends(item: dict) -> tuple[dict, dict]:
    x, y, w, h = item["x"], item["y"], item["width"], item["height"]
    if w >= h:
        return {"x": x, "y": y + h / 2, "width": 0, "height": 0}, {"x": x + w, "y": y + h / 2, "width": 0, "height": 0}
    return {"x": x + w / 2, "y": y, "width": 0, "height": 0}, {"x": x + w / 2, "y": y + h, "width": 0, "height": 0}


def connector_ends(item: dict, screens: list) -> Optional[tuple[list, list]]:
    """The nearest screen to each end of a top-level line, connector, or thin or screen-joining vector; None otherwise."""
    if item["screen"] or item["type"] not in CONNECTOR_TYPES + ("VECTOR",) or not screens:
        return None
    start, end = ends(item)
    a, b = nearest(start, screens, 1), nearest(end, screens, 1)
    thin = min(item["width"], item["height"]) <= THIN
    if item["type"] in CONNECTOR_TYPES or thin or a[0][2]["id"] != b[0][2]["id"]:
        return a, b
    return None


def screen_lines(tree: Node, ex: Export) -> list:
    used = sorted({(ex.components.get(n["componentId"], {}).get("set") or {}).get("name") or component_name(ex, n["componentId"])
                   for n, _ in walk(tree) if n.get("componentId")})
    words = " | ".join(texts(tree)).replace("\n", " ")
    words = words if len(words) <= TEXT_PREVIEW else words[: TEXT_PREVIEW - 1] + "…"
    return [f"    uses: {', '.join(used) or '-'} | text: {words or '-'}"]


def item_line(item: dict, ex: Export, sections: dict, trees: dict, screens: list) -> list:
    """One canvas item; a screen adds its image, components and text, a canvas line the screens at its ends."""
    section = f" section {item['section']} \"{sections.get(item['section'], '?')}\"" if item.get("section") else ""
    line = (f"  {item['id']} {'SCREEN' if item['screen'] else item['type']} \"{short(item['name'])}\" "
            f"{num(item['x'])},{num(item['y'])} {num(item['width'])}x{num(item['height'])}{section}")
    if item["id"] in trees:
        png = next(s["png"] for s in ex.manifest["screens"] if s["id"] == item["id"])
        return [line + f" {png}"] + screen_lines(trees[item["id"]], ex)
    found = connector_ends(item, screens)
    if not found:
        return [line]
    (sd, sside, ss), (ed, eside, es) = found[0][0], found[1][0]
    return [line + f" ends: {sd}px {sside} {ss['id']} / {ed}px {eside} {es['id']}"]


def canvas_section(canvas: dict, ex: Export, trees: dict) -> list:
    sections = {s["id"]: s["name"] for s in ex.manifest.get("sections", [])}
    out = ["## Canvas (per page, layer order: id, SCREEN or Figma type, name, x,y absolute, size, section)",
           "A screen adds its image, the components its instances use (a variant by its set's name) and its text.",
           f"A top-level LINE or CONNECTOR, or a VECTOR at most {THIN}px across or whose ends lie nearest different screens,"
           " adds `ends:` the nearest screen on its page to each end of its long axis."]
    for page in canvas["pages"]:
        screens = [i for i in page["items"] if i["screen"]]
        out.append(f"page {page['id']} \"{page['name']}\" ({len(page['items'])} items)")
        out += [line for item in page["items"] for line in item_line(item, ex, sections, trees, screens)]
    same_name: dict = {}
    for s in ex.manifest["screens"]:
        same_name.setdefault(s["name"], []).append(s["id"])
    out += ["", "## Screens sharing a frame name"]
    return out + ([f"\"{name}\": {', '.join(ids)}" for name, ids in same_name.items() if len(ids) > 1] or ["-"])


def notes_section(notes: list, canvas: dict) -> list:
    page_screens = {p["id"]: [i for i in p["items"] if i["screen"]] for p in canvas["pages"]}
    out = ["## Notes (id, kind, page, the screen it sits inside, layer; nearest screens on its page by edge gap; full text)"]
    for note in notes:
        out.append(f"{note['id']} {note['kind']} page {note['page']} inside {note['screen'] or '-'} layer \"{short(note['layer'])}\"")
        out.append(f"    nearest: {near_text(nearest(note, page_screens.get(note['page'], [])))}")
        out.append("    text: " + note["text"].replace("\n", "\n          "))
    return out


def prototype_section(links: dict, trees: dict) -> list:
    owner = {n["id"]: sid for sid, tree in trees.items() for n, _ in walk(tree)}
    out = ["## Prototype (flow starts; reactions with the screen holding each destination)"]
    out += [f"start \"{s['name']}\" at {s['node']} (screen {owner.get(s['node'], '-')})" for s in links["starts"]]
    for r in links["reactions"]:
        trigger = r["trigger"].get("type") if isinstance(r.get("trigger"), dict) else r.get("trigger")
        for action in r.get("actions") or [{}]:
            action = action if isinstance(action, dict) else {}
            dest = action.get("destinationId")
            out.append(f"{r['screen']} / {r['node']} {trigger} {action.get('type', '-')} {action.get('navigation', '')}".rstrip()
                       + f" -> {dest} (screen {owner.get(dest, '-') if dest else '-'})")
    return out


def components_section(ex: Export, trees: dict) -> list:
    uses: dict = {}
    for sid, tree in trees.items():
        for n, _ in walk(tree):
            if n.get("componentId"):
                uses.setdefault(n["componentId"], []).append(sid)
    out = [f"## Components (id, set / name, remote or local, instances in screens, the screens: the first {SCREEN_LIST})"]
    for id_, c in sorted(ex.components.items(), key=lambda kv: (-len(uses.get(kv[0], [])), kv[1]["name"])):
        screens = list(dict.fromkeys(uses.get(id_, [])))
        more = f" +{len(screens) - SCREEN_LIST} more" if len(screens) > SCREEN_LIST else ""
        out.append(f"{id_} \"{component_name(ex, id_)}\" {'remote' if c.get('remote') else 'local'} "
                   f"×{len(uses.get(id_, []))} in {len(screens)}: {', '.join(screens[:SCREEN_LIST]) or '-'}{more}")
    return out


def overview(root: str) -> str:
    ex = open_export(root)
    m = ex.manifest
    canvas = load(root, "canvas.json")
    notes = load(root, "notes.json")["notes"]
    links = load(root, "links.json")
    trees = screen_trees(ex)
    head_lines = [f"file: {m['file']}",
                  f"exported_at: {m['exported_at']}  scope: {m['scope']}  annotations: {m['annotations']}  note label: {m.get('note_label', '-')}",
                  f"pages: {len(m['pages'])}  screens: {len(m['screens'])}  notes: {len(notes)}  reactions: {len(links['reactions'])}"
                  f"  starts: {len(links['starts'])}  components: {len(ex.components)}"]
    parts = [head_lines, canvas_section(canvas, ex, trees), notes_section(notes, canvas), prototype_section(links, trees),
             components_section(ex, trees)]
    return "\n\n".join("\n".join(part) for part in parts)


# ---------- command line ----------

def run(argv: list) -> int:
    commands = {"overview": (3, lambda a: overview(a[2])), "outline": (4, lambda a: outline(a[2], a[3])),
                "diff": (5, lambda a: diff(a[2], a[3], a[4])), "tokens": (3, lambda a: tokens(a[2]))}
    command = commands.get(argv[1]) if len(argv) > 1 else None
    if not command or len(argv) != command[0]:
        print(__doc__, file=sys.stderr)
        return 2
    print(command[1](argv))
    return 0


def main(argv: list) -> int:
    try:
        return run(argv)
    except (NotAnExport, NotFound) as error:
        print(error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
