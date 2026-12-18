/**
 * Parsers and adapter for the haijiaolove.xyz source (海角情).
 *
 * How the source works (all verified empirically, 2026-12-18):
 *  - WordPress + Astra theme + Elementor; the Content Views plugin
 *    (`pt-cv-*` markup) renders every list. A browser UA is required.
 *  - Lists (30 cards/page on 最近更新, 16–20 on categories):
 *      /zjgx   最近更新            /hjmz /hjjd /hjfn /hjai /hjsz /hjwf
 *      /origin /hjsets             category pages live at /<slug>
 *      pagination: `?_page=N` (server-rendered; the on-page pager is AJAX
 *      but the same URL SSRs the right page). `data-totalpages` is truthful.
 *      Card slugs differ from nav slugs (cards link /category_name/<slug>,
 *      e.g. hjrq=海角人妻 vs nav /hjwf; cards hjyc/hjhj vs nav /origin/hjsets).
 *      feed() maps: nav slugs → /<slug>, other slugs → /category_name/<slug>.
 *  - Search: none on-site (the header form is a Google `site:` search).
 *  - Article pages `/<cat>/<id>.html`: h1 title, og:image cover, an Elementor
 *    body of numbered <h3> part headings each followed by an
 *    `player.abyssplayer.com/<token>` iframe (one video part per iframe),
 *    and a 猜你喜欢 <ol> of related-article links. Only `og:updated_time`
 *    exists (no publish time).
 *  - Players: each iframe page carries `const datas = "<base64>"` →
 *    JSON {slug, md5_id, user_id, media, config}. `media` is an
 *    AES-256-CTR ciphertext string; the key is the ASCII hex of
 *    MD5(`${user_id}:${slug}:${md5_id}`) and the CTR counter block is the
 *    key's first 16 bytes (mirrors the player's own WebCrypto setup).
 *    Decrypted media = {mp4: {sources, domains, fristDatas}, services}.
 *    Each source: {label, res_id, size, codec, path, url, sub}; the raw
 *    file (`url + "/" + path`) is ALSO AES-256-CTR encrypted (key = ASCII
 *    hex of MD5(basename)) and the site's player decrypts it in a service
 *    worker.
 *  - The CDN's `/sora/` endpoint serves the DECRYPTED file directly
 *    (verified 2026-12-18): `https://<domain>/sora/<size>/<token>` where
 *    token = double-b64(AES-256-CTR(pathinfo)), pathinfo =
 *    `/mp4/<md5_id>/<res_id>/<size>/<size>/0`, key = ASCII hex of
 *    MD5(size hashed as DIGIT VALUES, not ASCII — wrong here yields 404s),
 *    counter = key's first 16 bytes. With chunkSize=size it returns the
 *    whole file, Range-capable — no client-side decryption needed. The
 *    storage.googleapis.com URL in the player page is a fabricated decoy
 *    (403 "absent billing account" for non-browser clients).
 *  - The media CDN (*.sssrr.org, hosts rotate) requires
 *    `Referer: https://player.abyssplayer.com/` (403 without it, or with
 *    any other referer) — same shape as kanav, so media goes through
 *    /api/media with a custom `fetchTarget` (Range forwarded).
 *  - Covers live on img.haijiaoluv.top (plain webp/jpeg, proxied via
 *    /api/img allowlist).
 */

import { HttpError, mediaPath, proxySecret } from "../proxy";
import type {
  Article,
  ArticleBlock,
  FeedItem,
  FeedPage,
  Recommendation,
  SiteCategory,
  SiteInfo,
  Source,
  TagRef,
} from "./types";

export const HAIJIAO_BASE = "https://www.haijiaolove.xyz";
export const PLAYER_BASE = "https://player.abyssplayer.com";

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FETCH_TIMEOUT_MS = 20_000;
/** Quality preference for the single stream we expose (mirrors the site's
 *  own default). Anything else falls back to the smallest file. */
const PREFERRED_LABEL = "720p";

/* ------------------------------------------------------------------ *
 * MD5 — WebCrypto has no MD5 and both key derivations below need it.
 * ------------------------------------------------------------------ */

const MD5_K = (() => {
  const k = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0;
  }
  return k;
})();

const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4,
  11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6,
  10, 15, 21,
];

