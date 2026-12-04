#!/usr/bin/env python3
"""Turns a Figma export (references/figma-export.md) into a compact model an agent reads in pieces.

  normalize.py EXPORT_DIR MODEL_DIR [--layout restated|figma]

Writes MODEL_DIR/index.md, tokens.json, catalog.json, groups.json, evidence.json and
groups/<group id>.txt. It does only mechanical work: it never decides what a layer is and never
names anything; every name in the model is Figma's.
"""
import hashlib
import json
import math
import os
import re
import sys
from collections import Counter, defaultdict

SIMILAR_SAME_NAME = 0.5  # screens with one frame name join a group at this structural similarity
SIMILAR_ANY_NAME = 0.9  # screens with different frame names join a group at this similarity
REPEAT_MIN_NODES = 4
NEAREST = 3
EXAMPLES = 3
INDEX_LIST = 40
GROUP_TYPES = ("GROUP", "BOOLEAN_OPERATION")
AUTO = ("HORIZONTAL", "VERTICAL", "GRID")
STOPWORDS = frozenset("the and for with then from this that are was when after before into your you api call "
                      "dev_note note screen will can not all any its has have per".split())


def load(root, name):
    with open(os.path.join(root, name), encoding="utf-8") as handle:
        return json.load(handle)


def num(value):
    """A Figma number with at most the two decimals Figma shows, an int when whole."""
    rounded = round(value, 2)
    return int(rounded) if rounded == int(rounded) else rounded


def slug(value):
    """A number or word as a token id part: `.` becomes `p`, `-` becomes `m`, other symbols drop."""
    text = str(num(value)) if isinstance(value, (int, float)) else str(value)
    return re.sub(r"[^A-Za-z0-9_]", "", text.replace(".", "p").replace("-", "m"))


