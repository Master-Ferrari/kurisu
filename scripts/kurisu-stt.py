#!/home/nv1c56f5f39540/.local/share/kurisu-stt-venv/bin/python
"""Local CPU STT CLI for OpenClaw Telegram voice notes (faster-whisper int8)."""

import argparse
import os
import subprocess
import sys

# Keep stdout strictly clean for OpenClaw CLI media understanding parser.
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")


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


def main() -> int:
    parser = argparse.ArgumentParser(description="Transcribe audio file to stdout")
    parser.add_argument("audio_path", help="Path to audio file (.ogg, .mp3, .wav, .m4a, etc.)")
    parser.add_argument("--model", default=os.environ.get("KURISU_STT_MODEL", "small"))
    parser.add_argument("--language", default=os.environ.get("KURISU_STT_LANGUAGE", ""))
    parser.add_argument("--preload", action="store_true", help="Only download/warm up model cache and exit")
    args = parser.parse_args()

    from faster_whisper import WhisperModel

    cache_dir = os.environ.get("KURISU_STT_CACHE", os.path.expanduser("~/.cache/kurisu-stt"))
    os.makedirs(cache_dir, exist_ok=True)
    threads = max(1, int(os.environ.get("KURISU_STT_THREADS", "2")))

    model = WhisperModel(
        args.model,
        device="cpu",
        compute_type="int8",
        cpu_threads=threads,
        download_root=cache_dir,
    )

    if args.preload:
        print(f"READY:{args.model}", file=sys.stderr)
        return 0

    if not os.path.isfile(args.audio_path):
        print(f"Audio file not found: {args.audio_path}", file=sys.stderr)
        return 2

    import numpy as np

    audio = decode_audio_ffmpeg(args.audio_path)
    if audio.size == 0 or float(np.max(np.abs(audio))) < 0.005:
        return 0

    lang = args.language.strip() or None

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
        # Fallback for very short or quiet speech filtered out by VAD (never on digital silence)
        text = run_pass(False)

    if text:
        sys.stdout.write(text + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
