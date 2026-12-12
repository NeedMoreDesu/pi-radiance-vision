# omni-reader: pi tool that watches videos, reads PDFs/docs, sees GIFs

> **Moved out of nixos_config (2026-12-12):** this plan now lives in its own
> git repo at `~/temp/pi-omni-reader` (extension code in `extensions/`,
> measurements in `radiance-video-findings.md`). The server-side checklist
> items (`pkgs/radiance.nix`, `home/radiance.nix`, docs) still land in the
> nixos_config repo. The original status line follows.

Status: **extension implemented in this repo; not yet smoke-tested or wired
into nixos_config** (moved 2026-12-12). This file is transient work state:
when it lands, move the durable behavior into a `docs/` page (in
nixos_config) and update this repo. Do not treat it as documentation.

## Problem

pi's media story stops at still images: the models schema `input` enum is
`["text", "image"]`, `read` accepts jpg/png/gif/webp/bmp (an animated GIF
arrives as its first frame only), and there is no video content part anywhere
in pi's pipeline. The local engine can do far more than that — Radiance now
serves `video_url` (verified 2026-12-11: correct multi-frame description of a
6 s clip, 797 prompt tokens, TTFT 1.6 s) and has a documented PDF/text file
path (`documents: true`, `file` parts, per-page picture + text via `rad-pdf`)
that our build does not enable. The gap is entirely on the pi side: an agent
session cannot reach any of it.

The fix is one pi extension — **omni-reader** — that takes a file path,
routes it to the engine in the right content-part shape, and returns the
engine's understanding as a tool result inside the session (flow A). An
experimental second endpoint returns *visuals* (the load-bearing frames or
pages) as image blocks when the meaning alone is not enough (flow B).

The interesting payloads are **documents (PDF) and media (video/GIF)**; the
plain-text file path is a freebie the engine gives us and gets no special
treatment here.

## Evidence (all gathered 2026-12-11)

- **Video/GIF via the engine works.** `plans/radiance-qwen4-vision.md` smoke
  tests: `{"type":"video_url","video_url":{"url":"data:video/mp4;base64,…"}}`
  — correct description of a 6 s meme clip including the text progression and
  watermark; 797 prompt tokens, TTFT 1.61 s, ~3 s total. GIF decodes through
  the same path with `data:image/gif`. A/B against 20 hand-picked `image_url`
  frames: 1617 vs 797 prompt tokens (2x), 4.5 s vs 3.1 s, and the frames run
  missed the watermark — the native path's temporal-pair merging and engine
  frame sampling are strictly better. **Flow A for video is settled.**
- **PDF has a native server path, currently disabled.** `radiance --help`:
  `documents: true|false` — "read PDF and text files sent as file parts
  (OpenAI's `file` and `input_file`, Anthropic's `document`): each page
  becomes its text and, for a model that takes images, a picture of it.
  Needs rad-pdf". It is a **per-model config key** (GUIDE.md model-settings
  table, alongside `lora`/`kv-resident`), default `false`. Live probe of the
  deployed server: a `{"type":"file"}` part is refused with *"this server
  reads files only with --documents"* — the key is off, as expected.
- **rad-pdf is gated on pdfium and is missing from our build.** Upstream
  CMakeLists (pinned commit ac71a053): `tools/rad-pdf` is a separate process
  built on pdfium; `-DRAD_PDFIUM_DIR` names a build with
  `include/fpdfview.h` + `lib/libpdfium.so`; "Without it rad-pdf is not built
  and PDF parts are refused." No `*pdf*` file exists in the deployed
  `/nix/store/*-radiance-2.8.0` output, confirming it was never built.
  nixpkgs has `pdfium`, `pdfium-binaries`, `pdfium-binaries-v8` (verified via
  `nix-instantiate --eval`). Which one carries `fpdfview.h` + `libpdfium.so`
  in the layout upstream wants is an implementation-time check.
