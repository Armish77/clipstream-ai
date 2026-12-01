#!/usr/bin/env python3
"""P7(b) audio-event detection prototype — laughter / applause / energy-burst
signals from raw audio, no librosa, no model downloads: ffmpeg decode to
16 kHz mono PCM + numpy spectral analysis (stdlib + numpy only).

What these features are — and are not:
  * ENERGY BURSTS: onsets in the RMS envelope (a robust, well-defined signal).
  * NOISE FRACTION: fraction of frames whose spectrum is noise-like
    (spectral flatness > 0.35). Applause and laughter are both broadband;
    sustained speech is comparatively tonal/harmonic.
  * LAUGHTER SCORE (heuristic proxy): burst density x noise fraction.
    Real laughter is a train of short broadband pulses (~4-6/s); this proxy
    fires on that shape. It is NOT a trained laughter classifier and has
    not been validated against a labelled laughter corpus (none is
    available in this workspace) — scores are reported as proxies.
  * APPLAUSE SCORE (heuristic proxy): sustained noise-like high energy.

Consumers: nlsearch funniest/exciting classes (per-segment span scores) and
the engine's optional event bonus (per-window span scores).
"""
import subprocess
import numpy as np

SR = 16000
FRAME = int(0.05 * SR)   # 50 ms frames
HOP = int(0.025 * SR)    # 25 ms hop


def decode_pcm(path):
    """Decode a media file's audio to float32 mono PCM at 16 kHz."""
    p = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-ac", "1",
                        "-ar", str(SR), "-f", "f32le", "-"],
                       capture_output=True, timeout=300)
    if p.returncode != 0 or not p.stdout:
        raise RuntimeError(f"ffmpeg decode failed for {path}: {p.stderr.decode()[:200]}")
    return np.frombuffer(p.stdout, dtype=np.float32)


def frame_series(pcm):
    """Per-frame (t, rms_db, flatness). Deterministic."""
    n = max(0, (len(pcm) - FRAME) // HOP + 1)
    t = np.arange(n) * HOP / SR
    rms = np.empty(n); flat = np.empty(n)
    win = np.hanning(FRAME).astype(np.float32)
    for k in range(n):
        seg = pcm[k * HOP: k * HOP + FRAME]
        rms[k] = np.sqrt(np.mean(seg ** 2) + 1e-12)
        mag = np.abs(np.fft.rfft(seg * win)) + 1e-9
        flat[k] = np.exp(np.mean(np.log(mag))) / np.mean(mag)
    db = 20 * np.log10(rms + 1e-9)
    return t, db, flat


def _onsets(db, thresh_db=6.0, min_gap_s=0.12):
    """Energy-burst onsets: local rises of >= thresh_db above the preceding
    0.3 s floor, separated by >= min_gap_s."""
    out = []
    hop_s = HOP / SR
    look = max(1, int(0.3 / hop_s)); gap = max(1, int(min_gap_s / hop_s))
    last = -gap
    for k in range(look, len(db)):
        floor = np.min(db[k - look:k])
        if db[k] - floor >= thresh_db and k - last >= gap and db[k] >= np.max(db[max(0, k - 2):k + 1]):
            out.append(k); last = k
    return out


class AudioEvents:
    """Span-queryable event features over one media file."""

    def __init__(self, path):
        pcm = decode_pcm(path)
        self.duration = len(pcm) / SR
        self.t, self.db, self.flat = frame_series(pcm)
        self.onset_idx = _onsets(self.db)
        self.onset_t = self.t[self.onset_idx] if len(self.onset_idx) else np.array([])
        # "Sustained loud" = within 6 dB of the file's own 95th-percentile
        # level. (A median-relative cut fails on uniformly loud files, where
        # nothing exceeds median+10 dB — applause is exactly that shape.)
        self.peak_ref = float(np.percentile(self.db, 95)) if len(self.db) else -60.0

    def span(self, start, end):
        """Event features for [start, end): burst_rate (onsets/s),
        noise_frac, loud_frac, laugh_score, applause_score, peak_db_norm."""
        if end <= start or len(self.t) == 0:
            return {"burst_rate": 0.0, "noise_frac": 0.0, "loud_frac": 0.0,
                    "laugh_score": 0.0, "applause_score": 0.0, "energy_peak": 0.0}
        m = (self.t >= start) & (self.t < end)
        dur = end - start
        bursts = float(np.sum((self.onset_t >= start) & (self.onset_t < end))) / dur
        noise = float(np.mean(self.flat[m] > 0.35)) if m.any() else 0.0
        loud = float(np.mean(self.db[m] > self.peak_ref - 6.0)) if m.any() else 0.0
        laugh = min(1.0, bursts / 3.0) * (0.4 + 0.6 * noise)
        applause = noise * loud
        lo, hi = float(np.min(self.db)), float(np.max(self.db))
        peak = float((np.max(self.db[m]) - lo) / (hi - lo)) if m.any() and hi > lo else 0.0
        return {"burst_rate": round(bursts, 3), "noise_frac": round(noise, 3),
                "loud_frac": round(loud, 3), "laugh_score": round(laugh, 3),
                "applause_score": round(applause, 3), "energy_peak": round(peak, 3)}


def load_events(path, cache=None):
    """Cached constructor: cache is a dict keyed by path (evaluate.py keeps
    one per run; files are small so features are recomputed per process)."""
    if cache is not None and path in cache:
        return cache[path]
    ev = AudioEvents(path)
    if cache is not None:
        cache[path] = ev
    return ev
