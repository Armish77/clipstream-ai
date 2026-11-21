from faster_whisper import WhisperModel
import time

print("Testing WhisperModel on CPU with base...")
t0 = time.time()
model = WhisperModel("base", device="cpu", compute_type="int8", cpu_threads=6)
segments, info = model.transcribe("test_clip_audio.wav", task="transcribe", language="hi", beam_size=5, word_timestamps=True)
print(f"Loaded in {time.time()-t0:.2f}s. Detected: {info.language}")
for s in segments:
    print(f"[{s.start:.2f} -> {s.end:.2f}] {s.text}")
print(f"Total time: {time.time()-t0:.2f}s")
