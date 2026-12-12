# pi-radiance-vision

A pi extension that lets a session understand files the built-in `read`
tool cannot: **video, animated GIF, still images, PDFs, and text files**.
Media understanding is routed to the local Radiance engine and comes back
as text; two further tools put the visuals or the file itself into the
session context.

The name is deliberately modest: this covers pixels, pages, and prose.
There is no audio path — the served model has no audio tower.

## Tools

| Tool | Params | What it returns |
| --- | --- | --- |
| `vision_file_enquire` | `path`, `prompt`, `detail`, `reasoning` | One round trip: file → engine → **text answer**. The workhorse. |
| `vision_file_slides` | `path`, `at`, `count`, `maxPx` | Up to 6 **image blocks** (key frames / key pages), extracted locally. |
| `vision_file_full_ingest` | `path`, `textOnly` | The file itself becomes **context-resident**, for repeated questions. |

### `vision_file_enquire`

Sends the file to the engine (default `http://127.0.0.1:8092/v1`, override
`PI_VISION_BASE_URL`) and returns the engine's text answer. Routing is
minimal — the extension classifies, the engine adjudicates:

- video / GIF / animated webp → `video_url` part (motion path; single-frame
  GIFs are detected via ffprobe and routed as stills)
- stills → `image_url` part
- everything else → `file` part (PDFs go through the engine's pdfium text
  extraction; whitelisted text types inline)

For media, the answer ends with a `KEY:` trailer naming the load-bearing
moments/pages; the extension parses it and points at `vision_file_slides`.

### `vision_file_slides`

Extracts frames (ffmpeg) or PDF pages (pdftoppm, 96 dpi ≈ print size) and
returns them as `ImageContent` blocks — source resolution by default,
optional `maxPx` caps the longest side (never upscales). Gated on the
session model accepting image input; degrades with a clear message
otherwise.

### `vision_file_full_ingest`

For a file the user will ask *multiple* questions about, enquire re-reads
it per question; ingest pays the cost once:

- **stills** ride as ordinary `ImageContent` (cross-provider, restart-safe);
- **text/code** files inline as text (≤ 1 MiB);
- **motion media and native PDFs** use the *marker path*: bytes live in the
  extension's memory, only a short `[vision-ingest:<id>]` marker rides in
  context, and a scoped `before_provider_request` rewriter injects the real
  `video_url` / `file` part at Radiance request time. GIFs are transcoded
  to MP4 on the way (a 3.4 MiB GIF became 0.2 MiB). PDFs additionally carry
  rendered page images (100 dpi, first 12 pages) so visual questions stay
  answerable; `textOnly: true` skips the images for a much cheaper resident
  footprint.

## Degradation

| situation | behavior |
| --- | --- |
| engine unreachable | handled error text ("Is the engine running? …") |
| non-Radiance provider, ingest markers | explanatory text note instead of media part |
| session model without image input, slides | clear message; enquire still works |
| pi restart after ingest | in-memory bytes are gone; markers explain themselves, re-ingest if needed |

Portability note: the transport is plain OpenAI-shaped chat completions,
but the *part vocabulary* is not — `video_url` and `file` parts are
Radiance extensions. Only stills (`image_url`) and text are portable to
other OpenAI-compatible servers.

## Measured costs (live, `usage.prompt_tokens`)

| payload | tokens |
| --- | --- |
| PDF text-only ingest (13–15 pp) | ~31–32 k |
| PDF text + 12 page images (dense rulebook) | ~53 k |
| 1 page image @ 100 dpi | ~920 |
| 12 page images @ 100 dpi | ~1730/page (cost rises with batch size) |
| video via marker path (~2 s clip) | ~840 |
| GIF as single `image_url` frame | ~155 |

Rule of thumb: enquire for one question, slides for "show me that",
ingest only for multi-question sessions — and prefer `textOnly` unless
layout/figures matter.

## Requirements

- **Engine:** an OpenAI-compatible multimodal server. Default
  `http://127.0.0.1:8092/v1` (Radiance); override with `PI_VISION_BASE_URL`.
  Full capability needs a server that accepts `video_url` and `file` parts —
  for Radiance that means `documents: true` plus a pdfium-enabled build (the
  PDF text-extraction path). Any OpenAI-compatible multimodal server covers
  stills and text.
- **Binaries** (for `vision_file_slides`, PDF page rendering, and GIF
  transcoding): `ffmpeg`, `ffprobe`, and `pdftoppm` (from poppler-utils).
  They resolve from, in order:

  1. `PI_VISION_FFMPEG` / `PI_VISION_FFPROBE` / `PI_VISION_PDFTOPPM`
  2. a `vision-bin.ts` constants file next to the extension, or
     `~/.pi/agent/vision-bin.ts` — kept *outside* the extensions directory,
     since pi auto-loads every top-level `*.ts` there as an extension
  3. PATH

## Setup

```sh
# 1. start your engine (whatever command starts your OpenAI-compatible server)
# 2. load the extension:
pi -e /path/to/pi-radiance-vision/extensions/vision-reader.ts
#    …or symlink it into ~/.pi/agent/extensions/ to have it auto-loaded.
```

Then ask the session to `vision_file_enquire` a file.

## Limitations

- Media understanding requires an engine that speaks the Radiance part
  vocabulary (see Requirements); the extension is a client for it, not a
  general-purpose vision layer.
- Ingested media bytes are memory-resident: a pi restart drops them.
- No audio (see above). Office docs (docx/pptx/xlsx) have no engine path
  either — the server refuses them; a `libreoffice --convert-to pdf`
  sidecar would be the phase-2 option, undecided.

## Rollback

Removing the extension is deleting its file or symlink from
`~/.pi/agent/extensions/` (plus any generated `vision-bin.ts`). Server-side
PDF support is independent config/build flags and can be reverted on its
own; the plain `image_url`/`video_url` paths are unaffected either way.