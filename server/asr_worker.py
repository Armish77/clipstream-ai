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


def leading_silence_end(media_path):
    """Return a conservative initial silence boundary, in audio-relative seconds."""
    import re

    try:
        result = subprocess.run(
            ["ffmpeg", "-hide_banner", "-i", media_path, "-t", "10", "-vn",
             "-af", "silencedetect=noise=-35dB:d=0.20", "-f", "null", "-"],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode:
        return None
    start = re.search(r"silence_start: (-?[0-9.]+)", result.stderr)
    end = re.search(r"silence_end: ([0-9.]+)", result.stderr)
    if start and end and abs(float(start[1])) < 0.02 and 0.2 <= float(end[1]) < 9.9:
        return float(end[1])
    return None


def clamp_initial_caption_onset(segments, boundary):
    if boundary is None:
        return segments
    corrected = []
    for segment in segments:
        if segment["end"] <= boundary:
            continue
        if segment["start"] < boundary:
            segment = {**segment, "start": boundary, "words": [
                {**word, "start": max(word["start"], boundary)}
                for word in segment.get("words", []) if word["end"] > boundary
            ]}
        corrected.append(segment)
    return corrected


class GroqFatalError(RuntimeError):
    """Non-retryable Groq error (auth, quota, network/timeout, 5xx) that must
    not be retried against the translation endpoint."""


def transcribe_with_groq(video_path, caption_mode, groq_key):
    """Cloud transcription via Groq's free Whisper API (no local GPU/RAM needed)."""
    import mimetypes
    import re
    import urllib.error
    import urllib.request
    import uuid

    request_timeout = 25 if os.environ.get("CLIPSTREAM_ASR_BACKEND", "").lower() == "groq" else 120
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
        if len(caption_mode) == 2:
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
                with urllib.request.urlopen(req, timeout=request_timeout) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as http_error:
                msg = f"HTTP {http_error.code} from Groq"
                if http_error.code in (401, 403, 429) or http_error.code >= 500:
                    raise GroqFatalError(msg) from None
                raise RuntimeError(msg) from None
            except TimeoutError:
                raise GroqFatalError("Groq request timed out") from None
            except urllib.error.URLError as network_error:
                raise GroqFatalError(f"Groq connection failed ({type(network_error.reason).__name__})") from None

        word_and_segment = [("timestamp_granularities[]", "word"), ("timestamp_granularities[]", "segment")]
        segment_only = [("timestamp_granularities[]", "segment")]
        if caption_mode == "english":
            # Keep genuine word timings for English speech; translate other
            # languages using segment timings when no word timings are available.
            attempts = [
                ("https://api.groq.com/openai/v1/audio/transcriptions", base_fields + word_and_segment),
                # Ask translations for word timings too: when Groq returns
                # them, English-mode captions on non-English speech become
                # word-timed (karaoke) instead of segment-timed. If the
                # endpoint ignores or rejects the granularity, the bare
                # fallback below still applies — no regression either way.
                ("https://api.groq.com/openai/v1/audio/translations", base_fields + word_and_segment),
                ("https://api.groq.com/openai/v1/audio/translations", base_fields),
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
                if caption_mode == "english" and attempt_endpoint.endswith("/audio/transcriptions") and (candidate.get("language") or "").lower() not in ("en", "english"):
                    continue
                payload = candidate
                break
            except GroqFatalError:
                raise
            except Exception as attempt_error:
                last_error = attempt_error
        if payload is None:
            raise RuntimeError(f"Groq ASR request failed: {last_error}")

        # Script fallback (caption-intel round 4 + hosted verification
        # 2026-12-02, caption-intel/REPORT_HOSTED_GROQ.md): when the auto
        # decode flipped Hindi/Hinglish speech into Arabic script, retry
        # once with language="hi". Hosted held-out measurement (the full
        # 188-request benchmark, whisper-large-v3): flip-fallback WER
        # 46.2% vs 61.4% for the auto decode production used before, with
        # zero flipped utterances and the best English preservation of
        # the hosted variants. Owner decision 2026-12-02: DEFAULT ON.
        # Rollback: set CLIPSTREAM_GROQ_SCRIPT_FALLBACK=off (or false /
        # 0 / no) to restore the previous auto-only behaviour exactly;
        # see groq_script_fallback_enabled().
        if (
            caption_mode == "hinglish"
            and groq_script_fallback_enabled()
            and any(contains_arabic_script(seg.get("text")) for seg in (payload.get("segments") or []))
        ):
            try:
                payload = post_groq(
                    "https://api.groq.com/openai/v1/audio/transcriptions",
                    base_fields + [("language", "hi")] + word_and_segment,
                )
            except Exception:
                pass  # keep the auto payload; the retry must never lose a transcript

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
        {"text": w["word"].strip(), "start": float(w["start"]), "end": float(w["end"])}
        for w in (payload.get("words") or [])
        if (w.get("word") or "").strip() and float(w["end"]) > float(w["start"])
    ]
    segments = []
    word_index = 0
    for seg in (payload.get("segments") or []):
        s_start = float(seg.get("start", 0))
        s_end = float(seg.get("end", 0))
        text = (seg.get("text") or "").strip()
        seg_words = []
        while word_index < len(raw_words):
            word = raw_words[word_index]
            if (word["start"] + word["end"]) / 2 >= s_end:
                break
            word_index += 1
            if word["end"] > s_start:
                seg_words.append(word)
        if text and s_end > s_start and not is_unreliable_segment(seg.get("no_speech_prob"), seg.get("avg_logprob")):
            segments.append({"start": s_start, "end": s_end, "text": text, "words": seg_words})
    if not payload.get("segments") and raw_words:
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
    if segments and segments[0]["start"] < 2:
        segments = clamp_initial_caption_onset(segments, leading_silence_end(video_path))

    offset = av_offset_seconds(video_path)
    if abs(offset) > 0.05:
        for segment in segments:
            segment["start"] = round(segment["start"] + offset, 3)
            segment["end"] = round(segment["end"] + offset, 3)
            for word in segment.get("words", []):
                word["start"] = round(word["start"] + offset, 3)
                word["end"] = round(word["end"] + offset, 3)

    return {"language": payload.get("language") or "en", "model": "groq/whisper-large-v3", "segments": segments}


def is_unreliable_segment(no_speech, log_probability):
    return no_speech is not None and log_probability is not None and no_speech > 0.6 and log_probability < -1


# Arabic-script Unicode blocks (Arabic, Arabic Supplement, Arabic
# Presentation Forms). Whisper's auto language detection sometimes
# renders Hindi/Hinglish speech in Urdu/Arabic script instead of
# Devanagari — a total caption loss for those utterances (caption-intel
# rounds 2-4: 15/60 held-out code-switched utterances flipped under
# auto at large-v3). Devanagari and Latin text never match these ranges.
ARABIC_SCRIPT_RANGES = ((0x0600, 0x06FF), (0x0750, 0x077F), (0xFB50, 0xFDFF), (0xFE70, 0xFEFF))


def groq_script_fallback_enabled():
    """Whether the Groq Hinglish decode may retry once with forced Hindi
    after an Arabic-script flip. DEFAULT ON (owner decision 2026-12-02,
    backed by caption-intel/REPORT_HOSTED_GROQ.md). An operator rollback
    sets CLIPSTREAM_GROQ_SCRIPT_FALLBACK to an explicit off value
    ("0" / "off" / "false" / "no"), which restores the previous
    auto-only Groq behaviour exactly; every other value, including an
    unset variable, keeps the fallback enabled."""
    setting = os.environ.get("CLIPSTREAM_GROQ_SCRIPT_FALLBACK", "").strip().lower()
    return setting not in ("0", "off", "false", "no")


def contains_arabic_script(text):
    for ch in text or "":
        cp = ord(ch)
        if any(lo <= cp <= hi for lo, hi in ARABIC_SCRIPT_RANGES):
            return True
    return False


def segments_have_arabic_script(segments):
    return any(contains_arabic_script(s.get("text")) for s in segments or [])


def vad_parameters_for_model(model_label):
    """VAD policy per model size (caption-intel rounds 2-3, REPORT2.md §4/§5/§11).

    Production VAD (min_silence_duration_ms=400, everything else at
    faster-whisper defaults) is right for large-v3: on the production model
    it deletes only 0.2-4.5% of genuine words across the corpus benchmark,
    and padded variants REGRESS there (tunedB deleted 40.9% on the mall
    fixture at large-v3 vs production's 28.2% — the model itself suppresses
    chaotic overlapping audio, and longer retained windows make it worse).

    The small model is the opposite: production VAD deletes real speech on
    long-form audio (NASA fixture: 6.7% of words, including the opening
    sentence). tunedB — production's min_silence plus min_speech 250 ms and
    speech_pad 1000 ms — deletes 0.5% there, halves mall deletion (1.8% ->
    0.9%), improves caption timing drift (span-start p90 0.38s -> 0.16s),
    and inserted zero words across the whole non-speech hallucination
    panel (VAD-off matched its deletion rate but hallucinates on silence
    and music, so it is disqualified). The small model serves the live
    path and the local fallback path, so it gets tunedB; every other size
    keeps the production parameters.
    """
    if str(model_label or "").startswith("small"):
        return dict(min_silence_duration_ms=400, min_speech_duration_ms=250, speech_pad_ms=1000)
    return dict(min_silence_duration_ms=400)


def main():
    video_path, caption_mode = sys.argv[1], sys.argv[2]
    groq_key = os.environ.get("GROQ_API_KEY", "").strip()
    backend = os.environ.get("CLIPSTREAM_ASR_BACKEND", "").lower()
    if backend == "groq" and not groq_key:
        sys.exit("Groq ASR is configured but its credential is missing.")
    if groq_key and backend != "local":
        try:
            print(json.dumps(transcribe_with_groq(video_path, caption_mode, groq_key), ensure_ascii=True))
            return
        except Exception as groq_error:
            if backend == "groq":
                import re
                safe_error = re.search(
                    r"HTTP [0-9]{3} from Groq|Groq request timed out|Groq connection failed \([A-Za-z0-9_]+\)",
                    str(groq_error),
                )
                sys.exit(safe_error[0] if safe_error else "Groq ASR failed before returning a usable transcript.")
            print(f"Groq ASR failed; falling back to local Whisper ({type(groq_error).__name__}).", file=sys.stderr)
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
            prefer_cpu = os.environ.get("CLIPSTREAM_ASR_DEVICE", "").strip().lower() == "cpu"
            if not prefer_cpu:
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

        def transcribe_all(active_model, active_task, active_language, active_vad_parameters=None):
            kwargs = {
                "task": active_task,
                "beam_size": 5,
                "word_timestamps": True,
                "vad_filter": True,
                "vad_parameters": active_vad_parameters if active_vad_parameters is not None else dict(min_silence_duration_ms=400),
                "language": active_language,
                # Gaming audio repeats ("cops ki gun lootna padega" was emitted
                # three times in a row on a 28s clip). Conditioning each decoding
                # window on the previous transcript is what lets large-v3 lock
                # into a repetition loop, so decode windows independently and
                # apply a light penalty against repeated phrases.
                "condition_on_previous_text": False,
                "repetition_penalty": 1.1,
                "hallucination_silence_threshold": 1.0,
            }
            segments_iter, detected = active_model.transcribe(audio_path, **kwargs)

            result = []
            for segment in segments_iter:
                words = []
                for word in segment.words or []:
                    value = (word.word or "").strip()
                    if value:
                        words.append({"text": value, "start": round(float(word.start), 3), "end": round(float(word.end), 3)})
                text = (segment.text or "").strip()
                if text and not is_unreliable_segment(segment.no_speech_prob, segment.avg_logprob):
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
        # Auto-detect the dominant language without inserting vocabulary.
        language = None if caption_mode in ("hinglish", "english") else caption_mode

        def transcribe_with_script_fallback(active_model, vad_params):
            detected, result = transcribe_all(active_model, task, language, vad_params)
            if caption_mode == "hinglish" and language is None and segments_have_arabic_script(result):
                # Auto-detection flipped this Hindi/Hinglish audio into
                # Arabic script (caption-intel rounds 2-4). Retry once
                # with forced Hindi and keep whichever decode is usable.
                # Measured on held-out code-switched speech (large-v3):
                # the flip-triggered composite scored WER 41.7% vs 56.8%
                # for auto alone and 42.8% for always-forced Hindi, with
                # the best English preservation of the three (44.9%) and
                # zero flipped utterances. When nothing flips (the small
                # live model flipped 0/60), this costs nothing.
                detected_hi, result_hi = transcribe_all(active_model, task, "hi", vad_params)
                if result_hi:
                    return detected_hi, result_hi
            return detected, result

        try:
            info, segments = transcribe_with_script_fallback(model, vad_parameters_for_model(loaded_model))
        except Exception as device_error:
            # CTranslate2 can defer CUDA library checks until the generator is
            # consumed. Retry the same cached model on CPU if that happens.
            actual_model = loaded_model.replace(" (fallback)", "")
            try:
                model = load_cpu_whisper(actual_model)
                loaded_model = f"{actual_model} (CPU fallback)"
                info, segments = transcribe_with_script_fallback(model, vad_parameters_for_model(actual_model))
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
