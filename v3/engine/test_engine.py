import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import engine
from features import sentences

def mkcues(spec):
    cues = []
    for start, text in spec:
        toks = text.split()
        words = [{"text": t, "start": start + i * 0.4, "end": start + (i + 1) * 0.4} for i, t in enumerate(toks)]
        cues.append({"start": start, "end": start + len(toks) * 0.4, "text": text, "words": words})
    return cues

QA = [(0.0, "What is the secret of gravity?"), (3.0, "It pulls everything down toward earth."),
      (6.0, "Why does the moon stay up?"), (9.0, "Because it keeps falling around the planet forever."),
      (13.0, "How do rockets escape that pull?"), (16.0, "They burn fuel fast enough to reach orbital speed today."),
      (20.0, "What happens if they slow down?"), (23.0, "Then gravity wins and they fall back to earth again."),
      (27.0, "Imagine standing on the moon right now."), (30.0, "You would weigh far less than on earth here."),
      (34.0, "But the mass stays exactly the same always."), (37.0, "That is the truth nobody explains in school properly.")]
VLOG = [(0.0, "Take this one."), (2.0, "No wait that colour."), (4.0, "Look at this bright shirt now."),
        (6.5, "Are you mad?"), (8.5, "Yes it is good."), (10.5, "What do you want?"),
        (12.5, "I want something pink today."), (15.0, "See this one here."), (17.0, "Don't waste my money please."),
        (20.0, "This is a gym shirt."), (22.0, "Fine take the bright one."), (24.5, "Look how nice it looks now."),
        (27.0, "Try the blue one also."), (29.5, "This fits much better here."), (32.0, "Okay pack this one up."),
        (34.5, "And that red one too."), (37.0, "Done lets go home now.")]

class TestCandidates(unittest.TestCase):
    def test_candidates_sentence_aligned(self):
        cues = mkcues(QA); sents = sentences(cues)
        cands = engine.candidates(sents, 40.0, 30)
        self.assertTrue(cands)
        starts = {s["start"] for s in sents}; ends = {s["end"] for s in sents}
        for c in cands:
            self.assertIn(c["start"], starts); self.assertIn(c["end"], ends)
            self.assertGreaterEqual(c["end"] - c["start"], 15)

    def test_no_midword_boundaries(self):
        cues = mkcues(QA)
        res = engine.run(cues, 40.0, [], None, arch="A")
        ws = {round(w["start"], 2) for c in cues for w in c["words"]}
        we = {round(w["end"], 2) for c in cues for w in c["words"]}
        self.assertTrue(res["clips"])
        for cl in res["clips"]:
            self.assertIn(round(cl["start"], 2), ws); self.assertIn(round(cl["end"], 2), we)

    def test_determinism(self):
        cues = mkcues(QA)
        r1 = engine.run(cues, 40.0, [], None, arch="A")
        r2 = engine.run(cues, 40.0, [], None, arch="A")
        self.assertEqual([(c["start"], c["end"], c["score"]) for c in r1["clips"]],
                         [(c["start"], c["end"], c["score"]) for c in r2["clips"]])

    def test_genre_switching(self):
        g1, _ = engine.detect_genre(sentences(mkcues(QA)), None)
        g2, _ = engine.detect_genre(sentences(mkcues(VLOG)), None)
        self.assertEqual(g1, "explainer"); self.assertEqual(g2, "vlog")
        self.assertNotEqual(engine.GENRES[g1]["w"], engine.GENRES[g2]["w"])
        self.assertNotEqual(engine.GENRES[g1]["win"], engine.GENRES[g2]["win"])

    def test_genre_changes_selection(self):
        cues = mkcues(QA)
        a = engine.run(cues, 40.0, [], None, arch="A", genre="explainer")
        b = engine.run(cues, 40.0, [], None, arch="A", genre="podcast")
        self.assertNotEqual([(c["start"], c["end"]) for c in a["clips"]],
                            [(c["start"], c["end"]) for c in b["clips"]])

    def test_montage_qa_is_explainer_not_vlog(self):
        vis = [{"t": float(i * 2), "cut": 0.9, "faces": 1} for i in range(20)]
        g, _ = engine.detect_genre(sentences(mkcues(QA)), vis)
        self.assertEqual(g, "explainer")

    def test_no_overlap(self):
        cues = mkcues(QA)
        res = engine.run(cues, 40.0, [], None, arch="B")
        cl = res["clips"]
        for i in range(len(cl)):
            for j in range(i + 1, len(cl)):
                self.assertLessEqual(min(cl[i]["end"], cl[j]["end"]) - max(cl[i]["start"], cl[j]["start"]), 2.0)

if __name__ == "__main__":
    unittest.main(verbosity=2)
