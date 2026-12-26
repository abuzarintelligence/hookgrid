#!/usr/bin/env python3
"""
Free Local Video Watcher Pipeline (Zero paid APIs, Zero internal LLMs).
Extracts:
  1. Video & Audio via yt-dlp / ffmpeg (or local file)
  2. Voice transcription with faster-whisper 'base' (VAD + word timestamps)
  3. Pitch (F0 Hz), Volume (dBFS), Dynamic Range & Energy contours
  4. SFX & Transient Audio Events (Impact/Boom, Whoosh, High-Transient, Silence Drop)
  5. Frame-by-frame scene cuts, brightness/color/motion stats (parallelized)
  6. Labeled Contact Sheets (4x4 grids with timestamp, frame#, CUT & SFX badges)
  7. LLM-ready facts.md + audit.json
"""

import argparse
import concurrent.futures
import json
import math
import os
import re
import subprocess
import sys
import wave
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import signal


def get_dynamic_workers(kind="cpu"):
    cpus = os.cpu_count() or 2
    if kind == "io":
        return min(12, max(2, cpus * 2))
    return min(8, max(1, cpus))


def fmt_ts(sec: float) -> str:
    sec = max(0.0, float(sec))
    m = int(sec // 60)
    s = sec % 60
    return f"{m:02d}:{s:05.2f}"


def run_cmd(cmd):
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"Command failed ({' '.join(cmd[:4])}): {proc.stderr[-500:]}")
    return proc.stdout, proc.stderr


def probe_video(video_path: str) -> dict:
    out, _ = run_cmd([
        "ffprobe", "-v", "quiet", "-print_format", "json",
        "-show_format", "-show_streams", video_path
    ])
    info = json.loads(out)
    v_stream = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), {})
    a_stream = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), {})
    fps_raw = v_stream.get("r_frame_rate", "30/1")
    try:
        num, den = fps_raw.split("/")
        fps = float(num) / max(1.0, float(den))
    except Exception:
        fps = 30.0
    duration = float(info.get("format", {}).get("duration") or v_stream.get("duration") or 0.0)
    return {
        "duration_sec": round(duration, 2),
        "width": int(v_stream.get("width") or 0),
        "height": int(v_stream.get("height") or 0),
        "fps": round(fps, 2),
        "has_audio": bool(a_stream),
        "audio_sample_rate": int(a_stream.get("sample_rate") or 0),
    }


def extract_audio_tracks(video_path: str, out_dir: Path):
    full_wav = out_dir / "audio_full.wav"
    voice_wav = out_dir / "audio_voice.wav"
    # Full-bandwidth 22050Hz mono for SFX & spectral analysis
    run_cmd([
        "ffmpeg", "-y", "-i", video_path, "-vn",
        "-ac", "1", "-ar", "22050", "-acodec", "pcm_s16le", str(full_wav)
    ])
    # Voice-normalized 16000Hz mono for faster-whisper & pitch analysis
    run_cmd([
        "ffmpeg", "-y", "-i", video_path, "-vn",
        "-af", "highpass=f=80,lowpass=f=7500,loudnorm=I=-16:TP=-1.5:LRA=11",
        "-ac", "1", "-ar", "16000", "-acodec", "pcm_s16le", str(voice_wav)
    ])
    return full_wav, voice_wav


def read_wav_float(wav_path: Path):
    with wave.open(str(wav_path), "rb") as wf:
        sr = wf.getframerate()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)
    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    return sr, samples


