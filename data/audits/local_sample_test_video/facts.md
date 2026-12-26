# Video Watch Audit: sample_test_video.mp4
- **Video ID**: `local_sample_test_video`
- **Source**: G:\projects\mcps\hookgrid\youtube-research-watcher-mcp\tests\sample_test_video.mp4
- **Duration**: 10.0s | **Resolution**: 640x360 @ 30.0 fps
- **Transcription Engine**: faster-whisper (small, int8, vad_filter=True)

## 1. Vocal Delivery, Pitch & Volume Profile
- **Overall RMS Volume**: -25.1 dBFS | **Dynamic Range**: 39.6 dB
- **Mean Pitch (F0)**: 198.3 Hz (Std: 60.2 Hz — Expressiveness: **high**)
- **Detected SFX / Audio Transients**: 4

### Energy & Pitch Timeline (2s windows)
| Window | RMS (dBFS) | Pitch (Hz) | Energy |
|---|---:|---:|---|
| 00:00.00–00:02.00 | -14.9 | 180.6 | loud/intense |
| 00:02.00–00:04.00 | -16.3 | 189.8 | moderate |
| 00:04.00–00:06.00 | -20.3 | 261.4 | moderate |
| 00:06.00–00:08.00 | -19.6 | 161.2 | moderate |
| 00:08.00–00:10.00 | -54.5 | - | silent/pause |

## 2. SFX & Audio Events Mapped to Video Frames
| Timestamp | Frame # | Sampled Tile # | SFX Type | Intensity / Duration |
|---|---:|---:|---|---|
| 00:03.00 | 90 | 2 | `impact_or_boom` | 5.25x |
| 00:03.30 | 99 | 2 | `whoosh_or_swell` | 1.7x |
| 00:06.00 | 180 | 4 | `whoosh_or_swell` | 4.31x |
| 00:06.00 | 180 | 4 | `high_transient_click_or_zing` | 4.62x |

## 3. Visual Pacing & Scene Cuts (2 cuts across 7 sampled frames)
- **Contact Sheets Generated**: 1
  - `contact_sheet_1.jpg`

## 4. Aligned Script / Speech Timeline
- Speech segments detected via VAD fallback (0 silence breaks). Install `faster-whisper` for full word-level ASR.

## 5. Caller LLM Visual & Narrative Analysis

- **Hook**: Strong color contrast cut at 00:03.00 synced with sub-bass boom.
