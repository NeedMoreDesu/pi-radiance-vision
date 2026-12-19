/**
 * vision-reader — pi tools that let a session understand files the built-in
 * `read` cannot: video, animated GIF, still images, PDFs, and text files.
 *
 * Media understanding is routed to the local Radiance engine (default
 * `http://127.0.0.1:8092/v1`, override with `PI_VISION_BASE_URL`); the
 * engine's text understanding comes back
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
 *     The load-bearing visuals themselves — key frames / key pages. Slides
 *     are *derivative* (a frame/page rendered from the source file), so they
 *     ride a self-contained `[vision-slides:...]` marker carrying the path +
 *     selection; the rewriter renders them on demand (ffmpeg / pdftoppm,
 *     cached) and injects them as `image_url` parts — nothing binary in
 *     context, and restart-safe. Source resolution by default (PDF pages at
 *     96 dpi), optional `maxPx` longest-side cap. Requires the session model
 *     to accept image input; degrades with a clear message otherwise.
 *
 *   vision_file_full_ingest  (context-resident)
 *     Puts the file itself into the session context once, for files the
 *     user will ask many questions about: enquire re-reads per question,
 *     ingest pays once and keeps it resident. Three channels:
 *       - stills use the *marker path*: the bytes live in this extension's
 *         memory, only a short `[vision-ingest:<id>]` marker rides in
 *         context, and the rewriter injects a real `image_url` part on any
 *         image-capable provider (not just Radiance — `image_url` is the
 *         universal part);
 *       - text/code files inline as text;
 *       - motion media (video, animated GIF — transcoded to MP4) and
 *         native PDFs use the *marker path*: the bytes live in this
 *         extension's memory, only a short `[vision-ingest:<id>]` marker
 *         rides in context, and a scoped `before_provider_request`
 *         rewriter injects the real `video_url` / `file` part at Radiance
 *         request time. Off Radiance the marker degrades to an explanatory
 *         text note. A pi restart drops the in-memory bytes (the marker
 *         then explains itself). PDFs additionally attach rendered page
 *         images (100 dpi, first 12 pages) via a *self-contained* marker
 *         that carries the file path: the pages are rendered on demand by
 *         the rewriter, stay out of context entirely, and are re-rendered
 *         automatically after a restart; `textOnly: true` skips the images
 *         for a much cheaper resident footprint.
 *
 * Vision hack protection: every image byte handed to an LLM — enquire's
 * still / webp-fallback `image_url` payloads, ingested and passthrough
 * stills, and every rendered frame or page — first gets a 1 px white
 * border added from each side. `PI_VISION_NO_BORDER` switches the
 * protection off. PNGs are bordered in-process; anything else is decoded
 * to a PNG by ffmpeg and then bordered by the same in-process codec.
 * Video and native `file` parts are not image data and are not touched.
 *
 * Binary paths (ffmpeg, ffprobe, pdftoppm): resolved from, in order,
 *   1. `PI_VISION_FFMPEG` / `PI_VISION_FFPROBE` / `PI_VISION_PDFTOPPM` env vars
 *   2. `vision-bin.ts` next to this file, or `~/.pi/agent/vision-bin.ts` — the
 *      deployment wiring may generate the latter (outside the extensions directory:
 *      pi auto-loads every top-level *.ts there as an extension)
 *   3. PATH lookup (works when the binaries are on the session's PATH)
 *
 * See README.md for usage, wiring, measured costs, and limitations.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { readFileSync, writeFileSync, statSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { basename, extname, join, resolve } from "node:path";
import { tmpdir, homedir } from "node:os";
import { promisify } from "node:util";
import { inflate, deflate } from "node:zlib";
import { Container, Image as TuiImage, Spacer, Text } from "@earendil-works/pi-tui";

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

/** Constants from the generated `vision-bin.ts`, if one is deployed. */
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
// Vision hack protection: 1 px white border on every image
// ---------------------------------------------------------------------------
//
// Every image this extension hands to an LLM — enquire's still /
// webp-fallback `image_url` payloads, ingested and passthrough stills, and
// every rendered frame or page — first gets a 1 px white border added from
// each side. `PI_VISION_NO_BORDER` switches the protection off (any value
// except "", 0/false/no/off).
//
// PNGs are bordered in-process (inflate, defilter, pad, re-encode with the
// None filter — no external binary); anything else (jpeg/webp/bmp/gif) is
// first decoded to a PNG by ffmpeg, then bordered by the same in-process
// codec. ffmpeg's own `pad` filter is deliberately not used for the border:
// at least one shipped ffmpeg build mis-evaluates its x/y offsets, which
// would silently drop or misplace the border. If neither path works (exotic
// PNG, no ffmpeg), the image rides unbordered rather than being dropped —
// the same graceful degradation the rest of the extension uses. Video
// (`video_url`) and native `file` parts are not image data and are not
// touched.
//
// The border is applied where frames/pages are rendered, so the cached
// renders stay consistent and the TUI shows exactly what the model sees.

const PNG_SIG = "\x89PNG\r\n\x1a\n";

/** The escape hatch: PI_VISION_NO_BORDER switches the border off. */
function borderDisabled(): boolean {
	const v = process.env.PI_VISION_NO_BORDER;
	return v !== undefined && v !== "" && !/^(0|false|no|off)$/i.test(v);
}

function inflateBuf(buf: Buffer): Promise<Buffer> {
	return new Promise((resolve, reject) => inflate(buf, (err, out) => (err ? reject(err) : resolve(out))));
}

function deflateBuf(buf: Buffer): Promise<Buffer> {
	return new Promise((resolve, reject) => deflate(buf, (err, out) => (err ? reject(err) : resolve(out))));
}

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const typeBuf = Buffer.from(type, "latin1");
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
	return Buffer.concat([len, typeBuf, data, crc]);
}

type PngImage = {
	width: number;
	height: number;
	bitDepth: number;
	colorType: number;
	interlace: number;
	palette?: Buffer;
	trns?: Buffer;
	idat: Buffer;
};

/** Parse the chunk structure; undefined when the input is not a readable PNG. */
function parsePng(buf: Buffer): PngImage | undefined {
	if (buf.length < 8 || buf.subarray(0, 8).toString("latin1") !== PNG_SIG) return undefined;
	let ihdr: Buffer | undefined;
	let palette: Buffer | undefined;
	let trns: Buffer | undefined;
	const idat: Buffer[] = [];
	let off = 8;
	while (off + 12 <= buf.length) {
		const len = buf.readUInt32BE(off);
		if (off + 12 + len > buf.length) return undefined; // truncated
		const type = buf.subarray(off + 4, off + 8).toString("latin1");
		const data = buf.subarray(off + 8, off + 8 + len);
		if (type === "IHDR") ihdr = Buffer.from(data);
		else if (type === "PLTE") palette = Buffer.from(data);
		else if (type === "tRNS") trns = Buffer.from(data);
		else if (type === "IDAT") idat.push(Buffer.from(data));
		else if (type === "IEND") break;
		off += 12 + len;
	}
	if (!ihdr || ihdr.length < 13) return undefined;
	return {
		width: ihdr.readUInt32BE(0),
		height: ihdr.readUInt32BE(4),
		bitDepth: ihdr[8],
		colorType: ihdr[9],
		interlace: ihdr[12],
		palette,
		trns,
		idat: Buffer.concat(idat),
	};
}