def estimate_pitch_hz(frame: np.ndarray, sr: int) -> float | None:
    if len(frame) < 256:
        return None
    rms = float(np.sqrt(np.mean(frame ** 2)))
    if rms < 0.015:
        return None
    frame = frame - np.mean(frame)
    corr = np.correlate(frame, frame, mode="full")[len(frame) - 1:]
    min_lag = max(1, int(sr / 420))   # 420 Hz max
    max_lag = min(len(corr) - 1, int(sr / 65))  # 65 Hz min
    if max_lag <= min_lag:
        return None
    sub = corr[min_lag:max_lag]
    if len(sub) == 0 or corr[0] <= 0:
        return None
    peak_idx = int(np.argmax(sub))
    if sub[peak_idx] / corr[0] < 0.32:
        return None
    return round(float(sr / (min_lag + peak_idx)), 1)


def analyze_audio_and_sfx(full_wav: Path, voice_wav: Path, fps: float) -> dict:
    sr_full, y_full = read_wav_float(full_wav)
    sr_v, y_voice = read_wav_float(voice_wav)
    duration = len(y_full) / max(1, sr_full)

    # 1. Pitch & Volume Contours in 2-second buckets
    bucket_sec = 2.0
    n_buckets = max(1, int(math.ceil(duration / bucket_sec)))
    contours = []
    all_pitches = []
    all_rms_db = []

    for i in range(n_buckets):
        t0 = i * bucket_sec
        t1 = min(duration, (i + 1) * bucket_sec)
        s0, s1 = int(t0 * sr_v), int(t1 * sr_v)
        seg = y_voice[s0:s1]
        if len(seg) == 0:
            continue
        rms = float(np.sqrt(np.mean(seg ** 2)) + 1e-9)
        peak = float(np.max(np.abs(seg)) + 1e-9)
        rms_db = round(20.0 * math.log10(rms), 1)
        peak_db = round(20.0 * math.log10(peak), 1)
        all_rms_db.append(rms_db)

        # Estimate pitch over 40ms sub-windows
        win = int(0.04 * sr_v)
        step = int(0.02 * sr_v)
        pitches = []
        for p_start in range(0, max(1, len(seg) - win), step):
            f0 = estimate_pitch_hz(seg[p_start:p_start + win], sr_v)
            if f0:
                pitches.append(f0)
        mean_f0 = round(float(np.mean(pitches)), 1) if pitches else None
        if mean_f0:
            all_pitches.extend(pitches)

        contours.append({
            "start_sec": round(t0, 2),
            "end_sec": round(t1, 2),
            "rms_dbfs": rms_db,
            "peak_dbfs": peak_db,
            "pitch_hz_mean": mean_f0,
            "energy_label": (
                "silent/pause" if rms_db < -40 else
                "quiet" if rms_db < -26 else
                "moderate" if rms_db < -16 else "loud/intense"
            ),
        })

    # 2. SFX & Transient Detection via Multi-Band Spectral Flux (50ms hop)
    hop = int(0.05 * sr_full)
    nperseg = 1024
    sfx_events = []

    if len(y_full) > nperseg:
        freqs, times, Zxx = signal.stft(y_full, fs=sr_full, nperseg=nperseg, noverlap=nperseg - hop)
        mag = np.abs(Zxx)
        sub_mask = (freqs >= 20) & (freqs <= 140)
        mid_mask = (freqs > 140) & (freqs <= 2000)
        high_mask = (freqs > 2000) & (freqs <= 8500)

        sub_e = np.mean(mag[sub_mask, :], axis=0) if np.any(sub_mask) else np.zeros(mag.shape[1])
        mid_e = np.mean(mag[mid_mask, :], axis=0) if np.any(mid_mask) else np.zeros(mag.shape[1])
        high_e = np.mean(mag[high_mask, :], axis=0) if np.any(high_mask) else np.zeros(mag.shape[1])

        def detect_spikes(arr, label):
            if len(arr) < 5:
                return []
            diff = np.maximum(0.0, np.diff(arr, prepend=arr[0]))
            thresh = float(np.mean(diff) + 2.6 * np.std(diff))
            if thresh <= 1e-6:
                return []
            peaks, _ = signal.find_peaks(diff, height=thresh, distance=max(1, int(0.6 / 0.05)))
            out = []
            for p in peaks:
                t = float(times[p])
                out.append({
                    "timestamp_sec": round(t, 2),
                    "timestamp": fmt_ts(t),
                    "frame_index": int(round(t * fps)),
                    "sfx_type": label,
                    "intensity": round(float(diff[p] / max(1e-6, thresh)), 2),
                })
            return out

        sfx_events.extend(detect_spikes(sub_e, "impact_or_boom"))
        sfx_events.extend(detect_spikes(mid_e, "whoosh_or_swell"))
        sfx_events.extend(detect_spikes(high_e, "high_transient_click_or_zing"))

    # Detect dramatic silence drops (>= 0.45s below -42 dBFS)
    win_sil = int(0.15 * sr_full)
    in_sil = False
    sil_start = 0.0
    for idx in range(0, len(y_full), win_sil):
        chunk = y_full[idx:idx + win_sil]
        if len(chunk) == 0:
            continue
        db = 20.0 * math.log10(float(np.sqrt(np.mean(chunk ** 2)) + 1e-9))
        t = idx / sr_full
        if db < -42.0 and not in_sil:
            in_sil = True
            sil_start = t
        elif db >= -42.0 and in_sil:
            in_sil = False
            if t - sil_start >= 0.45:
                sfx_events.append({
                    "timestamp_sec": round(sil_start, 2),
                    "timestamp": fmt_ts(sil_start),
                    "frame_index": int(round(sil_start * fps)),
                    "sfx_type": "silence_drop",
                    "duration_sec": round(t - sil_start, 2),
                })

    sfx_events.sort(key=lambda x: x["timestamp_sec"])

    return {
        "summary": {
            "overall_rms_dbfs": round(float(np.mean(all_rms_db)), 1) if all_rms_db else None,
            "dynamic_range_db": round(float(np.max(all_rms_db) - np.min(all_rms_db)), 1) if all_rms_db else None,
            "pitch_hz_mean": round(float(np.mean(all_pitches)), 1) if all_pitches else None,
            "pitch_hz_std": round(float(np.std(all_pitches)), 1) if all_pitches else None,
            "vocal_expressiveness": (
                "high" if all_pitches and np.std(all_pitches) > 35 else
                "moderate" if all_pitches and np.std(all_pitches) > 18 else "steady/monotone"
            ),
            "sfx_events_count": len(sfx_events),
        },
        "contours_2s": contours,
        "sfx_events": sfx_events,
    }