def compact(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def walk(node, parent=None):
    yield node, parent
    for child in node.get("children", []):
        yield from walk(child, node)


def size(node):
    return 1 + sum(size(child) for child in node.get("children", []))


# ---------- tokens ----------

def named_refs(items, prefix):
    """`$style.NAME` / `$var.NAME` for each id, quoted when the name has spaces, suffixed when it repeats."""
    counts = Counter(item["name"] for item in items.values())
    tails = Counter((item["name"], id_tail(id_)) for id_, item in items.items())

    def ref(id_, item):
        name = item["name"]
        if counts[name] > 1:
            name += "#" + (id_tail(id_) if tails[(name, id_tail(id_))] == 1 else id_)
        return f"${prefix}.{name}" if re.fullmatch(r"[\w/.#:-]+", name) else f'${prefix}."{name}"'
    return {id_: ref(id_, item) for id_, item in items.items()}


def id_tail(id_):
    """The node part of a library style or variable id: `S:hash,12:3` and `VariableID:hash/12:3` give `12:3`."""
    return re.split(r"[,/]", id_)[-1]


def color_token(hex_, opacity=None):
    alpha = f"_a{slug(opacity * 100)}" if opacity is not None and opacity < 1 else ""
    value = {"hex": hex_} if not alpha else {"hex": hex_, "opacity": num(opacity)}
    return f"raw.color.{hex_.lstrip('#').upper()}{alpha}", value


def type_token(seg):
    value = {k: seg[k] for k in ("fontFamily", "fontStyle", "fontWeight", "fontSize", "lineHeight", "letterSpacing",
                                 "textCase", "textDecoration") if k in seg}
    line = seg.get("lineHeight") or {}
    spacing = seg.get("letterSpacing") or {}
    parts = [seg.get("fontFamily", ""), seg.get("fontStyle", ""), seg.get("fontSize", "")]
    if line:
        parts.append("lh" + ("auto" if line.get("unit") == "AUTO" else slug(line.get("value", 0)) + ("pct" if line.get("unit") == "PERCENT" else "")))
    if spacing.get("value"):
        parts.append("ls" + slug(spacing["value"]) + ("pct" if spacing.get("unit") == "PERCENT" else ""))
    parts += [slug(seg[k]).lower() for k in ("textCase", "textDecoration") if seg.get(k) not in (None, "ORIGINAL", "NONE")]
    return "raw.type." + "-".join(slug(p) for p in parts), value


def radius_token(value):
    key = "_".join(slug(v) for v in value) if isinstance(value, list) else slug(value)
    return f"raw.radius.{key}", [num(v) for v in value] if isinstance(value, list) else num(value)


def space_token(value):
    return f"raw.space.{slug(value)}", num(value)


def stroke_token(value):
    key = "_".join(slug(v) for v in value) if isinstance(value, list) else slug(value)
    return f"raw.stroke.{key}", value


def effect_token(effect):
    kind = effect.get("type", "")
    if "BLUR" in kind:
        return f"raw.blur.{kind.split('_')[0].lower()}-{slug(effect.get('radius', 0))}", effect
    offset = effect.get("offset") or {}
    color, _ = color_token(effect.get("color", "#000000"), effect.get("opacity"))
    spread = f"-s{slug(effect['spread'])}" if effect.get("spread") else ""
    return (f"raw.shadow.{kind.split('_')[0].lower()}-{color.split('.')[-1]}-{slug(offset.get('x', 0))}_"
            f"{slug(offset.get('y', 0))}-{slug(effect.get('radius', 0))}{spread}"), effect


def gradient_token(paint):
    value = {k: v for k, v in paint.items() if k != "boundVariables"}
    return f"raw.gradient.{paint['type'].split('_')[-1].lower()}-{hashlib.sha1(compact(value).encode()).hexdigest()[:8]}", value


def paint_token(paint):
    if paint.get("type") == "SOLID" and isinstance(paint.get("color"), str):
        return color_token(paint["color"], paint.get("opacity")), "color"
    if str(paint.get("type", "")).startswith("GRADIENT"):
        return gradient_token(paint), "gradient"
    return None, None


SPACING_FIELDS = ("itemSpacing", "counterAxisSpacing", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft")


def raw_uses(node):
    """Every (kind, token id, value) of a value on this layer that no style or variable binds."""
    bound = node.get("boundVariables") or {}
    uses = []
    for field, style_key in (("fills", "fillStyleId"), ("strokes", "strokeStyleId")):
        if node.get(style_key):
            continue
        for paint in node.get(field) or []:
            (token, kind) = paint_token(paint)
            if token and not (paint.get("boundVariables") or {}).get("color"):
                uses.append((kind,) + token)
    for seg in node.get("segments") or []:
        if not seg.get("textStyleId"):
            uses.append(("type",) + type_token(seg))
        if not seg.get("fillStyleId"):
            for paint in seg.get("fills") or []:
                token, kind = paint_token(paint)
                if token and not (paint.get("boundVariables") or {}).get("color"):
                    uses.append((kind,) + token)
    if "cornerRadius" in node and not any(k.endswith("Radius") for k in bound):
        uses.append(("radius",) + radius_token(node["cornerRadius"]))
    if "rectangleCornerRadii" in node and not any(k.endswith("Radius") for k in bound):
        uses.append(("radius",) + radius_token(node["rectangleCornerRadii"]))
    uses += [("spacing",) + space_token(node[f]) for f in SPACING_FIELDS if f in node and f not in bound]
    if node.get("strokes") and "strokeWeight" in node and "strokeWeight" not in bound:
        uses.append(("stroke",) + stroke_token(stroke_weight(node)))
    if not node.get("effectStyleId"):
        for effect in node.get("effects") or []:
            if not effect.get("boundVariables"):
                token = effect_token(effect)
                uses.append(("blur" if "BLUR" in effect.get("type", "") else "shadow",) + token)
    return uses


def stroke_weight(node):
    sides = [node.get(f"stroke{s}Weight") for s in ("Top", "Right", "Bottom", "Left")]
    return [num(s) for s in sides] if all(s is not None for s in sides) else num(node["strokeWeight"])


def collect_tokens(trees, styles, variables):
    """Styles, variables with per-mode values, and clusters of raw values with usage counts."""
    collections = variables.get("collections", {})
    var_refs = named_refs(variables.get("variables", {}), "var")
    style_refs = named_refs(styles, "style")

    def mode_value(value):
        return var_refs.get(value["alias"], value["alias"]) if isinstance(value, dict) and "alias" in value else value

    raw = defaultdict(dict)
    for owner, tree in trees:
        for node, _ in walk(tree):
            for kind, token, value in raw_uses(node):
                entry = raw[kind].setdefault(token, {"id": token, "value": value, "count": 0, "examples": []})
                entry["count"] += 1
                if len(entry["examples"]) < EXAMPLES and node["id"] not in entry["examples"]:
                    entry["examples"].append(node["id"])
    return {
        "styles": [{"id": id_, "ref": style_refs[id_], "name": s["name"], "type": s["type"], "value": s["value"]}
                   for id_, s in styles.items()],
        "variables": [{"id": id_, "ref": var_refs[id_], "name": v["name"], "type": v["type"],
                       "collection": collections.get(v["collection"], {}).get("name", v["collection"]),
                       "values": {next((m["name"] for m in collections.get(v["collection"], {}).get("modes", []) if m["id"] == mode), mode):
                                  mode_value(value) for mode, value in v["valuesByMode"].items()}}
                      for id_, v in variables.get("variables", {}).items()],
        "raw": {kind: sorted(entries.values(), key=lambda e: (-e["count"], e["id"])) for kind, entries in sorted(raw.items())},
    }


# ---------- layer rendering ----------

class Context:
    """What rendering a layer needs to look up: style and variable refs, component names, image files."""

    def __init__(self, styles, variables, components, images, layout, icons=None):
        self.style_refs = named_refs(styles, "style")
        self.var_refs = named_refs(variables.get("variables", {}), "var")
        self.components = components
        self.images = images
        self.layout = layout
        self.icons = icons or {}


def paint_ref(paint, ctx):
    bound = (paint.get("boundVariables") or {}).get("color")
    if bound:
        return ctx.var_refs.get(bound, bound) + (f"*{num(paint['opacity'])}" if paint.get("opacity", 1) < 1 else "")
    if paint.get("type") == "IMAGE":
        return f"image={ctx.images.get(paint.get('imageHash'), 'images/' + str(paint.get('imageHash')))} {paint.get('scaleMode', '')}".strip()
    token, _ = paint_token(paint)
    return "$" + token[0] if token else compact(paint)


def paints(node, field, style_key, ctx):
    if node.get(style_key):
        return ctx.style_refs.get(node[style_key], node[style_key])
    return ",".join(paint_ref(p, ctx) for p in node[field])


def bound_or(node, field, token_fn, ctx):
    var = (node.get("boundVariables") or {}).get(field)
    return ctx.var_refs.get(var, var) if var else "$" + token_fn(node[field])[0]


def sizing(node, axis):
    mode = node.get(f"layoutSizing{axis}")
    if mode in ("FILL", "HUG"):
        return mode.lower()
    return num(node["width" if axis == "Horizontal" else "height"])


def place(mode, pos, extent, parent_extent, keys, size_value):
    low, high, mid, size_key = keys
    if mode in ("MAX",):
        return {high: num(parent_extent - pos - extent), size_key: size_value}
    if mode == "CENTER":
        return {mid: num(pos + extent / 2 - parent_extent / 2), size_key: size_value}
    if mode in ("STRETCH", "LEFT_RIGHT", "TOP_BOTTOM"):
        return {low: num(pos), high: num(parent_extent - pos - extent)}
    return {low: num(pos), size_key: size_value}


def restated_layout(node, parent):
    width, height = sizing(node, "Horizontal"), sizing(node, "Vertical")
    if parent is None or (parent.get("layoutMode") in AUTO and node.get("layoutPositioning") != "ABSOLUTE"):
        return {"width": width, "height": height}
    ox, oy = (parent["x"], parent["y"]) if parent["type"] in GROUP_TYPES else (0, 0)
    constraints = node.get("constraints") or {}
    horizontal = place(constraints.get("horizontal", "MIN"), node["x"] - ox, node["width"], parent["width"],
                       ("leading", "trailing", "centerX", "width"), width)
    vertical = place(constraints.get("vertical", "MIN"), node["y"] - oy, node["height"], parent["height"],
                     ("top", "bottom", "centerY", "height"), height)
    order = ("leading", "trailing", "centerX", "top", "bottom", "centerY", "width", "height")
    merged = {**horizontal, **vertical}
    return {k: merged[k] for k in order if k in merged}


def braces(name, fields):
    return f"{name}{{" + ",".join(f"{k}={v}" for k, v in fields.items()) + "}"


def spacing_ref(node, field, ctx):
    return bound_or(node, field, space_token, ctx)


def layout_fields(node, parent, ctx):
    out = {}
    if ctx.layout == "figma":
        out["box"] = f"x={num(node['x'])},y={num(node['y'])},w={num(node['width'])},h={num(node['height'])}"
        for key in ("constraints", "layoutPositioning", "layoutSizingHorizontal", "layoutSizingVertical", "layoutMode",
                    "primaryAxisAlignItems", "counterAxisAlignItems", "layoutWrap"):
            if key in node:
                out[key] = compact(node[key]) if isinstance(node[key], dict) else node[key]
        out.update({f: spacing_ref(node, f, ctx) for f in SPACING_FIELDS if f in node})
        return out
    if node.get("layoutMode") in AUTO:
        stack = {"axis": node["layoutMode"]}
        stack.update({"spacing": spacing_ref(node, "itemSpacing", ctx)} if "itemSpacing" in node else {})
        stack.update({"crossSpacing": spacing_ref(node, "counterAxisSpacing", ctx)} if "counterAxisSpacing" in node else {})
        stack["alignment"] = node.get("counterAxisAlignItems", "MIN")
        stack["distribution"] = node.get("primaryAxisAlignItems", "MIN")
        pads = [spacing_ref(node, f"padding{s}", ctx) if f"padding{s}" in node else "0" for s in ("Top", "Right", "Bottom", "Left")]
        if any(p != "0" for p in pads):
            stack["padding"] = pads[0] if len(set(pads)) == 1 else "/".join(pads)
        if node.get("layoutWrap") == "WRAP":
            stack["wrap"] = "WRAP"
        out["stack"] = braces("stack", stack)
    out["layout"] = braces("layout", restated_layout(node, parent))
    return out


def text_style(seg, ctx):
    font = ctx.style_refs.get(seg["textStyleId"], seg["textStyleId"]) if seg.get("textStyleId") else "$" + type_token(seg)[0]
    bound = seg.get("boundVariables") or {}
    font += "".join(f" {k}={ctx.var_refs.get(v, v)}" for k, v in bound.items() if k != "fills" and isinstance(v, str))
    if seg.get("fillStyleId"):
        color = ctx.style_refs.get(seg["fillStyleId"], seg["fillStyleId"])
    else:
        color = ",".join(paint_ref(p, ctx) for p in seg.get("fills") or [])
    return f"font={font} color={color}" if color else f"font={font}"


def fields(node, parent, ctx):
    """The layer as ordered display fields; values are token refs where they are one, else literal."""
    out = layout_fields(node, parent, ctx)
    if node.get("fills") and not node.get("segments"):
        out["fill"] = paints(node, "fills", "fillStyleId", ctx)
    if node.get("strokes"):
        weight = bound_or(node, "strokeWeight", lambda _: stroke_token(stroke_weight(node)), ctx) if "strokeWeight" in node else ""
        out["stroke"] = " ".join(x for x in (paints(node, "strokes", "strokeStyleId", ctx), weight, node.get("strokeAlign", "")) if x)
        if node.get("dashPattern"):
            out["dash"] = compact(node["dashPattern"])
    bound = node.get("boundVariables") or {}
    radius_vars = {k: ctx.var_refs.get(v, v) for k, v in bound.items() if k.endswith("Radius")}
    if radius_vars:
        out["radius"] = ",".join(f"{k}={v}" for k, v in radius_vars.items())
    elif "rectangleCornerRadii" in node:
        out["radius"] = "$" + radius_token(node["rectangleCornerRadii"])[0]
    elif node.get("cornerRadius"):
        out["radius"] = "$" + radius_token(node["cornerRadius"])[0]
    if node.get("effects"):
        out["effects"] = (ctx.style_refs.get(node["effectStyleId"], node["effectStyleId"]) if node.get("effectStyleId") else
                          ",".join(ctx.var_refs.get(next(iter(e["boundVariables"].values())), "?") if e.get("boundVariables")
                                   else "$" + effect_token(e)[0] for e in node["effects"]))
    for key in ("opacity", "rotation"):
        if key in node or key in bound:
            out[key] = ctx.var_refs.get(bound[key], bound[key]) if key in bound else str(num(node[key]))
    for key in ("blendMode", "clipsContent", "gridStyleId"):
        if key in node:
            out[key] = ctx.style_refs.get(node[key], node[key]) if key == "gridStyleId" else str(node[key])
    other_vars = {k: v for k, v in bound.items() if not k.endswith("Radius") and k not in SPACING_FIELDS + ("opacity", "rotation", "strokeWeight")}
    if other_vars:
        out["vars"] = braces("vars", {k: ctx.var_refs.get(v, v) for k, v in other_vars.items()})
    if "characters" in node:
        out["text"] = json.dumps(node["characters"], ensure_ascii=False)
        segs = node.get("segments") or []
        if len(segs) == 1:
            out["style"] = text_style(segs[0], ctx)
        elif segs:
            out["style"] = "[" + "; ".join(f"{s.get('start')}-{s.get('end')} {text_style(s, ctx)}" for s in segs) + "]"
        for key in ("textAlignHorizontal", "textAlignVertical", "textAutoResize"):
            if key in node:
                out[key] = node[key]
    if node.get("svg"):
        out["svg"] = ctx.icons.get(node["svg"], node["svg"])
    if node.get("componentProperties"):
        out["props"] = compact(node["componentProperties"])
    for override in node.get("overrides") or []:
        layer = "self" if override["id"] == node["id"] else override["id"].rsplit(";", 1)[-1]
        out[f"override {layer}"] = override_fields(override["fields"], ctx)
    if node.get("reactions"):
        out["reactions"] = compact(node["reactions"])
    return out


def override_fields(values, ctx):
    shown = []
    for key, value in values.items():
        if key in ("fills", "strokes") and isinstance(value, list):
            shown.append(f"{key}=" + ",".join(paint_ref(p, ctx) for p in value))
        elif key == "characters":
            shown.append("text=" + json.dumps(value, ensure_ascii=False))
        elif key == "componentId":
            shown.append(f"swap={ctx.components.get(value, {}).get('name', value)} ({value})")
        elif key.endswith("StyleId") and isinstance(value, str):
            shown.append(f"{key[:-7]}={ctx.style_refs.get(value, value)}")
        elif key == "segments" and isinstance(value, list):
            shown.append("style=[" + "; ".join(text_style(s, ctx) for s in value) + "]")
        else:
            shown.append(f"{key}={compact(value)}")
    return " ".join(shown)


def head(node, ctx):
    if node.get("componentId"):
        name = ctx.components.get(node["componentId"], {}).get("name", "?")
        return f'{node["id"]} INSTANCE of {name} ({node["componentId"]}) "{node["name"]}"'
    return f'{node["id"]} {node["type"]} "{node["name"]}"'


def line(node, parent, ctx, depth):
    shown = fields(node, parent, ctx)
    main = " ".join(f"{k}={v}" if k not in ("stack", "layout", "vars") else v
                    for k, v in shown.items() if not k.startswith("override "))
    extra = ["  " * (depth + 1) + f"{k} {v}" for k, v in shown.items() if k.startswith("override ")]
    return ["  " * depth + head(node, ctx) + (" " + main if main else "")] + extra


def outline(node, parent, ctx, depth=0):
    lines = line(node, parent, ctx, depth)
    for child in node.get("children", []):
        lines += outline(child, node, ctx, depth + 1)
    return lines


# ---------- structure, similarity, catalogue ----------

def clean_name(name):
    return re.sub(r"\s*\d+(\.\d+)?", "", name).strip()


def signature(node, memo):
    """A hash of the layer's structure: type, digit-free name, layout settings and its children's signatures."""
    if node["id"] in memo:
        return memo[node["id"]]
    layout = tuple(node.get(k) for k in ("layoutMode", "primaryAxisAlignItems", "counterAxisAlignItems", "layoutWrap",
                                         "itemSpacing", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft"))
    parts = (node["type"], clean_name(node["name"]), layout, node.get("componentId"), bool(node.get("svg")),
             tuple(signature(c, memo) for c in node.get("children", [])))
    memo[node["id"]] = hashlib.sha1(repr(parts).encode()).hexdigest()[:10]
    return memo[node["id"]]


def layer_keys(tree):
    """The screen's layers as a multiset of (type, digit-free name, component), blind to wrapping and order."""
    return Counter((n["type"], clean_name(n["name"]), n.get("componentId")) for n, parent in walk(tree) if parent is not None)


def similarity(a, b):
    union = sum((a | b).values())
    return sum((a & b).values()) / union if union else 0.0


def component_catalogue(components, screens, trees):
    uses = defaultdict(list)
    for screen in screens:
        for node, _ in walk(trees[screen["id"]]):
            if node.get("componentId"):
                uses[node["componentId"]].append(screen["id"])
    entries = [{"id": id_, "name": c["name"], "set": (c.get("set") or {}).get("name"),
                "remote": c.get("remote"), "description": c.get("description", ""),
                "instances": len(uses[id_]), "screens": sorted(set(uses[id_]), key=lambda s: [x["id"] for x in screens].index(s)),
                "properties": (c.get("set") or {}).get("properties") or c.get("properties") or {}}
               for id_, c in components.items()]
    return sorted(entries, key=lambda e: (-e["instances"], e["name"]))


def repeated_structures(screens, trees, group_of):
    memo, sizes, occurrences = {}, {}, defaultdict(list)
    for screen in screens:
        for node, parent in walk(trees[screen["id"]]):
            if parent is None or node.get("componentId"):
                continue
            sig = signature(node, memo)
            sizes[sig] = sizes.get(sig) or size(node)
            if sizes[sig] >= REPEAT_MIN_NODES:
                occurrences[sig].append((screen["id"], node, parent))
    repeated = {sig for sig, occ in occurrences.items() if len({s for s, _, _ in occ}) >= 2}
    entries = []
    for sig in repeated:
        occ = occurrences[sig]
        if all(parent is not None and memo.get(parent["id"]) in repeated for _, _, parent in occ):
            continue
        sample = occ[0][1]
        entries.append({"id": f"rep.{sig}", "type": sample["type"], "name": sample["name"], "nodes": sizes[sig],
                        "screens": len({s for s, _, _ in occ}), "groups": len({group_of[s] for s, _, _ in occ}),
                        "occurrences": [{"screen": s, "node": n["id"]} for s, n, _ in occ]})
    return sorted(entries, key=lambda e: (-e["groups"], -e["screens"] * e["nodes"], e["id"]))


def device_like(node):
    short, long_ = sorted((node["width"], node["height"]))
    return node["type"] in ("FRAME", "COMPONENT", "INSTANCE") and short >= 300 and 1.2 <= long_ / short <= 2.5


def board(tree):
    """Child frames of device-like sizes when there are at least two sizes; a screen holding them is a board."""
    area = tree["width"] * tree["height"]
    frames = [c for c in tree.get("children", []) if device_like(c) and c["width"] * c["height"] <= 0.6 * area]
    if len({(c["width"], c["height"]) for c in frames}) < 2:
        return []
    return [{"node": c["id"], "name": c["name"], "width": num(c["width"]), "height": num(c["height"])} for c in frames]


def cluster(screens, trees):
    """Groups screens in manifest order: each joins the first group whose first screen it is similar enough to."""
    keys = {s["id"]: layer_keys(trees[s["id"]]) for s in screens}
    ids = [s["id"] for s in screens]
    names = {s["id"]: s["name"] for s in screens}
    sims = {(a, b): similarity(keys[a], keys[b]) for a in ids for b in ids}
    seeded = []
    for i in ids:
        home = next((g for g in seeded if sims[(g[0], i)] >= (SIMILAR_SAME_NAME if names[g[0]] == names[i] else SIMILAR_ANY_NAME)), None)
        if home is None:
            seeded.append([i])
        else:
            home.append(i)
    groups = []
    for number, group in enumerate(seeded, start=1):
        base = max(group, key=lambda i: (sum(sims[(i, j)] for j in group if j != i), -ids.index(i)))
        groups.append({"id": f"g{number:02d}", "base": base, "members": [i for i in group if i != base],
                       "similarity": {i: round(sims[(base, i)], 2) for i in group if i != base}})
    return groups


# ---------- diff ----------

def match_children(base, member, memo):
    """Pairs member children with base children by (type, name, nth of that pair), then by structure."""
    def keyed(children):
        seen = Counter()
        out = {}
        for child in children:
            key = (child["type"], child["name"])
            out[key + (seen[key],)] = child
            seen[key] += 1
        return out
    base_keyed, member_keyed = keyed(base.get("children", [])), keyed(member.get("children", []))
    pairs = [(base_keyed[k], member_keyed[k]) for k in member_keyed if k in base_keyed]
    used_base = {b["id"] for b, _ in pairs}
    used_member = {m["id"] for _, m in pairs}
    for m in member.get("children", []):
        if m["id"] in used_member:
            continue
        twin = next((b for b in base.get("children", []) if b["id"] not in used_base and b["type"] == m["type"]
                     and signature(b, memo) == signature(m, memo)), None)
        if twin:
            pairs.append((twin, m))
            used_base.add(twin["id"])
            used_member.add(m["id"])
    added = [m for m in member.get("children", []) if m["id"] not in used_member]
    removed = [b for b in base.get("children", []) if b["id"] not in used_base]
    return pairs, added, removed


def diff(base, member, ctx, memo, base_parent=None, member_parent=None):
    """Changes from base to member: changed fields, added subtrees and removed subtrees, with a size."""
    changes = []
    old, new = fields(base, base_parent, ctx), fields(member, member_parent, ctx)
    for key in list(old) + [k for k in new if k not in old]:
        if old.get(key) != new.get(key):
            changes.append({"kind": "text" if key == "text" else "change", "node": member["id"], "base": base["id"],
                            "name": member["name"], "field": key, "old": old.get(key), "new": new.get(key)})
    pairs, added, removed = match_children(base, member, memo)
    for child in added:
        changes.append({"kind": "added", "node": child["id"], "parent": member["id"], "nodes": size(child),
                        "outline": outline(child, member, ctx)})
    for child in removed:
        changes.append({"kind": "removed", "node": child["id"], "name": child["name"], "type": child["type"],
                        "parent": base["id"], "nodes": size(child)})
    for b, m in pairs:
        changes += diff(b, m, ctx, memo, base, member)
    return changes


def diff_size(changes):
    return sum(c.get("nodes", 1) for c in changes)


def diff_lines(changes):
    lines = []
    for c in changes:
        if c["kind"] in ("change", "text"):
            lines.append(f'~ {c["node"]} "{c["name"]}" (base {c["base"]}) {c["field"]}: {c["old"]} -> {c["new"]}')
        elif c["kind"] == "added":
            lines.append(f'+ under {c["parent"]} ({c["nodes"]} nodes):')
            lines += ["    " + text for text in c["outline"]]
        else:
            lines.append(f'- {c["node"]} {c["type"]} "{c["name"]}" under {c["parent"]} ({c["nodes"]} nodes)')
    return lines


# ---------- evidence ----------

def centre(box):
    return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2


def gap(a, b):
    """Distance between two boxes' edges, 0 when they overlap, and the side of a that b lies on."""
    dx = max(b["x"] - (a["x"] + a["width"]), a["x"] - (b["x"] + b["width"]), 0)
    dy = max(b["y"] - (a["y"] + a["height"]), a["y"] - (b["y"] + b["height"]), 0)
    (ax, ay), (bx, by) = centre(a), centre(b)
    side = ("right of" if bx > ax else "left of") if abs(bx - ax) >= abs(by - ay) else ("below" if by > ay else "above")
    return math.hypot(dx, dy), side


def words(text):
    return {w for w in re.findall(r"[a-z0-9_]{3,}", text.lower()) if w not in STOPWORDS}


def tree_texts(tree):
    return [n["characters"] for n, _ in walk(tree) if n.get("characters")]


def nearest(box, screens, count=NEAREST):
    ranked = sorted(((gap(s, box), s) for s in screens), key=lambda pair: pair[0][0])[:count]
    return [{"screen": s["id"], "name": s["name"], "gap": round(d), "side": side} for (d, side), s in ranked]


def connector(item):
    return item["type"] in ("LINE", "CONNECTOR", "VECTOR") or "arrow" in item["name"].lower()


def ends(item):
    x, y, w, h = item["x"], item["y"], item["width"], item["height"]
    if w >= h:
        return {"x": x, "y": y + h / 2, "width": 0, "height": 0}, {"x": x + w, "y": y + h / 2, "width": 0, "height": 0}
    return {"x": x + w / 2, "y": y, "width": 0, "height": 0}, {"x": x + w / 2, "y": y + h, "width": 0, "height": 0}


def collect_evidence(manifest, canvas, notes, links, trees):
    screen_ids = {s["id"] for s in manifest["screens"]}
    pages = {p["id"]: [i for i in p["items"] if i["id"] in screen_ids] for p in canvas["pages"]}
    screen_words = {s["id"]: words(s["name"] + " " + " ".join(tree_texts(trees[s["id"]]))) for s in manifest["screens"]}
    names = {s["id"]: s["name"] for s in manifest["screens"]}
    note_entries = []
    for note in notes:
        mine = words(note["text"])
        overlap = sorted(((len(mine & screen_words[s]), s) for s in screen_words if mine & screen_words[s]),
                         key=lambda pair: -pair[0])[:NEAREST]
        note_entries.append({"id": note["id"], "kind": note["kind"], "layer": note["layer"], "page": note["page"],
                             "inside": note["screen"], "nearest": nearest(note, pages.get(note["page"], [])),
                             "shares_words": [{"screen": s, "name": names[s], "count": n,
                                               "words": sorted(mine & screen_words[s])[:8]} for n, s in overlap]})
    connectors = []
    for page in canvas["pages"]:
        for item in page["items"]:
            if item["screen"] or not connector(item):
                continue
            start, end = ends(item)
            connectors.append({"id": item["id"], "name": item["name"], "type": item["type"], "page": page["id"],
                               "start": nearest(start, pages[page["id"]], 2), "end": nearest(end, pages[page["id"]], 2)})
    owner = {n["id"]: s for s, tree in trees.items() for n, _ in walk(tree)}
    reactions = []
    for reaction in links.get("reactions", []):
        for action in reaction.get("actions") or []:
            dest = action.get("destinationId") if isinstance(action, dict) else None
            trigger = reaction["trigger"].get("type") if isinstance(reaction.get("trigger"), dict) else reaction.get("trigger")
            reactions.append({"screen": reaction["screen"], "node": reaction["node"], "trigger": trigger,
                              "navigation": action.get("navigation") if isinstance(action, dict) else None,
                              "destination": dest, "destination_screen": owner.get(dest) if dest else None})
    starts = [{"name": s["name"], "node": s["node"], "screen": owner.get(s["node"])} for s in links.get("starts", [])]
    return {"notes": note_entries, "connectors": connectors, "reactions": reactions, "starts": starts}


# ---------- index ----------

def short(value, limit=90):
    text = value if isinstance(value, str) else compact(value)
    return text if len(text) <= limit else text[: limit - 1] + "…"


def index_md(manifest, tokens, catalogue, groups, evidence, layout):
    names = {s["id"]: s["name"] for s in manifest["screens"]}
    out = [f"# Model of {manifest['file']}", "",
           f"exported_at {manifest['exported_at']}  screens {len(manifest['screens'])}  pages {len(manifest['pages'])}  "
           f"groups {len(groups)}  components {len(catalogue['components'])}  repeated structures {len(catalogue['repeated'])}  "
           f"notes {len(evidence['notes'])}  layout {layout}", "",
           "Values in groups/*.txt are `$style.NAME`, `$var.NAME` or `$raw.KIND.KEY` (tokens.json) when they are one, else literal. "
           + ("`stack{}` is auto layout; `layout{}` offsets are from the parent layer's box (constraints applied); `fill`/`hug` are sizing modes."
              if layout == "restated" else "`box` is Figma's x,y,w,h; constraints and auto layout fields are Figma's."), ""]
    out += ["## Tokens", f"styles {len(tokens['styles'])}  variables {len(tokens['variables'])}  raw "
            + "  ".join(f"{k} {len(v)}" for k, v in tokens["raw"].items())]
    for style in tokens["styles"]:
        out.append(f"- {style['ref']} {style['type']} {short(style['value'])}")
    for var in tokens["variables"]:
        out.append(f"- {var['ref']} {var['type']} [{var['collection']}] {short(var['values'])}")
    for kind, entries in tokens["raw"].items():
        top = entries[:12]
        out.append(f"- raw {kind} ({len(entries)}; top by use): " + ", ".join(f"${e['id']}×{e['count']}" for e in top))
    out += ["", "## Components (instances, screens, properties)"]
    for c in catalogue["components"][:INDEX_LIST]:
        props = ",".join(c["properties"].keys())
        out.append(f"- {c['id']} \"{c['name']}\"{' set \"' + c['set'] + '\"' if c['set'] else ''} ×{c['instances']} on {len(c['screens'])} screens"
                   + (f" props {props}" if props else ""))
    if len(catalogue["components"]) > INDEX_LIST:
        out.append(f"- … {len(catalogue['components']) - INDEX_LIST} more in catalog.json")
    spread = [r for r in catalogue["repeated"] if r["groups"] >= 2]
    out += ["", f"## Repeated structures across groups ({len(spread)} of {len(catalogue['repeated'])}; all in catalog.json)"]
    for r in spread[:INDEX_LIST]:
        out.append(f"- {r['id']} {r['type']} \"{r['name']}\" {r['nodes']} nodes, {r['screens']} screens in {r['groups']} groups, e.g. {r['occurrences'][0]['node']}")
    out += ["", f"## Screen groups (similarity of layer (type, name, component) multisets to the group's first screen: >= {SIMILAR_SAME_NAME} with the same frame name, >= {SIMILAR_ANY_NAME} otherwise; Δ is the diff size; detail in groups/ID.txt)"]
    for g in groups:
        members = ", ".join(f"{m} Δ{g['diff_sizes'][m]}" for m in g["members"])
        out.append(f"- {g['id']} base {g['base']} \"{names[g['base']]}\"" + (f" members {members}" if members else "")
                   + (" BOARD" if g["boards"] else ""))
    out += ["", "## Notes (inside, nearest on page, shared words)"]
    for n in evidence["notes"]:
        near = ", ".join(f"{x['gap']}px {x['side']} {x['screen']}" for x in n["nearest"])
        share = ", ".join(f"{x['screen']}({x['count']})" for x in n["shares_words"])
        out.append(f"- {n['id']} {n['kind']} inside {n['inside']} near {near or '-'} words {share or '-'}")
    out += ["", "## Connectors (nearest screen at each end)"]
    for c in evidence["connectors"]:
        a, b = (c["start"][0] if c["start"] else {}), (c["end"][0] if c["end"] else {})
        out.append(f"- {c['id']} {c['type']} {a.get('screen')} ({a.get('gap')}px) — {b.get('screen')} ({b.get('gap')}px)")
    out += ["", "## Prototype"]
    out += [f"- start \"{s['name']}\" {s['node']} screen {s['screen']}" for s in evidence["starts"]]
    out += [f"- {r['screen']}/{r['node']} {r['trigger']} {r['navigation']} -> {r['destination']} (screen {r['destination_screen']})"
            for r in evidence["reactions"]]
    return "\n".join(out) + "\n"


# ---------- main ----------

def image_files(root):
    folder = os.path.join(root, "images")
    names = sorted(os.listdir(folder)) if os.path.isdir(folder) else []
    return {os.path.splitext(name)[0]: f"images/{name}" for name in names}


def icon_files(root):
    """Each icons/ file mapped to the first file that draws the same thing once each file's own layer id is blanked."""
    folder = os.path.join(root, "icons")
    first = {}
    aliases = {}
    for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
        with open(os.path.join(folder, name), encoding="utf-8", errors="replace") as handle:
            text = handle.read()
        stem = os.path.splitext(name)[0]
        for variant in {stem, stem.replace("-", "_"), stem.replace("-", ":")}:
            text = text.replace(variant, "ID")
        aliases[f"icons/{name}"] = first.setdefault(text, f"icons/{name}")
    return aliases


def write_json(path, data):
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=1, ensure_ascii=False)


def normalize(export, model, layout="restated"):
    manifest = load(export, "manifest.json")
    canvas = load(export, "canvas.json")
    styles = load(export, "styles.json")
    variables = load(export, "variables.json")
    components = load(export, "components.json")
    notes = load(export, "notes.json")["notes"]
    links = load(export, "links.json")
    screens = manifest["screens"]
    trees = {s["id"]: load(export, s["nodes"]) for s in screens}
    ctx = Context(styles, variables, components, image_files(export), layout, icon_files(export))

    tokens = collect_tokens([(s["id"], trees[s["id"]]) for s in screens] + [(id_, c["node"]) for id_, c in components.items() if c.get("node")],
                            styles, variables)
    groups = cluster(screens, trees)
    group_of = {i: g["id"] for g in groups for i in [g["base"]] + g["members"]}
    catalogue = {"components": component_catalogue(components, screens, trees),
                 "repeated": repeated_structures(screens, trees, group_of)}
    evidence = collect_evidence(manifest, canvas, notes, links, trees)

    os.makedirs(os.path.join(model, "groups"), exist_ok=True)
    memo = {}
    names = {s["id"]: s["name"] for s in screens}
    for g in groups:
        base = trees[g["base"]]
        diffs = {m: diff(base, trees[m], ctx, memo) for m in g["members"]}
        g["diff_sizes"] = {m: diff_size(d) for m, d in diffs.items()}
        g["boards"] = {i: board(trees[i]) for i in [g["base"]] + g["members"] if board(trees[i])}
        g["names"] = sorted({names[i] for i in [g["base"]] + g["members"]})
        text = [f"# {g['id']} base {g['base']} \"{names[g['base']]}\" ({layout} layout)"]
        text += [f"board {i}: " + ", ".join(f"{f['node']} \"{f['name']}\" {f['width']}x{f['height']}" for f in frames)
                 for i, frames in g["boards"].items()]
        text += outline(base, None, ctx)
        for m in g["members"]:
            text += ["", f"## member {m} \"{names[m]}\" similarity {g['similarity'][m]} diff size {g['diff_sizes'][m]}"]
            text += diff_lines(diffs[m])
        with open(os.path.join(model, "groups", f"{g['id']}.txt"), "w", encoding="utf-8") as handle:
            handle.write("\n".join(text) + "\n")

    write_json(os.path.join(model, "tokens.json"), tokens)
    write_json(os.path.join(model, "catalog.json"), catalogue)
    write_json(os.path.join(model, "groups.json"), {"thresholds": {"same_name": SIMILAR_SAME_NAME, "any_name": SIMILAR_ANY_NAME},
                                                    "groups": groups})
    write_json(os.path.join(model, "evidence.json"), evidence)
    with open(os.path.join(model, "index.md"), "w", encoding="utf-8") as handle:
        handle.write(index_md(manifest, tokens, catalogue, groups, evidence, layout))


def main(argv):
    args = [a for a in argv[1:] if not a.startswith("--layout")]
    layout = next((a.split("=", 1)[1] for a in argv if a.startswith("--layout=")), None)
    if "--layout" in argv:
        position = argv.index("--layout")
        layout = argv[position + 1] if position + 1 < len(argv) else None
        args = [a for a in args if a != layout]
    layout = layout or "restated"
    if len(args) != 2 or layout not in ("restated", "figma"):
        print(__doc__, file=sys.stderr)
        return 2
    normalize(args[0], args[1], layout)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
