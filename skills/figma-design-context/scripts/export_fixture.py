"""Writes a small Figma export, shaped as references/figma-export.md describes, for the tests."""
import json
import os


def write(root, name, data):
    path = os.path.join(root, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if isinstance(data, bytes):
        with open(path, "wb") as handle:
            handle.write(data)
    else:
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(data, handle)


GLOW = {"type": "GRADIENT_LINEAR", "stops": [{"position": 0, "color": "#FF0000"}, {"position": 1, "color": "#0000FF"}],
        "transform": [[1, 0, 0], [0, 1, 0]]}


def node(id_, type_, name, x, y, width, height, **fields):
    return {"id": id_, "name": name, "type": type_, "x": x, "y": y, "width": width, "height": height, **fields}


def card(prefix, title, body):
    """A card built from plain layers, not a component, so only its structure repeats."""
    return node(f"{prefix}:3", "FRAME", "Card", 12, 12, 366, 80, layoutSizingHorizontal="FILL", layoutSizingVertical="HUG",
                children=[
                    node(f"{prefix}:4", "RECTANGLE", "bg", 0, 0, 366, 80, cornerRadius=12, strokeWeight=1, strokeAlign="INSIDE",
                         fills=[{"type": "SOLID", "color": "#3366FF", "opacity": 0.5}], strokes=[{"type": "SOLID", "color": "#000000"}],
                         effects=[{"type": "DROP_SHADOW", "radius": 4, "color": "#000000", "opacity": 0.16, "offset": {"x": 0, "y": 4}},
                                  {"type": "BACKGROUND_BLUR", "radius": 20}]),
                    node(f"{prefix}:5", "TEXT", "title", 8, 8, 200, 24, characters=title,
                         segments=[{"start": 0, "end": len(title), "fontFamily": "Inter", "fontStyle": "Bold", "fontWeight": 700,
                                    "fontSize": 18, "lineHeight": {"unit": "PIXELS", "value": 24},
                                    "letterSpacing": {"unit": "PIXELS", "value": -0.43},
                                    "fills": [{"type": "SOLID", "color": "#222222"}]}]),
                    node(f"{prefix}:6", "TEXT", "body", 8, 40, 200, 20, characters=body),
                    node(f"{prefix}:7", "ELLIPSE", "dot", 340, 8, 8, 8)])


def cards_screen():
    return node("4:1", "FRAME", "Cards", 0, 0, 390, 844, fills=[{"type": "SOLID", "color": "#F5F5F5"}], children=[
        node("4:2", "FRAME", "List", 0, 100, 390, 400, layoutMode="VERTICAL", itemSpacing=16, paddingTop=12, paddingRight=12,
             paddingBottom=12, paddingLeft=12, primaryAxisAlignItems="SPACE_BETWEEN", counterAxisAlignItems="CENTER",
             boundVariables={"itemSpacing": "V:gap"}, children=[
                 card("4", "First card", "Card body"),
                 node("4:8", "RECTANGLE", "Pin", 350, 370, 20, 20, layoutPositioning="ABSOLUTE",
                      constraints={"horizontal": "MAX", "vertical": "MAX"})]),
        node("4:9", "RECTANGLE", "Badge", 330, 20, 40, 20, constraints={"horizontal": "MAX", "vertical": "MIN"}),
        node("4:10", "RECTANGLE", "Middle", 145, 372, 100, 100, constraints={"horizontal": "CENTER", "vertical": "CENTER"}),
        node("4:11", "RECTANGLE", "Bar", 16, 800, 358, 4, constraints={"horizontal": "STRETCH", "vertical": "MIN"}),
        node("4:12", "RECTANGLE", "Scaled", 39, 84.4, 78, 84.4, constraints={"horizontal": "SCALE", "vertical": "SCALE"}),
        node("4:13", "GROUP", "Grp", 100, 600, 50, 50, children=[node("4:14", "ELLIPSE", "Spot", 110, 610, 10, 10)]),
        node("4:15", "VECTOR", "Star", 10, 10, 16, 16, svg="icons/4-15.svg")])


def renumbered(tree, old, new):
    return json.loads(json.dumps(tree).replace(f'"{old}:', f'"{new}:'))


def make_export(root, extended=False):
    """The base export; `extended` adds layout, same-name, rotation, gradient, board, connector and second-page cases."""
    button = {"id": "5:1", "name": "Button", "type": "COMPONENT", "x": 0, "y": 0, "width": 120, "height": 44,
              "cornerRadius": 12, "fillStyleId": "S:fill",
              "children": [{"id": "5:2", "name": "Label", "type": "TEXT", "x": 10, "y": 12, "width": 100, "height": 20,
                            "characters": "Go", "textStyleId": "S:body"}]}
    home = {"id": "1:1", "name": "Home", "type": "FRAME", "x": 0, "y": 0, "width": 390, "height": 844,
            "fills": [{"type": "SOLID", "color": "#101010"}],
            "children": [
                {"id": "1:2", "name": "Title", "type": "TEXT", "x": 16, "y": 60, "width": 200, "height": 30,
                 "characters": "Welcome", "boundVariables": {"opacity": "V:ink"},
                 "fills": [{"type": "SOLID", "color": "#FFFFFF", "boundVariables": {"color": "V:ink"}}]},
                {"id": "1:3", "name": "Start", "type": "INSTANCE", "x": 16, "y": 700, "width": 120, "height": 44,
                 "componentId": "5:1", "overrides": [{"id": "I1:3;5:2", "fields": {"characters": "Start"}}],
                 "reactions": [{"trigger": {"type": "ON_CLICK"}, "actions": [{"type": "NODE", "destinationId": "2:1"}]}]},
                {"id": "1:4", "name": "Arrow", "type": "VECTOR", "x": 340, "y": 60, "width": 24, "height": 24,
                 "svg": "icons/1-4.svg"},
                {"id": "1:5", "name": "Hero", "type": "RECTANGLE", "x": 0, "y": 100, "width": 390, "height": 200,
                 "fills": [{"type": "IMAGE", "imageHash": "abc123", "scaleMode": "FILL"}]}]}
    detail = {"id": "2:1", "name": "Detail", "type": "FRAME", "x": 0, "y": 0, "width": 390, "height": 844}
    cards = cards_screen()
    cards_again = renumbered(cards, 4, 40)
    cards_again["name"] = "Cards"
    cards_again["children"][0]["children"][0]["children"][1]["characters"] = "Other card"
    cards_again["children"][0]["children"][0]["children"][1]["segments"][0]["end"] = 10
    cards_again["children"].append(node("40:16", "RECTANGLE", "Extra", 0, 820, 390, 24))
    profile = node("6:1", "FRAME", "Profile", 0, 0, 390, 844, children=[
        card("6", "Your name", "Bio"),
        node("6:8", "RECTANGLE", "Avatar", 20, 200, 64, 64, fills=[{"type": "IMAGE", "imageHash": "abc", "scaleMode": "FILL"}]),
        node("6:9", "VECTOR", "Star", 10, 10, 16, 16, svg="icons/6-9.svg",
             reactions=[{"trigger": {"type": "ON_CLICK"}, "actions": [{"type": "NODE", "destinationId": "4:5"}]}]),
        node("6:10", "RECTANGLE", "Tilt", 100, 100, 40, 20, rotation=90),
        node("6:11", "RECTANGLE", "Glow", 0, 300, 390, 100, fills=[GLOW]),
        node("6:12", "RECTANGLE", "Ghost", 0, 400, 390, 100, fills=[{**GLOW, "visible": False, "stops": []}])])
    devices = node("7:1", "FRAME", "Devices", 0, 0, 1600, 1000, children=[
        node("7:2", "FRAME", "Phone", 40, 40, 390, 844, children=[node("7:3", "TEXT", "Hi", 10, 10, 50, 20, characters="Hi")]),
        node("7:4", "FRAME", "Tablet", 500, 40, 600, 900, children=[node("7:5", "TEXT", "Hi", 10, 10, 50, 20, characters="Hi")])])
    settings = node("9:1", "FRAME", "Settings", 0, 0, 390, 844)
    extra = [(cards, "0:1"), (cards_again, "0:1"), (profile, "0:1"), (devices, "0:1"), (settings, "0:2")] if extended else []
    write(root, "manifest.json", {
        "format": "yok-figma-export", "version": 1, "file": "Sample", "exported_at": "2026-12-04T00:00:00.000Z",
        "scope": "file", "annotations": "read", "note_label": "Note", "pages": [{"id": "0:1", "name": "Flows"}] + ([{"id": "0:2", "name": "Other"}] if extended else []), "sections": [],
        "screens": [
            {"id": "1:1", "name": "Home", "page": "0:1", "section": None, "width": 390, "height": 844,
             "png": "screens/1-1.png", "nodes": "nodes/1-1.json"},
            {"id": "2:1", "name": "Detail", "page": "0:1", "section": None, "width": 390, "height": 844,
             "png": "screens/2-1.png", "nodes": "nodes/2-1.json"}]
        + [{"id": t["id"], "name": t["name"], "page": page, "section": None, "width": t["width"], "height": t["height"],
            "png": f"screens/{safe(t['id'])}.png", "nodes": f"nodes/{safe(t['id'])}.json"} for t, page in extra]})
    write(root, "canvas.json", {"pages": [{"id": "0:1", "name": "Flows", "items": [
        {"id": "1:1", "name": "Home", "type": "FRAME", "x": 0, "y": 0, "width": 390, "height": 844, "section": None, "screen": True},
        {"id": "2:1", "name": "Detail", "type": "FRAME", "x": 500, "y": 0, "width": 390, "height": 844, "section": None, "screen": True},
        {"id": "3:1", "name": "Group 7", "type": "GROUP", "x": 0, "y": 900, "width": 300, "height": 80, "section": None, "screen": False}]
        + ([{"id": "8:1", "name": "Line 3", "type": "LINE", "x": 395, "y": 400, "width": 100, "height": 0, "section": None, "screen": False},
        {"id": "3:2", "name": "Group 9", "type": "GROUP", "x": 1000, "y": 900, "width": 300, "height": 80, "section": None, "screen": False}]
        + [{"id": t["id"], "name": t["name"], "type": "FRAME", "x": x, "y": 0, "width": t["width"], "height": t["height"],
            "section": None, "screen": True} for (t, _), x in zip(extra[:4], (1000, 1500, 2000, 2500))] if extended else [])}]
        + ([{"id": "0:2", "name": "Other", "items": [
            {"id": "9:1", "name": "Settings", "type": "FRAME", "x": 0, "y": 1000, "width": 390, "height": 844, "section": None,
             "screen": True}]}] if extended else [])})
    write(root, "nodes/1-1.json", home)
    write(root, "nodes/2-1.json", detail)
    for tree, _ in extra:
        write(root, f"nodes/{safe(tree['id'])}.json", tree)
        write(root, f"screens/{safe(tree['id'])}.png", b"\x89PNG")
    write(root, "styles.json", {
        "S:fill": {"name": "Brand", "type": "PAINT", "description": "", "value": [{"type": "SOLID", "color": "#3366FF"}]},
        "S:body": {"name": "Body", "type": "TEXT", "description": "", "value": {"fontFamily": "Inter", "fontStyle": "Regular", "fontSize": 16}},
        "S:lib,12:3": {"name": "Brand", "type": "PAINT", "description": "", "value": [{"type": "SOLID", "color": "#3366FE"}]}})
    write(root, "variables.json", {
        "collections": {"C:1": {"name": "Theme", "modes": [{"id": "m1", "name": "Dark"}], "defaultMode": "m1"}},
        "variables": {"V:ink": {"name": "ink", "collection": "C:1", "type": "COLOR", "valuesByMode": {"m1": "#FFFFFF"}},
                      "V:gap": {"name": "gap", "collection": "C:1", "type": "FLOAT", "valuesByMode": {"m1": 16}}}})
    write(root, "components.json", {"5:1": {"name": "Button", "key": "k1", "remote": False, "description": "",
                                            "set": None, "properties": {}, "node": button}})
    write(root, "notes.json", {"notes": [
        {"id": "3:1", "kind": "note_group", "layer": "Group 7", "text": "Note : call start api\nthen open detail",
         "page": "0:1", "screen": None, "x": 0, "y": 900, "width": 300, "height": 80}] + ([
        {"id": "3:2", "kind": "note_layer", "layer": "Note card", "text": "Note : each card shows its body",
         "page": "0:1", "screen": None, "x": 1000, "y": 900, "width": 300, "height": 80}] if extended else [])})
    write(root, "links.json", {"starts": [{"name": "Main", "node": "1:1"}],
                               "reactions": [{"screen": "1:1", "node": "1:3", "trigger": {"type": "ON_CLICK"},
                                              "actions": [{"type": "NODE", "destinationId": "2:1"}]}]
                               + ([{"screen": "6:1", "node": "6:9", "trigger": {"type": "ON_CLICK"},
                                              "actions": [{"type": "NODE", "destinationId": "4:5"}]}] if extended else [])})
    write(root, "screens/1-1.png", b"\x89PNG")
    write(root, "screens/2-1.png", b"\x89PNG")
    write(root, "icons/1-4.svg", b"<svg/>")
    write(root, "images/abc123.png", b"\x89PNG")
    write(root, "icons/4-15.svg", b'<svg><path id="p_4_15"/><use href="#p_4_15"/></svg>')
    write(root, "icons/6-9.svg", b'<svg><path id="p_6_9"/><use href="#p_6_9"/></svg>')
    write(root, "images/abc.png", b"\x89PNG")


def safe(id_):
    return id_.replace(":", "-").replace(";", "-")
