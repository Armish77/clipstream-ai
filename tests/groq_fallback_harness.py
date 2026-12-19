# Behavioural harness for the Groq script-flip fallback in
# server/asr_worker.py. Invoked by tests/asr-groq-fallback.test.mjs as:
#   python3 groq_fallback_harness.py <scenario>
# Prints one JSON object describing what transcribe_with_groq did with a
# fully mocked urllib.request.urlopen (no network, no real Groq key).
# The only real subprocess work is the worker's own ffmpeg audio
# extraction from a generated 2 s sine-tone WAV.
import io
import json
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

SERVER_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "server")
sys.path.insert(0, SERVER_DIR)
import asr_worker  # noqa: E402

ARABIC_PAYLOAD = {
    "language": "ur",
    "segments": [
        {"text": "یہ ایک جملہ ہے", "start": 0.0, "end": 2.0,
         "no_speech_prob": 0.01, "avg_logprob": -0.2},
    ],
    "words": [
        {"word": "یہ", "start": 0.0, "end": 0.5},
        {"word": "ایک", "start": 0.5, "end": 1.0},
    ],
}

HINDI_PAYLOAD = {
    "language": "hi",
    "segments": [
        {"text": "यह एक वाक्य है भाई", "start": 0.0, "end": 2.0,
         "no_speech_prob": 0.01, "avg_logprob": -0.2},
    ],
    "words": [
        {"word": "यह", "start": 0.0, "end": 0.4},
        {"word": "एक", "start": 0.4, "end": 0.8},
        {"word": "वाक्य", "start": 0.8, "end": 1.2},
        {"word": "है", "start": 1.2, "end": 1.6},
        {"word": "भाई", "start": 1.6, "end": 2.0},
    ],
}

LATIN_PAYLOAD = {
    "language": "hi",
    "segments": [
        {"text": "bhai this is a test clip", "start": 0.0, "end": 2.0,
         "no_speech_prob": 0.01, "avg_logprob": -0.2},
    ],
    "words": [
        {"word": "bhai", "start": 0.0, "end": 0.5},
        {"word": "this", "start": 0.5, "end": 1.0},
    ],
}

SILENCE_PAYLOAD = {
    "language": "hi",
    "segments": [
        {"text": "hallucinated words on silence", "start": 0.0, "end": 2.0,
         "no_speech_prob": 0.99, "avg_logprob": -0.3},
        {"text": "more invented speech here", "start": 2.0, "end": 4.0,
         "no_speech_prob": 0.5, "avg_logprob": -1.5},
        {"text": "real speech stays here", "start": 4.0, "end": 6.0,
         "no_speech_prob": 0.05, "avg_logprob": -0.2},
    ],
    "words": [
        {"word": "real", "start": 4.0, "end": 4.5},
        {"word": "speech", "start": 4.5, "end": 5.0},
        {"word": "stays", "start": 5.0, "end": 5.5},
        {"word": "here", "start": 5.5, "end": 6.0},
    ],
}


class FakeResponse:
    def __init__(self, payload):
        self._body = json.dumps(payload).encode("utf-8")

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class Recorder:
    """Queue-driven urlopen replacement. Each entry is a payload dict,
    or an Exception instance to raise."""

    def __init__(self, queue):
        self.queue = list(queue)
        self.requests = []

    def __call__(self, req, timeout=None):
        data = req.data or b""
        self.requests.append({
            "url": req.full_url,
            "language_hi": b'name="language"\r\n\r\nhi\r\n' in data,
            "model_ok": b'name="model"\r\n\r\nwhisper-large-v3\r\n' in data,
            "verbose_json": b'name="response_format"\r\n\r\nverbose_json\r\n' in data,
            "word_granularity": data.count(b'name="timestamp_granularities[]"\r\n\r\nword\r\n') >= 1,
            "timeout": timeout,
        })
        if not self.queue:
            raise AssertionError("unexpected extra Groq request")
        item = self.queue.pop(0)
        if isinstance(item, Exception):
            raise item
        return FakeResponse(item)


def http_error(code):
    return urllib.error.HTTPError("https://api.groq.com", code, "err", {}, io.BytesIO(b""))


def make_media(tmp):
    wav = os.path.join(tmp, "tone.wav")
    subprocess.run(
        ["ffmpeg", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
         "-ac", "1", "-ar", "16000", wav],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True,
    )
    return wav


ENGLISH_PAYLOAD = {
    "language": "en",
    "segments": [
        {"text": "this is a clear english sentence with enough words to pass checks", "start": 0.0, "end": 4.0,
         "no_speech_prob": 0.01, "avg_logprob": -0.2},
    ],
    "words": [
        {"word": "this", "start": 0.0, "end": 0.3},
        {"word": "is", "start": 0.3, "end": 0.5},
    ],
}

