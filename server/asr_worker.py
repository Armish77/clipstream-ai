"""Local timestamped speech recognition used when a source has no captions."""
import json
import os
import subprocess
import sys
import tempfile

if sys.platform == "win32":
    try:
        import ctypes
        ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x00004000)  # BELOW_NORMAL_PRIORITY_CLASS
    except Exception:
        pass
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


def transcribe_with_groq(video_path, caption_mode, groq_key):
    """Cloud transcription via Groq's free Whisper API (no local GPU/RAM needed)."""
    import mimetypes
    import re
    import urllib.error
    import urllib.request
    import uuid

    with tempfile.TemporaryDirectory(prefix="clipstream-groq-") as tmp:
        mp3_path = os.path.join(tmp, "audio.mp3")
        extract = subprocess.run(
            ["ffmpeg", "-y", "-i", video_path, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", mp3_path],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        if extract.returncode:
            raise RuntimeError("FFmpeg audio extraction failed: " + extract.stderr[-1200:])

        with open(mp3_path, "rb") as f:
            audio_bytes = f.read()

        base_fields = [
            ("model", "whisper-large-v3"),
            ("response_format", "verbose_json"),
        ]
        if caption_mode == "hinglish":
            base_fields.append(("prompt", "Gaming livestream reaction and commentary in Hinglish and English: Let's go chat, bhai, kya scene hai, gameplay, reaction, mission, GTA, car."))
        elif len(caption_mode) == 2:
            base_fields.append(("language", caption_mode))

        ctype = mimetypes.guess_type(mp3_path)[0] or "audio/mpeg"

        def post_groq(endpoint, fields):
            boundary = f"----ClipStreamBoundary{uuid.uuid4().hex}"
            body = bytearray()
            for name, val in fields:
                body.extend(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{val}\r\n".encode("utf-8"))
            body.extend(f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.mp3\"\r\nContent-Type: {ctype}\r\n\r\n".encode("utf-8"))
            body.extend(audio_bytes)
            body.extend(f"\r\n--{boundary}--\r\n".encode("utf-8"))
            req = urllib.request.Request(
                endpoint,
                data=bytes(body),
                headers={
                    "Authorization": f"Bearer {groq_key}",
                    "Content-Type": f"multipart/form-data; boundary={boundary}",
                    "User-Agent": "ClipStreamAI/1.0",
                },
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=120) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as http_error:
                detail = ""
                try:
                    detail = http_error.read().decode("utf-8", "replace")[:300]
                except Exception:
                    pass
                raise RuntimeError(f"HTTP {http_error.code} from Groq: {detail or http_error.reason}")

        word_and_segment = [("timestamp_granularities[]", "word"), ("timestamp_granularities[]", "segment")]
        segment_only = [("timestamp_granularities[]", "segment")]
        if caption_mode == "english":
            # The translations endpoint rejects parameter combinations the
            # transcriptions endpoint accepts (it 400s on this app's standard
            # request). Walk a ladder from translation down to a plain
            # transcription so an English job degrades instead of dying.
            attempts = [
                ("https://api.groq.com/openai/v1/audio/translations", base_fields + segment_only),
                ("https://api.groq.com/openai/v1/audio/translations", base_fields),
                ("https://api.groq.com/openai/v1/audio/transcriptions", base_fields + word_and_segment),
            ]
        else:
            attempts = [
                ("https://api.groq.com/openai/v1/audio/transcriptions", base_fields + word_and_segment),
            ]
        def translation_is_plausible(candidate):
            segs = candidate.get("segments") or []
            word_count = sum(len((s.get("text") or "").split()) for s in segs)
            span = 0.0
            for s in segs:
                try:
                    span = max(span, float(s.get("end", 0) or 0))
                except (TypeError, ValueError):
                    pass
            return word_count >= max(12, span / 4)

        payload = None
        last_error = None
        for attempt_endpoint, attempt_fields in attempts:
            try:
                candidate = post_groq(attempt_endpoint, attempt_fields)
                if attempt_endpoint.endswith("/audio/translations") and not translation_is_plausible(candidate):
                    raise RuntimeError("Groq translation returned an implausibly thin transcript (prompt echo or degenerate decode); falling back")
                payload = candidate
                break
            except Exception as attempt_error:
                last_error = attempt_error
        if payload is None:
            raise RuntimeError(f"Groq ASR request failed: {last_error}")

    # Translation responses can arrive as a few long segments, but the clip
    # picker needs sentence-sized cues (several per candidate window). Split
    # any long segment at sentence boundaries and share its time span across
    # the pieces in proportion to their length.
    split_segments = []
    for seg in (payload.get("segments") or []):
        try:
            nsp = float(seg.get("no_speech_prob") or 0)
            alp = float(seg.get("avg_logprob") or 0)
            if nsp > 0.6 or (nsp > 0.35 and alp < -1.0):
                continue
        except (TypeError, ValueError):
            pass
        seg_text = (seg.get("text") or "").strip()
        if not seg_text or re.match(r"^(\[.*\]|\(.*\)|thank you for watching\.?|subtitles by.*|amara\.org)$", seg_text, re.I):
            continue
        try:
            seg_start = float(seg.get("start", 0))
            seg_end = float(seg.get("end", 0))
        except (TypeError, ValueError):
            split_segments.append(seg)
            continue
        sentences = [s.strip() for s in re.split(r"(?<=[.!?\u0964])\s+", seg_text) if s.strip()] if seg_text else []
        if len(sentences) <= 1 or (seg_end - seg_start) <= 12:
            split_segments.append(seg)
            continue
        total_chars = sum(len(s) for s in sentences) or 1
        cursor = seg_start
        span = seg_end - seg_start
        for sentence in sentences:
            dur = span * (len(sentence) / total_chars)
            split_segments.append({"start": round(cursor, 3), "end": round(cursor + dur, 3), "text": sentence})
            cursor += dur
    payload["segments"] = split_segments

    raw_words = [
        {"text": (w.get("word") or "").strip(), "start": round(float(w.get("start", 0)), 3), "end": round(float(w.get("end", 0)), 3)}
        for w in (payload.get("words") or [])
        if (w.get("word") or "").strip()
    ]
    segments = []
    for seg in (payload.get("segments") or []):
        s_start = round(float(seg.get("start", 0)), 3)
        s_end = round(float(seg.get("end", 0)), 3)
        text = (seg.get("text") or "").strip()
        if not text:
            continue
        seg_words = [w for w in raw_words if ((w["start"] + w["end"]) / 2) >= s_start - 0.05 and ((w["start"] + w["end"]) / 2) <= s_end + 0.05]
        if not seg_words:
            # Translation responses can carry segments without word timings;
            # split the segment span across its words so karaoke still works.
            tokens = text.split()
            if tokens:
                weights = [len(tok) + 1 for tok in tokens]
                total_weight = sum(weights) or 1
                cursor = s_start
                span = max(0.0, s_end - s_start)
                for tok, weight in zip(tokens, weights):
                    dur = span * (weight / total_weight)
                    seg_words.append({"text": tok, "start": round(cursor, 3), "end": round(cursor + dur, 3)})
                    cursor += dur
        segments.append({"start": s_start, "end": s_end, "text": text, "words": seg_words})
    if not segments and raw_words:
        segments.append({"start": raw_words[0]["start"], "end": raw_words[-1]["end"], "text": " ".join(w["text"] for w in raw_words), "words": raw_words})

    # Guarantee cue density for the clip picker: a translation can come back
    # as one long unpunctuated run with no sentence marks to split on, which
    # leaves the picker a single giant cue and no window with the several
    # cues it needs. Chunk any segment longer than ~12s into ~6s word groups
    # so candidate windows always have enough cues to work with.
    chunked = []
    for segment in segments:
        seg_words = segment.get("words") or []
        if (segment["end"] - segment["start"]) <= 12 or len(seg_words) < 6:
            chunked.append(segment)
            continue
        chunk = []
        for word in seg_words:
            if chunk and ((word["end"] - chunk[0]["start"]) >= 6 or len(chunk) >= 9):
                chunked.append({"start": chunk[0]["start"], "end": chunk[-1]["end"], "text": " ".join(w["text"] for w in chunk), "words": chunk})
                chunk = []
            chunk.append(word)
        if chunk:
            chunked.append({"start": chunk[0]["start"], "end": chunk[-1]["end"], "text": " ".join(w["text"] for w in chunk), "words": chunk})
    segments = chunked

    offset = av_offset_seconds(video_path)
    if abs(offset) > 0.05:
        for segment in segments:
            segment["start"] = round(segment["start"] + offset, 3)
            segment["end"] = round(segment["end"] + offset, 3)
            for word in segment.get("words", []):
                word["start"] = round(word["start"] + offset, 3)
                word["end"] = round(word["end"] + offset, 3)

    return {"language": payload.get("language") or "en", "model": "groq/whisper-large-v3", "segments": segments}


def main():
    video_path, caption_mode = sys.argv[1], sys.argv[2]
    groq_key = os.environ.get("GROQ_API_KEY", "").strip()
    if groq_key and os.environ.get("CLIPSTREAM_ASR_BACKEND", "").lower() != "local":
        try:
            print(json.dumps(transcribe_with_groq(video_path, caption_mode, groq_key), ensure_ascii=True))
            return
        except Exception as groq_error:
            print(f"Groq ASR failed, falling back to local Whisper: {groq_error}", file=sys.stderr)
    # English loanwords this audience speaks constantly. Passing them as
    # Whisper hotwords makes the model emit them in Latin script
    # ("performance", "handling", "GT3 RS") instead of Devanagari phonetics
    # ("परफॉर्मेंस", "हेंडलिंग") that later romanize to misspellings like
    # "HENDLING" or "PERFOMANCE". It also anchors car/gaming vocabulary the
    # streamer repeats every clip.
    gaming_hotwords = (
        "GTA, Vice City, GT3 RS, cops, police, mission, heist, lobby, online, "
        "multiplayer, performance, speed, handling, graphics, settings, laptop, "
        "PC, GPU, FPS, stream, chat, clip, video, channel, subscribe, car, bike, "
        "garage, interior, exterior, engine, turbo, race, drift, cash, bank, "
        "money, update, patch, gameplay"
    )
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
                # Gaming audio repeats ("cops ki gun lootna padega" was emitted
                # three times in a row on a 28s clip). Conditioning each decoding
                # window on the previous transcript is what lets large-v3 lock
                # into a repetition loop, so decode windows independently and
                # apply a light penalty against repeated phrases.
                "condition_on_previous_text": False,
                "repetition_penalty": 1.1,
            }
            if caption_mode in ("hinglish", "english"):
                kwargs["hotwords"] = gaming_hotwords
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