/** Minimal MD5 over raw bytes; returns the 32-char lowercase hex. */
export function md5Bytes(bytes: Uint8Array): string {
  const msg = bytes;
  const bitLen = msg.length * 8;
  const paddedLen = (((msg.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(msg);
  padded[msg.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(paddedLen - 8, bitLen >>> 0, true);
  dv.setUint32(paddedLen - 4, Math.floor(bitLen / 2 ** 32), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let chunk = 0; chunk < paddedLen; chunk += 64) {
    for (let i = 0; i < 16; i++) {
      M[i] = dv.getUint32(chunk + i * 4, true);
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + MD5_K[i] + M[g]) >>> 0;
      const tmp = d;
      d = c;
      c = b;
      b = (b + (((sum << MD5_S[i]) | (sum >>> (32 - MD5_S[i]))) >>> 0)) >>> 0;
      a = tmp;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, a0, true);
  odv.setUint32(4, b0, true);
  odv.setUint32(8, c0, true);
  odv.setUint32(12, d0, true);
  return [...out].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** MD5 of a UTF-8 string (32-char lowercase hex). */
export function md5Hex(input: string): string {
  return md5Bytes(new TextEncoder().encode(input));
}

/**
 * MD5 of a NUMBER the way the site's player hashes it: `String(n)` with
 * every character converted to its digit VALUE (`Number(c) | 0`) — the
 * digits become raw bytes, NOT their ASCII codes. (Verified against the
 * player's `md5()` input coercion; getting this wrong yields 404s.)
 */
export function md5HexOfNumber(n: number): string {
  return md5Bytes(Uint8Array.from(String(n), (c) => Number(c) | 0));
}

/* ------------------------------------------------------------------ *
 * AES-CTR decryption (WebCrypto; matches the player's own setup)
 * ------------------------------------------------------------------ */

/**
 * AES-256-CTR decrypt where the key is the ASCII hex of an MD5 digest and
 * the counter block is the key's first 16 bytes (exactly what the site's
 * player does — verified against its WebCrypto calls).
 */
async function aesCtrDecryptHexKey(
  data: Uint8Array,
  keyHex: string,
): Promise<Uint8Array> {
  const keyBytes = new TextEncoder().encode(keyHex);
  const counter = keyBytes.slice(0, 16);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-CTR" },
    false,
    ["decrypt"],
  );
  // Copy onto a fresh ArrayBuffer (crypto.subtle requires one).
  const input = new Uint8Array(data);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-CTR", counter, length: 128 },
      key,
      input,
    ),
  );
}

/** A binary string (1 char = 1 byte) → bytes. */
function strToBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/**
 * AES-256-CTR encrypt with the same key shape as `aesCtrDecryptHexKey`
 * (ASCII-hex MD5 key, counter = first 16 bytes of the key).
 */
async function aesCtrEncryptHexKey(
  data: Uint8Array,
  keyHex: string,
): Promise<Uint8Array> {
  const keyBytes = new TextEncoder().encode(keyHex);
  const counter = keyBytes.slice(0, 16);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-CTR" },
    false,
    ["encrypt"],
  );
  const input = new Uint8Array(data);
  return new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-CTR", counter, length: 128 }, key, input),
  );
}

/** btoa(btoa(latin1(bytes)).replace(=)) — the player's double-base64 token. */
function doubleB64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(btoa(s).replace(/=/g, "")).replace(/=/g, "");
}

/**
 * Build the player CDN's `/sora/` URL for a whole file. The endpoint takes
 * an encrypted pathinfo token and serves the DECRYPTED file bytes with full
 * Range support (verified 2026-12-18): with `chunkSize = size` and
 * `partNumber = 0` it returns the entire file, which is exactly what the
 * browser player needs — no client-side decryption required.
 *
 * Token = double-b64(AES-256-CTR(pathinfo)), key = ASCII hex of
 * MD5(numberDigits(size)) — the same AES-CTR shape as the media blob, but
 * the MD5 input is the size's digit VALUES (see `md5HexOfNumber`).
 */
export async function soraUrl(
  domain: string,
  md5Id: number,
  resId: number,
  size: number,
): Promise<string> {
  const pathinfo = `/mp4/${md5Id}/${resId}/${size}/${size}/0`;
  const enc = await aesCtrEncryptHexKey(
    new TextEncoder().encode(pathinfo),
    md5HexOfNumber(size),
  );
  return `https://${domain}/sora/${size}/${doubleB64(enc)}`;
}

