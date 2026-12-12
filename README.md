# pi-omni-reader

A pi extension that lets a pi session understand files the built-in `read`
tool cannot: **video, animated GIF, still images, PDFs, and text files** —
routed to the local Radiance engine (port 8092), with the engine's text
understanding returned into the session. An experimental second tool returns
the load-bearing frames/pages themselves as image blocks.

Moved out of the nixos_config repo (its plan lived at `plans/omni-reader.md`)
so the extension can be developed and tested standalone.

## Files

| File | What |
| --- | --- |
| `extensions/omni-reader.ts` | The extension: `omni_file_enquire` (flow A) and `omni_file_slides` (flow B). |
| `PLAN.md` | Original design plan, evidence, and the implementation checklist (server-side items included). |
| `radiance-video-findings.md` | Measurements this is built on: `video_url` vs `image_url`, token/latency anatomy, `reasoning_effort`. |

## Quick test (no nix wiring)

```sh
ai on qwen4                                  # start the engine (in another shell/session)
pi -e ~/temp/pi-omni-reader/extensions/omni-reader.ts
```

Then ask the session to `omni_file_enquire` a file. Base URL defaults to
`http://127.0.0.1:8092/v1`; override with `PI_OMNI_BASE_URL`.

Binary paths for `omni_file_slides` (ffmpeg / ffprobe / pdftoppm) resolve
from: `PI_OMNI_FFMPEG` / `PI_OMNI_FFPROBE` / `PI_OMNI_PDFTOPPM` env vars →
an `omni-bin.ts` next to the extension (or in `~/.pi/agent/extensions/`) →
PATH lookup.

## Wiring into nixos_config

Done (2026-12-12, commit in nixos_config `home/pi.nix`): out-of-store
symlink `~/.pi/agent/extensions/omni-reader.ts` → this repo (edits picked up
by `/reload`, no rebuild), generated `~/.pi/agent/omni-bin.ts` (ffmpeg /
ffprobe / pdftoppm store paths; deliberately *outside* the extensions
directory — pi auto-loads every top-level `*.ts` there as an extension),
`pkgs.ffmpeg` + `pkgs.poppler-utils` in `home.packages`.

### Extension side (`home/pi.nix`)

- Generate `~/.pi/agent/omni-bin.ts` (NOT under `extensions/` — pi loads
  every top-level `*.ts` there as an extension) via `home.file … .text`:

  ```nix
  "omni-bin.ts".text = ''
    export default {
      ffmpeg: "${pkgs.ffmpeg}/bin/ffmpeg",
      ffprobe: "${pkgs.ffmpeg}/bin/ffprobe",
      pdftoppm: "${pkgs.poppler-utils}/bin/pdftoppm",
    };
  '';
  ```

  (The extension probes `~/.pi/agent/omni-bin.ts` as well as the directory
  next to itself, so the symlink-to-repo layout works.)
- Add `pkgs.ffmpeg` and `pkgs.poppler-utils` to `home.packages`.

### Server side (`pkgs/radiance.nix`, `home/radiance.nix`)

Done: the pdfium prefix build + `-DRAD_PDFIUM_DIR` landed in
`pkgs/radiance.nix`, `documents: true` is set in `home/radiance.nix`, and
`rad-pdf` exists in the deployed store output. Verification (PDF smoke
test, token/latency notes) is still open — see `PLAN.md`.

## Status

- [x] Extension implemented (flow A + flow B)
- [x] nixos_config wiring (`home/pi.nix`: symlink, omni-bin.ts, packages)
- [x] Server side: pdfium + `documents: true` (verified present in config/store)
- [ ] Smoke tests against the live engine (see `PLAN.md` checklist)