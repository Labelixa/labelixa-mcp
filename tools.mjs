/**
 * Labelixa MCP tools — the pure layer.
 *
 * The design shares the Node SDK's principles:
 * - THIN wrapper: every tool maps 1:1 to a documented REST endpoint
 *   (https://labelixa.com/docs/api); no client-side magic, no silent
 *   retries that would hide quota signals.
 * - Errors carry the server's OWN sentence; 402/429 are flagged
 *   separately so the assistant reads the retry delay from the server
 *   instead of inventing one.
 * - JSON answers reach the assistant with ENGLISH field names and code
 *   values (`summary`, `risk.level: "low"`); the API's own wire names are
 *   renamed once, in `contract.js`, with the same words as the hosted
 *   server.
 * - This file does NOT import the MCP SDK: every tool is tested without a
 *   network using a fake fetch (node --test); the server wiring lives in
 *   server.mjs.
 *
 * Honesty boundary: `zpl_preview` is a SERVER-SIDE render — it is not a
 * guarantee of how a physical printer will output the label, and the tool
 * description says so.
 */

import { createRequire } from "node:module";

import { COMMAND_CODE, COMMAND_LIST, englishFields, englishJson,
         errorText } from "./contract.js";

const DEFAULT_BASE_URL = "https://api.labelixa.com";

// Trailing slashes are stripped with a loop, not with /\/+$/: that regex
// backtracks polynomially on a long run of slashes (CodeQL
// js/polynomial-redos) and the base URL is caller-supplied configuration.
function stripTrailingSlashes(value) {
  let out = String(value);
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}
// The package version is read from package.json so the User-Agent, the
// MCP serverInfo and the npm metadata always carry the same number.
export const VERSION = createRequire(import.meta.url)("./package.json").version;

/** g-format: 4.0 -> "4", 2.25 -> "2.25" (same as the SDK). */
const g = (n) => String(Number(n));

function headers(apiKey) {
  const h = { "User-Agent": `labelixa-mcp/${VERSION}` };
  if (apiKey) h["X-API-Key"] = apiKey;
  return h;
}

/** Turns an error body into MCP text; quota errors are separate and actionable. */
async function errorMessage(response) {
  const body = errorText(await response.text()).slice(0, 500);
  if (response.status === 402 || response.status === 429) {
    const seconds = response.headers.get("Retry-After") ?? "60";
    return `Quota/rate limit (HTTP ${response.status}): ${body} — retry ` +
      `after ${seconds} s. The anonymous quota is small; set the ` +
      `LABELIXA_API_KEY environment variable to use your own key.`;
  }
  return `Labelixa API error (HTTP ${response.status}): ${body}`;
}

/** MCP result for an error: isError + text content. */
const errorResult = (text) => ({ isError: true,
  content: [{ type: "text", text }] });

/**
 * The key is sent only where it cannot be read on the way: https, or plain
 * http to this computer. Same rule as the Labelixa SDKs.
 */
function checkKeyTransport(baseUrl) {
  let u;
  try { u = new URL(baseUrl); } catch {
    throw new Error(`invalid base URL: ${baseUrl}`);
  }
  if (u.protocol === "https:") return;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loopback = host === "localhost" || host === "::1"
    || /^127(\.\d{1,3}){3}$/.test(host);
  if (u.protocol === "http:" && loopback) return;
  throw new Error(`refusing to send the API key to ${baseUrl}: use an https ` +
                  "base URL (plain http is accepted only for localhost)");
}

export function createContext({ apiKey, baseUrl = DEFAULT_BASE_URL,
                                fetch: fetchImpl } = {}) {
  if (apiKey) checkKeyTransport(baseUrl);
  const raw = fetchImpl ?? globalThis.fetch;
  return {
    baseUrl: stripTrailingSlashes(baseUrl),
    // Redirects are not followed: fetch drops only `Authorization` when a
    // redirect changes host, so the X-API-Key header would be carried to
    // wherever a 3xx points. The API never redirects; a 3xx is reported as
    // an error with its status.
    fetch: (url, init = {}) => raw(url, { ...init, redirect: "manual" }),
    headers: headers(apiKey),
  };
}

// ------------------------------------------------------ numeric inputs --
// JSON has no Infinity or NaN literal, but `1e999` parses to Infinity, and
// a client may send any number at all. Numbers end up in the request path
// and query string, so each one is checked here, before any request:
// finite, integer where the API wants an integer, and inside the range the
// API accepts. The zod schemas in server.mjs say the same; this layer holds
// even when a caller skips them.

/** Densities the API renders (dots per mm). */
export const DPMM_VALUES = [6, 8, 12, 24];
/** Resolutions the DPI converter accepts. */
export const DPI_VALUES = [152, 203, 300, 600];
/** Largest label side the API renders, in inches. */
export const MAX_INCHES = 15;
/** Upper bound for the label index in a multi-label stream. */
export const MAX_INDEX = 10000;