type DatasJson = {
  slug: string;
  md5_id: number;
  user_id: number;
  media: string;
};

/**
 * Parse the player page's `const datas = "<base64>"` blob into
 * {slug, md5_id, user_id, media}. The blob is base64 of a JSON object
 * whose `media` value is a binary string; JSON.parse normally handles it,
 * with a regex fallback for skins that emit an unescaped quote in media.
 */
export function parseDatasBlob(blob: string): DatasJson {
  const bin = atob(blob);
  try {
    const obj = JSON.parse(bin) as Partial<DatasJson>;
    if (typeof obj.media === "string" && obj.slug && obj.user_id != null) {
      return obj as DatasJson;
    }
  } catch {
    // fall through to regex extraction
  }
  const user_id = Number(/"user_id":(\d+)/.exec(bin)?.[1] ?? NaN);
  const md5_id = Number(/"md5_id":(\d+)/.exec(bin)?.[1] ?? NaN);
  const slug = /"slug":"([^"]+)"/.exec(bin)?.[1] ?? "";
  const start = bin.indexOf('"media":"');
  if (start < 0 || !slug || !Number.isFinite(user_id)) {
    throw new HttpError(502, "player datas blob has no media field");
  }
  const from = start + '"media":"'.length;
  const end = bin.indexOf('","config', from);
  const media = end > from ? bin.slice(from, end) : bin.slice(from);
  return { slug, md5_id, user_id, media };
}

export type Mp4Source = {
  label: string;
  res_id: number;
  size: number;
  codec: string;
  status?: boolean;
  path?: string;
  url?: string;
  sub?: string;
};

/** Decrypt the `media` field of a datas JSON → {mp4: {sources, domains}}. */
export async function decryptMedia(
  obj: DatasJson,
): Promise<{ mp4?: { sources?: Mp4Source[]; domains?: string[] } }> {
  const keyHex = md5Hex(`${obj.user_id}:${obj.slug}:${obj.md5_id}`);
  const plain = await aesCtrDecryptHexKey(strToBytes(obj.media), keyHex);
  return JSON.parse(new TextDecoder().decode(plain));
}

/* ------------------------------------------------------------------ *
 * Fetch helpers
 * ------------------------------------------------------------------ */

/** HTML page fetch (browser UA; referer optional). */
async function fetchText(
  target: string,
  referer: string | undefined,
): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(target, {
      headers: {
        "User-Agent": BROWSER_UA,
        Referer: referer ?? "",
        Accept: "*/*",
      },
      signal: ctrl.signal,
      redirect: "follow",
    });
    if (!res.ok) throw new HttpError(502, `upstream returned ${res.status}`);
    return res.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Media fetch for /api/media and /api/img. The CDNs validate the referer,
 * but differently: the video CDN (*.sssrr.org) requires the player origin
 * (403 otherwise), while the image CDN (haijiaoluv.top) REJECTS the player
 * origin and wants the site's own referer (403 for player/github origins,
 * 200 for none or the site) — pick per host. Range is forwarded for
 * byte-range playback.
 */
