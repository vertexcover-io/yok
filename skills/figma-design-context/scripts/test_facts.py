import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import facts  # noqa: E402
from export_fixture import make_export, write  # noqa: E402


class FactsTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        make_export(self.root)

    def test_index_lists_every_screen_with_its_image_components_and_text(self):
        out = facts.index(self.root)
        self.assertIn('1:1  "Home"  390x844  page 0:1  section None  png screens/1-1.png', out)
        self.assertIn("components: Button", out)
        self.assertIn("text: Welcome", out)
        self.assertIn('2:1  "Detail"', out)

    def test_index_gives_each_note_its_text_word_for_word_and_the_nearest_screens(self):
        out = facts.index(self.root)
        self.assertIn("text: Note : call start api\n          then open detail", out)
        self.assertIn('nearest: 56px below 1:1 "Home", 208px left of 2:1 "Detail"', out)

    def test_index_names_the_note_label(self):
        self.assertIn("note label: Note", facts.index(self.root))

    def test_a_folder_that_is_not_an_export_is_refused_with_a_reason(self):
        empty = tempfile.mkdtemp()
        with self.assertRaises(facts.NotAnExport) as caught:
            facts.index(empty)
        self.assertIn("no manifest.json", str(caught.exception))
        write(self.root, "manifest.json", {"format": "something-else"})
        with self.assertRaises(facts.NotAnExport) as caught:
            facts.index(self.root)
        self.assertIn("something-else", str(caught.exception))

    def test_index_lists_prototype_links_and_canvas_items(self):
        out = facts.index(self.root)
        self.assertIn("1:1 / 1:3  ON_CLICK -> ['2:1']", out)
        self.assertIn('3:1  GROUP  "Group 7"  0,900  300x80', out)

    def test_node_outline_names_styles_variables_components_and_overrides(self):
        out = facts.node(self.root, "1:1")
        self.assertIn('opacity=var "ink"', out)
        self.assertIn('fills=[{"type":"SOLID","color":"#FFFFFF","boundVariables":{"color":"var ink"}}]', out)
        self.assertIn('instance of "Button" (5:1)', out)
        self.assertIn('overrides=[{"id":"I1:3;5:2","fields":{"characters":"Start"}}]', out)
        self.assertIn("svg=icons/1-4.svg", out)
        self.assertIn("image=images/abc123.png", out)

    def test_node_reads_a_component_by_its_id(self):
        out = facts.node(self.root, "5:1")
        self.assertIn('fill=style "Brand"', out)
        self.assertIn('text="Go"', out)

    def test_styles_lists_styles_and_each_variable_per_mode(self):
        out = facts.styles_and_variables(self.root)
        self.assertIn('S:fill  PAINT  "Brand"', out)
        self.assertIn('V:ink  "Theme"  "ink"  {"Dark":"#FFFFFF"}', out)


if __name__ == "__main__":
    unittest.main()
