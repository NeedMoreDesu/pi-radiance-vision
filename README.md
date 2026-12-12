# pi-radiance-vision

A pi extension that lets a pi session understand files the built-in `read`
tool cannot: **video, animated GIF, still images, PDFs, and text files** —
routed to the local Radiance engine (port 8092), with the engine's text
understanding returned into the session. Two further tools return the
load-bearing frames/pages themselves as image blocks, and put a file
into the session context for repeated questions.

Moved out of the nixos_config repo (its plan lived at `plans/omni-reader.md`,
before the project was renamed) so the extension can be developed and
tested standalone.

## Files

| File | What |
| --- | --- |
| `extensions/vision-reader.ts` | The extension: `vision_file_enquire` (flow A), `vision_file_slides` (flow B; source-resolution frames/pages by default, optional `maxPx` longest-side cap), `vision_file_full_ingest` (context-resident media + provider-boundary rewrite). |
| `PLAN.md` | Original design plan, evidence, and the implementation checklist (server-side items included). |
| `radiance-video-findings.md` | Measurements this is built on: `video_url` vs `image_url`, token/latency anatomy, `reasoning_effort`. |

## Quick test (no nix wiring)

```sh
ai on qwen4                                  # start the engine (in another shell/session)
pi -e ~/temp/pi-radiance-vision/extensions/vision-reader.ts
```

Then ask the session to `vision_file_enquire` a file. Base URL defaults to
`http://127.0.0.1:8092/v1`; override with `PI_VISION_BASE_URL`.

Binary paths for `vision_file_slides` (ffmpeg / ffprobe / pdftoppm) resolve
from: `PI_VISION_FFMPEG` / `PI_VISION_FFPROBE` / `PI_VISION_PDFTOPPM` env vars →
an `vision-bin.ts` next to the extension (or in `~/.pi/agent/extensions/`) →
PATH lookup.

## Wiring into nixos_config

Done (2026-12-12, commit in nixos_config `home/pi.nix`): out-of-store
symlink `~/.pi/agent/extensions/vision-reader.ts` → this repo (edits picked up
by `/reload`, no rebuild), generated `~/.pi/agent/vision-bin.ts` (ffmpeg /
ffprobe / pdftoppm store paths; deliberately *outside* the extensions
directory — pi auto-loads every top-level `*.ts` there as an extension),
`pkgs.ffmpeg` + `pkgs.poppler-utils` in `home.packages`.

### Extension side (`home/pi.nix`)

- Generate `~/.pi/agent/vision-bin.ts` (NOT under `extensions/` — pi loads
  every top-level `*.ts` there as an extension) via `home.file … .text`:

  ```nix
  "vision-bin.ts".text = ''
    export default {
      ffmpeg: "${pkgs.ffmpeg}/bin/ffmpeg",
      ffprobe: "${pkgs.ffmpeg}/bin/ffprobe",
      pdftoppm: "${pkgs.poppler-utils}/bin/pdftoppm",
    };
  '';
  ```

  (The extension probes `~/.pi/agent/vision-bin.ts` as well as the directory
  next to itself, so the symlink-to-repo layout works.)
- Add `pkgs.ffmpeg` and `pkgs.poppler-utils` to `home.packages`.

### Server side (`pkgs/radiance.nix`, `home/radiance.nix`)

Done: the pdfium prefix build + `-DRAD_PDFIUM_DIR` landed in
`pkgs/radiance.nix`, `documents: true` is set in `home/radiance.nix`, and
`rad-pdf` exists in the deployed store output. Verification (PDF smoke
test, token/latency notes) is still open — see `PLAN.md`.

## Status

- [x] Extension implemented (flow A + flow B + full ingest)
- [x] nixos_config wiring (`home/pi.nix`: symlink, vision-bin.ts, packages)
- [x] Server side: pdfium + `documents: true` (verified present in config/store)
- [ ] Smoke tests against the live engine (see `PLAN.md` checklist)

## The ingest tier (native-ish video, Radiance-scoped)

`vision_file_full_ingest` puts the file itself into the session context once —
for a file the user will ask many questions about, enquire re-reads it per
question, while ingest pays the cost once and keeps it resident:

- **video** rides as-is;
- **GIFs are transcoded to MP4** (ffmpeg), so they ride the verified video
  route end to end — and shrink (a 3.4 MiB GIF became 0.2 MiB). Single-
  frame GIFs are detected via ffprobe frame count and treated as stills
  (first frame as PNG), keeping the still-image advantages;
- **motion media (video/GIF) uses the marker path** like native PDFs: the
  bytes live in the extension's memory, only a ~450-char marker rides in
  context, and the rewriter injects the `video_url` part at Radiance
  request time. The session file stays small, and whatever pi's image
  pipeline does with video-MIME ImageContent blocks becomes irrelevant;
- **PDFs ingest both channels by default** on Radiance: the document
  itself (marker path — bytes in the extension's memory, rewriter
  attaches it as a `file` part: pdfium text extraction, all pages, no
  cap) **plus** rendered page images (pdftoppm, 100 dpi, first 12
  pages) in context. Text and visual questions are both answerable
  without a second call. `textOnly: true` skips the images for a much
  cheaper resident footprint (~21k vs ~53k tokens on a dense rulebook,
  measured) but then no layout/figures are available. Off Radiance
  there is no native path, so page images only. A pi restart drops the
  in-memory bytes; the marker then degrades to an explanatory note.
- **stills** ride as ordinary `ImageContent` (cross-provider, restart-safe);
- **text/code files** inline as text.

Marker path tradeoff: ingested bytes are memory-resident, so a pi restart
drops them and the marker degrades to an explanatory note (re-ingest if
still needed).
- **text/code files** inline as text;
- **stills** ride as-is.

Video/GIF bytes ride as an `ImageContent` block with the real MIME; pi's
normal image machinery stores and resends them. A `before_provider_request`
rewriter (scoped to the openai-completions shape) then:

- on Radiance (localhost:8092): converts video/GIF `image_url` parts into
  `video_url` parts — the engine's motion path;
- on any other provider: swaps them for a text placeholder explaining the
  omission (and points at enquire), since those APIs cannot receive video.

Still images and PDF page images pass through untouched and work on any
image-capable provider; text works everywhere.

Verified against the live engine: Radiance receives a GIF on the `video_url`
path and describes the *moving* clip ("a screaming marmot with text 'Mods!'")
— including via the marker-injection wire shape (tool message + synthesized
user message carrying the part), at ~840 prompt tokens. The native PDF
injection was verified the same way.

Known open questions for the live test: how pi serializes a video-MIME
ImageContent (assumed `image_url` data URL), TUI rendering of the part, and
compaction behavior with large resident media.