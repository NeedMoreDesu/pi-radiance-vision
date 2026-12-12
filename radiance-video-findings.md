# Radiance multimodal input — experiment notes

Date: 2026-01-12 · Server: local Radiance 2.8.0 @ `127.0.0.1:8092` · Model: `qwen4-35b-a3b-iq4r`

Tested by feeding `giphy.mp4` / `giphy.gif` / a JPEG straight into the OpenAI-compatible
chat completions endpoint and asking "what's on it?".

## 1. Media input works, natively

- **Video (mp4):** send as `{"type": "video_url", "video_url": {"url": "data:video/mp4;base64,<file>"}}`.
  Radiance advertises `"video": true` and does the frame sampling server-side — no ffmpeg on the client.
  A ~6 s clip yielded a confident frame-by-frame timeline (captions, timings, scene cuts).
- **GIF:** works as either type, but the difference matters:
  - as `image_url` → flattened to ~1 frame (155 prompt tokens); model *guesses* motion from the meme format
  - as `video_url` → real temporal understanding (806 prompt tokens); second-by-second breakdown
  - **Rule of thumb: static image → `image_url`; anything with motion → `video_url`.**
- **Still image (JPEG):** `image_url` with full-resolution tiling.

## 2. Only `data:` URLs accepted

```
"messages[].content[].video_url.url: only data: URLs are accepted;
 the server does not fetch remote URLs on a request's behalf"
```

No `file://`, no `http(s)://`. Deliberate SSRF hardening. Consequence: everything must be
base64-inlined (~33% size overhead — the "small price"). JSON can't carry raw bytes and
there's no multipart/upload endpoint, so base64 data URLs are the only door in.

## 3. Prompt-token costs (prefill is cheap, resolution is expensive)

| Input | Prompt tokens |
|---|---|
| mp4 video (6 s, `video_url`) | 799–806 |
| GIF (`video_url`) | 806 |
| GIF (`image_url`, 1 frame) | 155 |
| JPEG headshot, full res (`image_url`) | 1685 |

- Video sampling caps out around ~800 tokens regardless of clip length (~8 frames × ~100 tok).
- A 6-second *video* costs **less** prefill than a single full-res JPEG. Frame sampling keeps
  video cheap; image resolution is what's expensive. Huge images → downsize before upload.

## 4. Latency anatomy

| Run | Prefill | TTFT | Completion | Total |
|---|---|---|---|---|
| mp4, default effort, verbose | 712 ms | 893 ms | 492 tok | 5.09 s |
| GIF as video, verbose | 648 ms | 788 ms | 706 tok | 5.43 s |
| JPEG headshot, default | ~1.3 s incl. think | 1.31 s | 435 tok (78 think) | 4.58 s |

- Prefill runs at ~1200 tok/s → media ingestion is nearly free (<1 s for anything).
- Decode is the whole story: ~120–150 tok/s (speculative drafting, ~66–73% acceptance).
- **Total time ≈ 0.5 s media tax + ~7 ms per output token.** "5 s per image" is really
  "we wrote a lot of words", not hardware slowness.
- ffmpeg/CPU frame decoding is irrelevant to this: it happens before prefill, on ~8 sampled
  frames, worth tens of ms. GPU video decode would be a rounding error. The GPU-side cost
  that *does* matter is the vision encoder (ViT), which scales with resolution/frame count.

## 5. The `reasoning_effort` dial (per-request, not in pi's models.json)

Same mp4, "describe frame by frame":

| Effort | Reasoning tok | Completion tok | Total | Frame-by-frame? |
|---|---|---|---|---|
| `none` + vague prompt | 0 | 33 | 1.4 s | ❌ one-liner |
| `none` + explicit "go frame by frame" | 0 | 310 | 3.5 s | ✅ (caught a caption disappearing at 4 s) |
| `minimal` | 0 | 317 | 3.5 s | ✅ |
| `low` | 37 | 381 | 4.0 s | ✅ |
| default | 145 | 706 | 5.4 s | ✅ |
| `xhigh` | 431 | 858 | 6.5 s | ✅ + finer frame boundaries (7 frames) |

Findings:

- Thinking tokens are ordinary output tokens: same decode speed, same usage counter, inside wall clock.
- TTFT/prefill is fixed (~0.7–0.9 s) regardless of effort — savings come only from fewer generated tokens.
- The dial is not just "how many think tokens": `none` follows prompts *literally* (vague ask →
  terse answer; explicit ask → full answer anyway), while default/high adds deliberation and a
  thoroughness bias regardless of what you asked.
- Detail quality improves with effort but with diminishing returns — for "what is this video",
  `minimal`/explicit-`none` gets ~90% of `xhigh` at ~55% of the time.

**Sweet spots:** `minimal` (or `none` + explicit instruction) for cheap descriptions;
`none` + brevity instruction ("one sentence") for the ~1.4 s floor; `xhigh` when fine
frame-level detail actually matters.

## 6. Sandbox boundary (agent-side)

The agent runs in a seance sandbox: tmpfs root, with **only explicitly bind-mounted paths**
visible from the real disk (`embedding-test/img`, `.pi`, `temp`, `Pictures/Screenshots`, a few
caches, `.gitconfig`, nix profile). The parent directory `..` is scaffold from the sandbox's own
tmpfs — it *looks* readable but contains no real siblings of `img/`. So:

- Filesystem reach = the allowlist above, nothing more.
- Radiance-side, the server only ever sees bytes sent in the request body (`data:` URLs only),
  so neither the agent nor the model server can wander the filesystem during this experiment.

## 7. Misc

- pi's `models.json` declares input `["text", "image"]` for this model — harness metadata only;
  the Radiance server accepts video regardless. Adding `"video"` there would let pi attach videos.
- Big payloads (>1 MB base64) blow past shell arg limits if passed as argv — write to a temp
  file and pipe via `-d @file`.
- Content of the test clip, for the record: the screaming-marmot meme with "Mods!" /
  "Hey, Mods!" captions, zypto.com watermark. The model identified it correctly at every setting.