import os
import shutil
import sys
import tempfile
import unittest

import yaml

sys.path.insert(0, os.path.dirname(__file__))
import check_spec  # noqa: E402
from export_fixture import make_export  # noqa: E402

NOTE = "Dev_Note : call start api\nthen open detail"


def good_spec():
    return {
        "meta": {"figma_file": "Sample", "left_out": []},
        "conventions": {"units": "pt"},
        "properties": {"colors": {"brand": "#3366FF", "ink": "#FFFFFF"}},
        "assets": {"icons": {"arrow": {"file": "assets/icons/arrow.svg", "size": [24, 24]}}, "images": {}},
        "components": {"PrimaryButton": {"type": "button", "props": {"backgroundColor": "$colors.brand"}}},
        "screens": {
            "HomeScreen": {
                "figma": {"name": "Home", "node": "1:1"},
                "frames": [{"file": "screens/home.png", "node": "1:1", "size": [390, 844], "shows": "Home"}],
                "children": {"start": {"use": "PrimaryButton"}, "arrow": {"type": "image", "props": {"image": "$icons.arrow"}}},
            },
            "DetailScreen": {
                "figma": {"name": "Detail", "node": "2:1"},
                "frames": [{"file": "screens/detail.png", "node": "2:1", "size": [390, 844], "shows": "Detail"}],
            },
        },
        "notes": [{"id": "3:1", "kind": "dev_note_group", "on": "HomeScreen", "because": "beside it", "text": NOTE}],
        "open_questions": [],
    }


class CheckSpecTest(unittest.TestCase):
    def setUp(self):
        self.export = tempfile.mkdtemp()
        make_export(self.export)
        self.out = tempfile.mkdtemp()
        for path in ("screens/home.png", "screens/detail.png", "assets/icons/arrow.svg"):
            os.makedirs(os.path.join(self.out, os.path.dirname(path)), exist_ok=True)
            with open(os.path.join(self.out, path), "wb") as handle:
                handle.write(b"x")

    def tearDown(self):
        shutil.rmtree(self.export)
        shutil.rmtree(self.out)

    def write(self, spec):
        with open(os.path.join(self.out, "spec.yaml"), "w", encoding="utf-8") as handle:
            yaml.safe_dump(spec, handle, allow_unicode=True)

    def test_a_complete_folder_passes(self):
        self.write(good_spec())
        self.assertEqual(check_spec.check(self.out, self.export), [])

    def test_a_reference_or_use_that_names_nothing_is_reported(self):
        spec = good_spec()
        spec["components"]["PrimaryButton"]["props"]["backgroundColor"] = "$colors.missing"
        spec["screens"]["HomeScreen"]["children"]["start"]["use"] = "Ghost"
        self.write(spec)
        problems = check_spec.check(self.out, self.export)
        self.assertIn("$colors.missing: no such entry", problems)
        self.assertTrue(any("use `Ghost` names no component" in p for p in problems))

    def test_a_screen_in_no_frames_list_and_not_left_out_is_reported(self):
        spec = good_spec()
        del spec["screens"]["DetailScreen"]
        os.remove(os.path.join(self.out, "screens/detail.png"))
        self.write(spec)
        self.assertEqual(check_spec.check(self.out, self.export),
                         ['screen 2:1 "Detail" is in no frames list and not in meta.left_out'])
        spec["meta"]["left_out"] = [{"node": "2:1", "because": "duplicate"}]
        self.write(spec)
        self.assertEqual(check_spec.check(self.out, self.export), [])

    def test_a_note_missing_or_reworded_is_reported(self):
        spec = good_spec()
        spec["notes"][0]["text"] = "call start api"
        self.write(spec)
        self.assertEqual(check_spec.check(self.out, self.export), ["note 3:1: text differs from the export"])
        spec["notes"] = []
        self.write(spec)
        self.assertEqual(check_spec.check(self.out, self.export), ["note 3:1 is not in spec.yaml notes"])

    def test_a_file_no_entry_names_and_an_entry_with_no_file_are_reported(self):
        spec = good_spec()
        spec["assets"]["icons"]["extra"] = {"file": "assets/icons/extra.svg", "size": [1, 1]}
        with open(os.path.join(self.out, "screens/stray.png"), "wb") as handle:
            handle.write(b"x")
        self.write(spec)
        problems = check_spec.check(self.out, self.export)
        self.assertIn("assets.icons.extra: assets/icons/extra.svg is missing", problems)
        self.assertIn("screens/stray.png is in no frames list", problems)

    def test_a_missing_section_and_unloadable_yaml_are_reported(self):
        spec = good_spec()
        del spec["open_questions"]
        self.write(spec)
        self.assertEqual(check_spec.check(self.out, self.export), ["spec.yaml has no `open_questions` section"])
        with open(os.path.join(self.out, "spec.yaml"), "w", encoding="utf-8") as handle:
            handle.write("a: [unclosed")
        self.assertTrue(check_spec.check(self.out, self.export)[0].startswith("spec.yaml does not load"))


if __name__ == "__main__":
    unittest.main()