def transcribe_voice(voice_wav: Path, whisper_model: str = "base") -> dict:
    try:
        from faster_whisper import WhisperModel
        try:
            model = WhisperModel(whisper_model, device="cpu", compute_type="int8", local_files_only=True)
        except Exception:
            model = WhisperModel(whisper_model, device="cpu", compute_type="int8")
        segments_iter, info = model.transcribe(
            str(voice_wav),
            vad_filter=True,
            vad_parameters=dict(min_silence_duration_ms=400),
            word_timestamps=True,
        )
        segments = []
        total_words = 0
        for seg in segments_iter:
            words = [
                {"word": w.word.strip(), "start": round(w.start, 2), "end": round(w.end, 2)}
                for w in (seg.words or [])
            ]
            total_words += len(words) or len(seg.text.split())
            dur = max(0.1, seg.end - seg.start)
            wpm = round((len(seg.text.split()) / dur) * 60.0, 1)
            segments.append({
                "start_sec": round(seg.start, 2),
                "end_sec": round(seg.end, 2),
                "timestamp": f"{fmt_ts(seg.start)} -> {fmt_ts(seg.end)}",
                "text": seg.text.strip(),
                "wpm": wpm,
                "words": words,
            })
        return {
            "engine": f"faster-whisper ({whisper_model}, int8, vad_filter=True)",
            "language": getattr(info, "language", "en"),
            "segment_count": len(segments),
            "total_words": total_words,
            "segments": segments,
        }
    except ImportError:
        # Clean offline fallback using ffmpeg silencedetect
        _, stderr = run_cmd([
            "ffmpeg", "-i", str(voice_wav), "-af", "silencedetect=noise=-35dB:d=0.4",
            "-f", "null", "-"
        ])
        starts = [float(x) for x in re.findall(r"silence_start:\s*([0-9.]+)", stderr)]
        ends = [float(x) for x in re.findall(r"silence_end:\s*([0-9.]+)", stderr)]
        return {
            "engine": "vad_fallback (faster-whisper not installed in this environment)",
            "language": "unknown",
            "segment_count": 0,
            "total_words": 0,
            "silence_intervals_count": len(starts),
            "silence_starts_sec": [round(x, 2) for x in starts[:30]],
            "silence_ends_sec": [round(x, 2) for x in ends[:30]],
            "segments": [],
        }


