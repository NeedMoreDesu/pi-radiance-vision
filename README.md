# pi-radiance-vision

A pi extension that lets a session understand files the built-in `read`
tool cannot: **video, animated GIF, still images, PDFs, and text files**. No audio.

Media understanding is routed to the **local Radiance engine** and comes back
as text; two further tools put the visuals or the file itself into the
session context.

**The tool does not function without a local Radiance engine!**

## Tools

| Tool | Params | What it returns |
| --- | --- | --- |
| `vision_file_enquire` | `path`, `prompt`, `detail`, `reasoning` | Ask a question about a file to a detached single Q/A vision LLM. Doesn't pollute the context with the media itself, returns text only, but any subsequent questions via this tool would have to re-read the image. |
| `vision_file_slides` | `path`, `at`, `count`, `maxPx` | Ask AI to provide you the exact slides you are asking for. The slides returned are loaded into the chat context. High definition. Up to 6 **images**. |
| `vision_file_full_ingest` | `path`, `textOnly` | The full file becomes **context-resident**. Use when you are gonna ask repeated questions about the same file. |

### `vision_file_enquire`

Sends the file to the engine (default `http://127.0.0.1:8092/v1`, override
`PI_VISION_BASE_URL`) and returns the engine's text answer. Routing is
minimal — the extension classifies, the engine adjudicates:

- video / GIF / animated webp → `video_url` part (motion path; single-frame
  GIFs are detected via ffprobe and routed as still images)
- still images → `image_url` part
- everything else → `file` part (PDFs go through the engine's pdfium text
  extraction; whitelisted text types inline)

For media, the answer ends with a `KEY:` trailer naming the load-bearing
moments/pages; the extension parses it and points at `vision_file_slides`.

### `vision_file_slides`

Frames (ffmpeg) or PDF pages (pdftoppm, 96 dpi ≈ print size) are
*derivative* visuals — not first-class content — so they do not become
stored `ImageContent`. Instead each call returns a self-contained
`[vision-slides:<base64url(path)>:<f|p>:<sel>[~<cap>]]` marker carrying
the file path and selection, and the `before_provider_request` rewriter
renders it on demand (cached per recipe) and injects it as `image_url`
parts on every request. Source resolution by default, optional `maxPx`
caps the longest side (never upscales). Nothing binary sits in context or
the session file, and slides survive a pi restart by re-rendering from
the file on disk. In the TUI a custom `renderResult` draws those
frames/pages inline (respecting `terminal.showImages`) from the same
render cache, so the marker never appears as raw text; ingested PDF page
images render the same way. Gated on the session model accepting image
input; degrades with a clear message otherwise.

### `vision_file_full_ingest`

For a file the user will ask *multiple* questions about, enquire re-reads
it per question; ingest pays the cost once:

- **still images** ride as ordinary `ImageContent` (cross-provider, restart-safe);
  they are first-class content, the same shape the built-in `read` tool
  produces, so they work on any provider and survive restarts via the
  session file;
- **text/code** files inline as text (≤ 1 MiB);
- **motion media and native PDFs** use the *marker path*: only a
  `[vision-ingest:<id>:<base64url(path)>]` marker — carrying the file path — rides
  in context, and a scoped `before_provider_request` rewriter injects the real
  `video_url` / `file` part at Radiance request time; the bytes never sit in
  context or the session file and are re-read from disk after a restart. GIFs
  are transcoded
  to MP4 on the way (a 3.4 MiB GIF became 0.2 MiB). PDFs additionally
  attach rendered page images (100 dpi, first 12 pages) via a
  *self-contained* marker that carries the file path: the rewriter renders
  them on demand (cached per path/range/dpi), so no image bytes sit in
  context or the session file — and after a pi restart the pages are simply
  re-rendered from the file on disk, nothing to re-ingest;
  `textOnly: true` skips the images for a much cheaper resident footprint.

## Degradation

| situation | behavior |
| --- | --- |
| engine unreachable | handled error text ("Is the engine running? …") |
| non-Radiance provider, ingest markers (video/PDF) | explanatory text note instead of media part |
| session model without image input, slides | clear message; enquire still works |
| pi restart after video/PDF ingest | nothing lost — the marker carries the path; the bytes are re-read from disk on the next request |
| pi restart after PDF ingest (page images) | nothing lost — the marker carries the path; pages re-render from the file on the next request |
| pi restart after slides | nothing lost — the marker carries the path; frames/pages re-render from the file on the next request |

Portability note: `video_url` and `file` parts are Radiance extensions;
anywhere else they are replaced by explanatory text (see Degradation).
Still images and rendered frames/pages (ingested PDF pages, slide derivatives)
ride as `image_url`, which travels to any image-capable endpoint.

