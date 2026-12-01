import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import engine
from features import sentences, is_question, is_answer, answer_index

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

# Punctuation-less Hinglish dialogue: Whisper fragments with NO terminal
# punctuation at all — the exact shape that defeated the pre-D1 payoff rule.
HINGLISH = [(0.0, "Ye wala top dikhao zara"), (3.0, "Ye lo ye pink wala hai"),
            (6.0, "Iska price kitna hai"), (8.5, "Ye sirf saat sau ka hai"),
            (11.0, "Tumhe konsa colour chahiye"), (13.5, "Mujhe pink wala chahiye"),
            (16.0, "Pakka yehi final hai"), (18.0, "Haan bilkul yehi final hai"),
            (20.5, "Chalo phir bill bana do iska"), (23.0, "Do minute rukho main lati hu"),
            (26.0, "Aur kuch chahiye tumhe"), (28.0, "Nahi bas yehi kaafi hai"),
            (30.5, "Theek hai phir chalte hai"), (32.5, "Aaj maza aa gaya shopping me")]

class TestQuestionAnswer(unittest.TestCase):
    def test_question_detection_without_punctuation(self):
        sents = sentences(mkcues(HINGLISH))
        self.assertTrue(is_question(sents[2]))   # "Iska price kitna hai"
        self.assertTrue(is_question(sents[4]))   # "Tumhe konsa colour chahiye"
        # Known miss, documented: "Aur kuch chahiye tumhe" (idx 10) IS a spoken
        # question but carries no interrogative marker word, so it is not detected.
        self.assertFalse(is_question(sents[10]))
        self.assertFalse(is_question(sents[1]))  # plain statement
        self.assertFalse(is_question(sents[13]))

    def test_answer_detection(self):
        sents = sentences(mkcues(HINGLISH))
        self.assertEqual(answer_index(sents, 2), 3)   # price question -> price answer (number)
        self.assertEqual(answer_index(sents, 4), 5)   # konsa colour -> pink wala (echo 'pink'/'wala')
        self.assertEqual(answer_index(sents, 6), 7)   # pakka final -> haan bilkul
        self.assertIsNone(answer_index(sents, 13))    # last sentence: no following turn

    def test_question_is_not_its_own_answer(self):
        sents = sentences(mkcues(HINGLISH))
        self.assertFalse(is_answer(sents[4], sents[2]))

    def test_refine_extends_end_to_unpunctuated_answer(self):
        sents = sentences(mkcues(HINGLISH))
        # candidate window ending exactly on the colour question (idx 4)
        c = {"i": 0, "j": 4, "start": sents[0]["start"], "end": sents[4]["end"]}
        r = engine.refine(c, sents, 40.0)
        self.assertGreaterEqual(r["j"], 5)  # answer sentence included
        self.assertEqual(r["end"], sents[r["j"]]["end"])

    def test_refine_trims_dangling_question_with_no_answer(self):
        sents = sentences(mkcues(HINGLISH))
        # window ending on the LAST exchange's question is impossible (idx 10
        # has an answer); use a transcript cut right after a question instead
        cues = mkcues(HINGLISH[:10] + [(26.0, "Tumhe konsa colour chahiye")])  # ends on a question, no answer follows
        s2 = sentences(cues)
        c = {"i": 0, "j": len(s2) - 1, "start": s2[0]["start"], "end": s2[-1]["end"]}
        r = engine.refine(c, s2, 40.0)
        self.assertFalse(is_question(s2[r["j"]]))

    def test_engine_top_pick_never_ends_on_unanswered_question(self):
        cues = mkcues(HINGLISH)
        res = engine.run(cues, 40.0, [], None, arch="A")
        sents = sentences(cues)
        self.assertTrue(res["clips"])
        for cl in res["clips"]:
            last = sents[cl["j"]]
            if is_question(last):
                ai = answer_index(sents, cl["j"])
                self.assertIsNotNone(ai)
                self.assertLessEqual(ai, cl["j"])

    def test_answered_window_scores_higher_qa(self):
        sents = sentences(mkcues(HINGLISH))
        import numpy as np
        from features import tfidf_vectors
        V = tfidf_vectors([s["text"] for s in sents]); cen = V.mean(axis=0)
        import engine as E
        full = {"i": 2, "j": 5, "start": sents[2]["start"], "end": sents[5]["end"]}
        cut = {"i": 2, "j": 4, "start": sents[2]["start"], "end": sents[4]["end"]}
        f_full = E._win_feats(full, sents, V, cen, [], None, {})
        f_cut = E._win_feats(cut, sents, V, cen, [], None, {})
        self.assertGreater(f_full["qa"], f_cut["qa"])
        self.assertEqual(f_cut["dangle"], 1.0)
        self.assertEqual(f_full["dangle"], 0.0)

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