/** Samples per pixel for a color type (0 gray, 2 RGB, 3 indexed, 4 gray+A, 6 RGBA). */
function pngChannels(colorType: number): number {
	switch (colorType) {
		case 0: return 1;
		case 2: return 3;
		case 3: return 1;
		case 4: return 2;
		case 6: return 4;
		default: return 0;
	}
}

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Defiltered pixel rows (one Buffer per scanline), or undefined when the
 * pixel data cannot be decoded here: interlaced, sub-8-bit, unsupported
 * color type, or corrupt/truncated IDAT.
 */
async function pngPixelRows(img: PngImage): Promise<Buffer[] | undefined> {
	const channels = pngChannels(img.colorType);
	if (channels === 0 || img.interlace !== 0) return undefined;
	if (img.bitDepth !== 8 && img.bitDepth !== 16) return undefined;
	const bpp = Math.ceil((img.bitDepth * channels) / 8);
	const rowBytes = img.width * bpp;
	let raw: Buffer;
	try {
		raw = await inflateBuf(img.idat);
	} catch {
		return undefined;
	}
	if (raw.length !== img.height * (1 + rowBytes)) return undefined;
	const rows: Buffer[] = [];
	let prev = Buffer.alloc(rowBytes);
	for (let y = 0; y < img.height; y++) {
		const base = y * (1 + rowBytes);
		const filter = raw[base];
		const cur = Buffer.from(raw.subarray(base + 1, base + 1 + rowBytes));
		switch (filter) {
			case 0:
				break;
			case 1: // Sub
				for (let i = bpp; i < rowBytes; i++) cur[i] = (cur[i] + cur[i - bpp]) & 0xff;
				break;
			case 2: // Up
				for (let i = 0; i < rowBytes; i++) cur[i] = (cur[i] + prev[i]) & 0xff;
				break;
			case 3: // Average
				for (let i = 0; i < rowBytes; i++) {
					const left = i >= bpp ? cur[i - bpp] : 0;
					cur[i] = (cur[i] + ((left + prev[i]) >> 1)) & 0xff;
				}
				break;
			case 4: // Paeth
				for (let i = 0; i < rowBytes; i++) {
					const a = i >= bpp ? cur[i - bpp] : 0;
					const b = prev[i];
					const c = i >= bpp ? prev[i - bpp] : 0;
					cur[i] = (cur[i] + paethPredictor(a, b, c)) & 0xff;
				}
				break;
			default:
				return undefined;
		}
		rows.push(cur);
		prev = cur;
	}
	return rows;
}

/**
 * Add the 1 px white border to a PNG in-process: inflate, defilter, pad
 * every scanline (a white row above and below, a white pixel at both ends
 * of every content row), re-encode with the None filter. Indexed images
 * get a white palette entry appended when they lack one. Returns undefined
 * when the PNG cannot be handled here — callers fall back to ffmpeg's pad.
 */
async function pngAddWhiteBorder(buf: Buffer): Promise<Buffer | undefined> {
	const img = parsePng(buf);
	if (!img || img.width === 0 || img.height === 0) return undefined;
	const channels = pngChannels(img.colorType);
	if (channels === 0) return undefined;
	const bpp = Math.ceil((img.bitDepth * channels) / 8);

	let palette = img.palette;
	let whiteIndex = 0;
	if (img.colorType === 3) {
		if (!palette) return undefined;
		const entries = Math.floor(palette.length / 3);
		let white = -1;
		for (let i = 0; i < entries; i++) {
			if (palette[i * 3] === 255 && palette[i * 3 + 1] === 255 && palette[i * 3 + 2] === 255) {
				white = i;
				break;
			}
		}
		if (white >= 0) {
			whiteIndex = white;
		} else if (entries < 256) {
			palette = Buffer.concat([palette, Buffer.from([255, 255, 255])]);
			whiteIndex = entries;
		} else {
			return undefined; // palette full and no white entry
		}
	}

	const rows = await pngPixelRows(img);
	if (!rows) return undefined;

	const rowBytes = (img.width + 2) * bpp;
	const whiteRow = () => {
		const row = Buffer.alloc(rowBytes);
		if (img.colorType === 3) row.fill(whiteIndex);
		else row.fill(0xff); // white in every channel, opaque
		return row;
	};
	const outRows: Buffer[] = [whiteRow()];
	for (const row of rows) {
		const line = whiteRow();
		row.copy(line, bpp);
		outRows.push(line);
	}
	outRows.push(whiteRow());

	const stride = 1 + rowBytes;
	const raw = Buffer.alloc(outRows.length * stride);
	for (const [y, row] of outRows.entries()) {
		raw[y * stride] = 0; // filter: None
		row.copy(raw, y * stride + 1);
	}
	const idat = await deflateBuf(raw);

	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(img.width + 2, 0);
	ihdr.writeUInt32BE(img.height + 2, 4);
	ihdr[8] = img.bitDepth;
	ihdr[9] = img.colorType;
	ihdr[10] = 0; // compression: deflate
	ihdr[11] = 0; // filter method: adaptive
	ihdr[12] = 0; // interlace: none
	const chunks: Buffer[] = [Buffer.from(PNG_SIG, "latin1"), pngChunk("IHDR", ihdr)];
	if (palette) chunks.push(pngChunk("PLTE", palette));
	if (img.trns) chunks.push(pngChunk("tRNS", img.trns));
	chunks.push(pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0)));
	return Buffer.concat(chunks);
}

/**
 * Border a non-PNG image (jpeg/webp/bmp/gif): ffmpeg decodes/converts it to
 * a lossless PNG, then the in-process borderer adds the 1 px white border —
 * the same codec used for PNG input, so every image this extension sends is
 * bordered by identical, tested code. Returns undefined when ffmpeg is
 * unavailable or either step fails.
 *
 * ffmpeg's `pad` filter is deliberately not used for the border: at least
 * one shipped build mis-evaluates its x/y offsets (only some values take
 * effect), which would silently drop or misplace the border. Decoding via
 * ffmpeg and bordering in-process keeps the protection correct regardless
 * of the local ffmpeg build.
 */
