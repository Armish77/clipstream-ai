#!/usr/bin/env python3
"""Tests: result schema, unsupported behaviour, hit-rule math, determinism.
Run: /home/hatch/wenv/bin/python -m unittest test_nlsearch -v  (stdlib only)"""
import json, os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from nlsearch import search, is_hit, classify, load_segments

HERE = os.path.dirname(os.path.abspath(__file__))
SEGS = json.load(open(os.path.join(HERE, "transcripts", "nasa.json")))["segments"]


class TestSchema(unittest.TestCase):
    def test_ok_schema(self):
        out = search("What is she afraid of?", SEGS, use_energy=False)
        self.assertEqual(out["status"], "ok")
        self.assertIn("class", out)
        for r in out["results"]:
            for k in ("start", "end", "text", "score", "signals"):
                self.assertIn(k, r)
            self.assertLessEqual(r["start"], r["end"])
            self.assertIsInstance(r["signals"], list)

    def test_scores_sorted_desc(self):
        out = search("best advice", SEGS, use_energy=False)
        scores = [r["score"] for r in out["all_scores"]]
        self.assertEqual(scores, sorted(scores, reverse=True))


class TestUnsupported(unittest.TestCase):
    def test_visual_only_refused(self):
        out = search("Find the moment the space station model is visible on screen",
                     SEGS, use_energy=False)
        self.assertEqual(out["status"], "unsupported")
        self.assertEqual(out["results"], [])
        self.assertTrue(out["reason"])

    def test_price_tag_refused(self):
        mall = json.load(open(os.path.join(HERE, "transcripts", "mall.json")))["segments"]
        out = search("Find the moment the price tag is shown on screen", mall, use_energy=False)
        self.assertEqual(out["status"], "unsupported")

    def test_textual_query_not_refused(self):
        out = search("What superpower would she choose?", SEGS, use_energy=False)
        self.assertEqual(out["status"], "ok")
        self.assertTrue(out["results"])


class TestHitRule(unittest.TestCase):
    def test_full_overlap(self):
        self.assertTrue(is_hit({"start": 10, "end": 20}, [{"start": 12, "end": 18}]))

    def test_half_overlap_boundary(self):
        # overlap 5 of min-length 10 = 0.5 -> hit
        self.assertTrue(is_hit({"start": 0, "end": 10}, [{"start": 5, "end": 15}]))

    def test_start_within_3s(self):
        self.assertTrue(is_hit({"start": 12.9, "end": 14.0}, [{"start": 10, "end": 30}]))

    def test_clear_miss(self):
        self.assertFalse(is_hit({"start": 40, "end": 45}, [{"start": 10, "end": 20}]))

    def test_small_overlap_miss(self):
        # overlap 2 of min 10 = 0.2, start distance 8 -> miss
        self.assertFalse(is_hit({"start": 18, "end": 28}, [{"start": 10, "end": 20}]))


class TestDeterminism(unittest.TestCase):
    def test_same_input_same_output(self):
        a = search("Find the funniest moment", SEGS, use_energy=False)
        b = search("Find the funniest moment", SEGS, use_energy=False)
        self.assertEqual(a["results"], b["results"])
        self.assertEqual(a["class"], b["class"])

    def test_classify(self):
        self.assertEqual(classify("Find the best advice"), "advice")
        self.assertEqual(classify("strongest opening hook"), "hook")
        self.assertEqual(classify("What is she afraid of?"), "topic_question")


if __name__ == "__main__":
    unittest.main()
