/**
 * vision-reader — pi tools that let a session understand files the built-in
 * `read` cannot: video, animated GIF, still images, PDFs, and text files.
 *
 * Media understanding is routed to the local Radiance engine (OpenAI-
 * compatible chat completions, default `http://127.0.0.1:8092/v1`, override
 * with `PI_VISION_BASE_URL`); the engine's text understanding comes back
 * into the session as a tool result. The session model itself never needs
 * image input for that path — the engine does the seeing. Audio is not
 * covered: the served model has no audio tower.
 *
 * Three tools, in increasing order of what they put into the session:
 *
 *   vision_file_enquire  (the workhorse)
 *     One round trip: file -> engine -> text answer. Routing is deliberately
 *     minimal — the extension separates *media* from *everything else* and
 *     lets the engine adjudicate the rest:
 *       video/*, image/gif, animated webp  -> `video_url` part
 *                                              (motion path; `image_url`
 *                                              would flatten to one frame;
 *                                              single-frame GIFs are
 *                                              detected via ffprobe and
 *                                              routed as stills)
 *       image/png|jpeg|webp|bmp            -> `image_url` part
 *       everything else                    -> `file` part
 *     The engine does the real dispatch on the file path (PDF -> text via
 *     pdfium; whitelisted text -> text part; anything else -> its own "not
 *     served" error, surfaced verbatim here). For media, the prompt asks
 *     the engine to end with a `KEY:` trailer naming the load-bearing
 *     moments/pages; the trailer is parsed out and turned into a pointer at
 *     `vision_file_slides`, so "must-see" detection stays model-decided.
 *
 *   vision_file_slides
 *     The load-bearing visuals themselves — key frames / key pages —
 *     extracted locally (ffmpeg / pdftoppm) and returned as image blocks.
 *     Source resolution by default (PDF pages at 96 dpi), optional `maxPx`
 *     longest-side cap. Requires the session model to accept image input;
 *     degrades with a clear message otherwise.
 *
 *   vision_file_full_ingest  (context-resident)
 *     Puts the file itself into the session context once, for files the
 *     user will ask many questions about: enquire re-reads per question,
 *     ingest pays once and keeps it resident. Three channels:
 *       - stills ride as ordinary ImageContent (cross-provider,
 *         restart-safe);
 *       - text/code files inline as text;
 *       - motion media (video, animated GIF — transcoded to MP4) and
 *         native PDFs use the *marker path*: the bytes live in this
 *         extension's memory, only a short `[vision-ingest:<id>]` marker
 *         rides in context, and a scoped `before_provider_request`
 *         rewriter injects the real `video_url` / `file` part at Radiance
 *         request time. Off Radiance the marker degrades to an explanatory
 *         text note. A pi restart drops the in-memory bytes (the marker
 *         then explains itself); PDFs additionally carry rendered page
 *         images (100 dpi, first 12 pages) so visual questions work even
 *         after a restart; `textOnly: true` skips the images for a much
 *         cheaper resident footprint.
 *
 * Binary paths (ffmpeg, ffprobe, pdftoppm): resolved from, in order,
 *   1. `PI_VISION_FFMPEG` / `PI_VISION_FFPROBE` / `PI_VISION_PDFTOPPM` env vars
 *   2. `vision-bin.ts` next to this file, or `~/.pi/agent/vision-bin.ts` — the
 *      nix wiring generates the latter (outside the extensions directory:
 *      pi auto-loads every top-level *.ts there as an extension)
 *   3. PATH lookup (works when the binaries are on the session's PATH)
 *
 * See README.md for usage, wiring, measured costs, and limitations;
 * dev_temp/radiance-video-findings.md holds the wire measurements this is built on.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { readFileSync, statSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { basename, extname, join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const DEFAULT_BASE_URL = "http://127.0.0.1:8092/v1";
/** Refuse above this: the server body cap is 512 MiB and base64 adds ~33%. */
const MAX_BODY_MIB = 400;
/** Hard cap on returned image blocks from vision_file_slides. */
const MAX_SLIDES = 6;
/** exec timeout for local frame/page extraction. */
const EXTRACT_TIMEOUT_MS = 60_000;

/** Ingest limits for the context-resident path (vision_file_full_ingest). */
const MAX_INGEST_PAGES = 12;
const MAX_INGEST_TEXT_BYTES = 1024 * 1024;
const INGEST_TEXT_EXTS: ReadonlySet<string> = new Set([
	"txt", "text", "md", "markdown", "log", "csv", "tsv", "json", "jsonl",
	"yaml", "yml", "toml", "ini", "cfg", "conf",
]);

const KEY_INSTRUCTION =
	"\n\nIf any moment or visual is load-bearing for understanding this answer, " +
	"end your reply with a line `KEY: <comma-separated timestamps or page numbers>`. " +
	"Use seconds like `1.2,3.4` for video/GIF, page numbers for documents. " +
	"Omit the line entirely if nothing is load-bearing.";

// ---------------------------------------------------------------------------
// Binary resolution
// ---------------------------------------------------------------------------

type BinName = "ffmpeg" | "ffprobe" | "pdftoppm";

const ENV_OVERRIDES: Record<BinName, string> = {
	ffmpeg: "PI_VISION_FFMPEG",
	ffprobe: "PI_VISION_FFPROBE",
	pdftoppm: "PI_VISION_PDFTOPPM",
};

/** Constants from the nix-generated `vision-bin.ts`, if one is deployed. */
let generatedBins: Partial<Record<BinName, string>> = {};

async function loadGeneratedBins(): Promise<void> {
	// The extension is usually deployed as a symlink into pi's extensions
	// directory; node resolves relative imports from the *real* path, so also
	// check the constants file deployed outside the extensions directory
	// (pi auto-loads every top-level *.ts under extensions/ as an extension,
	// so the generated file must not live there).
	const candidates = [
		new URL("./vision-bin.ts", import.meta.url).href,
		`file://${join(homedir(), ".pi", "agent", "vision-bin.ts")}`,
	];
	for (const href of candidates) {
		try {
			const mod = (await import(href)) as { default?: Partial<Record<BinName, string>> };
			if (mod?.default && typeof mod.default === "object") {
				generatedBins = mod.default;
				return;
			}
		} catch {
			// not there (or not loadable); try the next candidate / PATH
		}
	}
}