def run_call(media, queue, mode="hinglish"):
    recorder = Recorder(queue)
    original = urllib.request.urlopen
    urllib.request.urlopen = recorder
    try:
        result = asr_worker.transcribe_with_groq(media, mode, "test-key")
        return {"ok": True, "requests": recorder.requests, "result": result}
    except Exception as error:  # noqa: BLE001 - harness reports, tests assert
        return {"ok": False, "requests": recorder.requests,
                "error": f"{type(error).__name__}: {error}"}
    finally:
        urllib.request.urlopen = original


def summarise(call):
    result = call.get("result") or {}
    segments = result.get("segments") or []
    return {
        "ok": call["ok"],
        "error": call.get("error"),
        "request_count": len(call["requests"]),
        "requests": call["requests"],
        "language": result.get("language"),
        "model": result.get("model"),
        "segment_texts": [s.get("text") for s in segments],
        "first_segment_words": (segments[0].get("words") if segments else None),
    }


def main():
    scenario = sys.argv[1]
    out = {}
    with tempfile.TemporaryDirectory(prefix="groq-harness-") as tmp:
        media = make_media(tmp)
        if scenario == "enabled_matrix":
            matrix = {}
            for label, value in [
                ("unset", None), ("empty", ""), ("on", "on"), ("1", "1"),
                ("true", "true"), ("yes", "yes"), ("off", "off"),
                ("false", "false"), ("0", "0"), ("no", "no"),
                ("OFF", "OFF"), ("spaced_false", " False "),
            ]:
                if value is None:
                    os.environ.pop("CLIPSTREAM_GROQ_SCRIPT_FALLBACK", None)
                else:
                    os.environ["CLIPSTREAM_GROQ_SCRIPT_FALLBACK"] = value
                matrix[label] = asr_worker.groq_script_fallback_enabled()
            out = matrix
        elif scenario == "flip_default":
            os.environ.pop("CLIPSTREAM_GROQ_SCRIPT_FALLBACK", None)
            out = summarise(run_call(media, [ARABIC_PAYLOAD, HINDI_PAYLOAD]))
        elif scenario == "flip_off_values":
            rows = []
            for value in ["off", "false", "0", "no"]:
                os.environ["CLIPSTREAM_GROQ_SCRIPT_FALLBACK"] = value
                call = summarise(run_call(media, [ARABIC_PAYLOAD, HINDI_PAYLOAD]))
                rows.append({"value": value, **call})
            out = {"rows": rows}
        elif scenario == "no_flip":
            os.environ.pop("CLIPSTREAM_GROQ_SCRIPT_FALLBACK", None)
            out = summarise(run_call(media, [LATIN_PAYLOAD]))
        elif scenario == "retry_fails":
            os.environ.pop("CLIPSTREAM_GROQ_SCRIPT_FALLBACK", None)
            out = summarise(run_call(media, [ARABIC_PAYLOAD, http_error(500)]))
        elif scenario == "groq_errors":
            os.environ.pop("CLIPSTREAM_GROQ_SCRIPT_FALLBACK", None)
            rows = {}
            for label, item in [
                ("http_429", http_error(429)),
                ("http_503", http_error(503)),
                ("conn_reset", urllib.error.URLError(ConnectionResetError("reset"))),
            ]:
                rows[label] = summarise(run_call(media, [item]))
            out = {"rows": rows}
        elif scenario == "silence_drop":
            os.environ.pop("CLIPSTREAM_GROQ_SCRIPT_FALLBACK", None)
            out = summarise(run_call(media, [SILENCE_PAYLOAD]))
        elif scenario == "english_fatal_errors":
            os.environ.pop("CLIPSTREAM_GROQ_SCRIPT_FALLBACK", None)
            rows = {}
            for label, item in [
                ("http_401", http_error(401)),
                ("http_403", http_error(403)),
                ("http_429", http_error(429)),
                ("http_500", http_error(500)),
                ("http_503", http_error(503)),
                ("timeout", TimeoutError("timed out")),
                ("conn_reset", urllib.error.URLError(ConnectionResetError("reset"))),
            ]:
                rows[label] = summarise(run_call(media, [item], mode="english"))
            out = {"rows": rows}
        elif scenario == "english_direct_ok":
            os.environ.pop("CLIPSTREAM_GROQ_SCRIPT_FALLBACK", None)
            out = summarise(run_call(media, [ENGLISH_PAYLOAD], mode="english"))
        elif scenario == "english_translate_non_english":
            os.environ.pop("CLIPSTREAM_GROQ_SCRIPT_FALLBACK", None)
            out = summarise(run_call(media, [HINDI_PAYLOAD, ENGLISH_PAYLOAD], mode="english"))
        elif scenario == "english_translate_bare_fallback":
            os.environ.pop("CLIPSTREAM_GROQ_SCRIPT_FALLBACK", None)
            out = summarise(run_call(media, [HINDI_PAYLOAD, http_error(400), ENGLISH_PAYLOAD], mode="english"))
        else:
            print(json.dumps({"error": f"unknown scenario {scenario}"}))
            sys.exit(2)
    print(json.dumps(out, ensure_ascii=True))


if __name__ == "__main__":
    main()
