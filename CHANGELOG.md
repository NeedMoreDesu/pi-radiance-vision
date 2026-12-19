# Changelog

## [0.1.1] - 2026-12-19

- Added MIT `LICENSE` and the `license` field in `package.json`. (0.1.0
  shipped without one; npm versions are immutable, hence the bump.)

## [0.1.0] - 2026-12-19

Initial release.

- `vision_file_enquire` — one round trip: file → local Radiance engine →
  text answer. Routes video/GIF/animated webp as `video_url`, stills as
  `image_url`, everything else as `file` (PDF text via pdfium); parses the
  engine's `KEY:` trailer into a pointer at `vision_file_slides`.
- `vision_file_slides` — up to 6 key frames (ffmpeg) / PDF pages (pdftoppm)
  as on-demand re-rendered `image_url` derivatives; restart-safe, inline
  TUI rendering, optional `maxPx` cap.
- `vision_file_full_ingest` — context-resident file for repeated questions:
  stills as `ImageContent`, text inline, motion media and PDFs via
  self-contained markers re-read from disk; GIF→MP4 transcode; PDF page
  images (first 12, 100 dpi) with `textOnly` opt-out.
- Vision hack protection: 1 px white border on every image byte sent to an
  LLM (`PI_VISION_NO_BORDER` to disable).
- Requires a local Radiance engine (default `http://127.0.0.1:8092/v1`,
  override `PI_VISION_BASE_URL`) plus `ffmpeg`/`ffprobe`/`pdftoppm` for
  slides, PDF pages, and GIF transcoding. See README → Requirements.