async function bin(name: BinName): Promise<string> {
	const env = process.env[ENV_OVERRIDES[name]];
	if (env) return env;
	const generated = generatedBins[name];
	if (generated) return generated;
	return name; // PATH fallback
}

// ---------------------------------------------------------------------------
// File type routing
// ---------------------------------------------------------------------------

const EXT_MIME: Record<string, string> = {
	// video
	mp4: "video/mp4",
	m4v: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	mkv: "video/x-matroska",
	avi: "video/x-msvideo",
	// image
	gif: "image/gif",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	bmp: "image/bmp",
	// common documents the engine serves via the file path
	pdf: "application/pdf",
};

type Route = "video" | "still" | "webp" | "file";

function sniffMime(path: string, head: Buffer): string {
	if (head.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
	const ext = extname(path).toLowerCase().replace(/^\./, "");
	return EXT_MIME[ext] ?? "application/octet-stream";
}

function routeFor(mime: string): Route {
	if (mime.startsWith("video/")) return "video";
	// Motion belongs on the video_url path: image_url flattens animated
	// input to its first frame (verified — see dev_temp/radiance-video-findings.md).
	if (mime === "image/gif") return "video";
	// Animated webp is tried on the video path first; image_url is the
	// fallback if the engine refuses it (handled in enquire).
	if (mime === "image/webp") return "webp";
	if (mime === "image/png" || mime === "image/jpeg" || mime === "image/bmp") return "still";
	return "file";
}

const MOTION_ROUTES: ReadonlySet<Route> = new Set(["video", "webp"]);

// ---------------------------------------------------------------------------
// Engine calls
// ---------------------------------------------------------------------------

type EnginePart =
	| { type: "text"; text: string }
	| { type: "video_url"; video_url: { url: string; detail?: string } }
	| { type: "image_url"; image_url: { url: string; detail?: string } }
	| { type: "file"; file: { filename: string; file_data: string; detail?: string } };

type ChatResult =
	| { ok: true; text: string; usage?: unknown }
	| { ok: false; status: number; message: string };

function extractErrorMessage(body: string): string {
	try {
		const parsed = JSON.parse(body) as { error?: { message?: string } | string };
		if (typeof parsed.error === "string") return parsed.error;
		if (parsed.error?.message) return parsed.error.message;
	} catch {
		// not JSON: fall through to the raw body
	}
	const trimmed = body.trim();
	return trimmed.length > 500 ? `${trimmed.slice(0, 500)}…` : trimmed || "empty error body";
}

async function postChat(
	content: EnginePart[],
	signal: AbortSignal | undefined,
	reasoningEffort?: string,
): Promise<ChatResult> {
	let res: Response;
	try {
		res = await fetch(`${baseUrl()}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				// `model` is omitted on purpose: Radiance serves one model and
				// resolves the default itself (see README.md).
				messages: [{ role: "user", content }],
				stream: false,
				// Radiance dials thinking per request; pi's session thinking
				// level does not reach this raw fetch, so the tool param sets
				// it explicitly (default: minimal — see dev_temp/radiance-video-findings.md:
				// ~90 % of xhigh's quality at ~55 % of the time).
				...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
			}),
			signal,
		});
	} catch (err) {
		if ((err as Error)?.name === "AbortError") throw err;
		return {
			ok: false,
			status: 0,
			message:
				`cannot reach the local engine at ${baseUrl()} (${(err as Error).message}). ` +
				"Is it running? Start it with `ai on qwen4` (or set PI_VISION_BASE_URL).",
		};
	}
	const body = await res.text();
	if (!res.ok) return { ok: false, status: res.status, message: extractErrorMessage(body) };
	try {
		const json = JSON.parse(body) as {
			choices?: Array<{ message?: { content?: unknown } }>;
			usage?: unknown;
		};
		const raw = json.choices?.[0]?.message?.content;
		// Non-streaming chat completions normally answer with a string; some
		// servers return a parts array. Flatten whatever we get.
		const text =
			typeof raw === "string"
				? raw
				: Array.isArray(raw)
					? raw
							.map((p) => (typeof p === "string" ? p : (p as { text?: string })?.text ?? ""))
							.join("")
					: "";
		return { ok: true, text, usage: json.usage };
	} catch (err) {
		return { ok: false, status: res.status, message: `unparseable response: ${(err as Error).message}` };
	}
}

function baseUrl(): string {
	return process.env.PI_VISION_BASE_URL ?? DEFAULT_BASE_URL;
}

function filePart(filename: string, dataUrl: string, detail?: string): EnginePart {
	return { type: "file", file: detail ? { filename, file_data: dataUrl, detail } : { filename, file_data: dataUrl } };
}

// ---------------------------------------------------------------------------
// KEY trailer
// ---------------------------------------------------------------------------

/**
 * Parse and strip the `KEY:` trailer the engine appends for media prompts.
 * Returns the reply text without the trailer plus the raw key list (or null).
 */
function stripKeyTrailer(text: string): { text: string; keys: string | null } {
	const match = text.match(/\n[ \t]*KEY:[ \t]*([^\n]+)[ \t]*$/);
	if (!match || match.index === undefined) return { text, keys: null };
	return { text: text.slice(0, match.index).trimEnd(), keys: match[1].trim() };
}

// ---------------------------------------------------------------------------
// Radiance scoping (ingest path)
// ---------------------------------------------------------------------------

/** MIMEs that must reach the engine as `video_url`, not `image_url`. */
const MOTION_MIME_RE = /^(video\/|image\/gif$)/;

/**
 * In-memory store for marker-ingested files (motion video and native PDFs).
 * The base64 never enters the conversation as tokens and never touches the
 * session file — only a small marker does — and the provider-boundary
 * rewriter swaps the marker for a real `video_url` / `file` part when the
 * request goes to Radiance. Lost on pi restart: the marker then degrades to
 * an explanatory note instead of failing the request.
 */
const ingestStore = new Map<string, { filename: string; mime: string; b64: string; kind: "pdf" | "video" }>();

const INGEST_MARKER_RE = /\[vision-ingest:([a-z0-9]+)\]/g;

function newIngestId(): string {
	return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function modelEndpointUrl(ctx: unknown): string | undefined {
	const model = (ctx as { model?: { baseUrl?: unknown; provider?: unknown } } | undefined)?.model;
	if (typeof model?.baseUrl === "string") return model.baseUrl;
	try {
		const provider = (ctx as any)?.modelRegistry?.getProvider?.(model?.provider);
		if (typeof provider?.baseUrl === "string") return provider.baseUrl;
	} catch {
		// no provider resolution available
	}
	return undefined;
}

/** Same identification as status-line.ts: local endpoint on port 8092, or a provider naming Radiance. */
function isRadianceCtx(ctx: unknown): boolean {
	const url = modelEndpointUrl(ctx);
	if (url) {
		try {
			const parsed = new URL(url);
			const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
			const local =
				host === "localhost" || host === "::1" || host === "0.0.0.0" ||
				host.startsWith("127.") || host.endsWith(".localhost");
			return local && parsed.port === "8092";
		} catch {
			return false;
		}
	}
	const provider = (ctx as any)?.model?.provider;
	const id = typeof provider === "string" ? provider : (provider?.id ?? provider?.name ?? "");
	return /radiance/i.test(String(id));
}

function providerLabel(ctx: unknown): string {
	const model = (ctx as { model?: { id?: string; provider?: unknown } } | undefined)?.model;
	const provider = model?.provider;
	const name = typeof provider === "string" ? provider : (provider?.id ?? provider?.name ?? "the provider");
	return `${name}/${model?.id ?? "unknown"}`;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default async function (pi: ExtensionAPI) {
	await loadGeneratedBins();

	// --- vision_file_enquire: understand the file, text answer back --------------------

	pi.registerTool({
		name: "vision_file_enquire",
		label: "Vision File Enquire",
		description: [
			"Understand a file the built-in read tool cannot: video (mp4/webm/mov/mkv),",
			"animated GIF, still image (png/jpeg/webp/bmp), PDF, or a text file.",
			"The file is sent to the local multimodal engine and its understanding",
			"comes back as text — the session model does not need to see images.",
			"Prefer the built-in read for source code and plain text files;",
			"this tool is for files whose content is visual or document-shaped.",
			"Audio is not understood (the model has no audio tower); audio files",
			"will be refused by the engine.",
		].join("\n"),
		promptSnippet: "understand video, GIF, PDF, or image files via the local multimodal engine",
		promptGuidelines: [
			"Use vision_file_enquire to understand video, animated GIF, still image, or PDF files — the built-in read tool only handles text and single still frames.",
			"Use vision_file_slides after vision_file_enquire when specific frames or pages of a video/PDF need to be seen directly (its KEY line points at them).",
		],
		parameters: Type.Object({
			path: Type.String({ description: "Path to the file." }),
			prompt: Type.Optional(
				Type.String({
					description: "What to ask about the file. Default: describe its content.",
				}),
			),
			detail: Type.Optional(
				StringEnum(["auto", "low", "high"] as const, {
					description: "Detail budget for image/file parts. Default: auto.",
				}),
			),
			reasoning: Type.Optional(
				StringEnum(["none", "minimal", "low", "medium", "high", "xhigh"] as const, {
					description:
						"Engine thinking effort for this request. Default: minimal " +
						"(~90 % of xhigh's detail at ~55 % of the time); use " +
						"`none` for terse one-shot answers, `xhigh` when fine " +
						"frame-level detail matters.",
				}),
			),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
			const path = params.path;
			let buf: Buffer;
			try {
				const stat = statSync(path);
				if (!stat.isFile()) {
					return { content: [{ type: "text", text: `vision_file_enquire: ${path} is not a regular file.` }], details: { path } };
				}
				buf = readFileSync(path);
			} catch (err) {
				return {
					content: [{ type: "text", text: `vision_file_enquire: cannot read ${path}: ${(err as Error).message}` }],
					details: { path },
				};
			}

			const mime = sniffMime(path, buf.subarray(0, 16));
			let route = routeFor(mime);
			// A single-frame GIF is a still: the image_url path is cheaper and
			// the engine just sees one frame either way.
			if (mime === "image/gif" && (await countMediaFrames(path)) === 1) {
				route = "still";
			}
			const filename = basename(path);
			const b64 = buf.toString("base64");
			if (b64.length > MAX_BODY_MIB * 1024 * 1024) {
				return {
					content: [
						{
							type: "text",
							text: `vision_file_enquire: ${filename} is too large to inline (base64 would exceed ${MAX_BODY_MIB} MiB; the server body cap is 512 MiB).`,
						},
					],
					details: { path, mime, route },
				};
			}
			const dataUrl = `data:${mime};base64,${b64}`;
			const detail = params.detail && params.detail !== "auto" ? params.detail : undefined;

			let prompt = params.prompt ?? "Describe this file's content.";
			if (MOTION_ROUTES.has(route)) prompt += KEY_INSTRUCTION;

			const partFor = (r: Route): EnginePart => {
				switch (r) {
					case "video":
						return { type: "video_url", video_url: detail ? { url: dataUrl, detail } : { url: dataUrl } };
					case "still":
						return { type: "image_url", image_url: detail ? { url: dataUrl, detail } : { url: dataUrl } };
					case "webp":
						return { type: "video_url", video_url: detail ? { url: dataUrl, detail } : { url: dataUrl } };
					case "file":
						return filePart(filename, dataUrl, detail);
				}
			};

			let result = await postChat(
				[{ type: "text", text: prompt }, partFor(route)],
				signal,
				params.reasoning ?? "minimal",
			);

			// Animated webp: try the video path, fall back to image_url if the
			// engine refuses it (only the first frame would be seen then).
			let usedRoute = route;
			if (route === "webp" && !result.ok) {
				const fallback = await postChat(
					[{ type: "text", text: prompt }, { type: "image_url", image_url: detail ? { url: dataUrl, detail } : { url: dataUrl } }],
					signal,
					params.reasoning ?? "minimal",
				);
				if (fallback.ok) {
					result = fallback;
					usedRoute = "still";
				}
			}

			if (!result.ok) {
				return {
					content: [
						{
							type: "text",
							text: `vision_file_enquire: engine refused ${filename} (${mime}): ${result.message}`,
						},
					],
					details: { path, mime, route, status: result.status },
					isError: true,
				};
			}

			let text = result.text;
			let keys: string | null = null;
			if (MOTION_ROUTES.has(route)) {
				const stripped = stripKeyTrailer(text);
				text = stripped.text;
				keys = stripped.keys;
			}
			if (keys) {
				text += `\n\n[Load-bearing visuals at ${keys} — call vision_file_slides with at:"${keys}" to see them.]`;
			}

			return {
				content: [{ type: "text", text }],
				details: {
					path,
					mime,
					route: usedRoute,
					keys,
					reasoning: params.reasoning ?? "minimal",
					usage: result.usage,
				},
			};
		},
	});

	// --- vision_file_slides: the visuals themselves -----------------------------------

	pi.registerTool({
		name: "vision_file_slides",
		label: "Vision File Slides",
		description: [
			"Return the actual frames or pages of a video/GIF/PDF as images, so the",
			"session can see them directly. Use after vision_file_enquire: its KEY",
			"line names the load-bearing moments/pages. Extract locally with ffmpeg",
			"(video/GIF, at source resolution) or pdftoppm (PDF, 96 dpi ≈ print",
			"size); at most 6 images. Pass maxPx to cap the longest side when the",
			"resident token cost matters (vision tokens scale with pixels).",
			"Requires the session model to accept image input; vision_file_enquire's",
			"text answer works without it.",
		].join("\n"),
		promptSnippet: "extract key frames/pages from a video or PDF as images",
		parameters: Type.Object({
			path: Type.String({ description: "Path to the video/GIF/PDF/image file." }),
			at: Type.Optional(
				Type.String({
					description:
						"Comma-separated timestamps in seconds for video/GIF (e.g. \"1.2,3.4\"), " +
						"or page numbers for PDF (e.g. \"2,5\").",
				}),
			),
			count: Type.Optional(
				Type.Number({
					description: "Number of evenly sampled frames/pages when `at` is not given. Default 4, capped at 6.",
				}),
			),
			maxPx: Type.Optional(
				Type.Number({
					description:
						"Optional cap on the longest side in pixels (never upscales). Omitted = original resolution (PDF pages render at 96 dpi). Smaller values shrink the per-turn token cost: e.g. 768 ≈ 500 tokens/image, 1280 ≈ 1300.",
				}),
			),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const modelInput = (ctx.model as { input?: string[] } | undefined)?.input;
			if (!modelInput?.includes("image")) {
				return {
					content: [
						{
							type: "text",
							text: `vision_file_slides: the session model (${ctx.model?.id ?? "unknown"}) cannot see images. ` +
								"Use vision_file_enquire instead — its text answer works without image input.",
						},
					],
					details: { path: params.path, gated: true },
					isError: true,
				};
			}

			const path = params.path;
			let buf: Buffer;
			try {
				buf = readFileSync(path);
			} catch (err) {
				return {
					content: [{ type: "text", text: `vision_file_slides: cannot read ${path}: ${(err as Error).message}` }],
					details: { path },
					isError: true,
				};
			}
			const mime = sniffMime(path, buf.subarray(0, 16));
			const route = routeFor(mime);
			const filename = basename(path);
			const tmp = mkdtempSync(join(tmpdir(), "vision-slides-"));

			try {
				// Still image: passthrough (rarely useful; allowed for symmetry).
				if (route === "still") {
					return {
						content: [
							{ type: "text", text: `${filename} (passthrough):` },
							{ type: "image", data: buf.toString("base64"), mimeType: mime },
						],
						details: { path, mime, route, slides: 1 },
					};
				}

				const count = Math.min(MAX_SLIDES, Math.max(1, Math.floor(params.count ?? 4)));
				// Optional longest-side cap; omitted = source resolution (PDF
				// pages always render at 96 dpi, then get capped if asked).
				const cap =
					typeof params.maxPx === "number" && Number.isFinite(params.maxPx) && params.maxPx > 0
						? Math.floor(params.maxPx)
						: undefined;
				const scaleVf = cap ? `scale=min(iw\\,${cap}):min(ih\\,${cap}):force_original_aspect_ratio=decrease` : undefined;
				let labels: string[] = [];
				let outputs: string[] = [];

				if (route === "video" || route === "webp") {
					const ffmpeg = await bin("ffmpeg");
					if (params.at) {
						labels = params.at.split(",").map((s) => s.trim()).filter(Boolean);
						for (const [i, t] of labels.entries()) {
							const out = join(tmp, `frame-${i}.png`);
							await execFileAsync(
								ffmpeg,
								["-ss", t, "-i", path, "-frames:v", "1",
								 ...(scaleVf ? ["-vf", scaleVf] : []),
								 "-y", out],
								{ timeout: EXTRACT_TIMEOUT_MS },
							);
							outputs.push(out);
						}
					} else {
						const duration = await probeDuration(path);
						if (duration === undefined) {
							return {
								content: [{ type: "text", text: `vision_file_slides: cannot determine duration of ${filename}; pass explicit timestamps via \`at\`.` }],
								details: { path, mime, route },
								isError: true,
							};
						}
						for (let i = 0; i < count; i++) {
							const t = duration * ((i + 0.5) / count);
							labels.push(`${t.toFixed(1)}s`);
							const out = join(tmp, `frame-${i}.png`);
							await execFileAsync(
								ffmpeg,
								["-ss", t.toFixed(3), "-i", path, "-frames:v", "1",
								 ...(scaleVf ? ["-vf", scaleVf] : []),
								 "-y", out],
								{ timeout: EXTRACT_TIMEOUT_MS },
							);
							outputs.push(out);
						}
					}
				} else if (mime === "application/pdf") {
					const pdftoppm = await bin("pdftoppm");
					const pages = params.at
						? params.at.split(",").map((s) => Number.parseInt(s.trim(), 10)).filter((n) => Number.isFinite(n) && n > 0)
						: await evenlySpacedPages(path, count);
					if (pages.length === 0) {
						return {
							content: [{ type: "text", text: `vision_file_slides: no valid pages parsed for ${filename}.` }],
							details: { path, mime, route },
							isError: true,
						};
					}
					for (const [i, page] of pages.slice(0, MAX_SLIDES).entries()) {
						labels.push(`page ${page}`);
						const out = join(tmp, `page-${i}`);
						await execFileAsync(
							pdftoppm,
							["-f", String(page), "-l", String(page), "-r", "96", "-png", "-singlefile", path, out],
							{ timeout: EXTRACT_TIMEOUT_MS },
						);
						if (scaleVf) {
							// Downscale the rendered page to the requested cap.
							const ffmpeg = await bin("ffmpeg");
							const capped = `${out}-cap.png`;
							await execFileAsync(
								ffmpeg,
								["-i", `${out}.png`, "-vf", scaleVf, "-y", capped],
								{ timeout: EXTRACT_TIMEOUT_MS },
							);
							outputs.push(capped);
						} else {
							outputs.push(`${out}.png`);
						}
					}
				} else {
					return {
						content: [
							{ type: "text", text: `vision_file_slides: ${filename} (${mime}) is not a video, GIF, or PDF — nothing to extract. Use vision_file_enquire to ask about it.` },
						],
						details: { path, mime, route },
						isError: true,
					};
				}

				const images = outputs
					.filter((f) => {
						try {
							statSync(f);
							return true;
						} catch {
							return false;
						}
					})
					.map((f) => ({
						type: "image" as const,
						data: readFileSync(f).toString("base64"),
						mimeType: "image/png",
					}));

				if (images.length === 0) {
					return {
						content: [{ type: "text", text: `vision_file_slides: extraction produced no images for ${filename}.` }],
						details: { path, mime, route },
						isError: true,
					};
				}

				const kind = route === "video" || route === "webp" ? "frames" : "pages";
				return {
					content: [
						{ type: "text", text: `${kind === "frames" ? "Frames" : "Pages"} of ${filename} at ${labels.join(", ")}:` },
						...images,
					],
					details: { path, mime, route, labels, slides: images.length },
				};
			} catch (err) {
				return {
					content: [
						{ type: "text", text: `vision_file_slides: extraction failed for ${filename}: ${(err as Error).message}` },
					],
					details: { path, mime, route },
					isError: true,
				};
			} finally {
				rmSync(tmp, { recursive: true, force: true });
			}
		},
	});

	// --- context-resident media: ingest once, ask many ---------------------

	pi.registerTool({
		name: "vision_file_full_ingest",
		label: "Vision File Full Ingest",
		description: [
			"Fully load a file into the current session context, once: video,",
			"animated GIF (transcoded to MP4; single-frame GIFs become still",
			"images), still image, PDF, or text/code file. Use this when the user",
			"plans to ask several questions about the same file:",
			'vision_file_enquire has to'
			+ " \"read\" the file again on every enquire, while ingest is a one-time "
			+ "action — but it costs context: the file is re-sent with every "
			+ "request from now on. For a single question, prefer "
			+ "vision_file_enquire.",
			"Video/GIF motion is only preserved on the local Radiance engine "
			+ "(port 8092); requests to other providers replace the clip with a "
			+ "text explanation instead of attaching it. Text/code files inline "
			+ "as text.",
			"PDFs ingest BOTH channels by default on Radiance: native text (all "
			+ "pages) plus rendered page images (first 12), so text and visual "
			+ "questions are both answerable without a second call. Pass "
			+ "textOnly for the cheap text-only footprint (no layout/figures "
			+ "then). Off Radiance, page images only.",
		].join("\n"),
		promptSnippet: "load a video/GIF/image/PDF/text file into the session context once, for repeated questions about it",
		promptGuidelines: [
			"Use vision_file_full_ingest only when the user will ask multiple questions about the same video/GIF/image: it loads the file into context permanently (re-sent every turn), while vision_file_enquire re-reads the file per question at no lasting context cost.",
			"PDF ingest includes both text and page images by default, so visual questions (layout, figures) are covered; pass textOnly only when the resident cost matters and the questions are purely textual.",
		],
		parameters: Type.Object({
			path: Type.String({ description: "Path to the file to ingest (video, GIF, image, PDF, or text)." }),
			textOnly: Type.Optional(
				Type.Boolean({
					description:
						"PDF only. Default (false) ingests both channels: native text (Radiance) plus rendered page images, so visual questions are always answerable. true skips the page images for a much cheaper resident footprint — but then no layout/figures/visual information is available.",
				}),
			),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const path = params.path;
			let buf: Buffer;
			try {
				const stat = statSync(path);
				if (!stat.isFile()) {
					return { content: [{ type: "text", text: `vision_file_full_ingest: ${path} is not a regular file.` }], details: { path } };
				}
				buf = readFileSync(path);
			} catch (err) {
				return {
					content: [{ type: "text", text: `vision_file_full_ingest: cannot read ${path}: ${(err as Error).message}` }],
					details: { path },
				};
			}

			const mime = sniffMime(path, buf.subarray(0, 16));
			const radiance = isRadianceCtx(ctx);
			const name = basename(path);

			// --- PDF: both channels by default ---------------------------------
			// Default ingest gives the model everything: native text (on
			// Radiance) AND rendered page images. textOnly trades the visual
			// channel away for a much cheaper resident footprint. Off
			// Radiance there is no native path, so images only.
			if (mime === "application/pdf") {
				const textOnly = params.textOnly === true;
				const native = radiance;
				if (textOnly && !native) {
					return {
						content: [{ type: "text", text: `vision_file_full_ingest: text-only PDF ingest requires the local Radiance engine; this session's model is ${providerLabel(ctx)}. Ingesting page images instead (works on any image-capable provider).` }],
						details: { path, mime },
					};
				}
				const content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> = [];
				if (native) {
					const b64 = buf.toString("base64");
					if (b64.length > MAX_BODY_MIB * 1024 * 1024) {
						return {
							content: [{ type: "text", text: `vision_file_full_ingest: ${name} is too large for native ingest (base64 would exceed ${MAX_BODY_MIB} MiB).` }],
							details: { path, mime },
							isError: true,
						};
					}
					const id = newIngestId();
					ingestStore.set(id, { filename: name, mime: "application/pdf", b64, kind: "pdf" });
					content.push({
						type: "text",
						text:
							`Ingested ${name} (${(buf.length / 1048576).toFixed(1)} MiB)${textOnly ? " (text only)" : ""} into the session context. ` +
							"The document itself is attached on Radiance requests (pdfium text extraction, all pages, no rendering, no page cap). " +
							(textOnly
								? "Text only: no layout, figures, or other visual information is available — re-ingest without textOnly for the visual channel. "
								: "Page images are included below, so layout and figures are covered. ") +
							"The native bytes live in the extension's memory, not in context tokens; a pi restart drops them (re-ingest if needed). " +
							`[vision-ingest:${id}]`,
					});
					if (textOnly) {
						return { content, details: { path, mime, textOnly: true, id } };
					}
				}
				let rendered: { pages: Buffer[]; total: number };
				try {
					rendered = await renderPdfPages(path, MAX_INGEST_PAGES);
				} catch (err) {
					return {
						content: [{ type: "text", text: `vision_file_full_ingest: cannot render ${name}: ${(err as Error).message}` }],
						details: { path, mime },
						isError: true,
					};
				}
				const totalBytes = rendered.pages.reduce((n, p) => n + p.length, 0);
				if (totalBytes > MAX_BODY_MIB * 1024 * 1024) {
					return {
						content: [{ type: "text", text: `vision_file_full_ingest: ${name} pages are too large to inline (${(totalBytes / 1048576).toFixed(1)} MiB rendered).` }],
						details: { path, mime },
						isError: true,
					};
				}
				const truncated = rendered.pages.length < rendered.total;
				content.push({
					type: "text",
					text:
						`Rendered ${rendered.pages.length} of ${rendered.total} pages to images (100 dpi)${truncated ? ` — pages beyond ${MAX_INGEST_PAGES} were dropped; use vision_file_enquire to reach them` : ""}. ` +
						"Re-sent with every request from now on; works on any image-capable provider.",
				});
				for (const [i, page] of rendered.pages.entries()) {
					content.push({ type: "text", text: `[page ${i + 1}/${rendered.pages.length}]` });
					content.push({ type: "image", data: page.toString("base64"), mimeType: "image/png" });
				}
				return { content, details: { path, mime, pages: rendered.pages.length, total: rendered.total, truncated, native } };
			}

			// --- text/code: inline as text -----------------------------------
			if (!mime.startsWith("video/") && mime !== "image/gif" && looksTextual(path, buf) && !EXT_MIME[extname(path).toLowerCase().replace(/^\./, "")]) {
				if (buf.length > MAX_INGEST_TEXT_BYTES) {
					return {
						content: [{ type: "text", text: `vision_file_full_ingest: ${name} is too large to ingest as text (>${MAX_INGEST_TEXT_BYTES / 1048576} MiB); use the built-in read instead.` }],
						details: { path, mime },
						isError: true,
					};
				}
				return {
					content: [
						{ type: "text", text: `Ingested ${name} (${(buf.length / 1024).toFixed(1)} KiB of text) into the session context. Re-sent with every request from now on.` },
						{ type: "text", text: buf.toString("utf8") },
					],
					details: { path, mime: "text/plain", sizeBytes: buf.length },
				};
			}

			// --- stills: ride as ImageContent (cross-provider, restart-safe) --
			if (mime === "image/png" || mime === "image/jpeg" || mime === "image/webp" || mime === "image/bmp") {
				const b64 = buf.toString("base64");
				if (b64.length > MAX_BODY_MIB * 1024 * 1024) {
					return {
						content: [{ type: "text", text: `vision_file_full_ingest: ${name} is too large to inline (base64 would exceed ${MAX_BODY_MIB} MiB).` }],
						details: { path, mime },
						isError: true,
					};
				}
				const sizeMiB = (buf.length / (1024 * 1024)).toFixed(1);
				return {
					content: [
						{ type: "text", text: `Ingested ${name} (${mime}, ${sizeMiB} MiB) into the session context as a still image. It is re-sent with every request from now on and works on any image-capable provider.` },
						{ type: "image", data: b64, mimeType: mime },
					],
					details: { path, mime, sizeBytes: buf.length },
				};
			}

			// --- motion (video/GIF): marker path, like native PDFs ------------
			// The bytes stay in the extension's memory; only the marker rides
			// in context. The rewriter injects a `video_url` part on Radiance
			// requests and a placeholder elsewhere. This keeps multi-MB
			// base64 out of the session file entirely and sidesteps whatever
			// pi's image pipeline does with video MIMEs.
			//
			// Single-frame GIFs are stills, not motion: ingest the first frame
			// as PNG so the still-image advantages (cross-provider,
			// restart-safe, cheap) apply.
			if (mime === "image/gif" && (await countMediaFrames(path)) === 1) {
				const png = await gifFirstFramePng(path);
				if (png) {
					const b64 = png.toString("base64");
					if (b64.length <= MAX_BODY_MIB * 1024 * 1024) {
						return {
							content: [
								{ type: "text", text: `Ingested ${name} (single-frame GIF, first frame as PNG, ${(png.length / 1024).toFixed(0)} KiB) into the session context as a still image. It is re-sent with every request from now on and works on any image-capable provider.` },
								{ type: "image", data: b64, mimeType: "image/png" },
							],
							details: { path, mime, payloadMime: "image/png", stillGif: true },
						};
					}
				}
				// ffprobe/PNG extraction unavailable: fall through to the
				// motion path, which handles any GIF.
			}
			let payload: Buffer = buf;
			let payloadMime = mime;
			let transcoded = false;
			if (mime === "image/gif") {
				const mp4 = await gifToMp4(path);
				if (mp4) {
					payload = mp4;
					payloadMime = "video/mp4";
					transcoded = true;
				}
			}
			if (!MOTION_MIME_RE.test(payloadMime)) {
				return {
					content: [
						{
							type: "text",
							text:
								`vision_file_full_ingest: ${name} (${mime}) is not ingestible. ` +
								"Ingestible: video, GIF, still images, PDFs (native or page images), and text/code files.",
						},
					],
					details: { path, mime },
					isError: true,
				};
			}

			const b64 = payload.toString("base64");
			if (b64.length > MAX_BODY_MIB * 1024 * 1024) {
				return {
					content: [{ type: "text", text: `vision_file_full_ingest: ${name} is too large to ingest (base64 would exceed ${MAX_BODY_MIB} MiB).` }],
					details: { path, mime },
					isError: true,
				};
			}

			const id = newIngestId();
			ingestStore.set(id, { filename: name, mime: payloadMime, b64, kind: "video" });
			const sizeMiB = (payload.length / (1024 * 1024)).toFixed(1);
			const header =
				`Ingested ${name}${transcoded ? ` (GIF transcoded to MP4, ${sizeMiB} MiB — was ${(buf.length / (1024 * 1024)).toFixed(1)} MiB)` : ` (${payloadMime}, ${sizeMiB} MiB)`} into the session context. ` +
				"The clip is attached on Radiance requests (as video, motion preserved) and replaced by a placeholder on other providers. " +
				`This session's model is ${providerLabel(ctx)}${radiance ? " (Radiance — motion preserved)." : " — NOT Radiance: video/GIF motion will NOT reach it; use vision_file_enquire for understanding here."} ` +
				"The bytes live in the extension's memory, not in context tokens or the session file; a pi restart drops them (re-ingest if needed). " +
				`[vision-ingest:${id}]`;

			return {
				content: [{ type: "text", text: header }],
				details: { path, mime, payloadMime, sizeBytes: payload.length, transcoded, radiance, id },
			};
		},
	});

	// --- provider-boundary rewrite for ingested media ----------------------
	//
	// Two mechanisms, both scoped to the openai-completions payload shape:
	//
	// 1. Ingested video/GIF sits in the session as an ImageContent block
	//    with a video MIME, which pi serializes as an `image_url` data URL.
	//    On Radiance that must become a `video_url` part (the motion path);
	//    on any other provider it would be rejected or misread, so it
	//    becomes a text placeholder instead.
	// 2. Ingested motion media and native PDFs leave only an
	//    `[vision-ingest:<id>]` marker in context; the bytes live in the
	//    extension's memory. On Radiance the marker is swapped for a
	//    `video_url` part (motion) or a `file` part (documents); elsewhere
	//    it becomes an explanatory placeholder. Because the injection is
	//    deterministic from history, the prefix cache stays stable across
	//    requests.
	pi.on("before_provider_request", (event, ctx) => {
		const payload = event.payload as
			| { messages?: Array<{ role?: string; content?: unknown }> }
			| undefined;
		const messages = payload?.messages;
		if (!Array.isArray(messages)) return;
		const radiance = isRadianceCtx(ctx);
		const label = providerLabel(ctx);
		let changed = false;
		const out: Array<{ role?: string; content?: unknown }> = [];
		for (const msg of messages) {
			const content = msg?.content;
			/** Parts to inject as a synthesized user message after this one. */
			const inject: Array<Record<string, unknown>> = [];
			const markerNote = (id: string): string => {
				const rec = ingestStore.get(id);
				if (radiance && rec) {
					if (rec.kind === "pdf") {
						inject.push(
							{ type: "text", text: `Ingested document (${rec.filename}) attached as the native file itself:` },
							filePart(rec.filename, `data:${rec.mime};base64,${rec.b64}`),
						);
					} else {
						inject.push(
							{ type: "text", text: `Ingested clip (${rec.filename}) attached as video:` },
							{ type: "video_url", video_url: { url: `data:${rec.mime};base64,${rec.b64}` } },
						);
					}
					return "";
				}
				if (radiance) {
					return "[vision-ingest: data unavailable — pi restarted since ingest; re-ingest with vision_file_full_ingest if it is still needed]";
				}
				return rec?.kind === "video"
					? `[An ingested video/GIF was omitted from this request: ${label} cannot receive video. ` +
						`The clip stays in the session for Radiance-served models; use vision_file_enquire for a text description of it here.]`
					: `[An ingested PDF was omitted from this request: ${label} cannot receive native files. ` +
						`Use vision_file_enquire for a text description of it here.]`;
			};
			if (typeof content === "string") {
				INGEST_MARKER_RE.lastIndex = 0;
				const replaced = content.replace(INGEST_MARKER_RE, (_m, id: string) => markerNote(id));
				if (replaced !== content) {
					changed = true;
					msg.content = replaced;
				}
			} else if (Array.isArray(content)) {
				for (let i = 0; i < content.length; i++) {
					const part = content[i] as { type?: string; text?: string; image_url?: { url?: string } } | null;
					if (part?.type === "text" && typeof part.text === "string" && part.text.includes("[vision-ingest:")) {
						INGEST_MARKER_RE.lastIndex = 0;
						const replaced = part.text.replace(INGEST_MARKER_RE, (_m, id: string) => markerNote(id));
						if (replaced !== part.text) {
							changed = true;
							part.text = replaced;
						}
						continue;
					}
					const url = part?.type === "image_url" ? part.image_url?.url : undefined;
					if (typeof url !== "string") continue;
					const declared = /^data:([^;,]+)/.exec(url)?.[1];
					if (!declared || !MOTION_MIME_RE.test(declared)) continue;
					changed = true;
					if (radiance) {
						content[i] = { type: "video_url", video_url: { url } };
					} else {
						content[i] = {
							type: "text",
							text:
								`[An ingested ${declared} file was omitted from this request: ${label} cannot receive video. ` +
									"The clip stays in the session for Radiance-served models; use vision_file_enquire for a text description of it here.]",
						};
					}
				}
			}
			out.push(msg);
			if (inject.length > 0) {
				out.push({ role: "user", content: inject });
			}
		}
		if (changed) {
			payload.messages = out;
			return payload;
		}
	});
}

