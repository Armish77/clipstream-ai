#!/usr/bin/env python3
"""P7(b) audio-event tests on SYNTHETIC signals with known shapes:
pulsed broadband noise (laughter-shaped), sustained broadband noise
(applause-shaped), and a pure tone (tonal/speech-shaped control).
Run: /home/hatch/wenv/bin/python -m unittest test_audio_events -v"""
import os, sys, tempfile, unittest, wave
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from audio_events import AudioEvents, SR

rng = np.random.default_rng(7)


def write_wav(path, samples):
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((np.clip(samples, -1, 1) * 32767).astype(np.int16).tobytes())


def pulsed_noise(dur=6.0, rate=5.0):
    """Trains of 80 ms noise bursts at `rate` pulses/s over quiet — laughter-shaped."""
    x = rng.normal(0, 0.01, int(dur * SR)).astype(np.float32)
    period = int(SR / rate); blen = int(0.08 * SR)
    for s in range(0, len(x) - blen, period):
        x[s:s + blen] += rng.normal(0, 0.5, blen).astype(np.float32)
    return x


def sustained_noise(dur=6.0):
    return rng.normal(0, 0.4, int(dur * SR)).astype(np.float32)


def tone(dur=6.0):
    t = np.arange(int(dur * SR)) / SR
    return (0.4 * np.sin(2 * np.pi * 220 * t) + 0.2 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)


class TestAudioEvents(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp()
        cls.paths = {}
        for name, sig in (("pulsed", pulsed_noise()), ("sustained", sustained_noise()), ("tone", tone())):
            p = os.path.join(cls.dir, name + ".wav")
            write_wav(p, sig); cls.paths[name] = p
        cls.ev = {k: AudioEvents(v) for k, v in cls.paths.items()}

    def test_laugh_proxy_prefers_pulsed_noise(self):
        lp = self.ev["pulsed"].span(0.5, 5.5)["laugh_score"]
        lt = self.ev["tone"].span(0.5, 5.5)["laugh_score"]
        self.assertGreater(lp, lt)
        self.assertGreater(lp, 0.2)

    def test_applause_proxy_prefers_sustained_noise(self):
        ap = self.ev["sustained"].span(0.5, 5.5)["applause_score"]
        at = self.ev["tone"].span(0.5, 5.5)["applause_score"]
        self.assertGreater(ap, at)
        self.assertGreater(ap, 0.3)

    def test_tone_is_not_noisy(self):
        self.assertLess(self.ev["tone"].span(0.5, 5.5)["noise_frac"], 0.2)
        self.assertGreater(self.ev["sustained"].span(0.5, 5.5)["noise_frac"], 0.6)

    def test_burst_rate_ordering(self):
        self.assertGreater(self.ev["pulsed"].span(0.5, 5.5)["burst_rate"],
                           self.ev["tone"].span(0.5, 5.5)["burst_rate"])

    def test_empty_span_is_zero(self):
        z = self.ev["tone"].span(3.0, 3.0)
        self.assertEqual(z["laugh_score"], 0.0)

    def test_determinism(self):
        a = self.ev["pulsed"].span(1.0, 4.0)
        b = AudioEvents(self.paths["pulsed"]).span(1.0, 4.0)
        self.assertEqual(a, b)


if __name__ == "__main__":
    unittest.main()