- **The `file` part serves exactly two families** (read from
  `core/server/documents.cpp` at the pinned commit): PDF (by `%PDF` magic or
  declared `application/pdf`) → the rad-pdf path; and **text files** — any
  `text/*` MIME, plus `application/{json,xml,x-yaml,yaml,x-sh,javascript,sql,
  toml,x-tex}`, plus a 45-extension whitelist (`txt md markdown rst csv tsv
  json jsonl xml yaml yml toml ini cfg conf log html htm css tex sql sh py c
  h cc cpp hpp cu hip rs go java kt js ts tsx jsx rb php pl lua swift m cs
  r`), and valid UTF-8 is required; a data URL with no declared MIME is
  accepted as text if its bytes are valid UTF-8. Text becomes one part under
  a `--- name ---` header, no rendering. Anything else (non-UTF-8 binaries,
  docx/xlsx/pptx — ZIP containers) is refused: *"a file of type X is not
  served; send a PDF or a text file"*. **The server does the type
  adjudication, so the extension only needs to separate media from
  everything-else.**
- **PDF semantics are good, per GUIDE.md "Files":** each page becomes a
  header (`--- report.pdf, page 3 of 12 ---`), a page picture drawn to a
  token budget (`document-page-tokens`, default 1568; `detail: low` = 512),
  and the page's text; scanned pages are carried by the picture; rad-pdf runs
  sandboxed with memory/CPU/time limits; reads cached by content
  (`document-cache-mib`, default 512); prefix cache keys page pictures by
  pixels, so re-sending a file across turns reuses the prefix. Limits:
  `document-max-pages` 100, `document-max-mib` 50, `document-timeout` 60 s.
  Text files become one text part under their name.
- **pi-doc-reader (npm, v0.3.2) is the extension pattern to copy**, and was
  read in full: same-name tool registration replacing built-in `read` (with
  `promptSnippet`/`promptGuidelines` forwarded from
  `createReadToolDefinition`), mixed `{content: [TextContent, ...ImageContent]}`
  tool results, model-aware gating via `ctx.model.input.includes("image")`,
  content-hash disk cache under `getAgentDir()/cache`, error messages that
  name the bash fallback. Its PDF path is client-side (`unpdf` +
  `@napi-rs/canvas` rendering, 6 images/call); for PDFs the engine's native
  path is better here (text layer + pictures + caching, all server-side), so
  omni-reader does not need its rendering code — only its wiring patterns.
- **ffmpeg and poppler-utils are in the store but not on PATH** in a pi
  session (`command -v ffmpeg` fails; `pdftoppm` lives in a non-profile
  poppler-utils output). The frame/page extraction helper must get its
  binary paths from nix, not PATH lookup.
- **Repo wiring for extensions is established:** `assets/pi/extensions/*.ts`
  linked by `home/pi.nix` (`home.file ".pi/agent/extensions/<name>".source`,
  `force = true`), auto-discovered by pi (precedent: `status-line.ts`).
- **No audio, ever.** Qwen4-35B-A3B has no audio tower (verified in the
  vision plan from the model config); a clip's audio track is ignored by the
  engine's video path. Out of scope, stated in tool description.

## Goals / constraints

- One tool surface for "show/understand this file": video, animated GIF,
  still image, PDF, text file — routed by content type, one round trip to
  the engine, text answer back into the session (flow A).
- Experimental flow-B endpoint for load-bearing visuals (key frames / key
  pages) as image blocks, model-decided, not user-guessed.
- Session model must not need image input for the flow-A path (the engine
  does the seeing; only the text comes back). Flow B needs `image` input and
  must degrade with a clear message otherwise (pi-doc-reader's gating
  pattern).
- No new service, no model change: the engine already serves everything;
  the only server-side change is the pdfium build flag + `documents: true`.
- Text/code files stay on the built-in `read`; omni-reader never claims them.
- Reversible: extension is a linked file (remove link), server changes are
  one config line + one build flag.

## Chosen design

### Server side