export async function fetchTarget(
  target: string,
  init?: { range?: string },
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const host = new URL(target).hostname;
    const isVideoCdn = host === "sssrr.org" || host.endsWith(".sssrr.org");
    const headers: Record<string, string> = {
      "User-Agent": BROWSER_UA,
      Referer: isVideoCdn ? PLAYER_BASE + "/" : HAIJIAO_BASE + "/",
      Accept: "*/*",
    };
    if (init?.range) headers.Range = init.range;
    return await fetch(target, {
      headers,
      signal: ctrl.signal,
      redirect: "follow",
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Node base URL used for requests (override wins). */
function nodeForRequest(nodeOverride: string | null | undefined): string {
  const node = nodeOverride ?? HAIJIAO_BASE;
  if (!node.startsWith("https://")) {
    throw new HttpError(400, "invalid node");
  }
  return node.replace(/\/+$/, "");
}

/* ------------------------------------------------------------------ *
 * Paths
 * ------------------------------------------------------------------ */

/** Nav slugs that are list pages directly under the node root. */
const NAV_SLUGS = new Set([
  "zjgx",
  "hjmz",
  "hjjd",
  "hjfn",
  "hjai",
  "hjsz",
  "hjwf",
  "origin",
  "hjsets",
]);

const ARTICLE_PATH_RE = /^\/([a-z0-9]+)\/(\d+)\.html$/;

/**
 * Build the upstream list URL for a normalized list path + page number.
 *  /                  → /zjgx (最近更新 — the site's home is a landing page)
 *  /category/<slug>/  → /<slug> (nav alias) or /category_name/<slug> (card
 *                       slugs like hjrq/hjyc/hjhj)
 *  /search/<q>/       → unsupported (the site only has a Google site: search)
 */
export function buildFeedUrl(path: string, page: number, node: string): string {
  let p = path || "/";
  if (!p.startsWith("/")) p = "/" + p;
  p = p.replace(/\/+$/, "");

  const pageSuffix = page > 1 ? `?_page=${page}` : "";
  if (p === "/" || p === "") {
    return `${node}/zjgx${pageSuffix}`;
  }
  if (p.startsWith("/category/")) {
    const slug = p.slice("/category/".length);
    if (!/^[a-z0-9]+$/.test(slug)) {
      throw new HttpError(400, `invalid category: ${slug}`);
    }
    const base = NAV_SLUGS.has(slug)
      ? `${node}/${slug}`
      : `${node}/category_name/${slug}`;
    return base + pageSuffix;
  }
  if (p.startsWith("/search/")) {
    throw new HttpError(400, "海角情没有站内搜索（顶部搜索框是 Google site: 搜索）");
  }
  throw new HttpError(
    400,
    "unsupported feed path (use /, /category/<slug>/ or /search/<query>/)",
  );
}

/**
 * Normalize an article reference to `/<cat>/<id>.html`; null if not one.
 * Accepts the canonical path or an absolute upstream URL.
 */
export function matchArticleValue(value: string): string | null {
  const v = value.trim();
  const m =
    v.match(ARTICLE_PATH_RE) ??
    v.match(/haijiaolove\.xyz\/([a-z0-9]+\/\d+\.html)/);
  if (!m) return null;
  // Path form: m[0] is the path. URL form: m[1] is "<cat>/<id>.html".
  const path = m[0].startsWith("/") ? m[0] : `/${m[1] ?? m[0]}`;
  return ARTICLE_PATH_RE.test(path) ? path : null;
}

/* ------------------------------------------------------------------ *
 * Feed / list parsing (Content Views `pt-cv-*` cards)
 * ------------------------------------------------------------------ */

export type RawCard = {
  id: string;
  title: string;
  /** Article path `/<cat>/<id>.html`. */
  path: string;
  cover: string;
  catName: string;
  catSlug: string;
  /** The card's custom-field line (the article's last part title). */
  desc: string;
};

const CARD_START_RE = /class="[^"]*pt-cv-content-item[^"]*"\s+data-pid="(\d+)"/g;

export function extractCards(html: string): RawCard[] {
  const starts: { at: number; id: string }[] = [];
  for (const m of html.matchAll(CARD_START_RE)) {
    starts.push({ at: m.index ?? 0, id: m[1] });
  }
  const cards: RawCard[] = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i].at;
    const end =
      i + 1 < starts.length
        ? starts[i + 1].at
        : Math.min(html.length, start + 3000);
    const block = html.slice(start, end);

    // Note: the server's raw HTML mixes quote styles (the taxoterm anchor
    // uses single quotes; most other attributes use double) — every attribute
    // match below is quote-agnostic.
    const titleM = block.match(
      /<h4 class=['"]pt-cv-title['"]><a href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/,
    );
    const href = titleM?.[1] ?? "";
    const title = decodeEntities((titleM?.[2] ?? "").replace(/<[^>]+>/g, ""));
    const pathM = href.match(/\/([a-z0-9]+\/\d+\.html)/);
    if (!title || !pathM) continue;

    // Covers are lazy-loaded: `src` holds a local placeholder and the real
    // CDN URL is in `data-cvpsrc` (browser-serialized DOMs resolve it, raw
    // HTML does not — check both).
    const thumb = block.match(/pt-cv-thumb-wrapper[^>]*>([\s\S]*?)<\/div>/);
    const scope = thumb?.[1] ?? block;
    const img =
      scope.match(/data-cvpsrc="([^"]+)"/) ??
      scope.match(/<img[^>]*\bsrc="([^"]+)"/) ??
      scope.match(/<img[^>]*data-src="([^"]+)"/);

    // Category: display name = anchor text, slug = href segment.
    const catText = block.match(
      /pt-cv-taxoterm[^>]*><a[^>]*>([^<]+)<\/a>/,
    );
    const catSlugM = block.match(/category_name\/([^'"\s>]+)/);

    const desc = block.match(/pt-cv-ctf-value">([^<]+)</);

    cards.push({
      id: starts[i].id,
      title: title.replace(/\s+/g, " ").trim(),
      path: `/${pathM[1]}`,
      cover: img?.[1] ?? "",
      catSlug: catSlugM?.[1] ?? "",
      catName: decodeEntities(catText?.[1] ?? "").trim(),
      desc: decodeEntities(desc?.[1] ?? "").replace(/\s+/g, " ").trim(),
    });
  }
  return cards;
}

export type RawFeedPage = {
  totalPages: number;
  items: RawCard[];
};

/**
 * Parse a list page (zjgx or any category): every card + the true total
 * page count from the pager widget (`data-totalpages`).
 */
export function parseListPage(html: string): RawFeedPage {
  const total = Number(/data-totalpages="(\d+)"/.exec(html)?.[1] ?? 1);
  const seen = new Set<string>();
  const items: RawCard[] = [];
  for (const c of extractCards(html)) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    items.push(c);
  }
  return { totalPages: Math.max(1, total || 1), items };
}

/**
 * Category nav from the header menu (`main-header-menu`): every
 * `<a class="menu-link">` pointing at a root-level list page.
 */
export function parseNavCategories(html: string): SiteCategory[] {
  const ulStart = html.indexOf("main-header-menu");
  const ulEnd = ulStart >= 0 ? html.indexOf("</ul>", ulStart) : -1;
  const scope = ulStart >= 0 && ulEnd > ulStart ? html.slice(ulStart, ulEnd) : html;
  const out: SiteCategory[] = [];
  const seen = new Set<string>();
  for (const m of scope.matchAll(
    /<a href="https:\/\/www\.haijiaolove\.xyz\/([a-z0-9]+)" class="menu-link">([^<]+)<\/a>/g,
  )) {
    const slug = m[1];
    const name = decodeEntities(m[2]).trim();
    if (!NAV_SLUGS.has(slug) || !name || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ path: `/category/${slug}/`, name });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Article parsing
 * ------------------------------------------------------------------ */

export type RawPart = {
  /** Heading text of the part (may be empty when the site has none). */
  heading: string;
  /** player.abyssplayer.com token of the iframe. */
  token: string;
};

/**
 * Walk the article body in document order: numbered <h3> headings paired
 * with the following player iframe. Stops at the 猜你喜欢 section.
 */
export function extractParts(html: string): RawPart[] {
  const contentStart = html.indexOf("entry-content");
  if (contentStart < 0) return [];
  const recIdx = html.indexOf("猜你喜欢", contentStart);
  const scope = html.slice(
    contentStart,
    recIdx > contentStart ? recIdx : contentStart + 200_000,
  );
  const parts: RawPart[] = [];
  let pendingHeading = "";
  const ITEM_RE =
    /<h3[^>]*>([\s\S]*?)<\/h3>|<iframe[^>]*src="https:\/\/player\.abyssplayer\.com\/([^"?/]+)/g;
  for (const m of scope.matchAll(ITEM_RE)) {
    if (m[1] !== undefined) {
      pendingHeading = decodeEntities(m[1].replace(/<[^>]+>/g, "")).replace(
        /\s+/g,
        " ",
      );
    } else if (m[2]) {
      parts.push({ heading: pendingHeading, token: m[2] });
      pendingHeading = "";
    }
  }
  return parts;
}

export type RawArticle = {
  title: string;
  cover: string;
  description: string;
  categoryName: string;
  categorySlug: string;
  /** 猜你喜欢 links: {path, title}. */
  recommendations: { path: string; title: string }[];
};

/** Parse the article page metadata (title/cover/desc/category/recs). */
export function parseArticleMeta(html: string): RawArticle {
  const og = (prop: string): string =>
    decodeEntities(
      new RegExp(`<meta property="${prop}" content="([^"]*)"`).exec(html)?.[1] ??
        "",
    );

  const h1 = html.match(/<h1[^>]*entry-title[^>]*>([\s\S]*?)<\/h1>/);
  const ogTitle = og("og:title").replace(/\s*-\s*海角情\s*$/, "").trim();
  const title =
    decodeEntities((h1?.[1] ?? "").replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim() || ogTitle;

  const cover = og("og:image");
  const description = og("og:description");

  // Category: the <article class="... category-<slug> ..."> plus the
  // breadcrumb JSON-LD (position 2) for the display name.
  const catSlug =
    html.match(/<article[^>]*class="[^"]*category-([a-z0-9]+)/)?.[1] ?? "";
  let categoryName = "";
  const ld = html.match(
    /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/,
  );
  if (ld) {
    try {
      const graph = JSON.parse(ld[1]) as {
        "@graph"?: {
          "@type"?: string;
          itemListElement?: { item?: { name?: string } }[];
        }[];
      };
      for (const node of graph["@graph"] ?? []) {
        if (node["@type"] === "BreadcrumbList") {
          const second = node.itemListElement?.[1]?.item?.name;
          if (second && second !== "Home") categoryName = second;
        }
      }
    } catch {
      // ignore malformed JSON-LD
    }
  }

  const recIdx = html.indexOf("猜你喜欢");
  const recommendations: { path: string; title: string }[] = [];
  if (recIdx >= 0) {
    const scope = html.slice(recIdx, recIdx + 4000);
    for (const m of scope.matchAll(
      /<li><a href="https:\/\/www\.haijiaolove\.xyz\/([a-z0-9]+\/\d+\.html)"[^>]*(?:title="([^"]*)")?[^>]*>([^<]+)<\/a><\/li>/g,
    )) {
      const recTitle = decodeEntities(m[2] ?? m[3]).trim();
      if (recTitle) recommendations.push({ path: `/${m[1]}`, title: recTitle });
    }
  }

  return {
    title,
    cover,
    description,
    categoryName,
    categorySlug: catSlug,
    recommendations,
  };
}