/** Returns an error sentence, or null when every given value is valid. */
export function checkNumbers({ dpmm, width_in, height_in, index, source, target }) {
  const bad = (name, v, rule) => `Invalid ${name}: ${String(v)} (${rule}).`;
  if (dpmm !== undefined && !DPMM_VALUES.includes(dpmm)) {
    return bad("dpmm", dpmm, `one of ${DPMM_VALUES.join(", ")}`);
  }
  for (const [name, v] of [["width_in", width_in], ["height_in", height_in]]) {
    if (v !== undefined && !(typeof v === "number" && Number.isFinite(v)
                            && v > 0 && v <= MAX_INCHES)) {
      return bad(name, v, `a finite number above 0 and at most ${MAX_INCHES}`);
    }
  }
  if (index !== undefined && !(Number.isInteger(index) && index >= 0 && index <= MAX_INDEX)) {
    return bad("index", index, `an integer from 0 to ${MAX_INDEX}`);
  }
  for (const [name, v] of [["source", source], ["target", target]]) {
    if (v !== undefined && !DPI_VALUES.includes(v)) {
      return bad(name, v, `one of ${DPI_VALUES.join(", ")}`);
    }
  }
  return null;
}

/** Renders ZPL to PNG; returns MCP image content. */
export async function zplPreview(ctx, { zpl, dpmm = 8, width_in = 4,
                                        height_in = 6, index = 0 }) {
  const invalid = checkNumbers({ dpmm, width_in, height_in, index });
  if (invalid) return errorResult(invalid);
  const path = `/v1/printers/${dpmm}dpmm/labels/` +
    `${g(width_in)}x${g(height_in)}/${index}`;
  const res = await ctx.fetch(ctx.baseUrl + path, {
    method: "POST",
    headers: { ...ctx.headers, "Content-Type": "text/plain" },
    body: zpl,
  });
  if (res.status !== 200) return errorResult(await errorMessage(res));
  const raw = new Uint8Array(await res.arrayBuffer());
  return { content: [{ type: "image", mimeType: "image/png",
                       data: Buffer.from(raw).toString("base64") }] };
}

/** ZPL diagnostics; returns the structured report as JSON text. */
export async function zplValidate(ctx, { zpl, dpmm = 8, width_in = 4,
                                         height_in = 6 }) {
  // The endpoint reads the label size from the `w`/`h` query parameters;
  // unknown parameters are ignored silently by the server, so any other
  // spelling would run every check against the 4x6 default.
  const invalid = checkNumbers({ dpmm, width_in, height_in });
  if (invalid) return errorResult(invalid);
  const q = `?dpmm=${dpmm}&w=${g(width_in)}&h=${g(height_in)}`;
  const res = await ctx.fetch(ctx.baseUrl + "/v1/diagnostics" + q, {
    method: "POST",
    headers: { ...ctx.headers, "Content-Type": "text/plain" },
    body: zpl,
  });
  if (res.status !== 200) return errorResult(await errorMessage(res));
  return { content: [{ type: "text", text: englishJson(await res.text()) }] };
}

/** Shared path for endpoints that take a plain-text body and return JSON.
 * Several tools share this contract (stateless, JSON response, errors with
 * the server's text); one helper instead of one copy per tool. The JSON
 * is returned with English field names (contract.js). */
async function postTextGetJson(ctx, path, body) {
  const res = await ctx.fetch(ctx.baseUrl + path, {
    method: "POST",
    headers: { ...ctx.headers, "Content-Type": "text/plain" },
    body,
  });
  if (res.status !== 200) return errorResult(await errorMessage(res));
  return { content: [{ type: "text", text: englishJson(await res.text()) }] };
}

/** Detects the printer language (ZPL/EPL/TSPL/CPCL) — heuristic. The
 * response carries the language plus a confidence TIER (not a percentage;
 * the server computes no real probability and neither do we pretend to). */
export const languageDetect = (ctx, { code }) =>
  postTextGetJson(ctx, "/v1/language-detect", code);

/** EPL/EPL2 diagnostics; positioned findings (JSON). */
export const eplValidate = (ctx, { epl }) =>
  postTextGetJson(ctx, "/v1/epl/diagnostics", epl);

/** TSPL/TSPL2 diagnostics; positioned findings (JSON). */
export const tsplValidate = (ctx, { tspl }) =>
  postTextGetJson(ctx, "/v1/tspl/diagnostics", tspl);

/** CPCL diagnostics; positioned findings (JSON). */
export const cpclValidate = (ctx, { cpcl }) =>
  postTextGetJson(ctx, "/v1/cpcl/diagnostics", cpcl);

/** Compatibility RISK analysis of ZPL against a specific printer MODEL.
 * Not an emulator and never says "it works" — the server's own honesty
 * contract is passed through; an unknown model returns the server's 404
 * and the error text is carried verbatim. */
export const checkCompatibility = (ctx, { zpl, model }) =>
  postTextGetJson(ctx, "/v1/compatibility?model=" +
    encodeURIComponent(model), zpl);

// ------------------------------------------------------------ 0.3.0 tools --

