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

## Wiring into nixos_config (not done yet)

Two halves; both are checklist items in `PLAN.md`.

### Extension side (`home/pi.nix`)

- Link `extensions/omni-reader.ts` to `~/.pi/agent/extensions/omni-reader.ts`
  (same pattern as `assets/pi/extensions/status-line.ts`, `force = true`).
- Generate `~/.pi/agent/extensions/omni-bin.ts` via `home.file … .text`:

  ```nix
  "omni-bin.ts".text = ''
    export default {
      ffmpeg = "${pkgs.ffmpeg}/bin/ffmpeg";
      ffprobe = "${pkgs.ffmpeg}/bin/ffprobe";
      pdftoppm = "${pkgs.poppler-utils}/bin/pdftoppm";
    };
  '';
  ```

  (The extension probes this file in `~/.pi/agent/extensions/` as well as
  next to itself, so the symlink-to-repo layout works.)
- Add `pkgs.ffmpeg` and `pkgs.poppler-utils` to `home.packages`.

### Server side (`pkgs/radiance.nix`, `home/radiance.nix`)

PDF support needs the engine build to include `rad-pdf` (pdfium build input +
`-DRAD_PDFIUM_DIR`) and the model config to set `documents: true`. Details
and verification steps in `PLAN.md`. Video/GIF/image paths work today without
any server change.

## Status

- [x] Extension implemented (flow A + flow B)
- [ ] Smoke tests (see `PLAN.md` checklist)
- [ ] nixos_config wiring (above)
- [ ] Server side: pdfium + `documents: true` (see `PLAN.md`)