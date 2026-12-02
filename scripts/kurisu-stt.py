#!/home/nv1c56f5f39540/.local/share/kurisu-stt-venv/bin/python
"""STT CLI for OpenClaw Telegram voice notes.

Primary: Groq Audio Transcriptions API (whisper-large-v3) — fast (<1s), 0 MB RAM idle,
records live rate-limit headers into ~/.cache/kurisu-stt/groq-limits.json.
Fallback: local CPU faster-whisper (small, int8) if Groq is unavailable or rate-limited.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid

os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions"
GROQ_MODEL = os.environ.get("KURISU_GROQ_MODEL", "whisper-large-v3")
GROQ_KEY_PATH = os.environ.get("KURISU_GROQ_KEY_PATH", os.path.expanduser("~/.config/kurisu-stt-groq.key"))
CACHE_DIR = os.environ.get("KURISU_STT_CACHE", os.path.expanduser("~/.cache/kurisu-stt"))
LIMITS_PATH = os.path.join(CACHE_DIR, "groq-limits.json")
GROQ_SUPPORTED_EXTS = {".flac", ".mp3", ".mp4", ".mpeg", ".mpga", ".m4a", ".ogg", ".opus", ".wav", ".webm"}
RATE_LIMIT_TELEGRAM_TEXT = (
    "[Системное уведомление STT: лимит голосового API Groq Whisper исчерпан (429 Too Many Requests). "
    "Голосовое сообщение не удалось расшифровать. Коротко и дружелюбно ответь пользователю, "
    "что голосовое API сейчас кончилось, и попроси написать сообщение текстом.]"
)


class GroqRateLimitError(RuntimeError):
    pass


def read_groq_key() -> str:
    env_key = os.environ.get("GROQ_API_KEY", "").strip()
    if env_key:
        return env_key
    try:
        with open(GROQ_KEY_PATH, "r", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def parse_duration_ms(raw: str) -> int:
    if not raw:
        return 0
    s = raw.strip().lower()
    total_ms = 0.0
    for val, unit in re.findall(r"(\d+(?:\.\d+)?)\s*(ms|h|m|s)", s):
        num = float(val)
        if unit == "ms":
            total_ms += num
        elif unit == "s":
            total_ms += num * 1000.0
        elif unit == "m":
            total_ms += num * 60_000.0
        elif unit == "h":
            total_ms += num * 3_600_000.0
    return int(round(total_ms))


def save_groq_limits(headers, duration_sec: float = 0.0, ok: bool = True, error: str = "") -> None:
    try:
        os.makedirs(CACHE_DIR, exist_ok=True)
        prev = {}
        try:
            with open(LIMITS_PATH, "r", encoding="utf-8") as f:
                prev = json.load(f)
        except Exception:
            prev = {}

        now_ms = int(time.time() * 1000)

        def get_hdr(name: str) -> str:
            if not headers:
                return ""
            val = headers.get(name)
            return str(val).strip() if val is not None else ""

        def to_int(val: str, fallback: int) -> int:
            try:
                return int(float(val))
            except Exception:
                return fallback

        audio_lim = to_int(get_hdr("x-ratelimit-limit-audio-seconds"), int(prev.get("audioSecondsLimit") or 7200))
        audio_rem = to_int(get_hdr("x-ratelimit-remaining-audio-seconds"), int(prev.get("audioSecondsRemaining") or audio_lim))
        audio_rst_ms = parse_duration_ms(get_hdr("x-ratelimit-reset-audio-seconds"))
        req_lim = to_int(get_hdr("x-ratelimit-limit-requests"), int(prev.get("requestsLimit") or 2000))
        req_rem = to_int(get_hdr("x-ratelimit-remaining-requests"), int(prev.get("requestsRemaining") or req_lim))
        req_rst_ms = parse_duration_ms(get_hdr("x-ratelimit-reset-requests"))

        payload = {
            "ok": bool(ok),
            "provider": "groq",
            "model": GROQ_MODEL,
            "updatedAt": now_ms,
            "audioSecondsLimit": audio_lim,
            "audioSecondsRemaining": max(0, min(audio_lim, audio_rem)),
            "audioSecondsResetAt": (now_ms + audio_rst_ms) if audio_rst_ms > 0 else int(prev.get("audioSecondsResetAt") or 0),
            "requestsLimit": req_lim,
            "requestsRemaining": max(0, min(req_lim, req_rem)),
            "requestsResetAt": (now_ms + req_rst_ms) if req_rst_ms > 0 else int(prev.get("requestsResetAt") or 0),
            "lastDurationSec": round(float(duration_sec or 0.0), 2),
            "totalRequests": int(prev.get("totalRequests") or 0) + (1 if ok else 0),
            "totalAudioSeconds": round(float(prev.get("totalAudioSeconds") or 0.0) + (float(duration_sec or 0.0) if ok else 0.0), 2),
            "error": error or "",
        }
        tmp_path = f"{LIMITS_PATH}.tmp.{os.getpid()}"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2, ensure_ascii=False)
        os.replace(tmp_path, LIMITS_PATH)
    except Exception as exc:
        print(f"warn: failed to save groq limits: {exc}", file=sys.stderr)


def prepare_groq_audio(audio_path: str):
    """Return (file_bytes, filename, mime_type) suitable for Groq Whisper API."""
    ext = os.path.splitext(audio_path)[1].lower()
    if ext == ".oga":
        with open(audio_path, "rb") as f:
            return f.read(), "voice.ogg", "audio/ogg"
    if ext in GROQ_SUPPORTED_EXTS:
        with open(audio_path, "rb") as f:
            fname = os.path.basename(audio_path) or f"audio{ext}"
            return f.read(), fname, "application/octet-stream"
    # Transcode unknown containers (or extract audio track) to compact OGG Opus via ffmpeg
    tmp_ogg = os.path.join(tempfile.gettempdir(), f"kurisu-groq-{uuid.uuid4().hex}.ogg")
    try:
        proc = subprocess.run(
            ["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-i", audio_path, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "24k", tmp_ogg],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        if proc.returncode != 0 or not os.path.isfile(tmp_ogg):
            raise RuntimeError(proc.stderr.decode("utf-8", errors="replace").strip() or "ffmpeg transcode failed")
        with open(tmp_ogg, "rb") as f:
            return f.read(), "voice.ogg", "audio/ogg"
    finally:
        try:
            if os.path.exists(tmp_ogg):
                os.remove(tmp_ogg)
        except OSError:
            pass


def build_multipart(fields: list, files: list):
    boundary = f"----KurisuSTT{uuid.uuid4().hex}"
    chunks = []
    for name, value in fields:
        chunks.append(f"--{boundary}\r\n".encode("ascii"))
        chunks.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8"))
        chunks.append(str(value).encode("utf-8"))
        chunks.append(b"\r\n")
    for name, filename, content_type, data in files:
        safe_fn = filename.replace('"', "")
        chunks.append(f"--{boundary}\r\n".encode("ascii"))
        chunks.append(f'Content-Disposition: form-data; name="{name}"; filename="{safe_fn}"\r\n'.encode("utf-8"))
        chunks.append(f"Content-Type: {content_type}\r\n\r\n".encode("ascii"))
        chunks.append(data)
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("ascii"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def transcribe_groq(audio_path: str, language: str, api_key: str) -> str:
    data, filename, mime = prepare_groq_audio(audio_path)
    if not data:
        return ""
    fields = [
        ("model", GROQ_MODEL),
        ("response_format", "verbose_json"),
        ("temperature", "0"),
    ]
    if language:
        fields.append(("language", language))
    body, content_type = build_multipart(fields, [("file", filename, mime, data)])
    req = urllib.request.Request(
        GROQ_URL,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": content_type,
            "User-Agent": "Kurisu-Amadeus-STT/1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            parsed = json.loads(raw)
            duration = float(parsed.get("duration") or 0.0)
            save_groq_limits(resp.headers, duration_sec=duration, ok=True)
            segments = parsed.get("segments")
            if isinstance(segments, list) and segments:
                kept = []
                for seg in segments:
                    txt = str(seg.get("text") or "").strip()
                    no_speech = float(seg.get("no_speech_prob") or 0.0)
                    avg_lp = float(seg.get("avg_logprob") or 0.0)
                    if not txt:
                        continue
                    # Filter classic silence hallucinations (high no_speech_prob + low confidence)
                    if no_speech >= 0.65 and avg_lp <= -0.6:
                        continue
                    kept.append(txt)
                return " ".join(kept).strip()
            return str(parsed.get("text") or "").strip()
    except urllib.error.HTTPError as err:
        err_body = ""
        try:
            err_body = err.read().decode("utf-8", errors="replace")[:300]
        except Exception:
            pass
        save_groq_limits(err.headers, duration_sec=0.0, ok=False, error=f"HTTP {err.code}: {err_body}")
        if err.code == 429:
            raise GroqRateLimitError(f"Groq STT HTTP 429 Too Many Requests: {err_body}")
        raise RuntimeError(f"Groq STT HTTP {err.code}: {err_body}")


def decode_audio_ffmpeg(audio_path: str):
    import numpy as np

    proc = subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-loglevel",
            "error",
            "-i",
            audio_path,
            "-f",
            "f32le",
            "-ac",
            "1",
            "-ar",
            "16000",
            "pipe:1",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg decode failed ({proc.returncode}): {err}")
    return np.frombuffer(proc.stdout, dtype=np.float32)


def transcribe_local(audio_path: str, model_name: str, language: str) -> str:
    import numpy as np
    from faster_whisper import WhisperModel

    os.makedirs(CACHE_DIR, exist_ok=True)
    threads = max(1, int(os.environ.get("KURISU_STT_THREADS", "2")))
    audio = decode_audio_ffmpeg(audio_path)
    if audio.size == 0 or float(np.max(np.abs(audio))) < 0.005:
        return ""

    model = WhisperModel(
        model_name,
        device="cpu",
        compute_type="int8",
        cpu_threads=threads,
        download_root=CACHE_DIR,
    )
    lang = language.strip() or None

    def run_pass(use_vad: bool) -> str:
        kwargs = {
            "beam_size": 5,
            "vad_filter": use_vad,
            "condition_on_previous_text": False,
        }
        if lang:
            kwargs["language"] = lang
        if use_vad:
            kwargs["vad_parameters"] = {
                "threshold": 0.35,
                "min_speech_duration_ms": 100,
                "min_silence_duration_ms": 500,
            }
        segments, _info = model.transcribe(audio, **kwargs)
        parts = [seg.text.strip() for seg in segments if seg.text and seg.text.strip()]
        return " ".join(parts).strip()

    text = run_pass(True)
    if not text and float(np.max(np.abs(audio))) >= 0.02:
        text = run_pass(False)
    return text


def main() -> int:
    parser = argparse.ArgumentParser(description="Transcribe audio file to stdout")
    parser.add_argument("audio_path", help="Path to audio file (.ogg, .mp3, .wav, .m4a, etc.)")
    parser.add_argument("--model", default=os.environ.get("KURISU_STT_MODEL", "small"), help="Local fallback model")
    parser.add_argument("--language", default=os.environ.get("KURISU_STT_LANGUAGE", ""))
    parser.add_argument("--local-only", action="store_true", help="Skip Groq API and run local faster-whisper")
    parser.add_argument("--json", action="store_true", help="Emit JSON result for Amadeus API")
    parser.add_argument("--preload", action="store_true", help="Only download/warm up local fallback model and exit")
    args = parser.parse_args()

    if args.preload:
        from faster_whisper import WhisperModel
        os.makedirs(CACHE_DIR, exist_ok=True)
        WhisperModel(args.model, device="cpu", compute_type="int8", cpu_threads=2, download_root=CACHE_DIR)
        print(f"READY:{args.model}", file=sys.stderr)
        return 0

    if not os.path.isfile(args.audio_path):
        if args.json:
            sys.stdout.write(json.dumps({"ok": False, "error": "аудиофайл не найден"}, ensure_ascii=False) + "\n")
            return 0
        print(f"Audio file not found: {args.audio_path}", file=sys.stderr)
        return 2

    lang = args.language.strip()
    groq_key = "" if args.local_only else read_groq_key()
    text = ""
    provider = "local"

    if groq_key:
        try:
            text = transcribe_groq(args.audio_path, lang, groq_key)
            provider = "groq"
        except GroqRateLimitError as exc:
            print(f"Groq STT rate limited: {exc}", file=sys.stderr)
            if args.json:
                sys.stdout.write(
                    json.dumps(
                        {
                            "ok": False,
                            "rateLimited": True,
                            "provider": "groq",
                            "error": "голосовое api кончилось — напиши текстом",
                        },
                        ensure_ascii=False,
                    )
                    + "\n"
                )
                return 0
            sys.stdout.write(RATE_LIMIT_TELEGRAM_TEXT + "\n")
            return 0
        except Exception as exc:
            print(f"Groq STT failed, falling back to local faster-whisper: {exc}", file=sys.stderr)
            text = transcribe_local(args.audio_path, args.model, lang)
            provider = "local"
    else:
        text = transcribe_local(args.audio_path, args.model, lang)
        provider = "local"

    if args.json:
        sys.stdout.write(json.dumps({"ok": True, "text": text, "provider": provider}, ensure_ascii=False) + "\n")
        return 0

    if text:
        sys.stdout.write(text + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
