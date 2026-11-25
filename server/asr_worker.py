"""Local timestamped speech recognition used when a source has no captions."""
import json
import os
import subprocess
import sys
import tempfile

if sys.platform == "win32":
    try:
        import site
        bin_dirs = []
        for sp in site.getsitepackages():
            nvidia_dir = os.path.join(sp, "nvidia")
            if os.path.isdir(nvidia_dir):
                for sub in os.listdir(nvidia_dir):
                    bd = os.path.join(nvidia_dir, sub, "bin")
                    if os.path.isdir(bd):
                        bin_dirs.append(bd)
                        try:
                            os.add_dll_directory(bd)
                        except Exception:
                            pass
        if bin_dirs:
            os.environ["PATH"] = ";".join(bin_dirs) + ";" + os.environ.get("PATH", "")
    except Exception:
        pass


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


def align_after_pauses(segments, speech_starts):
    """Trim excess leading time from the first word following a quiet gap."""
    previous_end = -1.0
    for segment in segments:
        for word in segment.get("words", []):
            start, end = word["start"], word["end"]
            if start - previous_end >= 0.4 and end - start >= 0.30:
                onset = next((t for t in speech_starts if start + 0.15 < t <= end - 0.08), None)
                if onset is not None:
                    word["start"] = round(onset, 3)
            previous_end = end


def main():
    video_path, caption_mode = sys.argv[1], sys.argv[2]
    model_name = os.environ.get("CLIPSTREAM_ASR_MODEL") or "large-v3"
    if sys.argv[3:4] == ["live-analysis"]:
        # Background peak detection competes with the final clip transcription.
        # Use a lighter model here while retaining the export model for captions.
        model_name = os.environ.get("CLIPSTREAM_LIVE_ANALYSIS_MODEL") or "small"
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
            # GPU first on RTX hardware (fast, int8_float16 uses only ~1.6GB VRAM, preventing OOM)
            try:
                return WhisperModel(name, device="cuda", compute_type="int8_float16", local_files_only=True)
            except Exception:
                try:
                    return WhisperModel(name, device="cuda", compute_type="float16")
                except Exception:
                    pass
            try:
                return WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=4)
            except Exception:
                return WhisperModel("base", device="cpu", compute_type="int8", cpu_threads=3)

        def load_cpu_whisper(name):
            try:
                return WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=3, local_files_only=True)
            except Exception:
                return WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=3)

        def transcribe_all(active_model, active_task, active_language):
            prompt = None
            if caption_mode == "hinglish":
                prompt = "Gaming livestream reaction and commentary in Hinglish and English: Let's go chat, bhai, kya scene hai, gameplay, reaction, mission, GTA, car."
            elif caption_mode == "english":
                prompt = "Translate all speech into clean English. Streamer reaction, chat, and gaming moment."

            kwargs = {
                "task": active_task,
                "beam_size": 5,
                "word_timestamps": True,
                "vad_filter": True,
                "vad_parameters": dict(min_silence_duration_ms=400),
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
                    value = (word.word or "").strip()
                    if value:
                        words.append({"text": value, "start": round(float(word.start), 3), "end": round(float(word.end), 3)})
                text = (segment.text or "").strip()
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
        # In Hinglish mode, do NOT force language="hi". Creators speak Hinglish (mix of English and Hindi).
        # Let Whisper auto-detect (language=None), while initial_prompt guides the mixed vocabulary.
        language = None if caption_mode in ("hinglish", "english") else caption_mode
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

        if segments and segments[-1]["end"] <= 90 and sys.argv[3:4] != ["live-analysis"]:
            from faster_whisper.audio import decode_audio
            from faster_whisper.vad import VadOptions, get_speech_timestamps
            speech = get_speech_timestamps(decode_audio(audio_path), VadOptions(
                min_silence_duration_ms=350, speech_pad_ms=120))
            align_after_pauses(segments, [span["start"] / 16000 for span in speech])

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
