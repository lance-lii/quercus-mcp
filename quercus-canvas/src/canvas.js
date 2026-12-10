// Minimal read-only Canvas REST client (works with any Canvas instance, incl. UofT Quercus).
import TurndownService from "turndown";

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
turndown.remove(["script", "style"]);

export class CanvasError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export class CanvasClient {
  constructor({ baseUrl, token, fetchImpl = fetch }) {
    if (!token) throw new CanvasError("No Canvas access token configured. Open the extension settings in Claude Desktop and paste your Quercus access token.");
    this.base = normalizeBase(baseUrl || "https://q.utoronto.ca");
    this.origin = new URL(this.base).origin;
    this.token = token.trim();
    this.fetch = fetchImpl;
    this._courseCache = null;
  }

  url(path, params) {
    const u = path.startsWith("http") ? new URL(path) : new URL(path.replace(/^\/?(api\/v1\/)?/, "/api/v1/"), this.origin);
    if (u.origin !== this.origin) throw new CanvasError(`Refusing to call a host other than ${this.origin}.`);
    appendParams(u, params);
    return u;
  }

  async request(url, { raw = false } = {}) {
    let res;
    try {
      res = await this.fetch(url, { headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json+canvas-string-ids, application/json" } });
    } catch (e) {
      throw new CanvasError(`Could not reach ${this.origin} (${e.cause?.code || e.message}). Check your internet connection and the Canvas URL setting.`);
    }
    if (!res.ok) {
      let detail = "";
      try {
        const body = await res.json();
        detail = body?.errors?.map?.((e) => e.message).join("; ") || body?.message || "";
      } catch {}
      if (res.status === 403 || (res.status === 401 && /not authorized/i.test(detail)))
        throw new CanvasError(`Not allowed to view this (${res.status}${detail ? ": " + detail : ""}). Quercus restricts it for students, or the instructor has hidden it.`, 403);
      if (res.status === 401) throw new CanvasError(`Quercus rejected the access token (401${detail ? ": " + detail : ""}). The token may be expired or revoked — generate a new one under Account → Settings → Approved Integrations and update the extension settings.`, 401);
      if (res.status === 404) throw new CanvasError(`Not found (404${detail ? ": " + detail : ""}). Check the id, or the instructor may have hidden it.`, 404);
      throw new CanvasError(`Canvas API error ${res.status}${detail ? ": " + detail : ""}`, res.status);
    }
    if (raw) return res;
    const text = await res.text();
    const data = text ? JSON.parse(text.replace(/^while\(1\);/, "")) : null;
    return { data, next: nextLink(res.headers.get("link")) };
  }

  async get(path, params) {
    return (await this.request(this.url(path, params))).data;
  }

  // Follows Link: rel="next" pagination.
  async list(path, params = {}, { maxItems = 500 } = {}) {
    let url = this.url(path, { per_page: 100, ...params });
    const out = [];
    while (url && out.length < maxItems) {
      const { data, next } = await this.request(url);
      if (!Array.isArray(data)) return data;
      out.push(...data);
      url = next ? this.url(next) : null;
    }
    return out.slice(0, maxItems);
  }

  async courses({ includeAll = false } = {}) {
    const key = includeAll ? "all" : "active";
    if (this._courseCache?.[key]) return this._courseCache[key];
    const params = { "include[]": ["term", "total_scores", "course_progress"] };
    if (!includeAll) params.enrollment_state = "active";
    const list = await this.list("courses", params);
    this._courseCache = { ...(this._courseCache || {}), [key]: list };
    return list;
  }

  // Accepts a numeric id, a course code ("MAT186"), or part of the course name.
  async resolveCourse(ref) {
    if (ref === undefined || ref === null || ref === "") throw new CanvasError("A course is required (id, course code like MAT186, or part of the name).");
    const s = String(ref).trim();
    if (/^\d+$/.test(s)) return s;
    const q = s.toLowerCase().replace(/\s+/g, "");
    const match = (list) =>
      list.filter((c) => [c.course_code, c.name, c.original_name].some((f) => f && f.toLowerCase().replace(/\s+/g, "").includes(q)));
    let hits = match(await this.courses());
    if (!hits.length) hits = match(await this.courses({ includeAll: true }));
    if (hits.length === 1) return String(hits[0].id);
    if (!hits.length) throw new CanvasError(`No course matches "${s}". Use list_courses to see your courses.`);
    const exact = hits.filter((c) => (c.course_code || "").toLowerCase().replace(/\s+/g, "") === q);
    if (exact.length === 1) return String(exact[0].id);
    throw new CanvasError(`"${s}" matches several courses: ${hits.map((c) => `${c.id} (${c.course_code || c.name})`).join(", ")}. Use the id.`);
  }

  async download(fileId, { maxBytes }) {
    const meta = await this.get(`files/${encodeURIComponent(fileId)}`);
    if (meta.locked_for_user) throw new CanvasError(`This file is locked${meta.lock_explanation ? ": " + htmlToText(meta.lock_explanation) : "."}`);
    if (meta.size && meta.size > maxBytes) throw new CanvasError(`File is ${(meta.size / 1e6).toFixed(1)} MB, over the ${(maxBytes / 1e6).toFixed(0)} MB limit.`);
    if (!meta.url) throw new CanvasError("Canvas did not provide a download URL for this file.");
    let res;
    try {
      // The download URL is pre-signed (verifier param); send the token only to the Canvas origin.
      const sameOrigin = new URL(meta.url).origin === this.origin;
      res = await this.fetch(meta.url, { headers: sameOrigin ? { Authorization: `Bearer ${this.token}` } : {}, redirect: "follow" });
    } catch (e) {
      throw new CanvasError(`Download failed (${e.cause?.code || e.message}).`);
    }
    if (!res.ok) throw new CanvasError(`Download failed with HTTP ${res.status}.`);
    const buf = Buffer.from(await res.arrayBuffer());
    return { meta, buf };
  }
}

function normalizeBase(u) {
  let s = String(u).trim();
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  return s.replace(/\/+$/, "");
}

function appendParams(u, params) {
  if (!params) return;
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) {
      const key = k.endsWith("[]") ? k : `${k}[]`;
      for (const item of v) u.searchParams.append(key, String(item));
    } else u.searchParams.set(k, String(v));
  }
}

function nextLink(header) {
  if (!header) return null;
  for (const part of header.split(",")) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="?next"?/);
    if (m) return m[1];
  }
  return null;
}

export function htmlToMarkdown(html, origin) {
  if (!html) return "";
  let md = turndown.turndown(String(html));
  if (origin) md = md.replace(/\]\((\/[^)\s]*)/g, (_, p) => `](${origin}${p}`);
  return md.replace(/\n{3,}/g, "\n\n").trim();
}

export function htmlToText(html) {
  return String(html || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}
