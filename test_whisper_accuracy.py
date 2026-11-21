from faster_whisper import WhisperModel
import json

model = WhisperModel("base", device="cuda", compute_type="float16")
segments, info = model.transcribe("test_clip_audio.wav", task="transcribe", language="hi", beam_size=5, word_timestamps=True)

print(f"Detected language: {info.language} ({info.language_probability:.2f})")
for s in segments:
    print(f"[{s.start:.2f} -> {s.end:.2f}] {s.text}")
    for w in s.words:
        print(f"   ({w.start:.2f} -> {w.end:.2f}) {w.word}")