async function ffmpegBorderPng(buf: Buffer): Promise<Buffer | undefined> {
	let dir: string | undefined;
	try {
		const ffmpeg = await bin("ffmpeg");
		dir = mkdtempSync(join(tmpdir(), "vision-border-"));
		const input = join(dir, "input");
		const output = join(dir, "decoded.png");
		writeFileSync(input, buf);
		await execFileAsync(
			ffmpeg,
			// -frames:v 1: this funnel only ever handles stills, and ffmpeg's
			// gif demuxer otherwise emits a trailing frame the image2 muxer
			// rejects ("Cannot write more than one file with the same name").
			["-i", input, "-frames:v", "1", "-y", output],
			{ timeout: EXTRACT_TIMEOUT_MS },
		);
		return await pngAddWhiteBorder(readFileSync(output));
	} catch {
		return undefined;
	} finally {
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * The single funnel for image bytes on their way to an LLM: add the 1 px
 * white border unless PI_VISION_NO_BORDER is set. PNGs are bordered in
 * process; anything else is decoded to a PNG by ffmpeg and then bordered by
 * the same in-process codec (so the MIME may change). When neither path
 * works the image rides unbordered rather than being dropped. Returns the
 * payload and its MIME.
 */
async function borderForLlm(buf: Buffer, mime: string): Promise<{ buf: Buffer; mime: string }> {
	if (borderDisabled()) return { buf, mime };
	if (mime === "image/png") {
		try {
			const bordered = await pngAddWhiteBorder(buf);
			if (bordered) return { buf: bordered, mime: "image/png" };
		} catch {
			// undecodable here; try ffmpeg
		}
	}
	const bordered = await ffmpegBorderPng(buf);
	if (bordered) return { buf: bordered, mime: "image/png" };
	return { buf, mime };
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
	// input to its first frame (verified against the live engine).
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
				// it explicitly (default: minimal — measured: ~90 % of xhigh's
				// quality at ~55 % of the time).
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
				"Is the engine running? Start it, or point PI_VISION_BASE_URL at a reachable Radiance endpoint.",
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
 * request goes out. The marker carries the file path, so after a pi restart
 * (when this store is empty) the bytes are re-read from disk and re-cached;
 * only a file that has truly moved or disappeared degrades to a note.
 * (Stills ride as ordinary
 * ImageContent instead — first-class content, same shape as `read` output;
 * derived frames/pages travel as self-contained links instead.)
 */
type IngestRecord = { filename: string; mime: string; b64: string; kind: "pdf" | "video" };

const ingestStore = new Map<string, IngestRecord>();

// `[vision-ingest:<id>]` (legacy: memory-only, lost on restart) or
// `[vision-ingest:<id>:<base64url(path)>]` (current: the path lets the
// bytes be re-read from disk after a restart). base64url keeps arbitrary
// paths out of the marker's colon-separated grammar.
const INGEST_MARKER_RE = /\[vision-ingest:([a-z0-9]+)(?::([A-Za-z0-9_-]+))?\]/g;

/**
 * Self-contained marker for ingested PDF page images:
 * `[vision-pages:<base64url(path)>:<first>-<last>@<dpi>]`. The path rides
 * *inside* the marker, so the pages can be re-rendered on demand —
 * including after a pi restart, where the in-memory store is gone but the
 * marker itself is enough to rebuild the images from the file on disk.
 * base64url keeps arbitrary paths (spaces, colons, slashes) out of the
 * marker's colon-separated grammar.
 */
const PAGES_MARKER_RE = /\[vision-pages:([A-Za-z0-9_-]+):(\d+)-(\d+)@(\d+)\]/g;

/**
 * Self-contained marker for slide derivatives (frames/pages):
 * `[vision-slides:<base64url(path)>:<f|p>:<sel>[~<cap>]]`. Slides are
 * *derived* visuals — a frame or page rendered from the source file — so,
 * like the pages marker, the path rides inside and the render is recreated
 * on demand instead of stored. `f` selects video/GIF frames at the
 * comma-separated timestamps in `<sel>`; `p` selects PDF pages at the
 * comma-separated page numbers. The optional `~<cap>` is a longest-side
 * pixel cap applied at render time. base64url keeps arbitrary paths (spaces,
 * colons, slashes) out of the marker's colon-separated grammar.
 */
const SLIDES_MARKER_RE = /\[vision-slides:([A-Za-z0-9_-]+):([fp]):([0-9.,~]+)\]/g;

/**
 * Cache for derived render jobs (PDF page images, slide frames/pages),
 * keyed by the full recipe, with in-flight renders deduplicated so
 * concurrent requests share one subprocess run. Entries are dropped on
 * failure so a transient problem (file busy, binary missing) does not stick
 * for the life of the session.
 */
const deriveCache = new Map<string, Promise<string[] | undefined>>();
/**
 * Resolved render results, mirrored out of `deriveCache` for *synchronous*
 * access: the TUI renderer cannot await a promise, so it reads finished
 * images from here and re-renders itself (via `context.invalidate()`) while
 * a render is still in flight. Same array object the promise resolves to —
 * no extra copy of the image bytes.
 */
const deriveResultCache = new Map<string, string[]>();
/**
 * Keys whose render failed (file moved, binary missing, empty output). The
 * TUI shows a static note for these instead of re-triggering a render on
 * every re-render, which would otherwise loop. Cleared if a later render of
 * the same key succeeds.
 */
const deriveFailed = new Set<string>();

function cachedDerive(key: string, render: () => Promise<string[]>): Promise<string[] | undefined> {
	let pending = deriveCache.get(key);
	if (!pending) {
		pending = render().then(
			(b64s) => {
				if (!b64s || b64s.length === 0) {
					deriveCache.delete(key);
					deriveFailed.add(key);
					return b64s;
				}
				deriveResultCache.set(key, b64s);
				deriveFailed.delete(key);
				return b64s;
			},
			() => {
				deriveCache.delete(key);
				deriveFailed.add(key);
				return undefined;
			},
		);
		deriveCache.set(key, pending);
	}
	return pending;
}

function cachedRenderedPages(path: string, first: number, last: number, dpi: number): Promise<string[] | undefined> {
	return cachedDerive(`${path}:${first}-${last}@${dpi}`, () => renderPagesPngB64(path, first, last, dpi));
}

/**
 * Synchronous peek at a finished render for a derive key, or undefined while
 * it is still in flight or has failed. The TUI renderer uses this because it
 * cannot await; in-flight keys are re-rendered via `context.invalidate()`.
 */
function peekDerive(key: string): string[] | undefined {
	return deriveResultCache.get(key);
}

/**
 * Custom `renderResult` for the marker-emitting tools (`vision_file_slides`,
 * `vision_file_full_ingest`). The raw tool text carries machine markers
 * (`[vision-slides:…]`, `[vision-pages:…]`, `[vision-ingest:…]`); this turns
 * them back into a clean summary plus the derived frames/pages rendered
 * inline. Renders are shared with the provider-boundary rewriter through the
 * same `deriveCache`, so a session pays for each (path, recipe) at most once.
 *
 * `renderResult` is synchronous, so a render that is not finished yet shows a
 * placeholder and re-renders itself via `context.invalidate()` once the
 * ffmpeg/pdftoppm job settles. Failures are tracked in `deriveFailed` so a
 * broken source shows a static note instead of looping. If anything here
 * throws, we fall back to a plain text component (pi would otherwise show the
 * raw marker text).
 */
function renderMarkerResult(result: { content?: unknown }, theme: any, context: any) {
	const parts = Array.isArray(result?.content) ? (result.content as Array<Record<string, unknown>>) : [];
	const fullText = parts
		.filter((c) => c?.type === "text")
		.map((c) => (typeof c.text === "string" ? c.text : ""))
		.join("\n");

	const slides = [...fullText.matchAll(SLIDES_MARKER_RE)];
	const pages = [...fullText.matchAll(PAGES_MARKER_RE)];

	try {
		const container = new Container();
		const isError = (result as { isError?: boolean })?.isError === true;

		// Human-readable labels with every machine marker stripped out.
		const summary = fullText
			.replace(SLIDES_MARKER_RE, "")
			.replace(PAGES_MARKER_RE, "")
			.replace(INGEST_MARKER_RE, "")
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l.length > 0)
			.join("\n");
		// Error results keep pi's error styling (a custom renderResult owns the
		// whole row now, so the default error tint would otherwise be lost).
		if (summary) container.addChild(new Text(isError ? theme.fg("error", summary) : summary, 0, 0));

		if (slides.length === 0 && pages.length === 0) {
			// No derived visuals (plain text, or an error result): text only.
			if (!summary) container.addChild(new Text(fullText, 0, 0));
			return container;
		}

		// `terminal.showImages: false` opts out of inline images entirely.
		if (context?.showImages === false) return container;

		const invalidate = () => {
			try {
				context?.invalidate?.();
			} catch {
				/* stale context (e.g. HTML export) — nothing to re-render */
			}
		};
		const addImages = (b64s: string[]) => {
			for (const b64 of b64s) {
				container.addChild(new Spacer(1));
				try {
					container.addChild(
						new TuiImage(b64, "image/png", { fallbackColor: (s: string) => theme.fg("toolOutput", s) }, { maxWidthCells: 60 }),
					);
				} catch {
					container.addChild(new Text("[image]", 0, 0));
				}
			}
		};

		for (const m of slides) {
			const path = Buffer.from(m[1], "base64url").toString("utf8");
			const isFrames = m[2] === "f";
			const [selStr, capStr] = m[3].split("~");
			const cap = capStr && Number.parseInt(capStr, 10) > 0 ? Number.parseInt(capStr, 10) : undefined;
			const nums = selStr.split(",").map((s) => Number.parseFloat(s)).filter((n) => Number.isFinite(n));
			const key = isFrames ? `${path}:f:${selStr}:${cap ?? ""}` : `${path}:p:${selStr}:${cap ?? ""}`;
			const cached = peekDerive(key);
			if (cached && cached.length > 0) {
				addImages(cached);
			} else if (deriveFailed.has(key)) {
				container.addChild(new Text(theme.fg("muted", `(could not render ${isFrames ? "frames" : "pages"} from ${basename(path)})`), 0, 0));
			} else {
				void cachedDerive(
					key,
					isFrames
						? () => renderSlideFramesB64(path, nums, cap)
						: () => renderSlidePdfPagesB64(path, nums.map((n) => Math.round(n)), cap),
				).then(invalidate);
				container.addChild(new Text(theme.fg("muted", `(rendering ${isFrames ? "frames" : "pages"}…)`), 0, 0));
			}
		}

		for (const m of pages) {
			const path = Buffer.from(m[1], "base64url").toString("utf8");
			const first = Number.parseInt(m[2], 10);
			const last = Number.parseInt(m[3], 10);
			const dpi = Number.parseInt(m[4], 10);
			const key = `${path}:${first}-${last}@${dpi}`;
			const cached = peekDerive(key);
			if (cached && cached.length > 0) {
				addImages(cached);
			} else if (deriveFailed.has(key)) {
				container.addChild(new Text(theme.fg("muted", `(could not render pages from ${basename(path)})`), 0, 0));
			} else {
				void cachedRenderedPages(path, first, last, dpi).then(invalidate);
				container.addChild(new Text(theme.fg("muted", "(rendering pages…)"), 0, 0));
			}
		}

		return container;
	} catch {
		// Any unexpected renderer failure degrades to the plain text.
		return new Text(fullText, 0, 0);
	}
}

/**
 * Expand `[vision-pages:...]` markers in a text part: render the pages
 * (cached per path:range@dpi) and push `image_url` parts for injection;
 * the marker text itself collapses to "" — or to an explanatory note when
 * images are not accepted / the file can no longer be rendered. The marker
 * carries the path, so this works even after a pi restart wiped the
 * in-memory store: the pages are re-rendered from the file on disk.
 */
async function expandPagesMarkers(
	text: string,
	inject: Array<Record<string, unknown>>,
	imageCapable: boolean,
	label: string,
): Promise<string> {
	let out = text;
	for (const m of text.matchAll(PAGES_MARKER_RE)) {
		const path = Buffer.from(m[1], "base64url").toString("utf8");
		const first = Number.parseInt(m[2], 10);
		const last = Number.parseInt(m[3], 10);
		const dpi = Number.parseInt(m[4], 10);
		let replacement = "";
		if (!imageCapable) {
			replacement =
				`[Ingested PDF page images are not attached: ${label} cannot receive images. ` +
				`Use vision_file_enquire for a text description of the document here.]`;
		} else {
			const b64s = await cachedRenderedPages(path, first, last, dpi);
			if (b64s && b64s.length > 0) {
				for (const [i, b64] of b64s.entries()) {
					inject.push({ type: "text", text: `[page ${first + i}/${first + b64s.length - 1}]` });
					inject.push({ type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } });
				}
			} else {
				replacement =
					`[Ingested PDF page images could not be rendered (${path} may have moved or disappeared); ` +
					`use vision_file_enquire for a text description of the document here.]`;
			}
		}
		out = out.replace(m[0], () => replacement);
	}
	return out;
}

/**
 * Expand `[vision-slides:...]` markers in a text part: render the selected
 * frames/pages (cached per recipe) and push `image_url` parts for injection;
 * the marker text itself collapses to "" — or to an explanatory note when
 * images are not accepted / the file can no longer be rendered. As with the
 * pages marker the path rides inside, so this is restart-safe: the frames
 * or pages are re-rendered from the file on disk.
 */
async function expandSlidesMarkers(
	text: string,
	inject: Array<Record<string, unknown>>,
	imageCapable: boolean,
	label: string,
): Promise<string> {
	let out = text;
	for (const m of text.matchAll(SLIDES_MARKER_RE)) {
		const path = Buffer.from(m[1], "base64url").toString("utf8");
		const isFrames = m[2] === "f";
		const [selStr, capStr] = m[3].split("~");
		const cap = capStr && Number.parseInt(capStr, 10) > 0 ? Number.parseInt(capStr, 10) : undefined;
		const nums = selStr.split(",").map((s) => Number.parseFloat(s)).filter((n) => Number.isFinite(n));
		const kind = isFrames ? "frame" : "page";
		let replacement = "";
		if (!imageCapable) {
			replacement =
				`[Ingested ${isFrames ? "video frames" : "PDF pages"} are not attached: ${label} cannot receive images. ` +
				`Use vision_file_enquire for a text description here.]`;
		} else {
			const b64s = isFrames
				? await cachedDerive(`${path}:f:${selStr}:${cap ?? ""}`, () => renderSlideFramesB64(path, nums, cap))
				: await cachedDerive(`${path}:p:${selStr}:${cap ?? ""}`, () => renderSlidePdfPagesB64(path, nums.map(Math.round), cap));
			if (b64s && b64s.length > 0) {
				for (const [i, b64] of b64s.entries()) {
					inject.push({ type: "text", text: `[${kind} ${i + 1}/${b64s.length}]` });
					inject.push({ type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } });
				}
			} else {
				replacement =
					`[Ingested ${isFrames ? "video frames" : "PDF pages"} could not be rendered (${path} may have moved or disappeared); ` +
					`use vision_file_enquire for a text description here.]`;
			}
		}
		out = out.replace(m[0], () => replacement);
	}
	return out;
}

