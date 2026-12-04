import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout

import yaml

sys.path.insert(0, os.path.dirname(__file__))
import score  # noqa: E402

REFERENCE = {
    "properties": {"colors": {"ink": "#ffffff", "veil": {"hex": "#000000", "alpha": 0.5}, "theme": {"bg": {"modes": {"Dark": "#101010"}}}},
                   "typography": {"title": {"fontFamily": "Inter", "fontWeight": 700, "fontSize": 18, "lineHeight": 24}},
                   "radius": {"card": 12, "chip": [8, 8, 0, 0]}},
    "components": {"card": {"type": "View", "frames": [{"file": "a", "node": "4:3", "size": "1x1", "shows": "card"}],
                            "props": {"background": "$colors.ink", "cornerRadius": "$radius.card"}}},
    "screens": {
        "home": {"frames": [{"file": "a", "node": "1:1", "size": "1x1", "shows": "home"}],
                 "children": {"a": {"use": "card", "dev_note": "call api first"}, "b": {"use": "card"}},
                 "props": {"background": "$colors.ink"}, "dev_note": "tap opens detail"},
        "detail": {"frames": [{"file": "b", "node": "2:1", "size": "1x1", "shows": "detail"}],
                   "states": {"empty": {"frames": [{"file": "c", "node": "2:9", "size": "1x1", "shows": "empty"}]}}}},
    "api": {"start": "call api first"},
    "flows": {"extra": "sections the format does not have are ignored"},
}
OUT = {
    "properties": {"colors": {"white": "#FFFFFF", "other": "#123456", "veil": {"hex": "#000000", "alpha": 0.5}},
                   "typography": {"heading": {"fontFamily": "Inter", "fontWeight": 700, "fontSize": 18}},
                   "radius": {"card": 12, "approx_one": 13}},
    "components": {},
    "screens": {
        "home": {"frames": [{"file": "a", "node": "1:1", "size": "1x1", "shows": "home"}],
                 "children": {"a": {"use": "card", "props": {"width": 100, "color": "#FFFFFF"}}},
                 "props": {"background": "$colors.white", "height": {"value": 40, "approx": True}}}},
    "api": {"start": "call api first"},
}


def folder(spec):
    path = tempfile.mkdtemp()
    with open(os.path.join(path, "spec.yaml"), "w", encoding="utf-8") as handle:
        yaml.safe_dump(spec, handle)
    return path


class ScoreTest(unittest.TestCase):
    def setUp(self):
        self.out, self.reference = folder(OUT), folder(REFERENCE)
        self.result = score.score(self.out, self.reference)

    def test_frame_coverage_counts_reference_frame_nodes_found_in_out_frames(self):
        self.assertEqual(self.result["frames"], {"reference": 4, "found": 1, "coverage": 0.25, "missing": ["2:1", "2:9", "4:3"]})

    def test_colour_typography_and_radius_overlap_compare_exact_values(self):
        self.assertEqual(self.result["colors"], {"reference": 3, "out": 3, "shared": 2, "recall": 0.667, "precision": 0.667})
        self.assertEqual(self.result["typography"]["shared"], 1)
        self.assertEqual(self.result["radius"], {"reference": 2, "out": 2, "shared": 1, "recall": 0.5, "precision": 0.5})

    def test_counts_screens_components_use_approx_and_dev_notes(self):
        self.assertEqual(self.result["counts"]["out"], {"screens": 1, "components": 0, "use": 1, "approx": 1, "dev_notes": 0})
        self.assertEqual(self.result["counts"]["reference"], {"screens": 2, "components": 1, "use": 2, "approx": 0, "dev_notes": 2})

    def test_literal_ratio_counts_prop_values_that_are_not_refs(self):
        self.assertEqual(self.result["literals"]["out"], {"literal": 3, "ref": 1, "ratio": 0.75})
        self.assertEqual(self.result["literals"]["reference"], {"literal": 0, "ref": 3, "ratio": 0.0})

    def test_a_reference_dev_note_counts_as_held_when_the_spec_has_its_words_in_a_dev_note_or_api(self):
        self.assertEqual(self.result["notes"], {"reference": 2, "held": 1})

    def test_frames_option_keeps_only_entries_showing_those_nodes(self):
        result = score.score(self.out, self.reference, frozenset({"2:9"}))
        self.assertEqual(result["frames"]["reference"], 2)
        self.assertEqual(result["counts"]["reference"]["screens"], 1)
        self.assertEqual(result["counts"]["out"]["screens"], 0)

    def test_cli_prints_json(self):
        buffer = io.StringIO()
        with redirect_stdout(buffer):
            self.assertEqual(score.main(["score.py", self.out, self.reference, "--frames", "1:1"]), 0)
        self.assertEqual(json.loads(buffer.getvalue())["frames"]["coverage"], 1.0)


if __name__ == "__main__":
    unittest.main()


class WeightTest(unittest.TestCase):
    def test_a_weight_written_as_a_number_or_a_name_is_the_same_weight(self):
        for name, number in (("semibold", 600), ("Semi Bold", 600), ("Regular", 400), ("bold", 700), (500, 500)):
            self.assertEqual(score.weight(name), number)