/* ------------------------------------------------------------------ *
 * Player part resolution
 * ------------------------------------------------------------------ */

/**
 * Resolve one player iframe token into a whole-file media URL:
 * fetch the player page → decrypt `datas.media` → pick a source
 * (h264 preferred; the site's own default label, else smallest) → build
 * the CDN's /sora/ URL (server-decrypted, Range-capable, whole file).
 */
async function resolvePartFileUrl(
  token: string,
): Promise<{ fileUrl: string; label: string } | null> {
  let page: string;
  try {
    page = await fetchText(`${PLAYER_BASE}/${token}`, PLAYER_BASE + "/");
  } catch {
    return null;
  }
  const blob = /const datas = "([^"]+)"/.exec(page)?.[1];
  if (!blob) return null;
  let obj: DatasJson;
  try {
    obj = parseDatasBlob(blob);
  } catch {
    return null;
  }
  let media: { mp4?: { sources?: Mp4Source[]; domains?: string[] } };
  try {
    media = await decryptMedia(obj);
  } catch {
    return null;
  }
  const mp4 = media.mp4;
  if (!mp4) return null;
  const domains = mp4.domains ?? [];
  const all = (mp4.sources ?? []).filter(
    (s) => s.status !== false && s.size > 0 && s.res_id != null,
  );
  // Prefer h264 for browser compatibility; within it, the site's default
  // quality label, then the smallest file.
  const h264 = all.filter((s) => s.codec === "h264");
  const pool = h264.length ? h264 : all;
  if (!pool.length) return null;
  const preferred = pool.filter((s) => s.label === PREFERRED_LABEL);
  const pick = (preferred.length ? preferred : pool)
    .slice()
    .sort((a, b) => a.size - b.size)[0];
  // The CDN rotates subdomains; use the one matching the source's `sub`,
  // else the first listed (verified interchangeable for playback).
  const domain =
    domains.find((d) => pick.sub && d.includes(pick.sub)) ?? domains[0];
  if (!domain) return null;
  const fileUrl = await soraUrl(domain, obj.md5_id, pick.res_id, pick.size);
  return { fileUrl, label: pick.label };
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/** Decode common HTML entities (numeric + named). */
function decodeEntities(s: string): string {
  const NAMED: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => NAMED[name.toLowerCase()] ?? m);
}