## Vision hack protection

Every image byte handed to an LLM — enquire's still-image / webp-fallback
`image_url` payloads, ingested and passthrough still images, and every rendered
frame or page (video slides, PDF slide pages, ingested PDF pages,
single-frame GIFs) — first gets a **1 px white border added from each
side**. PNGs are bordered in-process (inflate → defilter → pad →
re-encode); anything else (jpeg/webp/bmp/gif) is decoded to a PNG by
ffmpeg and then bordered by the same codec. If bordering fails (exotic
PNG, no ffmpeg), the image rides unbordered rather than being dropped.
Video (`video_url`) and native `file` parts are not image data and are
not touched.

To switch the protection off, set `PI_VISION_NO_BORDER` to any value
except `""`, `0`, `false`, `no`, or `off`:

```sh
PI_VISION_NO_BORDER=1 pi   # images ride unbordered
```

### But why?

Check out https://huggingface.co/blearyhope/Qwen4-35B-A3B-Genjutsu

I've played a bit with it and it seems that image size change completely destroys the hack.

Doesn't mean it will work for every possible hack, but 1 less attack vector.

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
ingest for multi-question sessions. PDF ingest keeps both the text and the
page images by default — pass `textOnly` only when the document is known to
be fully text (no figures, layout, or visuals worth seeing).

## Requirements

- **Engine:** Radiance — the local multimodal engine. Default
  `http://127.0.0.1:8092/v1`; override with `PI_VISION_BASE_URL`. Full
  capability needs Radiance's PDF path: `documents: true` plus a
  pdfium-enabled build (the PDF text-extraction path).
- **Binaries** (for `vision_file_slides`, PDF page rendering, and GIF
  transcoding): `ffmpeg`, `ffprobe`, and `pdftoppm` (from poppler-utils).
  They resolve from, in order:

  1. `PI_VISION_FFMPEG` / `PI_VISION_FFPROBE` / `PI_VISION_PDFTOPPM`
  2. a `vision-bin.ts` constants file next to the extension, or
     `~/.pi/agent/vision-bin.ts` — kept *outside* the extensions directory,
     since pi auto-loads every top-level `*.ts` there as an extension
  3. PATH

## Permissions

Pi extensions run with your full system permissions; this one asks for
nothing beyond that, but here is exactly what it touches:

- **Network:** HTTP requests to the Radiance engine at `PI_VISION_BASE_URL`
  (default `http://127.0.0.1:8092/v1`). The override means it can be pointed
  at any HTTP endpoint you choose.
- **Subprocesses:** `ffmpeg`, `ffprobe`, and `pdftoppm`, resolved from
  `PI_VISION_*` env vars, a `vision-bin.ts` constants file, or PATH
  (see Requirements).
- **Filesystem:** reads the files the session asks it to understand (any
  path the session can name). Writes go **only** to throwaway `mkdtemp`
  directories under the system temp dir (border rendering, slide/page
  render caches, GIF transcodes); nothing persistent is written outside
  them.

Review the source before installing, as with any pi package: a single
entry point, `extensions/vision-reader.ts`.

## Install

```sh
# from GitHub:
pi install git:github.com/NeedMoreDesu/pi-radiance-vision

# or from a local checkout (development / testing):
pi install /path/to/pi-radiance-vision
```

`pi list` shows installed packages. Start your engine (whatever command
starts your Radiance server), then ask the session to `vision_file_enquire`
a file.

For a quick one-off test without installing, point pi straight at the
source file:

```sh
pi -e /path/to/pi-radiance-vision/extensions/vision-reader.ts
```

This repo ships a minimal `flake.nix` (no outputs), so it can be consumed
as a flake input: link `extensions/vision-reader.ts` straight from the
input's store path.

## Limitations

- Media understanding requires an engine that speaks the Radiance part
  vocabulary (see Requirements); the extension is a client for it, not a
  general-purpose vision layer.
- Ingested media bytes live in the extension's memory during the session and
  are re-read from disk after a pi restart (the marker carries the path); only
  a file that has truly moved or disappeared degrades to an explanatory note.
- No audio (see above). Office docs (docx/pptx/xlsx) have no engine path
  either — the server refuses them; a `libreoffice --convert-to pdf`
  sidecar would be the phase-2 option, undecided.

## Rollback

Removing the extension is `pi remove git:github.com/NeedMoreDesu/pi-radiance-vision`
(or deleting its file or symlink from `~/.pi/agent/extensions/` if it was
installed manually, plus any generated `vision-bin.ts`). Server-side
PDF support is independent config/build flags and can be reverted on its
own; the plain `image_url`/`video_url` paths are unaffected either way.

## License

MIT — see [LICENSE](LICENSE).