- `pkgs/radiance.nix`
  - Add the pdfium package to `buildInputs`/args and
    `-DRAD_PDFIUM_DIR=${…}` in `cmakeFlags`. Try `pdfium-binaries` first
    (upstream names bblanchon's plain build); if its nixpkgs output lacks
    `include/fpdfview.h` or the `lib/` layout, fall back to `pdfium`
    (source build, has headers) or a tiny derivation that stitches
    headers+lib. Check: `ls $out/bin/rad-pdf` after build and the CMake
    status line "radiance: PDF documents via pdfium in …".
  - No other build change; `rad-pdf` is built by the existing
    `ninja -k 0` all-targets pass once pdfium is present.
- `home/radiance.nix`
  - Model config += `documents: true` under `qwen4-35b-a3b-iq4r`, with a
    comment (per-page text+picture, rad-pdf sandboxed, limits 100 pages /
    50 MiB / 60 s). Leave `document-page-tokens` at the 1568 default; the
    `detail` knob per part covers budget control client-side.

### Extension side

- `assets/pi/extensions/omni-reader.ts` — new, linked from `home/pi.nix`
  exactly like `status-line.ts`. Two tools, no `read` override (separate
  names are lower-risk than pi-doc-reader's same-name replacement; the
  built-in `read` error on a .mp4 already points at trying another tool):

  1. **`omni_file_enquire`** (flow A, the workhorse). Params: `path`
     (required), `prompt` (optional; default "Describe this file's content."),
     `detail` (optional, `auto|low|high`, passed to the file part).
     Routing is deliberately minimal — the extension separates *media* from
     *everything else* and lets the engine adjudicate the rest:
     - `video/mp4`, `video/webm`, `video/quicktime`, … → `video_url` part
       with `data:<mime>;base64,…`.
     - `image/gif` → `video_url` part (the animated path — verified; an
       `image_url` part would show only the first frame). Animated WebP:
       try `video_url`, fall back to `image_url` if refused (checklist).
     - `image/png|jpeg|webp|bmp` → `image_url` part.
     - **everything else → `file` part** with the filename and a declared
       data-URL MIME where we know one. The engine then does the real
       dispatch (PDF → pages; whitelisted text → text part; anything else →
       its own "not served" error, which we surface verbatim). No text
       sniffing, no code-file bounce logic in the extension: source files
       work through this path but the built-in `read` remains the better
       tool for them, which the tool description says and no code enforces.
       Audio gets one exception in the *description* ("this model has no
       audio tower") since the server's generic refusal wouldn't explain it.
     Prompt wrapper for video/GIF appends: *"If any moment or visual is
     load-bearing for understanding this answer, end your reply with a line
     `KEY: <comma-separated timestamps or page numbers>`."* The extension
     parses and strips that trailer, returns the text, and appends a note:
     `[Load-bearing visuals at 1.2s, 3.4s — call omni_file_slides to see
     them.]`
     That is how "must-watch" detection stays model-decided with zero extra
     protocol.
     Body guard: refuse > 400 MiB base64 (512 MiB server body cap) with a
     clear message; PDFs are separately capped by the engine at 50 MiB
     decoded.
  2. **`omni_file_slides`** (flow B, experimental). Params: `path`, plus either
     `at` (timestamps `1.2,3.4` or pages `2,5` — parsed against the file
     type) or `count` (default 4; evenly sampled). Gates on
     `ctx.model.input.includes("image")`; without it, error text saying the
     session model cannot see images (flow A's answer still works).
     - video/GIF → `ffmpeg -ss <t> -i file -frames:v 1 -vf scale=…` per
       timestamp (or `fps=` sampling for `count`), PNG ≤ 768 px longest
       side, capped at 6 images, returned as `ImageContent` blocks after a
       one-line text header.
     - PDF → `pdftoppm -f N -l N -r 96 -png` per page, same caps.
     - still image → passthrough as a single `ImageContent` (rarely useful;
       allowed for symmetry).
  - Binary paths: a nix-generated companion
    `assets/pi/extensions/omni-paths.ts` is wrong (it would need templating);
    instead `home/pi.nix` links a small generated constants file
    `~/.pi/agent/extensions/omni-bin.ts` via `home.file … .text = ''…''`
    with `${pkgs.ffmpeg}/bin/ffmpeg` and `${pkgs.poppler-utils}/bin/pdftoppm`
    interpolated; `omni-reader.ts` imports it relatively. ffmpeg +
    poppler-utils go into `home.packages` there so the session shell can use
    them too. (Alternative considered: a `writeShellScriptBin` helper; the
    constants file is less machinery for two binaries.)
  - Base URL: default `http://127.0.0.1:8092/v1`, env override
    `PI_OMNI_BASE_URL` (so Inkling's 8089 could be pointed at later for
    image-only use; video stays Radiance-only).
  - Model for the completion: the *session's* model id if the session is on
    a Radiance-served model (so `ai on qwen4` sessions read as qwen4), else
    the server's default model (omit `model` or ask `/v1/models`). Simplest
    correct rule: omit `model` and let the server resolve — Radiance serves
    one model anyway; revisit if multi-model serving lands.

### Explicitly out of scope (for now)

- Audio of any kind (no audio tower; a transcript path would be a separate
  sidecar decision).
- Office docs (docx/pptx/xlsx): no engine path. Phase 2 candidates, in
  order: `libreoffice --headless --convert-to pdf` (soffice is deployed) then
  the PDF route; or install the `pi-doc-reader` package alongside and let it
  own office docs. Not decided here.
- Overriding the built-in `read` tool (pi-doc-reader's approach) — revisit
  only if two-tool discoverability proves annoying in use.
- Any text-file sniffing or code-file special-casing in the extension: the
  engine's whitelist covers it; the built-in `read` remains the tool for
  source code and the tool descriptions say so.
- Long-video analysis; the engine's frame sampling bounds this by design.
- Sending anything to a cloud vision API.

## Implementation checklist

- [ ] `pkgs/radiance.nix`: pdfium input + `-DRAD_PDFIUM_DIR`; rebuild; verify
      `$out/bin/rad-pdf` exists and the CMake status line names the pdfium
      dir. Record which pdfium package worked and its layout.
- [ ] `home/radiance.nix`: `documents: true`; `nyx`; `ai r qwen4`.
- [ ] Server probe: the minimal hand-rolled 2-page PDF fixture (generator
      snippet is in the session history; re-create under /tmp) through
      `{"type":"file"}` — expect per-page text + pictures, correct answer to
      "what text, how many pages". Then a real multi-page PDF if one is
      at hand. Note TTFT/prompt tokens for a ~10-page doc.
- [ ] `assets/pi/extensions/omni-reader.ts` + generated `omni-bin.ts` +
      `home/pi.nix` wiring (extension link, ffmpeg/poppler in home.packages).
      — *extension code now lives in this repo (`extensions/omni-reader.ts`);
      remaining: the `home/pi.nix` wiring itself (snippet in README.md).*
- [ ] `nyx`; restart pi; `omni_file_enquire` smoke: the meme mp4 (expect the
      marmot description + KEY line handling), the GIF (animated, not first
      frame), a screenshot PNG, a text file (server text path), a .docx
      (expect the server's "not served" refusal surfaced verbatim), an .mp3
      (expect the no-audio explanation), a >400 MiB refusal (fake with a
      sparse file or trust the guard).
- [ ] `omni_file_slides` smoke: two timestamps from the mp4's KEY line; a page
      range from a PDF; verify image blocks render in the TUI and the
      text-only-model gate errors cleanly (test with an Inkling session or
      a fake model flag).
- [ ] Animated WebP: try `video_url`, record which shape the engine accepts.
- [ ] Token/latency notes into the doc: video (~800 tok / ~3 s), GIF, PDF
      per-page cost at default 1568 page tokens, and the frames-vs-video A/B
      numbers from 2026-12-11 as the justification for flow A.
- [ ] `docs/omni-reader.md` (new page: what it is, tool params, routing
      table, the engine's file-type whitelist, KEY-trailer protocol, limits,
      rollback) + link it from the
      `short_summary.md` docs table; a line in `docs/radiance.md` for
      `documents: true` and the pdfium build flag.
- [ ] `git add` new files (flake sees only committed/staged), final `nyx`,
      delete this plan.

## Rollback

Remove the `home.file` link in `home/pi.nix` (extension gone on next
activation), drop `documents: true`, and revert the pdfium build input. The
engine, container, and every existing service shape are untouched; the
`video_url`/`image_url` paths keep working regardless (they shipped with the
vision plan).