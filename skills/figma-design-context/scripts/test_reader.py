import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

sys.path.insert(0, os.path.dirname(__file__))
import reader  # noqa: E402
from export_fixture import make_export, write  # noqa: E402


def line_of(text, start):
    return next(line for line in text.splitlines() if line.strip().startswith(start))


class BaseExportTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        make_export(self.root)

    def test_overview_states_file_scope_annotations_and_note_label(self):
        out = reader.overview(self.root)
        self.assertIn("file: Sample", out)
        self.assertIn("scope: file  annotations: read  note label: Note", out)

    def test_overview_lists_canvas_items_with_screens_marked_and_described(self):
        out = reader.overview(self.root)
        self.assertIn('  1:1 SCREEN "Home" 0,0 390x844 screens/1-1.png\n    uses: Button | text: Welcome', out)
        self.assertIn('  3:1 GROUP "Group 7" 0,900 300x80', out)

    def test_overview_gives_each_note_its_text_word_for_word_and_the_nearest_screens(self):
        out = reader.overview(self.root)
        self.assertIn("text: Note : call start api\n          then open detail", out)
        self.assertIn('nearest: 56px below 1:1 "Home", 208px left of 2:1 "Detail"', out)

    def test_overview_resolves_reactions_and_starts_to_screens(self):
        out = reader.overview(self.root)
        self.assertIn("1:1 / 1:3 ON_CLICK NODE -> 2:1 (screen 2:1)", out)
        self.assertIn('start "Main" at 1:1 (screen 1:1)', out)

    def test_overview_counts_component_instances_and_their_screens(self):
        self.assertIn('5:1 "Button" local ×1 in 1: 1:1', reader.overview(self.root))

    def test_a_folder_that_is_not_an_export_is_refused_with_a_reason(self):
        empty = tempfile.mkdtemp()
        with self.assertRaises(reader.NotAnExport) as caught:
            reader.overview(empty)
        self.assertIn("no manifest.json", str(caught.exception))
        write(self.root, "manifest.json", {"format": "something-else"})
        with self.assertRaises(reader.NotAnExport) as caught:
            reader.overview(self.root)
        self.assertIn("something-else", str(caught.exception))

    def test_cli_exits_1_on_a_refused_folder_or_unknown_id_and_2_on_bad_usage(self):
        with redirect_stderr(io.StringIO()) as err:
            self.assertEqual(reader.main(["reader.py", "overview", tempfile.mkdtemp()]), 1)
            self.assertEqual(reader.main(["reader.py", "outline", self.root, "404:1"]), 1)
            self.assertEqual(reader.main(["reader.py", "outlines", self.root]), 2)
        self.assertIn("404:1 is neither a screen", err.getvalue())
        with redirect_stdout(io.StringIO()) as out:
            self.assertEqual(reader.main(["reader.py", "tokens", self.root]), 0)
        self.assertIn("## Styles", out.getvalue())

    def test_outline_names_styles_variables_components_overrides_icons_and_images(self):
        out = reader.outline(self.root, "1:1")
        self.assertIn('1:2 TEXT "Title" 200x30 at 16,60 text="Welcome" fills=$var.ink opacity=$var.ink', out)
        self.assertIn('1:3 INSTANCE of Button (5:1) "Start" 120x44 at 16,700', out)
        self.assertIn('    override 5:2: text="Start"', out)
        self.assertIn("svg=icons/1-4.svg", out)
        self.assertIn("fills=image=images/abc123.png FILL", out)

    def test_outline_of_a_component_shows_its_own_layers(self):
        out = reader.outline(self.root, "5:1")
        self.assertIn('component 5:1 "Button"', out)
        self.assertIn('5:1 COMPONENT "Button" 120x44 at 0,0 cornerRadius=12 fillStyle=$style.Brand#S:fill', out)
        self.assertIn('  5:2 TEXT "Label" 100x20 at 10,12 text="Go" textStyle=$style.Body | centeredX centeredY '
                      'left=10 right=10 top=12 bottom=12', out)

    def test_outline_measures_fill_and_edge_distances(self):
        hero = line_of(reader.outline(self.root, "1:1"), "1:5 ")
        self.assertTrue(hero.endswith("| centeredX fillsWidth left=0 right=0 top=100 bottom=544"), hero)


class ExtendedExportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp()
        make_export(cls.root, extended=True)
        cls.overview = reader.overview(cls.root)
        cls.tokens = reader.tokens(cls.root)
        cls.cards = reader.outline(cls.root, "4:1")

    # overview

    def test_notes_get_nearest_screens_on_their_own_page_only(self):
        note = self.overview.split("3:1 note_group", 1)[1].splitlines()[1]
        self.assertIn('56px below 1:1 "Home"', note)
        self.assertNotIn("9:1", note)

    def test_canvas_lines_name_the_nearest_screen_at_each_end(self):
        self.assertIn('8:1 LINE "Line 3" 395,400 100x0 ends: 5px right of 1:1 / 5px left of 2:1', self.overview)

    def test_screens_sharing_a_frame_name_are_stated(self):
        self.assertIn('"Cards": 4:1, 40:1', self.overview)

    def test_reactions_resolve_to_the_screen_holding_the_destination(self):
        self.assertIn("6:1 / 6:9 ON_CLICK NODE -> 4:5 (screen 4:1)", self.overview)

    # outline

    def test_outline_states_centering_and_edge_distances_in_the_parent(self):
        self.assertIn("| centeredX centeredY left=145 right=145 top=372 bottom=372", line_of(self.cards, "4:10 "))
        self.assertIn("| centeredX left=16 right=16 top=800 bottom=40", line_of(self.cards, "4:11 "))
        self.assertIn("| left=330 right=20 top=20 bottom=804", line_of(self.cards, "4:9 "))
        self.assertIn("| left=350 right=20 top=370 bottom=10", line_of(self.cards, "4:8 "))

    def test_group_children_are_measured_from_the_groups_box(self):
        self.assertIn("| left=10 right=30 top=10 bottom=30", line_of(self.cards, "4:14 "))

    def test_outline_keeps_figma_layout_fields_and_variable_bound_spacing(self):
        line = line_of(self.cards, "4:2 ")
        for expected in ("layoutMode=VERTICAL", "itemSpacing=$var.gap", "paddingTop=12", "primaryAxisAlignItems=SPACE_BETWEEN"):
            self.assertIn(expected, line)
        self.assertIn("layoutPositioning=ABSOLUTE constraints=MAX,MAX", line_of(self.cards, "4:8 "))
        self.assertIn("layoutSizingHorizontal=FILL layoutSizingVertical=HUG", line_of(self.cards, "4:3 "))

    def test_outline_prints_text_with_its_font_settings_and_colour(self):
        self.assertIn('text="First card" font="Inter Bold" weight=700 size=18 lh=24px ls=-0.43px color=#222222',
                      line_of(self.cards, "4:5 "))

    def test_rotated_layer_keeps_figma_box_and_adds_a_computed_bounding_box(self):
        tilt = line_of(reader.outline(self.root, "6:1"), "6:10 ")
        self.assertIn('6:10 RECTANGLE "Tilt" 40x20 at 100,100 rotation=90 bbox(computed)=20x40 at 100,60', tilt)
        self.assertIn("| left=100 right=270 top=60 bottom=744", tilt)

    def test_icons_that_differ_only_by_their_own_layer_id_print_as_one_file(self):
        self.assertIn("svg=icons/4-15.svg", line_of(reader.outline(self.root, "6:1"), "6:9 "))

    # diff

    def test_diff_of_two_same_named_screens_shows_the_text_change_and_the_added_layer(self):
        out = reader.diff(self.root, "4:1", "40:1")
        self.assertIn("size: 1 changed fields (1 text) on 1 layers, +1 subtrees (1 layers), -0 subtrees (0 layers)", out)
        self.assertIn('~ 40:5 "title" (A 4:5) text: "First card" -> "Other card"', out)
        self.assertIn("+ 40:16 under 40:1 (1 layers):\n    40:16 RECTANGLE \"Extra\" 390x24 at 0,820", out)

    def test_diff_reports_changed_properties_added_and_removed_subtrees(self):
        ex = reader.open_export(self.root)
        base = reader.tree_of(ex, "4:1")
        member = json.loads(json.dumps(base))
        member["children"][1]["fills"] = [{"type": "SOLID", "color": "#ABCDEF"}]
        member["children"].insert(0, {"id": "99:1", "name": "New", "type": "FRAME", "x": 0, "y": 0, "width": 10, "height": 10,
                                      "children": [{"id": "99:2", "name": "Dot", "type": "ELLIPSE", "x": 0, "y": 0, "width": 2, "height": 2}]})
        del member["children"][-1]
        found = reader.changes(base, member, ex, {})
        self.assertIn(("change", "4:9", "fills", None, "#ABCDEF"),
                      {(c["kind"], c["b"]["id"], c["field"], c["old"], c["new"]) for c in found if c["kind"] == "change"})
        self.assertEqual({(c["kind"], c["node"]["id"]) for c in found if c["kind"] != "change"}, {("added", "99:1"), ("removed", "4:15")})

    def test_diff_matches_renamed_twins_by_structure_and_treats_id_only_icon_changes_as_equal(self):
        ex = reader.open_export(self.root)
        base = reader.tree_of(ex, "4:1")
        member = json.loads(json.dumps(base))
        member["children"][-1]["svg"] = "icons/6-9.svg"
        member["children"][-2]["name"] = "Grp 2"
        self.assertEqual(reader.changes(base, member, ex, {}), [])

    # tokens

    def test_tokens_list_styles_and_variables_with_values_per_mode_name(self):
        self.assertIn('$style.Body  TEXT  {"fontFamily":"Inter","fontStyle":"Regular","fontSize":16}', self.tokens)
        self.assertIn('$var.ink  COLOR  "Theme"  {"Dark":"#FFFFFF"}', self.tokens)

    def test_styles_sharing_a_name_get_distinct_refs(self):
        self.assertIn("$style.Brand#S:fill  PAINT", self.tokens)
        self.assertIn("$style.Brand#12:3  PAINT", self.tokens)

    def test_raw_values_used_three_times_keep_exact_values_counts_and_examples(self):
        for expected in ("×3  #3366FF@0.5  e.g. 4:4, 40:4, 6:4", '×3  "Inter Bold" weight=700 size=18 lh=24px ls=-0.43px',
                         "×4  12  e.g.", "×8  12  e.g. 4:2, 40:2", "×3  1  e.g.",
                         '×3  {"type":"DROP_SHADOW","radius":4,"color":"#000000","opacity":0.16,"offset":{"x":0,"y":4}}',
                         '×3  {"type":"BACKGROUND_BLUR","radius":20}'):
            self.assertIn(expected, self.tokens)

    def test_raw_values_used_fewer_than_three_times_or_bound_are_left_out(self):
        self.assertNotIn("#101010", self.tokens)
        self.assertNotIn("  #FFFFFF  e.g.", self.tokens)
        self.assertNotIn("×1  16", self.tokens)

    def test_every_visible_gradient_appears_even_when_used_once(self):
        gradients = self.tokens.split("### gradient", 1)[1].split("###", 1)[0]
        self.assertIn('×1  {"type":"GRADIENT_LINEAR","stops":[{"position":0,"color":"#FF0000"}', gradients)
        self.assertNotIn('"stops":[]', gradients)


if __name__ == "__main__":
    unittest.main()