def analyze_single_frame(args):
    idx, fpath, t_sec, fps = args
    img = cv2.imread(str(fpath))
    if img is None:
        return None
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    hist = cv2.calcHist([hsv], [0, 1], None, [16, 16], [0, 180, 0, 256])
    cv2.normalize(hist, hist)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    brightness = round(float(np.mean(gray)), 1)
    contrast = round(float(np.std(gray)), 1)
    mean_bgr = np.mean(img, axis=(0, 1))
    dom_hex = "#{:02x}{:02x}{:02x}".format(int(mean_bgr[2]), int(mean_bgr[1]), int(mean_bgr[0]))
    return {
        "sample_idx": idx,
        "path": str(fpath),
        "timestamp_sec": round(t_sec, 2),
        "timestamp": fmt_ts(t_sec),
        "frame_index": int(round(t_sec * fps)),
        "brightness": brightness,
        "contrast": contrast,
        "dominant_hex": dom_hex,
        "_hist": hist,
    }


def extract_frames_and_contact_sheets(
    video_path: str,
    out_dir: Path,
    duration_sec: float,
    fps: float,
    interval_sec: float,
    sfx_events: list,
):
    frames_dir = out_dir / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)

    # Extract frames at 1 / interval_sec
    out_pattern = str(frames_dir / "frame_%05d.jpg")
    run_cmd([
        "ffmpeg", "-y", "-i", video_path,
        "-vf", f"fps=1/{interval_sec},scale=480:-1",
        "-q:v", "3", out_pattern
    ])

    frame_files = sorted(frames_dir.glob("frame_*.jpg"))
    tasks = [
        (i, fp, i * interval_sec, fps)
        for i, fp in enumerate(frame_files)
    ]

    workers = get_dynamic_workers("cpu")
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        analyzed = [r for r in ex.map(analyze_single_frame, tasks) if r is not None]

    # Detect scene cuts via histogram correlation
    scene_cuts = []
    prev_hist = None
    for item in analyzed:
        h = item.pop("_hist")
        if prev_hist is not None:
            corr = float(cv2.compareHist(prev_hist, h, cv2.HISTCMP_CORREL))
            item["scene_similarity"] = round(corr, 3)
            if corr < 0.72:
                item["is_scene_cut"] = True
                scene_cuts.append({
                    "timestamp_sec": item["timestamp_sec"],
                    "timestamp": item["timestamp"],
                    "frame_index": item["frame_index"],
                    "similarity_score": item["scene_similarity"],
                })
            else:
                item["is_scene_cut"] = False
        else:
            item["scene_similarity"] = 1.0
            item["is_scene_cut"] = True
        prev_hist = h

    # Map SFX events to nearest sampled frame
    for ev in sfx_events:
        if analyzed:
            nearest = min(analyzed, key=lambda f: abs(f["timestamp_sec"] - ev["timestamp_sec"]))
            ev["nearest_sampled_frame"] = nearest["sample_idx"]
            nearest.setdefault("sfx_badges", []).append(ev["sfx_type"])

    # Build 4x4 labeled contact sheets (16 frames per sheet)
    sheets = []
    per_sheet = 16
    cols, rows = 4, 4
    tile_w, tile_h = 320, 180
    font = ImageFont.load_default()

    for s_idx in range(0, len(analyzed), per_sheet):
        chunk = analyzed[s_idx:s_idx + per_sheet]
        canvas = Image.new("RGB", (cols * tile_w, rows * tile_h), (18, 18, 22))
        draw = ImageDraw.Draw(canvas)
        for j, item in enumerate(chunk):
            r_idx, c_idx = divmod(j, cols)
            x0, y0 = c_idx * tile_w, r_idx * tile_h
            try:
                im = Image.open(item["path"]).convert("RGB")
                im = im.resize((tile_w, tile_h), Image.Resampling.LANCZOS)
                canvas.paste(im, (x0, y0))
            except Exception:
                pass
            badges = []
            if item.get("is_scene_cut"):
                badges.append("CUT")
            for b in item.get("sfx_badges", [])[:1]:
                badges.append(b.split("_")[0].upper())
            label = f"{item['timestamp']} | F#{item['frame_index']}"
            if badges:
                label += f" [{','.join(badges)}]"
            draw.rectangle([x0, y0, x0 + tile_w, y0 + 20], fill=(0, 0, 0))
            draw.text((x0 + 6, y0 + 4), label, fill=(255, 230, 120), font=font)

        sheet_num = (s_idx // per_sheet) + 1
        sheet_path = out_dir / f"contact_sheet_{sheet_num}.jpg"
        canvas.save(sheet_path, quality=88)
        sheets.append(str(sheet_path))

    return {
        "frames_extracted": len(analyzed),
        "scene_cuts_count": len(scene_cuts),
        "scene_cuts": scene_cuts,
        "frames": analyzed,
        "contact_sheets": sheets,
        "workers_used": workers,
    }


def write_facts_md(out_dir: Path, audit: dict):
    v = audit["video_info"]
    aud = audit["audio_analysis"]["summary"]
    tr = audit["transcription"]
    vis = audit["visual_analysis"]

    lines = [
        f"# Video Watch Audit: {audit.get('title') or audit['video_id']}",
        f"- **Video ID**: `{audit['video_id']}`",
        f"- **Source**: {audit.get('url') or audit.get('local_path')}",
        f"- **Duration**: {v['duration_sec']}s | **Resolution**: {v['width']}x{v['height']} @ {v['fps']} fps",
        f"- **Transcription Engine**: {tr['engine']}",
        "",
        "## 1. Vocal Delivery, Pitch & Volume Profile",
        f"- **Overall RMS Volume**: {aud['overall_rms_dbfs']} dBFS | **Dynamic Range**: {aud['dynamic_range_db']} dB",
        f"- **Mean Pitch (F0)**: {aud['pitch_hz_mean']} Hz (Std: {aud['pitch_hz_std']} Hz — Expressiveness: **{aud['vocal_expressiveness']}**)",
        f"- **Detected SFX / Audio Transients**: {aud['sfx_events_count']}",
        "",
        "### Energy & Pitch Timeline (2s windows)",
        "| Window | RMS (dBFS) | Pitch (Hz) | Energy |",
        "|---|---:|---:|---|",
    ]
    for c in audit["audio_analysis"]["contours_2s"][:40]:
        lines.append(
            f"| {fmt_ts(c['start_sec'])}–{fmt_ts(c['end_sec'])} | {c['rms_dbfs']} | {c['pitch_hz_mean'] or '-'} | {c['energy_label']} |"
        )

    lines.extend([
        "",
        "## 2. SFX & Audio Events Mapped to Video Frames",
        "| Timestamp | Frame # | Sampled Tile # | SFX Type | Intensity / Duration |",
        "|---|---:|---:|---|---|",
    ])
    for ev in audit["audio_analysis"]["sfx_events"][:50]:
        extra = f"{ev.get('intensity', '')}x" if "intensity" in ev else f"{ev.get('duration_sec', '')}s"
        lines.append(
            f"| {ev['timestamp']} | {ev['frame_index']} | {ev.get('nearest_sampled_frame', '-')} | `{ev['sfx_type']}` | {extra} |"
        )

    lines.extend([
        "",
        f"## 3. Visual Pacing & Scene Cuts ({vis['scene_cuts_count']} cuts across {vis['frames_extracted']} sampled frames)",
        f"- **Contact Sheets Generated**: {len(vis['contact_sheets'])}",
    ])
    for cs in vis["contact_sheets"]:
        lines.append(f"  - `{Path(cs).name}`")

    lines.extend([
        "",
        "## 4. Aligned Script / Speech Timeline",
    ])
    if tr["segments"]:
        for seg in tr["segments"]:
            lines.append(f"- **[{seg['timestamp']}]** ({seg['wpm']} WPM): {seg['text']}")
    else:
        lines.append(
            f"- Speech segments detected via VAD fallback ({tr.get('silence_intervals_count', 0)} silence breaks). "
            "Install `faster-whisper` for full word-level ASR."
        )

    facts_path = out_dir / "facts.md"
    facts_path.write_text("\n".join(lines), encoding="utf-8")
    return str(facts_path)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--video-id", required=True)
    parser.add_argument("--video-path", required=True)
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--url", default="")
    parser.add_argument("--title", default="")
    parser.add_argument("--interval-sec", type=float, default=2.0)
    parser.add_argument("--whisper-model", default="base")
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    video_info = probe_video(args.video_path)
    full_wav, voice_wav = extract_audio_tracks(args.video_path, out_dir)

    # Run Audio/SFX analysis, Transcription, and Frame/ContactSheet extraction in parallel!
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        fut_audio = pool.submit(analyze_audio_and_sfx, full_wav, voice_wav, video_info["fps"])
        fut_tr = pool.submit(transcribe_voice, voice_wav, args.whisper_model)
        audio_res = fut_audio.result()
        vis_res = extract_frames_and_contact_sheets(
            args.video_path,
            out_dir,
            video_info["duration_sec"],
            video_info["fps"],
            args.interval_sec,
            audio_res["sfx_events"],
        )
        tr_res = fut_tr.result()

    audit = {
        "video_id": args.video_id,
        "url": args.url,
        "local_path": args.video_path,
        "title": args.title,
        "video_info": video_info,
        "audio_analysis": audio_res,
        "transcription": tr_res,
        "visual_analysis": {
            "frames_extracted": vis_res["frames_extracted"],
            "scene_cuts_count": vis_res["scene_cuts_count"],
            "scene_cuts": vis_res["scene_cuts"],
            "contact_sheets": vis_res["contact_sheets"],
            "workers_used": vis_res["workers_used"],
            "frames_sample": [
                {k: val for k, val in f.items() if k != "path"}
                for f in vis_res["frames"]
            ],
        },
    }

    facts_path = write_facts_md(out_dir, audit)
    audit["facts_path"] = facts_path

    audit_json_path = out_dir / "audit.json"
    audit_json_path.write_text(json.dumps(audit, indent=2), encoding="utf-8")
    audit["audit_json_path"] = str(audit_json_path)

    print(json.dumps({
        "ok": True,
        "video_id": args.video_id,
        "facts_path": facts_path,
        "audit_json_path": str(audit_json_path),
        "contact_sheets": vis_res["contact_sheets"],
        "frames_extracted": vis_res["frames_extracted"],
        "scene_cuts_count": vis_res["scene_cuts_count"],
        "sfx_events_count": audio_res["summary"]["sfx_events_count"],
    }))


if __name__ == "__main__":
    main()
