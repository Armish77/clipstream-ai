from faster_whisper import WhisperModel

model = WhisperModel("base", device="cpu", compute_type="int8", cpu_threads=6)
# With initial_prompt forcing clean Hindi Devanagari:
prompt = "Transcribe in clean Hindi Devanagari script: भाई क्या चल रहा है, गेमप्ले, रिएक्शन."
segments, info = model.transcribe(
    "test_clip_audio.wav",
    task="transcribe",
    language="hi",
    initial_prompt=prompt,
    beam_size=5,
    word_timestamps=True
)

for s in segments:
    print(f"[{s.start:.2f}s -> {s.end:.2f}s]: {s.text}")
    for w in s.words[:5]:
        print(f"   ({w.start:.2f}s -> {w.end:.2f}s): {w.word}")