// ---------------------------------------------------------------------------
// Extraction helpers
// ---------------------------------------------------------------------------

/**
 * Transcode a GIF to MP4 so the ingest path rides the verified video
 * route end to end (pi passes the MIME through untouched; the provider
 * boundary rewriter maps video/mp4 to Radiance's `video_url`). Returns
 * undefined if ffmpeg is unavailable or fails — callers fall back to the
 * raw GIF.
 */
async function gifToMp4(path: string): Promise<Buffer | undefined> {
	let dir: string | undefined;
	try {
		const ffmpeg = await bin("ffmpeg");
		dir = mkdtempSync(join(tmpdir(), "vision-ingest-"));
		const out = join(dir, "clip.mp4");
		await execFileAsync(ffmpeg, [
			"-i", path,
			// yuv420p needs even dimensions; GIFs are often odd.
			"-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "28",
			"-movflags", "+faststart", "-an", "-y", out,
		], { timeout: EXTRACT_TIMEOUT_MS });
		return readFileSync(out);
	} catch {
		return undefined;
	} finally {
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
}

/** Render PDF pages to PNGs (pages 1..min(total, maxPages)) for ingest. */
async function renderPdfPages(
	path: string,
	maxPages: number,
): Promise<{ pages: Buffer[]; total: number }> {
	const pdftoppm = await bin("pdftoppm");
	const dir = mkdtempSync(join(tmpdir(), "vision-pages-"));
	try {
		// pdfinfo lives next to pdftoppm in poppler-utils.
		const pdfinfo = pdftoppm.replace(/pdftoppm$/, "pdfinfo");
		let total = maxPages;
		try {
			const { stdout } = await execFileAsync(pdfinfo, [path], { timeout: EXTRACT_TIMEOUT_MS });
			const match = stdout.match(/^Pages:\s+(\d+)/m);
			if (match) total = Number.parseInt(match[1], 10);
		} catch {
			// unknown page count: render up to maxPages and see what comes out
		}
		const n = Math.max(1, Math.min(maxPages, total));
		await execFileAsync(
			pdftoppm,
			["-png", "-r", "100", "-f", "1", "-l", String(n), path, join(dir, "page")],
			{ timeout: EXTRACT_TIMEOUT_MS },
		);
		const pages = readdirSync(dir)
			.filter((f) => /^page.*\.png$/i.test(f))
			.sort((a, b) => {
				const na = Number.parseInt(a.match(/(\d+)/)?.[1] ?? "0", 10);
				const nb = Number.parseInt(b.match(/(\d+)/)?.[1] ?? "0", 10);
				return na - nb;
			})
			.map((f) => readFileSync(join(dir, f)));
		return { pages, total };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Cheap textual heuristic: known text extension, or no NUL in the head. */
function looksTextual(path: string, buf: Buffer): boolean {
	const ext = extname(path).toLowerCase().replace(/^\./, "");
	if (INGEST_TEXT_EXTS.has(ext)) return true;
	return !buf.subarray(0, 8192).includes(0);
}

/** Decoded frame count via ffprobe, or undefined if unobtainable. */
async function countMediaFrames(path: string): Promise<number | undefined> {
	try {
		const ffprobe = await bin("ffprobe");
		const { stdout } = await execFileAsync(ffprobe, [
			"-v", "error", "-select_streams", "v:0", "-count_frames",
			"-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", path,
		], { timeout: EXTRACT_TIMEOUT_MS });
		const n = parseInt(stdout.trim(), 10);
		return Number.isFinite(n) ? n : undefined;
	} catch {
		return undefined;
	}
}

/** First frame of a GIF as PNG, or undefined on failure. */
async function gifFirstFramePng(path: string): Promise<Buffer | undefined> {
	let dir: string | undefined;
	try {
		const ffmpeg = await bin("ffmpeg");
		dir = mkdtempSync(join(tmpdir(), "vision-ingest-"));
		const out = join(dir, "still.png");
		await execFileAsync(ffmpeg, ["-i", path, "-frames:v", "1", "-y", out], { timeout: EXTRACT_TIMEOUT_MS });
		return readFileSync(out);
	} catch {
		return undefined;
	} finally {
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
}

/** Media duration in seconds via ffprobe, or undefined if unobtainable. */
async function probeDuration(path: string): Promise<number | undefined> {
	try {
		const ffprobe = await bin("ffprobe");
		const { stdout } = await execFileAsync(
			ffprobe,
			["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
			{ timeout: EXTRACT_TIMEOUT_MS },
		);
		const d = Number.parseFloat(stdout.trim());
		return Number.isFinite(d) && d > 0 ? d : undefined;
	} catch {
		return undefined;
	}
}

/** Total page count via pdfinfo (ships with poppler-utils), evenly sampled. */
async function evenlySpacedPages(path: string, count: number): Promise<number[]> {
	let pages = 0;
	try {
		// pdfinfo lives next to pdftoppm in poppler-utils.
		const pdftoppm = await bin("pdftoppm");
		const pdfinfo = pdftoppm.replace(/pdftoppm$/, "pdfinfo");
		const { stdout } = await execFileAsync(pdfinfo, [path], { timeout: EXTRACT_TIMEOUT_MS });
		const match = stdout.match(/^Pages:\s+(\d+)/m);
		if (match) pages = Number.parseInt(match[1], 10);
	} catch {
		// fall through: without a page count, fall back to page 1 only
	}
	if (pages <= 0) return [1];
	const n = Math.min(count, MAX_SLIDES, pages);
	const out: number[] = [];
	for (let i = 0; i < n; i++) {
		out.push(Math.max(1, Math.round(pages * ((i + 0.5) / n))));
	}
	return out;
}