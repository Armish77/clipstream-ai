"""Local timestamped speech recognition used when a source has no captions."""
import json
import os
import subprocess
import sys
import tempfile


def av_offset_seconds(video_path):
    """Audio start_time minus video start_time, in seconds.

    The audio extraction below re-bases the WAV at the audio stream's first
    sample, so Whisper timestamps live on the audio stream's clock. When a
    container starts its audio late (common in merged/remuxed downloads),
    every cue would otherwise land that much EARLY on the video timeline —
    words on screen before the lips move. Shifting by this offset puts the
    cues back on the container/video clock.
    """
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,start_time", "-of", "json", video_path],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60,
        )
        streams = json.loads(out.stdout).get("streams", [])

        def first(kind):
            for s in streams:
                if s.get("codec_type") == kind:
                    try:
                        return float(s.get("start_time") or 0)
                    except (TypeError, ValueError):
                        return 0.0
            return 0.0

        return first("audio") - first("video")
    except Exception:
        return 0.0


def main():
    video_path, caption_mode = sys.argv[1], sys.argv[2]
    model_name = os.environ.get("CLIPSTREAM_ASR_MODEL") or "large-v3"
    try:
        from faster_whisper import WhisperModel
    except Exception as exc:
        raise RuntimeError(
            "Local Whisper could not load. Set CLIPSTREAM_PYTHON to a Python environment with faster-whisper installed."
        ) from exc

    with tempfile.TemporaryDirectory(prefix="clipstream-asr-") as tmp:
        audio_path = os.path.join(tmp, "audio.wav")
        extract = subprocess.run(
            ["ffmpeg", "-y", "-i", video_path, "-vn", "-acodec", "pcm_s16le", "-ar", "16000", "-ac", "1", audio_path],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        if extract.returncode:
            raise RuntimeError("FFmpeg audio extraction failed: " + extract.stderr[-1200:])

        def load_whisper(name):
            # GPU first when one is usable (a laptop RTX card transcribes
            # several times faster than CPU); any failure falls through to
            # CPU silently. Prefer the local cache: it avoids the Hugging
            # Face download path entirely (which some hub versions break
            # even for cached models) and makes repeat runs offline-fast.
            try:
                return WhisperModel(name, device="cuda", compute_type="float16", local_files_only=True)
            except Exception:
                pass
            try:
                return WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=3, local_files_only=True)
            except Exception:
                return WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=3)

        def load_cpu_whisper(name):
            try:
                return WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=3, local_files_only=True)
            except Exception:
                return WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=3)

        URDU_ARABIC_MAP = {
            '\u0627': 'A', '\u0622': 'AA', '\u0628': 'B', '\u067E': 'P', '\u062A': 'T', '\u0679': 'T', '\u062B': 'S',
            '\u062C': 'J', '\u0686': 'CH', '\u062D': 'H', '\u062E': 'KH', '\u062F': 'D', '\u0688': 'D', '\u0630': 'Z',
            '\u0631': 'R', '\u0698': 'ZH', '\u0691': 'R', '\u0632': 'Z', '\u0633': 'S', '\u0634': 'SH', '\u0635': 'S',
            '\u0636': 'Z', '\u0637': 'T', '\u0638': 'Z', '\u0639': 'A', '\u063A': 'GH', '\u0641': 'F', '\u0642': 'Q',
            '\u06A9': 'K', '\u06AF': 'G', '\u0644': 'L', '\u0645': 'M', '\u0646': 'N', '\u06BA': 'N', '\u0648': 'O',
            '\u06C1': 'H', '\u06BE': 'H', '\u0621': '', '\u06CC': 'I', '\u06D2': 'E', '\u0629': 'H'
        }

        def sanitize_arabic_script(s):
            if not any('\u0600' <= ch <= '\u06FF' or '\u0750' <= ch <= '\u077F' or '\uFB50' <= ch <= '\uFDFF' for ch in s):
                return s
            return "".join(URDU_ARABIC_MAP.get(ch, ch if ord(ch) < 128 else " ") for ch in s).strip()

        def transcribe_all(active_model, active_task, active_language):
            prompt = None
            if caption_mode == "hinglish":
                prompt = "Transcribe strictly in English or Romanized Hinglish Latin alphabet (e.g. bhai kya ho raha hai, mast gameplay, epic reaction). Do not output Arabic or Urdu script."
            elif caption_mode == "english":
                prompt = "Translate all speech into clean English. Streamer reaction and gaming moment."

            kwargs = {
                "task": active_task,
                "beam_size": 5,
                "word_timestamps": True,
                "vad_filter": True,
                "language": active_language,
            }
            if prompt:
                kwargs["initial_prompt"] = prompt

            segments_iter, detected = active_model.transcribe(audio_path, **kwargs)

            # If Whisper erroneously misdetected Hindi/Hinglish speech as Urdu/Arabic/Persian
            if active_language is None and detected.language in ("ur", "ar", "fa", "ps") and caption_mode in ("hinglish", "english"):
                kwargs["language"] = "hi"
                segments_iter, detected = active_model.transcribe(audio_path, **kwargs)

            result = []
            for segment in segments_iter:
                words = []
                for word in segment.words or []:
                    value = sanitize_arabic_script((word.word or "").strip())
                    if value:
                        words.append({"text": value, "start": round(float(word.start), 3), "end": round(float(word.end), 3)})
                text = sanitize_arabic_script((segment.text or "").strip())
                if text:
                    result.append({"start": round(float(segment.start), 3), "end": round(float(segment.end), 3), "text": text, "words": words})
            return detected, result

        try:
            model = load_whisper(model_name)
            loaded_model = model_name
        except Exception as requested_error:
            if model_name == "base":
                raise RuntimeError("Whisper could not load its base model. Check the network connection for the first download.") from requested_error
            # Degrade gracefully: large-v3 → small → base, so a failed
            # download or an out-of-memory GPU never kills a processing run.
            try:
                model = load_whisper("small")
                loaded_model = "small (fallback)"
            except Exception:
                try:
                    model = load_whisper("base")
                    loaded_model = "base (fallback)"
                except Exception as fallback_error:
                    raise RuntimeError("Whisper model is not cached and could not be downloaded. Connect to the internet once, or set CLIPSTREAM_ASR_MODEL to an installed model.") from fallback_error
        task = "translate" if caption_mode == "english" else "transcribe"
        # Any other caption_mode is a Whisper language code (es, fr, de, ja,
        # ...): transcribe in that language. english/hinglish keep auto-detect.
        language = "hi" if caption_mode == "hinglish" else (None if caption_mode == "english" else caption_mode)
        try:
            info, segments = transcribe_all(model, task, language)
        except Exception as device_error:
            # CTranslate2 can defer CUDA library checks until the generator is
            # consumed. Retry the same cached model on CPU if that happens.
            actual_model = loaded_model.replace(" (fallback)", "")
            try:
                model = load_cpu_whisper(actual_model)
                loaded_model = f"{actual_model} (CPU fallback)"
                info, segments = transcribe_all(model, task, language)
            except Exception as cpu_error:
                raise RuntimeError(f"Whisper failed on its first device and CPU retry: {cpu_error}") from device_error

    offset = av_offset_seconds(video_path)
    if abs(offset) > 0.05:
        for segment in segments:
            segment["start"] = round(segment["start"] + offset, 3)
            segment["end"] = round(segment["end"] + offset, 3)
            for word in segment.get("words", []):
                word["start"] = round(word["start"] + offset, 3)
                word["end"] = round(word["end"] + offset, 3)

    print(json.dumps({"language": info.language, "model": loaded_model, "segments": segments}, ensure_ascii=True))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
