from faster_whisper import WhisperModel

model = WhisperModel("base", device="cpu", compute_type="int8", cpu_threads=6)
segments, info = model.transcribe(
    "test_clip_audio.wav",
    task="transcribe",
    language="hi",
    vad_filter=True,
    vad_parameters=dict(min_silence_duration_ms=400),
    beam_size=5,
    word_timestamps=True
)

print(f"Detected: {info.language}")
for s in segments:
    print(f"[{s.start:.2f}s -> {s.end:.2f}s]: {s.text}")
    for w in s.words[:4]:
        print(f"   ({w.start:.2f}s -> {w.end:.2f}s): {w.word}")
