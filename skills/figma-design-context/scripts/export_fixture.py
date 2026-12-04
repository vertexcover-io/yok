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


def make_export(root):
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
    write(root, "manifest.json", {
        "format": "yok-figma-export", "version": 1, "file": "Sample", "exported_at": "2026-12-04T00:00:00.000Z",
        "scope": "file", "annotations": "read", "note_label": "Note", "pages": [{"id": "0:1", "name": "Flows"}],
        "sections": [],
        "screens": [
            {"id": "1:1", "name": "Home", "page": "0:1", "section": None, "width": 390, "height": 844,
             "png": "screens/1-1.png", "nodes": "nodes/1-1.json"},
            {"id": "2:1", "name": "Detail", "page": "0:1", "section": None, "width": 390, "height": 844,
             "png": "screens/2-1.png", "nodes": "nodes/2-1.json"}]})
    write(root, "canvas.json", {"pages": [{"id": "0:1", "name": "Flows", "items": [
        {"id": "1:1", "name": "Home", "type": "FRAME", "x": 0, "y": 0, "width": 390, "height": 844, "section": None, "screen": True},
        {"id": "2:1", "name": "Detail", "type": "FRAME", "x": 500, "y": 0, "width": 390, "height": 844, "section": None, "screen": True},
        {"id": "3:1", "name": "Group 7", "type": "GROUP", "x": 0, "y": 900, "width": 300, "height": 80, "section": None, "screen": False}]}]})
    write(root, "nodes/1-1.json", home)
    write(root, "nodes/2-1.json", detail)
    write(root, "styles.json", {
        "S:fill": {"name": "Brand", "type": "PAINT", "description": "", "value": [{"type": "SOLID", "color": "#3366FF"}]},
        "S:body": {"name": "Body", "type": "TEXT", "description": "", "value": {"fontFamily": "Inter", "fontStyle": "Regular", "fontSize": 16}}})
    write(root, "variables.json", {
        "collections": {"C:1": {"name": "Theme", "modes": [{"id": "m1", "name": "Dark"}], "defaultMode": "m1"}},
        "variables": {"V:ink": {"name": "ink", "collection": "C:1", "type": "COLOR", "valuesByMode": {"m1": "#FFFFFF"}}}})
    write(root, "components.json", {"5:1": {"name": "Button", "key": "k1", "remote": False, "description": "",
                                            "set": None, "properties": {}, "node": button}})
    write(root, "notes.json", {"notes": [
        {"id": "3:1", "kind": "note_group", "layer": "Group 7", "text": "Note : call start api\nthen open detail",
         "page": "0:1", "screen": None, "x": 0, "y": 900, "width": 300, "height": 80}]})
    write(root, "links.json", {"starts": [{"name": "Main", "node": "1:1"}],
                               "reactions": [{"screen": "1:1", "node": "1:3", "trigger": {"type": "ON_CLICK"},
                                              "actions": [{"type": "NODE", "destinationId": "2:1"}]}]})
    write(root, "screens/1-1.png", b"\x89PNG")
    write(root, "screens/2-1.png", b"\x89PNG")
    write(root, "icons/1-4.svg", b"<svg/>")
    write(root, "images/abc123.png", b"\x89PNG")