/* ------------------------------------------------------------------ *
 * Source adapter — normalized models for the dispatcher + frontend.
 * ------------------------------------------------------------------ */

export const haijiaoSource: Source = {
  id: "haijiao",
  kind: "feed",

  /** The media CDN rotates hosts under sssrr.org. */
  mediaHosts: (host) => host === "sssrr.org" || host.endsWith(".sssrr.org"),

  /** Covers live on haijiaoluv.top. */
  imageHosts: (host) =>
    host === "haijiaoluv.top" || host.endsWith(".haijiaoluv.top"),

  /** The CDN validates UA + referer; forward Range for byte playback. */
  fetchTarget,

  /** /api/media always serves /sora/ MP4 files; mid-file byte-range slices
   *  have no ftyp header for sniffing, and octet-stream gets ORB-blocked by
   *  the `<video>` element — declare the type instead. */
  mediaContentType: "video/mp4",

  async siteInfo(): Promise<SiteInfo> {
    let categories: SiteCategory[] = [];
    try {
      const home = await fetchText(HAIJIAO_BASE + "/", HAIJIAO_BASE + "/");
      categories = parseNavCategories(home);
    } catch {
      // No nav — the zjgx feed still works.
    }
    return {
      src: "haijiao",
      node: HAIJIAO_BASE,
      nodeSource: "default",
      categories: categories.length
        ? [{ id: "category", label: "分类", categories }]
        : [],
    };
  },

  async feed(path, page, nodeOverride): Promise<FeedPage> {
    const node = nodeForRequest(nodeOverride);
    const url = buildFeedUrl(path, page, node);
    const html = await fetchText(url, node + "/");
    const raw = parseListPage(html);
    const items: FeedItem[] = raw.items.map((c) => {
      const tags: TagRef[] = c.catSlug
        ? [{ name: c.catName || c.catSlug, path: `/category/${c.catSlug}/` }]
        : [];
      const meta: string[] = [];
      if (c.desc) meta.push(c.desc);
      return {
        id: c.id,
        path: c.path,
        title: c.title,
        cover: c.cover || undefined,
        tags: tags.length ? tags : undefined,
        meta: meta.length ? meta : undefined,
      };
    });
    return {
      src: "haijiao",
      path,
      page,
      totalPages: raw.totalPages,
      items,
    };
  },

  async article(path, nodeOverride, origin): Promise<Article> {
    const m = path.match(ARTICLE_PATH_RE);
    if (!m) throw new HttpError(400, "article path must look like /<cat>/<id>.html");
    const node = nodeForRequest(nodeOverride);
    const html = await fetchText(node + path, node + "/");
    const meta = parseArticleMeta(html);
    if (!meta.title) throw new HttpError(502, "article title not found on page");

    const parts = extractParts(html);
    const secret = proxySecret();
    const requestOrigin = origin ?? node;

    const blocks: ArticleBlock[] = [];
    // Resolve parts in small batches (the player host stalls high concurrency).
    const BATCH = 4;
    for (let i = 0; i < parts.length; i += BATCH) {
      const batch = parts.slice(i, i + BATCH);
      const resolved = await Promise.all(
        batch.map((p) => resolvePartFileUrl(p.token)),
      );
      for (let j = 0; j < batch.length; j++) {
        const part = batch[j];
        if (part.heading) {
          blocks.push({ type: "h", level: 3, text: part.heading });
        }
        const r = resolved[j];
        if (!r) continue;
        blocks.push({
          type: "video",
          video: {
            type: "mp4",
            // Signed /api/media URL: the CDN checks the referer (403 for
            // anything but player.abyssplayer.com), so the browser cannot
            // fetch the file directly.
            url: await mediaPath(secret, requestOrigin, r.fileUrl, "haijiao"),
            id: part.token,
          },
        });
      }
    }

    const recommendations: Recommendation[] = meta.recommendations.map((r) => ({
      path: r.path,
      title: r.title,
    }));

    return {
      src: "haijiao",
      path,
      title: meta.title,
      description: meta.description || undefined,
      categories:
        meta.categoryName || meta.categorySlug
          ? [meta.categoryName || meta.categorySlug]
          : undefined,
      cover: meta.cover || undefined,
      blocks,
      recommendations,
    };
  },

  matchArticle: (value) => matchArticleValue(value),
};