/** Rescales ZPL between resolutions (203/300/600 dpi).
 * Embedded ^GF/~DG bitmap data is NOT rescaled — the server says so via
 * X-Warnings and the warning is placed BEFORE the output as a separate
 * text block instead of being dropped silently. */
export async function convertDpi(ctx, { zpl, source = 203, target = 300 }) {
  const invalid = checkNumbers({ source, target });
  if (invalid) return errorResult(invalid);
  const res = await ctx.fetch(
    ctx.baseUrl + `/v1/dpi/convert?source=${source}&target=${target}`, {
      method: "POST",
      headers: { ...ctx.headers, "Content-Type": "text/plain" },
      body: zpl,
    });
  if (res.status !== 200) return errorResult(await errorMessage(res));
  const output = await res.text();
  const warning = res.headers.get("X-Warnings");
  const content = [];
  if (warning) content.push({ type: "text", text: `Warnings: ${warning}` });
  content.push({ type: "text", text: output });
  return { content };
}

/** Full health report (Diagnostics Hub): sectioned JSON — the score counts
 * only assessable sections, the rest say "not assessed"; the server's
 * honesty contract is passed through. */
export const explainZpl = (ctx, { zpl, dpmm = 8, width_in = 4,
                                  height_in = 6, model = "" }) => {
  const invalid = checkNumbers({ dpmm, width_in, height_in });
  if (invalid) return Promise.resolve(errorResult(invalid));
  const q = `?dpmm=${dpmm}&w=${g(width_in)}&h=${g(height_in)}` +
    (model ? `&model=${encodeURIComponent(model)}` : "");
  return postTextGetJson(ctx, "/v1/diagnostics/full" + q, zpl);
};

/** Catalog entry of a single ZPL command (name, format, parameters and a
 * flag telling whether the preview engine renders it). The API has no
 * single-command endpoint; the documented /v1/commands list is fetched and
 * filtered client-side — presentation, not magic.
 *
 * `locale` maps to the documented `?lang=` query parameter and defaults to
 * the server default (English). It reaches the human-readable fields only:
 * the command code, syntax string, example and parameter NAMES are
 * protocol, and translating them would produce ZPL that does not run. An
 * unsupported value is rejected by the server with 400 rather than falling
 * back silently — a caller asking for a language it does not get should
 * hear about it. */
export async function commandHelp(ctx, { command, locale }) {
  const q = locale ? "?lang=" + encodeURIComponent(locale) : "";
  const res = await ctx.fetch(ctx.baseUrl + "/v1/commands" + q,
                              { method: "GET", headers: ctx.headers });
  if (res.status !== 200) return errorResult(await errorMessage(res));
  // The catalog's wire field names live in contract.js.
  const catalog = JSON.parse(await res.text())[COMMAND_LIST];
  const code = String(command).trim().replace(/^[\^~]+/, "").toUpperCase();
  const byCode = (c) => catalog.find((k) => k[COMMAND_CODE] === c);
  // The ^A0/^AD font family is catalogued as "A"; other long spellings are
  // reduced to two letters (same order as the server's normalisation).
  const entry = byCode(code)
    ?? ((code.startsWith("A") && code !== "A@") ? byCode("A") : undefined)
    ?? (code.length > 2 ? byCode(code.slice(0, 2)) : undefined);
  if (!entry) {
    return errorResult(`Unknown command: ${command} — not in the catalog ` +
      `(possible typo; use zpl_validate to check the code).`);
  }
  // Same field names as the hosted server's zpl_command_help: `command`,
  // `syntax`, `example_fragment`, `rendered_by_preview`, `parameters`.
  const { code: commandCode, format, example, ...rest } = englishFields(entry);
  const out = { command: commandCode, ...rest };
  if (format !== undefined) out.syntax = format;
  if (example !== undefined) out.example_fragment = example;
  return { content: [{ type: "text", text: JSON.stringify(out, null, 1) }] };
}

/** Generates a barcode; svg -> text, png -> image content.

Server contract (https://labelixa.com/docs/api, /v1/barcodes): the default
format is PNG — SVG must be requested EXPLICITLY with `format=svg`. Invalid
input is NOT a 4xx: the server returns 200 with an error image and an
`X-Warnings` header; passing that image through without reading the header
would make the assistant claim "barcode generated". */
export async function barcodeGenerate(ctx, { type, data, format = "svg" }) {
  const q = new URLSearchParams({ type, data, format });
  const res = await ctx.fetch(ctx.baseUrl + "/v1/barcodes?" + q.toString(), {
    method: "GET", headers: ctx.headers,
  });
  if (res.status !== 200) return errorResult(await errorMessage(res));
  const warning = res.headers.get("X-Warnings");
  if (warning) return errorResult(`Barcode not generated: ${warning}`);
  if (format === "png") {
    const raw = new Uint8Array(await res.arrayBuffer());
    return { content: [{ type: "image", mimeType: "image/png",
                         data: Buffer.from(raw).toString("base64") }] };
  }
  return { content: [{ type: "text", text: await res.text() }] };
}