function newIngestId(): string {
	return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

/**
 * Re-read an ingested file from disk after a pi restart. The in-memory
 * `ingestStore` is gone, but the `[vision-ingest:]` marker carries the file
 * path, so the bytes (and, for a GIF, the MP4 transcode) are rebuilt exactly
 * as at ingest time and re-cached under the same id. Returns undefined when
 * the file is gone, unreadable, or over the size limit.
 */
async function reloadIngest(id: string, pathB64: string): Promise<IngestRecord | undefined> {
	let path: string;
	try {
		path = Buffer.from(pathB64, "base64url").toString("utf8");
	} catch {
		return undefined;
	}
	let buf: Buffer;
	try {
		const st = statSync(path);
		if (!st.isFile() || st.size > MAX_BODY_MIB * 1024 * 1024) return undefined;
		buf = readFileSync(path);
	} catch {
		return undefined;
	}
	const mime = sniffMime(path, buf);
	const filename = basename(path);
	let rec: IngestRecord | undefined;
	if (mime === "application/pdf") {
		rec = { filename, mime: "application/pdf", b64: buf.toString("base64"), kind: "pdf" };
	} else if (MOTION_MIME_RE.test(mime)) {
		let payload = buf;
		let payloadMime = mime;
		if (mime === "image/gif") {
			const mp4 = await gifToMp4(path);
			if (mp4) {
				payload = mp4;
				payloadMime = "video/mp4";
			}
		}
		const b64 = payload.toString("base64");
		if (b64.length <= MAX_BODY_MIB * 1024 * 1024) {
			rec = { filename, mime: payloadMime, b64, kind: "video" };
		}
	}
	if (rec) ingestStore.set(id, rec);
	return rec;
}

/**
 * Expand `[vision-ingest:<id>[:<base64url(path)>]]` markers: attach the
 * ingested bytes as a native `file` part (PDF) or a `video_url` part (video)
 * on Radiance, collapsing the marker to "" — or to an explanatory note when
 * the provider cannot receive it or the bytes are gone. The path rides inside
 * the marker, so after a pi restart (in-memory store empty) the bytes are
 * re-read from disk and re-cached; only a file that has truly moved or
 * disappeared degrades to a note.
 */
async function expandIngestMarkers(
	text: string,
	inject: Array<Record<string, unknown>>,
	radiance: boolean,
	label: string,
): Promise<string> {
	let out = text;
	for (const m of text.matchAll(INGEST_MARKER_RE)) {
		const id = m[1];
		const pathB64 = m[2];
		let rec = ingestStore.get(id);
		if (!rec && pathB64) rec = await reloadIngest(id, pathB64);
		let replacement = "";
		if (radiance && rec) {
			const dataUrl = `data:${rec.mime};base64,${rec.b64}`;
			if (rec.kind === "video") {
				inject.push(
					{ type: "text", text: `Ingested clip (${rec.filename}) attached as video:` },
					{ type: "video_url", video_url: { url: dataUrl } },
				);
			} else {
				inject.push(
					{ type: "text", text: `Ingested document (${rec.filename}) attached as the native file itself:` },
					filePart(rec.filename, dataUrl),
				);
			}
		} else if (rec) {
			replacement =
				rec.kind === "video"
					? `[An ingested video/GIF was omitted from this request: ${label} cannot receive video. ` +
						`The clip stays in the session for Radiance-served models; use vision_file_enquire for a text description of it here.]`
					: `[An ingested PDF was omitted from this request: ${label} cannot receive native files. ` +
						`Use vision_file_enquire for a text description of it here.]`;
		} else {
			replacement = pathB64
				? "[vision-ingest: the ingested file could not be re-read (it may have moved or disappeared); re-ingest with vision_file_full_ingest if it is still needed]"
				: "[vision-ingest: data unavailable — pi restarted since ingest; re-ingest with vision_file_full_ingest if it is still needed]";
		}
		out = out.replace(m[0], () => replacement);
	}
	return out;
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

/**
 * Whether the current session model accepts image input. Same signal the
 * `vision_file_slides` gate uses: `ctx.model.input` includes `"image"`.
 * Radiance serves an image-capable model, so this is true there; it is the
 * condition for a marker-ingested still to actually reach the model as an
 * `image_url` part.
 */
function isImageCapableCtx(ctx: unknown): boolean {
	const input = (ctx as { model?: { input?: unknown } } | undefined)?.model?.input;
	return Array.isArray(input) && input.includes("image");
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
			"Use vision_file_enquire to understand the contents of video, animated GIF, still image, or PDF files. It does not load the files themselves into the current chat context - it launches a detached single Q/A LLM session and returns a text answer.",
			"Use vision_file_slides after vision_file_enquire when specific frames or pages of a video/PDF need to be seen directly. It loads the image slides in the original quality into the chat context.",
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

			// Vision hack protection: still images (the `still` route, and the
			// animated-webp `image_url` fallback below) get the 1 px white
			// border before they leave for the engine. Video and file parts are
			// not image data and ride untouched.
			const stillPayload = route === "still" ? await borderForLlm(buf, mime) : undefined;
			const stillUrl = stillPayload ? `data:${stillPayload.mime};base64,${stillPayload.buf.toString("base64")}` : undefined;

			const partFor = (r: Route): EnginePart => {
				switch (r) {
					case "video":
						return { type: "video_url", video_url: detail ? { url: dataUrl, detail } : { url: dataUrl } };
					case "still":
						return { type: "image_url", image_url: detail ? { url: stillUrl!, detail } : { url: stillUrl! } };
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
				// The fallback rides as an image_url payload: border it too.
				const fallbackStill = await borderForLlm(buf, mime);
				const fallbackUrl = `data:${fallbackStill.mime};base64,${fallbackStill.buf.toString("base64")}`;
				const fallback = await postChat(
					[{ type: "text", text: prompt }, { type: "image_url", image_url: detail ? { url: fallbackUrl, detail } : { url: fallbackUrl } }],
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
			"line names the load-bearing moments/pages. Frames are extracted locally",
			"with ffmpeg (video/GIF, at source resolution) or pdftoppm (PDF, 96 dpi",
			"≈ print size); at most 6 images. Pass maxPx to cap the longest side when",
			"the resident token cost matters (vision tokens scale with pixels). The",
			"images are derived from the file and re-attached on every request, so",
			"nothing binary is stored in the session and they survive a pi restart.",
			"Requires the session model to accept image input; vision_file_enquire's",
			"text answer works without it.",
		].join("\n"),
		promptSnippet: "attach key frames/pages from a video or PDF as images",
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

			// Still image: passthrough — first-class content (the file itself),
			// not a derivative, so it stays a raw ImageContent block. The vision
			// hack protection borders it before it enters context (and so before
			// it reaches the model).
			if (route === "still") {
				const bordered = await borderForLlm(buf, mime);
				return {
					content: [
						{ type: "text", text: `${filename} (passthrough):` },
						{ type: "image", data: bordered.buf.toString("base64"), mimeType: bordered.mime },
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
			const isFrames = route === "video" || route === "webp";
			const isPdf = mime === "application/pdf";

			if (!isFrames && !isPdf) {
				return {
					content: [
						{ type: "text", text: `vision_file_slides: ${filename} (${mime}) is not a video, GIF, or PDF — nothing to extract. Use vision_file_enquire to ask about it.` },
					],
					details: { path, mime, route },
					isError: true,
				};
			}

			// Slides are *derivative* visuals — a frame or page rendered from the
			// source file — so they travel as a self-contained link: the marker
			// carries the path + selection, and the provider-boundary rewriter
			// renders it on demand (cached per recipe). Nothing binary is stored
			// in context or the session file, and the slides survive a pi restart
			// by re-rendering from the file on disk.
			let sel: number[] = [];
			let labels: string[] = [];

			if (isFrames) {
				if (params.at) {
					for (const entry of params.at.split(",").map((s) => s.trim()).filter(Boolean)) {
						const t = Number.parseFloat(entry);
						if (Number.isFinite(t) && t >= 0) {
							sel.push(Math.round(t * 1000) / 1000);
							labels.push(entry);
						}
					}
					if (sel.length === 0) {
						return {
							content: [{ type: "text", text: `vision_file_slides: no valid timestamps parsed for ${filename}.` }],
							details: { path, mime, route },
							isError: true,
						};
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
						sel.push(Math.round(t * 1000) / 1000);
						labels.push(`${t.toFixed(1)}s`);
					}
				}
			} else {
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
				sel = pages.slice(0, MAX_SLIDES);
				labels = sel.map((p) => `page ${p}`);
			}

			const routeCode = isFrames ? "f" : "p";
			const pathB64 = Buffer.from(resolve(path), "utf8").toString("base64url");
			const capPart = cap ? `~${cap}` : "";
			const marker = `[vision-slides:${pathB64}:${routeCode}:${sel.join(",")}${capPart}]`;

			// Pre-warm the render cache (fire-and-forget) so the images are ready
			// for both the TUI renderer and the provider-boundary rewriter without
			// either of them paying the ffmpeg/pdftoppm cost synchronously.
			const renderPath = resolve(path);
			void cachedDerive(
				isFrames ? `${renderPath}:f:${sel.join(",")}:${cap ?? ""}` : `${renderPath}:p:${sel.join(",")}:${cap ?? ""}`,
				isFrames
					? () => renderSlideFramesB64(renderPath, sel, cap)
					: () => renderSlidePdfPagesB64(renderPath, sel.map((n) => Math.round(n)), cap),
			);

			return {
				content: [
					{ type: "text", text: `${isFrames ? "Frames" : "Pages"} of ${filename} at ${labels.join(", ")}:\n${marker}` },
				],
				details: { path, mime, route, labels, slides: sel.length },
			};
		},
		renderResult: (result: { content?: unknown }, _options: unknown, theme: any, context: any) => renderMarkerResult(result, theme, context),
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
			+ "questions are both answerable without a second call. Keep this "
			+ "default: pass textOnly only when the document is known to be "
			+ "fully text (no figures, layout, or visuals worth seeing). Off "
			+ "Radiance, page images only.",
		].join("\n"),
		promptSnippet: "load a video/GIF/image/PDF/text file into the session context once, for repeated questions about it",
		promptGuidelines: [
			"Use vision_file_full_ingest when the user will ask multiple questions about the same file: it loads the file into context once and stays resident for later turns — prefer keeping it ingested over re-reading when follow-ups are likely. vision_file_enquire re-reads per question at no lasting context cost; use it for one-off questions.",
			"PDF ingest defaults to textOnly:false — both the native text AND rendered page images — so visual questions (layout, figures, charts) are covered. Keep this default; pass textOnly:true only when you know the document is fully text (no figures, layout, or visuals worth seeing).",
		],
		parameters: Type.Object({
			path: Type.String({ description: "Path to the file to ingest (video, GIF, image, PDF, or text)." }),
			textOnly: Type.Optional(
				Type.Boolean({
					description:
						"PDF only. Default (false) ingests both channels — native text (Radiance) plus rendered page images — so visual questions are always answerable; keep this default. Pass true only when you know the document is fully text (no figures, layout, or visuals worth seeing): it skips the page images for a much cheaper resident footprint, at the cost of all layout/figures/visual information."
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
							"The native bytes are attached from the file itself and re-read from disk after a pi restart — they never sit in context tokens. " +
							`[vision-ingest:${id}:${Buffer.from(resolve(path), "utf8").toString("base64url")}]`,
					});
					if (textOnly) {
						return { content, details: { path, mime, textOnly: true, id } };
					}
				}
				// Page images ride a self-contained marker: the provider-boundary
				// rewriter renders them on demand (pdftoppm) and injects them as
				// `image_url` parts. Nothing binary sits in context, the session
				// file, or the resend cycle — and a pi restart costs nothing,
				// because the marker carries the path and the pages are simply
				// re-rendered on the next request.
				const total = await countPdfPages(path);
				const pages = total && total > 0 ? Math.min(MAX_INGEST_PAGES, total) : MAX_INGEST_PAGES;
				const truncated = total !== undefined && total > pages;
				const pagesMarker = `[vision-pages:${Buffer.from(resolve(path), "utf8").toString("base64url")}:1-${pages}@100]`;
				// Pre-warm the render cache so the first request does not pay
				// the pdftoppm cost. Fire-and-forget: failures are absorbed by
				// the cache (entry dropped) and the rewriter retries / notes.
				void cachedRenderedPages(resolve(path), 1, pages, 100);
				content.push({
					type: "text",
					text:
						`Pages 1–${pages} of ${name}${total ? ` of ${total}` : ""} are attached as 100 dpi images on every image-capable request${truncated ? ` — pages beyond ${MAX_INGEST_PAGES} were dropped; use vision_file_enquire to reach them` : ""}. ` +
						"They are rendered on demand: no image bytes sit in context tokens or the session file, and after a pi restart they are re-rendered from the file automatically. " +
						pagesMarker,
				});
				return { content, details: { path, mime, pages, total, truncated, native } };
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
			// A still is first-class content: the user (or a tool) wants this
			// exact image in context, so it rides as ordinary ImageContent — the
			// same shape the built-in `read` tool produces. pi's own image
			// pipeline (resize, blockImages) applies, and a global image-marker
			// extension can capture these bytes the same way it captures `read`
			// output. Derived visuals (slides frames/pages) are *not* handled
			// here — they are re-derivable and travel as links instead.
			if (mime === "image/png" || mime === "image/jpeg" || mime === "image/webp" || mime === "image/bmp") {
				// Vision hack protection: border the still before it becomes
				// context-resident ImageContent — it is re-sent with every
				// request from here on.
				const bordered = await borderForLlm(buf, mime);
				const b64 = bordered.buf.toString("base64");
				if (b64.length > MAX_BODY_MIB * 1024 * 1024) {
					return {
						content: [{ type: "text", text: `vision_file_full_ingest: ${name} is too large to inline (base64 would exceed ${MAX_BODY_MIB} MiB).` }],
						details: { path, mime },
						isError: true,
					};
				}
				const sizeMiB = (bordered.buf.length / (1024 * 1024)).toFixed(1);
				return {
					content: [
						{ type: "text", text: `Ingested ${name} (${bordered.mime}, ${sizeMiB} MiB) into the session context as a still image. It is re-sent with every request from now on and works on any image-capable provider.` },
						{ type: "image", data: b64, mimeType: bordered.mime },
					],
					details: { path, mime, sizeBytes: bordered.buf.length },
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
					// Vision hack protection: border the extracted frame before
					// it becomes context-resident ImageContent.
					const still = await borderForLlm(png, "image/png");
					const b64 = still.buf.toString("base64");
					if (b64.length <= MAX_BODY_MIB * 1024 * 1024) {
						return {
							content: [
								{ type: "text", text: `Ingested ${name} (single-frame GIF, first frame as PNG, ${(still.buf.length / 1024).toFixed(0)} KiB) into the session context as a still image. It is re-sent with every request from now on and works on any image-capable provider.` },
								{ type: "image", data: b64, mimeType: still.mime },
							],
							details: { path, mime, payloadMime: still.mime, stillGif: true },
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
				"The bytes are attached from the file itself and re-read from disk after a pi restart — they never sit in context tokens or the session file. " +
				`[vision-ingest:${id}:${Buffer.from(resolve(path), "utf8").toString("base64url")}]`;

			return {
				content: [{ type: "text", text: header }],
				details: { path, mime, payloadMime, sizeBytes: payload.length, transcoded, radiance, id },
			};
		},
		renderResult: (result: { content?: unknown }, _options: unknown, theme: any, context: any) => renderMarkerResult(result, theme, context),
	});

	// --- provider-boundary rewrite for ingested media ----------------------
	//
	// Two mechanisms, both scoped to the openai-completions payload shape:
	//
	// 1. Ingested still images, motion video, and native PDFs leave only a
	//    marker in context; the bytes live in the extension's memory. The
	//    marker is swapped for the right part on the way out: `image_url` for
	//    a still (on ANY image-capable provider, not just Radiance —
	//    `image_url` is the universal part), `video_url` for motion (Radiance
	//    only), `file` for a native PDF (Radiance only). Elsewhere the marker
	//    becomes an explanatory placeholder. Because the injection is
	//    deterministic from history, the prefix cache stays stable across
	//    requests.
	// 2. Derived visuals — ingested PDF page images and vision_file_slides
	//    frames/pages — ride *self-contained* markers (`[vision-pages:...]`,
	//    `[vision-slides:<base64url(path)>:<f|p>:<sel>[~<cap>]]`): the rewriter
	//    renders them on demand (pdftoppm / ffmpeg, cached per recipe) and
	//    injects them as `image_url` parts. Nothing binary sits in context or
	//    the session file, and a pi restart costs nothing — the marker carries
	//    the path, so the visuals are re-rendered from the file on disk.
	// 3. Legacy safety net: a video MIME that somehow rides as an `image_url`
	//    data URL (older sessions, or an ImageContent block with a video
	//    MIME) is still mapped to `video_url` on Radiance / placeholder
	//    elsewhere. Ingested stills are never touched here: they travel as
	//    markers, and their `image_url` MIME is a still, not motion.
	pi.on("before_provider_request", async (event, ctx) => {
		const payload = event.payload as
			| { messages?: Array<{ role?: string; content?: unknown }> }
			| undefined;
		const messages = payload?.messages;
		if (!Array.isArray(messages)) return;
		const radiance = isRadianceCtx(ctx);
		const imageCapable = isImageCapableCtx(ctx);
		const label = providerLabel(ctx);
		let changed = false;
		const out: Array<{ role?: string; content?: unknown }> = [];
		for (const msg of messages) {
			const content = msg?.content;
			/** Parts to inject as a synthesized user message after this one. */
			const inject: Array<Record<string, unknown>> = [];
			if (typeof content === "string") {
				let replaced = content;
				if (replaced.includes("[vision-ingest:")) {
					replaced = await expandIngestMarkers(replaced, inject, radiance, label);
				}
				if (replaced.includes("[vision-pages:")) {
					replaced = await expandPagesMarkers(replaced, inject, imageCapable, label);
				}
				if (replaced.includes("[vision-slides:")) {
					replaced = await expandSlidesMarkers(replaced, inject, imageCapable, label);
				}
				if (replaced !== content) {
					changed = true;
					msg.content = replaced;
				}
			} else if (Array.isArray(content)) {
				for (let i = 0; i < content.length; i++) {
					const part = content[i] as { type?: string; text?: string; image_url?: { url?: string } } | null;
					if (part?.type === "text" && typeof part.text === "string" && (part.text.includes("[vision-ingest:") || part.text.includes("[vision-pages:") || part.text.includes("[vision-slides:"))) {
						let replaced = part.text;
						if (replaced.includes("[vision-ingest:")) {
							replaced = await expandIngestMarkers(replaced, inject, radiance, label);
						}
						if (replaced.includes("[vision-pages:")) {
							replaced = await expandPagesMarkers(replaced, inject, imageCapable, label);
						}
						if (replaced.includes("[vision-slides:")) {
							replaced = await expandSlidesMarkers(replaced, inject, imageCapable, label);
						}
						if (replaced !== part.text) {
							changed = true;
							part.text = replaced;
						}
						continue;
					}
					const url = part?.type === "image_url" ? part.image_url?.url : undefined;
					if (typeof url !== "string") continue;
					const declared = /^data:([^;,]+)/.exec(url)?.[1];
					// Legacy safety net only: motion MIMEs that ride as an
					// `image_url` data URL. Ingested stills travel as markers
					// (handled above), so they never reach this branch; and a
					// still MIME is not motion, so it is left untouched.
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

/**
 * Render pages `first..last` of a PDF to base64 PNGs (poppler pdftoppm).
 * Called on demand by the provider-boundary rewriter — cached per
 * `path:range@dpi`, so a warm session pays this at most once per range.
 */
async function renderPagesPngB64(path: string, first: number, last: number, dpi: number): Promise<string[]> {
	const pdftoppm = await bin("pdftoppm");
	const dir = mkdtempSync(join(tmpdir(), "vision-pages-"));
	try {
		await execFileAsync(
			pdftoppm,
			["-png", "-r", String(dpi), "-f", String(first), "-l", String(last), path, join(dir, "page")],
			{ timeout: EXTRACT_TIMEOUT_MS },
		);
		const files = readdirSync(dir)
			.filter((f) => /^page.*\.png$/i.test(f))
			.sort((a, b) => {
				const na = Number.parseInt(a.match(/(\d+)/)?.[1] ?? "0", 10);
				const nb = Number.parseInt(b.match(/(\d+)/)?.[1] ?? "0", 10);
				return na - nb;
			});
		const b64s: string[] = [];
		for (const f of files) {
			const png = readFileSync(join(dir, f));
			// Vision hack protection: border each page image (pdftoppm output is
			// always in-process borderable; on the off chance one is not, it
			// rides unbordered rather than failing the render).
			const bordered = borderDisabled() ? png : (await pngAddWhiteBorder(png)) ?? png;
			b64s.push(bordered.toString("base64"));
		}
		return b64s;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** ffmpeg scale filter capping the longest side at `cap` px (never upscales). */
function scaleVfFor(cap: number): string {
	return `scale=min(iw\\,${cap}):min(ih\\,${cap}):force_original_aspect_ratio=decrease`;
}

/**
 * Extract the frames of a video/GIF at `times` (seconds) as base64 PNGs via
 * ffmpeg, optionally capping the longest side. Called on demand by the
 * provider-boundary rewriter — cached per recipe, so a warm session pays
 * this at most once per (path, selection, cap).
 */
async function renderSlideFramesB64(path: string, times: number[], cap?: number): Promise<string[]> {
	const ffmpeg = await bin("ffmpeg");
	const dir = mkdtempSync(join(tmpdir(), "vision-slides-"));
	try {
		const b64s: string[] = [];
		for (const [i, t] of times.entries()) {
			const out = join(dir, `frame-${i}.png`);
			const vf = cap ? scaleVfFor(cap) : "";
			await execFileAsync(
				ffmpeg,
				["-ss", String(t), "-i", path, "-frames:v", "1",
				 ...(vf ? ["-vf", vf] : []),
				 "-y", out],
				{ timeout: EXTRACT_TIMEOUT_MS },
			);
			// Vision hack protection: border each frame in-process — ffmpeg's
			// `pad` filter is not trusted (see ffmpegBorderPng).
			const png = readFileSync(out);
			const bordered = borderDisabled() ? png : (await pngAddWhiteBorder(png)) ?? png;
			b64s.push(bordered.toString("base64"));
		}
		return b64s;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Render specific pages of a PDF as base64 PNGs via pdftoppm (96 dpi, ~print
 * size), optionally capping the longest side with ffmpeg. The slide-side
 * sibling of renderPagesPngB64: it renders a discrete page selection rather
 * than a contiguous range.
 */
async function renderSlidePdfPagesB64(path: string, pages: number[], cap?: number): Promise<string[]> {
	const pdftoppm = await bin("pdftoppm");
	const dir = mkdtempSync(join(tmpdir(), "vision-slides-"));
	try {
		const b64s: string[] = [];
		for (const page of pages) {
			const out = join(dir, `page-${page}`);
			await execFileAsync(
				pdftoppm,
				["-f", String(page), "-l", String(page), "-r", "96", "-png", "-singlefile", path, out],
				{ timeout: EXTRACT_TIMEOUT_MS },
			);
			const file = `${out}.png`;
			if (cap) {
				const ffmpeg = await bin("ffmpeg");
				const capped = `${out}-cap.png`;
				// Vision hack protection: border after capping, in-process —
				// ffmpeg's `pad` filter is not trusted (see ffmpegBorderPng).
				await execFileAsync(ffmpeg, ["-i", file, "-vf", scaleVfFor(cap), "-y", capped], { timeout: EXTRACT_TIMEOUT_MS });
				const png = readFileSync(capped);
				const bordered = borderDisabled() ? png : (await pngAddWhiteBorder(png)) ?? png;
				b64s.push(bordered.toString("base64"));
				continue;
			} else if (!borderDisabled()) {
				// No cap, no ffmpeg pass: border the pdftoppm PNG in-process.
				// (pdftoppm output is always in-process borderable; on the off
				// chance one is not, it rides unbordered.)
				const png = readFileSync(file);
				const bordered = (await pngAddWhiteBorder(png)) ?? png;
				b64s.push(bordered.toString("base64"));
				continue;
			}
			b64s.push(readFileSync(file).toString("base64"));
		}
		return b64s;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Total page count via pdfinfo (ships with poppler-utils), or undefined. */
async function countPdfPages(path: string): Promise<number | undefined> {
	try {
		// pdfinfo lives next to pdftoppm in poppler-utils.
		const pdftoppm = await bin("pdftoppm");
		const pdfinfo = pdftoppm.replace(/pdftoppm$/, "pdfinfo");
		const { stdout } = await execFileAsync(pdfinfo, [path], { timeout: EXTRACT_TIMEOUT_MS });
		const match = stdout.match(/^Pages:\s+(\d+)/m);
		const n = match ? Number.parseInt(match[1], 10) : undefined;
		return Number.isFinite(n) ? n : undefined;
	} catch {
		return undefined;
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
