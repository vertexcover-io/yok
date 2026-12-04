import io
import json
import os
import re
import sys
import tempfile
import unittest
from contextlib import redirect_stderr

sys.path.insert(0, os.path.dirname(__file__))
import normalize  # noqa: E402
from export_fixture import make_export  # noqa: E402


def read(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read()


def by_id(entries, id_):
    return next(e for e in entries if e["id"] == id_)


class NormalizeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp()
        make_export(cls.root, extended=True)
        cls.restated = os.path.join(cls.root, "model-restated")
        cls.figma = os.path.join(cls.root, "model-figma")
        normalize.normalize(cls.root, cls.restated)
        normalize.normalize(cls.root, cls.figma, "figma")
        cls.tokens = json.loads(read(os.path.join(cls.restated, "tokens.json")))
        cls.catalog = json.loads(read(os.path.join(cls.restated, "catalog.json")))
        cls.groups = json.loads(read(os.path.join(cls.restated, "groups.json")))
        cls.evidence = json.loads(read(os.path.join(cls.restated, "evidence.json")))
        cls.index = read(os.path.join(cls.restated, "index.md"))

    def group_of(self, screen):
        return next(g for g in self.groups["groups"] if screen == g["base"] or screen in g["members"])

    def draft(self, screen, model=None):
        return read(os.path.join(model or self.restated, "groups", f"{self.group_of(screen)['id']}.txt"))

    # tokens

    def test_tokens_list_styles_and_variables_with_values_per_mode_name(self):
        self.assertEqual(by_id(self.tokens["styles"], "S:body")["value"], {"fontFamily": "Inter", "fontStyle": "Regular", "fontSize": 16})
        ink = by_id(self.tokens["variables"], "V:ink")
        self.assertEqual((ink["ref"], ink["collection"], ink["values"]), ("$var.ink", "Theme", {"Dark": "#FFFFFF"}))

    def test_styles_sharing_a_name_get_distinct_refs(self):
        refs = {by_id(self.tokens["styles"], i)["ref"] for i in ("S:fill", "S:lib,12:3")}
        self.assertEqual(refs, {"$style.Brand#S:fill", "$style.Brand#12:3"})

    def test_raw_colours_carry_hex_opacity_usage_and_example_nodes(self):
        colour = by_id(self.tokens["raw"]["color"], "raw.color.3366FF_a50")
        self.assertEqual(colour["value"], {"hex": "#3366FF", "opacity": 0.5})
        self.assertEqual(colour["count"], 3)
        self.assertEqual(colour["examples"], ["4:4", "40:4", "6:4"])

    def test_values_bound_to_a_style_or_variable_are_not_raw(self):
        colours = {e["id"] for e in self.tokens["raw"]["color"]}
        self.assertNotIn("raw.color.FFFFFF", colours)
        self.assertNotIn("raw.color.3366FF", colours)
        self.assertNotIn("raw.space.16", {e["id"] for e in self.tokens["raw"]["spacing"]})

    def test_raw_type_radius_spacing_shadow_blur_and_stroke_keep_exact_values(self):
        raw = self.tokens["raw"]
        font = by_id(raw["type"], "raw.type.Inter-Bold-18-lh24-lsm0p43")
        self.assertEqual(font["value"]["letterSpacing"], {"unit": "PIXELS", "value": -0.43})
        self.assertEqual(by_id(raw["radius"], "raw.radius.12")["count"], 4)
        self.assertEqual(by_id(raw["spacing"], "raw.space.12")["count"], 8)
        self.assertEqual(by_id(raw["shadow"], "raw.shadow.drop-000000_a16-0_4-4")["value"]["opacity"], 0.16)
        self.assertEqual(by_id(raw["blur"], "raw.blur.background-20")["count"], 3)
        self.assertEqual(by_id(raw["stroke"], "raw.stroke.1")["count"], 3)

    def test_numbers_keep_two_decimals(self):
        self.assertEqual(normalize.num(84.4), 84.4)
        self.assertEqual(normalize.num(16.666), 16.67)
        self.assertEqual(normalize.num(12.0), 12)

    # catalogue

    def test_catalogue_counts_component_instances_and_their_screens(self):
        button = by_id(self.catalog["components"], "5:1")
        self.assertEqual((button["instances"], button["screens"], button["properties"]), (1, ["1:1"], {}))

    def test_repeated_plain_structures_are_found_across_screens_ignoring_text(self):
        card = next(r for r in self.catalog["repeated"] if r["name"] == "Card")
        self.assertEqual({o["screen"] for o in card["occurrences"]}, {"4:1", "40:1", "6:1"})
        self.assertEqual((card["nodes"], card["screens"], card["groups"]), (5, 3, 2))

    def test_repeated_structures_inside_a_larger_repeat_are_not_listed_again(self):
        names = [r["name"] for r in self.catalog["repeated"]]
        self.assertNotIn("bg", names)
        self.assertNotIn("Cards", names)

    # groups

    def test_same_named_similar_screens_form_one_group_with_a_one_text_diff(self):
        group = self.group_of("4:1")
        self.assertEqual({group["base"]} | set(group["members"]), {"4:1", "40:1"})
        member = group["members"][0]
        self.assertEqual(group["diff_sizes"][member], 1)
        self.assertIn('~ 40:5 "title" (base 4:5) text: "First card" -> "Other card"', self.draft("4:1"))

    def test_groups_state_their_thresholds_and_keep_dissimilar_screens_apart(self):
        self.assertEqual(self.groups["thresholds"], {"same_name": 0.5, "any_name": 0.9})
        self.assertNotEqual(self.group_of("1:1")["id"], self.group_of("2:1")["id"])
        self.assertNotEqual(self.group_of("2:1")["id"], self.group_of("9:1")["id"])

    def test_diff_reports_changed_properties_added_and_removed_subtrees(self):
        base = json.loads(read(os.path.join(self.root, "nodes", "4-1.json")))
        member = json.loads(json.dumps(base))
        member["children"][1]["fills"] = [{"type": "SOLID", "color": "#ABCDEF"}]
        member["children"].insert(0, {"id": "99:1", "name": "New", "type": "FRAME", "x": 0, "y": 0, "width": 10, "height": 10,
                                      "children": [{"id": "99:2", "name": "Dot", "type": "ELLIPSE", "x": 0, "y": 0, "width": 2, "height": 2}]})
        del member["children"][-1]
        ctx = normalize.Context({}, {}, {}, {}, "restated")
        changes = normalize.diff(base, member, ctx, {})
        kinds = {(c["kind"], c["node"]) for c in changes}
        self.assertIn(("change", "4:9"), kinds)
        self.assertIn(("added", "99:1"), kinds)
        self.assertIn(("removed", "4:15"), kinds)
        self.assertEqual(normalize.diff_size(changes), 4)

    def test_a_screen_holding_frames_of_two_device_sizes_is_a_board(self):
        group = self.group_of("7:1")
        self.assertEqual([f["node"] for f in group["boards"]["7:1"]], ["7:2", "7:4"])
        self.assertEqual(self.group_of("4:1")["boards"], {})
        self.assertIn("board 7:1: 7:2 \"Phone\" 390x844, 7:4 \"Tablet\" 600x900", self.draft("7:1"))

    # drafts

    def test_restated_layout_turns_auto_layout_into_a_stack(self):
        self.assertIn('4:2 FRAME "List" stack{axis=VERTICAL,spacing=$var.gap,alignment=CENTER,distribution=SPACE_BETWEEN,'
                      'padding=$raw.space.12}', self.draft("4:1"))
        self.assertIn('4:3 FRAME "Card" layout{width=fill,height=hug}', self.draft("4:1"))

    def test_restated_layout_applies_each_constraint(self):
        draft = self.draft("4:1")
        for expected in ('"Pin" layout{trailing=20,bottom=10,width=20,height=20}',
                         '"Badge" layout{trailing=20,top=20,width=40,height=20}',
                         '"Middle" layout{centerX=0,centerY=0,width=100,height=100}',
                         '"Bar" layout{leading=16,trailing=16,top=800,height=4}',
                         '"Scaled" layout{leading=39,top=84.4,width=78,height=84.4}',
                         '"Spot" layout{leading=10,top=10,width=10,height=10}'):
            self.assertIn(expected, draft)

    def test_figma_layout_keeps_figma_boxes_constraints_and_auto_layout_fields(self):
        draft = self.draft("4:1", self.figma)
        self.assertIn('"Badge" box=x=330,y=20,w=40,h=20 constraints={"horizontal":"MAX","vertical":"MIN"}', draft)
        self.assertIn("layoutMode=VERTICAL primaryAxisAlignItems=SPACE_BETWEEN counterAxisAlignItems=CENTER itemSpacing=$var.gap", draft)
        self.assertNotIn("layout{", draft)
        self.assertNotIn("stack{", draft)

    def test_both_layout_modes_agree_on_everything_but_layout(self):
        layout_fields = re.compile(r" (stack|layout)\{[^}]*\}| (box|constraints|layoutPositioning|layoutSizing\w+|layoutMode|"
                                   r"primaryAxisAlignItems|counterAxisAlignItems|layoutWrap|itemSpacing|counterAxisSpacing|padding\w+)=\S+"
                                   r"| \((restated|figma) layout\)")
        for name in sorted(os.listdir(os.path.join(self.restated, "groups"))):
            restated = layout_fields.sub("", read(os.path.join(self.restated, "groups", name)))
            figma = layout_fields.sub("", read(os.path.join(self.figma, "groups", name)))
            self.assertEqual(restated, figma, name)

    def test_drafts_use_token_refs_and_print_instances_icons_and_images(self):
        home = self.draft("1:1")
        self.assertIn("fill=$raw.color.101010", home)
        self.assertIn("fill=$var.ink", home)
        self.assertIn("opacity=$var.ink", home)
        self.assertIn('1:3 INSTANCE of Button (5:1) "Start"', home)
        self.assertIn('override 5:2 text="Start"', home)
        self.assertIn("svg=icons/1-4.svg", home)
        self.assertIn("fill=image=images/abc.png FILL", self.draft("6:1"))
        self.assertIn("style=font=$raw.type.Inter-Bold-18-lh24-lsm0p43 color=$raw.color.222222", self.draft("4:1"))

    def test_icons_that_differ_only_by_their_own_layer_id_print_as_one_file(self):
        self.assertIn("svg=icons/4-15.svg", self.draft("6:1"))

    # evidence

    def test_notes_get_nearest_screens_on_their_own_page_only(self):
        note = by_id(self.evidence["notes"], "3:1")
        self.assertEqual(note["nearest"][0], {"screen": "1:1", "name": "Home", "gap": 56, "side": "below"})
        self.assertNotIn("9:1", [n["screen"] for n in note["nearest"]])

    def test_notes_list_the_screens_they_share_words_with(self):
        note = by_id(self.evidence["notes"], "3:2")
        top = note["shares_words"][0]
        self.assertEqual((top["screen"], top["words"]), ("4:1", ["body", "card"]))

    def test_canvas_lines_become_candidate_links_between_the_screens_at_their_ends(self):
        line = by_id(self.evidence["connectors"], "8:1")
        self.assertEqual((line["start"][0]["screen"], line["end"][0]["screen"]), ("1:1", "2:1"))

    def test_prototype_reactions_resolve_to_the_screen_holding_the_destination(self):
        resolved = {(r["node"], r["destination_screen"]) for r in self.evidence["reactions"]}
        self.assertEqual(resolved, {("1:3", "2:1"), ("6:9", "4:1")})

    # index and CLI

    def test_index_ties_counts_tokens_catalogue_groups_and_evidence_together(self):
        for expected in ("screens 7", "## Tokens", "$raw.color.3366FF_a50×3", '5:1 "Button" ×1 on 1 screens',
                         'FRAME "Card" 5 nodes, 3 screens in 2 groups', "members 40:1 Δ1", "BOARD",
                         "3:1 dev_note_group inside None near 56px below 1:1", "8:1 LINE 1:1 (5px) — 2:1 (5px)",
                         "1:1/1:3 ON_CLICK None -> 2:1 (screen 2:1)", "groups/ID.txt"):
            self.assertIn(expected, self.index)

    def test_cli_takes_a_layout_mode_and_rejects_unknown_ones(self):
        out = os.path.join(self.root, "cli-model")
        self.assertEqual(normalize.main(["normalize.py", self.root, out, "--layout", "figma"]), 0)
        self.assertIn("layout figma", read(os.path.join(out, "index.md")))
        with redirect_stderr(io.StringIO()):
            self.assertEqual(normalize.main(["normalize.py", self.root, out, "--layout", "css"]), 2)


if __name__ == "__main__":
    unittest.main()
