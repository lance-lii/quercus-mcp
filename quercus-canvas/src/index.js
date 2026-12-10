#!/usr/bin/env node
// Quercus / Canvas LMS — read-only MCP server.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { CanvasClient, CanvasError, htmlToMarkdown } from "./canvas.js";

const VERSION = "1.0.0";
const cfg = (name) => {
  const v = process.env[name];
  return v && !v.startsWith("${") ? v.trim() : undefined; // ignore unsubstituted ${user_config.x}
};

const MAX_FILE_BYTES = 50e6;
let client;
const canvas = () => (client ??= new CanvasClient({ baseUrl: cfg("CANVAS_BASE_URL"), token: cfg("CANVAS_API_TOKEN") }));
const downloadDir = () => cfg("CANVAS_DOWNLOAD_DIR") || path.join(os.homedir(), "Downloads", "Quercus");

// ---------- formatting helpers ----------
const dateFmt = new Intl.DateTimeFormat("en-US", {
  weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
});
const when = (iso) => (iso ? dateFmt.format(new Date(iso)) : null);
const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + `\n…[truncated, ${s.length - n} more characters]` : s);
const md = (html) => htmlToMarkdown(html, canvas().origin);
const compact = (o) => {
  if (Array.isArray(o)) return o.map(compact);
  if (o && typeof o === "object") {
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) continue;
      out[k] = compact(v);
    }
    return out;
  }
  return o;
};
const ok = (data) => ({ content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(compact(data), null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: e instanceof CanvasError ? e.message : `Unexpected error: ${e?.message || e}` }] });

const courseLabel = (c) => c?.course_code || c?.name;
async function courseMap() {
  const m = new Map();
  for (const c of await canvas().courses({ includeAll: true })) m.set(String(c.id), courseLabel(c));
  return m;
}

function submissionSummary(s) {
  if (!s) return undefined;
  return {
    state: s.excused ? "excused" : s.missing ? "missing" : s.workflow_state,
    submitted_at: when(s.submitted_at),
    late: s.late || undefined,
    score: s.score,
    grade: s.grade,
    attempt: s.attempt,
  };
}

function assignmentSummary(a) {
  return {
    id: a.id,
    name: a.name,
    due: when(a.due_at),
    unlocks: a.unlock_at && new Date(a.unlock_at) > new Date() ? when(a.unlock_at) : undefined,
    closes: when(a.lock_at),
    points: a.points_possible,
    type: a.is_quiz_assignment || a.quiz_id ? "quiz" : a.discussion_topic ? "discussion" : (a.submission_types || []).join(", "),
    submission: submissionSummary(a.submission),
    url: a.html_url,
  };
}

// ---------- server ----------
const server = new McpServer({ name: "quercus", version: VERSION });
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const courseArg = z.union([z.string(), z.number()]).describe('Course id, course code (e.g. "MAT186"), or part of the course name');

function tool(name, title, description, inputSchema, handler) {
  server.registerTool(name, { title, description, inputSchema, annotations: { ...RO, title } }, async (args) => {
    try {
      return await handler(args || {});
    } catch (e) {
      return fail(e);
    }
  });
}

tool("whoami", "Who am I", "Show the Quercus/Canvas account the token belongs to. Use to check the connection works.", {}, async () => {
  const p = await canvas().get("users/self/profile");
  return ok({ id: p.id, name: p.name, email: p.primary_email, login_id: p.login_id, time_zone: p.time_zone, canvas_url: canvas().origin });
});

tool(
  "list_courses",
  "List courses",
  "List the student's courses with course codes, term, and current overall grade (when the instructor shows it). Start here to find course ids.",
  { include_past: z.boolean().optional().describe("Include finished/past courses (default false)") },
  async ({ include_past }) => {
    const list = await canvas().courses({ includeAll: !!include_past });
    return ok(
      list
        .filter((c) => c.name || c.course_code)
        .map((c) => {
          const e = (c.enrollments || []).find((x) => x.type === "student") || c.enrollments?.[0];
          return {
            id: c.id,
            code: c.course_code,
            name: c.name,
            term: c.term?.name,
            current_score: e?.computed_current_score,
            current_grade: e?.computed_current_grade,
            url: `${canvas().origin}/courses/${c.id}`,
          };
        })
    );
  }
);

tool(
  "get_course",
  "Get course details & syllabus",
  "Course details: instructors, term, and the syllabus page (converted to Markdown). Optionally the course home/front page.",
  { course: courseArg, include_front_page: z.boolean().optional().describe("Also return the course front page (default false)") },
  async ({ course, include_front_page }) => {
    const id = await canvas().resolveCourse(course);
    const c = await canvas().get(`courses/${id}`, { "include[]": ["syllabus_body", "term", "teachers", "public_description"] });
    const out = {
      id: c.id,
      code: c.course_code,
      name: c.name,
      term: c.term?.name,
      starts: when(c.start_at),
      ends: when(c.end_at),
      teachers: (c.teachers || []).map((t) => t.display_name),
      url: `${canvas().origin}/courses/${c.id}`,
      syllabus: clip(md(c.syllabus_body), 30000) || "(No syllabus page content. The syllabus may be a file — try list_files or list_modules.)",
    };
    if (include_front_page) {
      try {
        const fp = await canvas().get(`courses/${id}/front_page`);
        out.front_page = { title: fp.title, body: clip(md(fp.body), 20000) };
      } catch {
        out.front_page = "(No front page)";
      }
    }
    return ok(out);
  }
);

tool(
  "upcoming",
  "Upcoming deadlines (all courses)",
  "Everything due or scheduled across ALL courses in a date window (assignments, quizzes, discussions, events, announcements) from the Canvas planner, with submitted/missing/graded status. Best tool for 'what's due this week'.",
  {
    days: z.number().int().min(1).max(180).optional().describe("Days ahead to look (default 14)"),
    days_back: z.number().int().min(0).max(180).optional().describe("Also include this many past days, e.g. to catch missing work (default 0)"),
    include_announcements: z.boolean().optional().describe("Include announcements (default false)"),
  },
  async ({ days = 14, days_back = 0, include_announcements = false }) => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - days_back);
    const end = new Date();
    end.setDate(end.getDate() + days);
    const items = await canvas().list("planner/items", { start_date: start.toISOString(), end_date: end.toISOString() }, { maxItems: 400 });
    const rows = items
      .filter((i) => include_announcements || i.plannable_type !== "announcement")
      .sort((a, b) => new Date(a.plannable_date) - new Date(b.plannable_date))
      .map((i) => {
        const s = i.submissions;
        let status;
        if (s && typeof s === "object") status = s.excused ? "excused" : s.graded ? "graded" : s.submitted ? "submitted" : s.missing ? "MISSING" : s.late ? "late" : "not submitted";
        return {
          when: when(i.plannable_date),
          course: i.context_name,
          type: i.plannable_type,
          title: i.plannable?.title || i.plannable?.name,
          points: i.plannable?.points_possible,
          status,
          done_in_planner: i.planner_override?.marked_complete || undefined,
          course_id: i.course_id,
          id: i.plannable_id,
          url: i.html_url ? new URL(i.html_url, canvas().origin).href : undefined,
        };
      });
    return ok({ window: `${when(start.toISOString())} → ${when(end.toISOString())}`, count: rows.length, items: rows });
  }
);

tool(
  "list_assignments",
  "List assignments",
  "Assignments in one course with due dates, points, and your submission status/score.",
  {
    course: courseArg,
    filter: z.enum(["all", "upcoming", "future", "past", "overdue", "unsubmitted", "undated", "ungraded"]).optional().describe("Default all"),
    search: z.string().optional().describe("Filter by name"),
  },
  async ({ course, filter = "all", search }) => {
    const id = await canvas().resolveCourse(course);
    const list = await canvas().list(`courses/${id}/assignments`, {
      "include[]": ["submission"],
      order_by: "due_at",
      bucket: filter === "all" ? undefined : filter,
      search_term: search && search.length >= 2 ? search : undefined,
    });
    return ok(list.map(assignmentSummary));
  }
);

tool(
  "get_assignment",
  "Get assignment details",
  "Full assignment: instructions (Markdown), rubric, allowed submission types/attempts, dates, and your submission incl. grader comments and rubric scores.",
  { course: courseArg, assignment_id: z.union([z.string(), z.number()]) },
  async ({ course, assignment_id }) => {
    const id = await canvas().resolveCourse(course);
    const a = await canvas().get(`courses/${id}/assignments/${assignment_id}`, { "include[]": ["submission"] });
    let sub = a.submission;
    try {
      sub = await canvas().get(`courses/${id}/assignments/${assignment_id}/submissions/self`, { "include[]": ["submission_comments", "rubric_assessment"] });
    } catch {}
    const rubric = (a.rubric || []).map((r) => ({
      criterion: r.description,
      details: r.long_description || undefined,
      points: r.points,
      ratings: (r.ratings || []).map((x) => `${x.points}: ${x.description}`),
      your_score: sub?.rubric_assessment?.[r.id]?.points,
      grader_note: sub?.rubric_assessment?.[r.id]?.comments || undefined,
    }));
    return ok({
      ...assignmentSummary({ ...a, submission: sub }),
      unlocks: when(a.unlock_at),
      locked: a.locked_for_user ? a.lock_explanation || true : undefined,
      submission_types: a.submission_types,
      allowed_extensions: a.allowed_extensions,
      allowed_attempts: a.allowed_attempts === -1 ? "unlimited" : a.allowed_attempts,
      group_assignment: a.group_category_id ? true : undefined,
      instructions: clip(md(a.description), 30000),
      rubric,
      comments: (sub?.submission_comments || []).map((c) => ({ author: c.author_name, at: when(c.created_at), text: c.comment })),
    });
  }
);

tool(
  "get_grades",
  "Get grades",
  "Your grades in one course: overall score, each assignment group (with weight), and every assignment's score.",
  { course: courseArg },
  async ({ course }) => {
    const id = await canvas().resolveCourse(course);
    const [c, groups] = await Promise.all([
      canvas().get(`courses/${id}`, { "include[]": ["total_scores"] }),
      canvas().list(`courses/${id}/assignment_groups`, { "include[]": ["assignments", "submission"] }),
    ]);
    const e = (c.enrollments || []).find((x) => x.type === "student") || c.enrollments?.[0];
    return ok({
      course: courseLabel(c),
      overall: { current_score: e?.computed_current_score, current_grade: e?.computed_current_grade, final_score: e?.computed_final_score, note: c.hide_final_grades ? "Instructor hides totals" : undefined },
      weighted_groups: c.apply_assignment_group_weights || undefined,
      groups: groups.map((g) => ({
        name: g.name,
        weight: c.apply_assignment_group_weights ? `${g.group_weight}%` : undefined,
        drop_lowest: g.rules?.drop_lowest,
        drop_highest: g.rules?.drop_highest,
        assignments: (g.assignments || []).map((a) => {
          const s = a.submission || {};
          return {
            id: a.id,
            name: a.name,
            due: when(a.due_at),
            score: s.excused ? "excused" : s.score ?? (s.missing ? "missing" : null),
            out_of: a.points_possible,
            grade: s.grade && s.grade !== String(s.score) ? s.grade : undefined,
            state: s.workflow_state,
            not_counted: a.omit_from_final_grade || undefined,
          };
        }),
      })),
    });
  }
);

tool(
  "list_announcements",
  "List announcements",
  "Recent announcements from one course or all current courses, newest first, with full text.",
  {
    course: courseArg.optional().describe("Leave empty for all current courses"),
    days: z.number().int().min(1).max(365).optional().describe("How far back (default 21)"),
    search: z.string().optional().describe("Only announcements whose title or text contains this"),
  },
  async ({ course, days = 21, search }) => {
    const ids = course ? [await canvas().resolveCourse(course)] : (await canvas().courses()).map((c) => String(c.id));
    if (!ids.length) return ok([]);
    const names = await courseMap();
    const start = new Date(Date.now() - days * 864e5);
    const rows = [];
    for (let i = 0; i < ids.length; i += 10) {
      const chunk = ids.slice(i, i + 10);
      rows.push(...(await canvas().list("announcements", { "context_codes[]": chunk.map((x) => `course_${x}`), start_date: start.toISOString(), end_date: new Date().toISOString() })));
    }
    const q = search?.toLowerCase();
    return ok(
      rows
        .map((a) => ({
          id: a.id,
          course: names.get(String(a.context_code?.replace("course_", ""))),
          title: a.title,
          posted: when(a.posted_at || a.delayed_post_at || a.created_at),
          _t: a.posted_at || a.created_at,
          author: a.author?.display_name || a.user_name,
          message: md(a.message),
          url: a.html_url,
        }))
        .filter((a) => !q || `${a.title} ${a.message}`.toLowerCase().includes(q))
        .sort((x, y) => new Date(y._t) - new Date(x._t))
        .map(({ _t, message, ...a }) => ({ ...a, message: clip(message, 4000) }))
    );
  }
);

tool(
  "list_modules",
  "List modules",
  "A course's modules (weeks/units) and every item in them — pages, files, assignments, quizzes, links — with ids to open them via get_page, read_file, or get_assignment.",
  { course: courseArg, search: z.string().optional().describe("Only modules/items whose title contains this") },
  async ({ course, search }) => {
    const id = await canvas().resolveCourse(course);
    const mods = await canvas().list(`courses/${id}/modules`, { "include[]": ["items", "content_details"] });
    const q = search?.toLowerCase();
    const out = [];
    for (const m of mods) {
      let items = m.items;
      if (!items && m.items_count) items = await canvas().list(`courses/${id}/modules/${m.id}/items`, { "include[]": ["content_details"] });
      items = (items || []).map((it) => ({
        title: it.title,
        type: it.type,
        file_id: it.type === "File" ? it.content_id : undefined,
        assignment_id: ["Assignment", "Quiz", "Discussion"].includes(it.type) ? it.content_id : undefined,
        page: it.page_url,
        link: it.external_url,
        due: when(it.content_details?.due_at),
        points: it.content_details?.points_possible,
        locked: it.content_details?.locked_for_user || undefined,
        indent: it.indent || undefined,
      }));
      const modHit = !q || m.name.toLowerCase().includes(q);
      if (q && !modHit) items = items.filter((it) => it.title?.toLowerCase().includes(q));
      if (!modHit && !items.length) continue;
      out.push({ id: m.id, module: m.name, unlocks: m.unlock_at && new Date(m.unlock_at) > new Date() ? when(m.unlock_at) : undefined, state: m.state, items });
    }
    return ok(out);
  }
);

tool(
  "list_pages",
  "List pages",
  "Wiki pages in a course (titles and slugs). Open one with get_page.",
  { course: courseArg, search: z.string().optional() },
  async ({ course, search }) => {
    const id = await canvas().resolveCourse(course);
    const pages = await canvas().list(`courses/${id}/pages`, { sort: "title", search_term: search && search.length >= 2 ? search : undefined });
    return ok(pages.map((p) => ({ title: p.title, page: p.url, updated: when(p.updated_at), front_page: p.front_page || undefined })));
  }
);

tool(
  "get_page",
  "Get page",
  "Read a course page as Markdown. Pass the page slug (from list_pages/list_modules), its id, or its title.",
  { course: courseArg, page: z.string().describe("Page slug, id, or title") },
  async ({ course, page }) => {
    const id = await canvas().resolveCourse(course);
    let p;
    try {
      p = await canvas().get(`courses/${id}/pages/${encodeURIComponent(page)}`);
    } catch (e) {
      if (e.status !== 404) throw e;
      const q = page.toLowerCase();
      const hits = (await canvas().list(`courses/${id}/pages`, { search_term: page.length >= 2 ? page : undefined })).filter((h) => h.title?.toLowerCase().includes(q));
      const exact = hits.find((h) => h.title.toLowerCase() === page.toLowerCase()) || (hits.length === 1 ? hits[0] : null);
      if (!exact) throw new CanvasError(hits.length ? `Several pages match: ${hits.map((h) => `"${h.title}" (${h.url})`).join(", ")}` : `No page "${page}" found.`);
      p = await canvas().get(`courses/${id}/pages/${encodeURIComponent(exact.url)}`);
    }
    return ok({ title: p.title, updated: when(p.updated_at), url: p.html_url, body: clip(md(p.body), 40000) });
  }
);

tool(
  "list_files",
  "List files",
  "Files in a course (lecture slides, notes, handouts), newest first. If the Files tab is hidden, falls back to files linked in modules. Read one with read_file.",
  { course: courseArg, search: z.string().optional().describe("Filter by file name (2+ characters)") },
  async ({ course, search }) => {
    const id = await canvas().resolveCourse(course);
    try {
      const files = await canvas().list(`courses/${id}/files`, { sort: "updated_at", order: "desc", search_term: search && search.length >= 2 ? search : undefined });
      return ok(files.map((f) => ({ file_id: f.id, name: f.display_name, type: f["content-type"], size_kb: Math.round((f.size || 0) / 1024), updated: when(f.updated_at), locked: f.locked_for_user || undefined })));
    } catch (e) {
      if (![401, 403, 404].includes(e.status) || /token/.test(e.message)) throw e;
      const mods = await canvas().list(`courses/${id}/modules`, { "include[]": ["items"] });
      const q = search?.toLowerCase();
      const files = [];
      for (const m of mods) {
        const items = m.items || (m.items_count ? await canvas().list(`courses/${id}/modules/${m.id}/items`) : []);
        for (const it of items) if (it.type === "File" && (!q || it.title.toLowerCase().includes(q))) files.push({ file_id: it.content_id, name: it.title, module: m.name });
      }
      return ok({ note: "The Files tab is hidden in this course, so these are the files linked from modules.", files });
    }
  }
);

const textCache = new Map(); // file_id -> { name, text, pages }
async function extractText(meta, buf) {
  const type = (meta["content-type"] || "").toLowerCase();
  const name = (meta.display_name || meta.filename || "").toLowerCase();
  if (type === "application/pdf" || name.endsWith(".pdf")) {
    const { getDocumentProxy, extractText } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    return { pages: totalPages, text: text.map((t, i) => `--- Page ${i + 1} ---\n${t.trim()}`).join("\n\n") };
  }
  if (/\.(pptx|docx)$/.test(name) || /officedocument\.(presentationml|wordprocessingml)/.test(type)) return officeText(buf, /\.pptx$/.test(name) || type.includes("presentationml"));
  if (type.includes("html") || /\.html?$/.test(name)) return { text: htmlToMarkdown(buf.toString("utf8"), canvas().origin) };
  if (type.startsWith("text/") || /^application\/(json|xml|csv|javascript|x-tex|x-python|x-ipynb\+json|x-sh)$/.test(type) || /\.(txt|md|csv|tsv|json|py|java|c|cpp|h|m|r|tex|js|ts|ipynb|sql)$/.test(name))
    return { text: buf.toString("utf8") };
  return null;
}

// Pull text out of .pptx (per slide, incl. speaker notes) and .docx (per paragraph).
async function officeText(buf, isPptx) {
  const { unzipSync, strFromU8 } = await import("fflate");
  let files;
  try {
    files = unzipSync(new Uint8Array(buf));
  } catch {
    return null;
  }
  const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  const paras = (xml, p, t) =>
    xml.split(new RegExp(`</${p}>`)).map((chunk) => [...chunk.matchAll(new RegExp(`<${t}(?:\\s[^>]*)?>([^<]*)</${t}>`, "g"))].map((m) => decode(m[1])).join("")).filter((s) => s.trim());
  if (isPptx) {
    const num = (k) => Number(k.match(/(\d+)\.xml$/)?.[1] || 0);
    const slides = Object.keys(files).filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k)).sort((a, b) => num(a) - num(b));
    const out = slides.map((k, i) => {
      const body = paras(strFromU8(files[k]), "a:p", "a:t").join("\n");
      const notesXml = files[`ppt/notesSlides/notesSlide${num(k)}.xml`];
      const notes = notesXml ? paras(strFromU8(notesXml), "a:p", "a:t").filter((s) => !/^\d+$/.test(s.trim())).join("\n") : "";
      return `--- Slide ${i + 1} ---\n${body}${notes ? `\n[Speaker notes]\n${notes}` : ""}`;
    });
    return { pages: slides.length, text: out.join("\n\n") };
  }
  const doc = files["word/document.xml"];
  return doc ? { text: paras(strFromU8(doc), "w:p", "w:t").join("\n") } : null;
}

async function saveFile(meta, buf) {
  const dir = downloadDir();
  await fs.mkdir(dir, { recursive: true });
  const safe = (meta.display_name || meta.filename || `file-${meta.id}`).replace(/[\/\\:*?"<>|]+/g, "_");
  const p = path.join(dir, safe);
  await fs.writeFile(p, buf);
  return p;
}

tool(
  "read_file",
  "Read file contents",
  "Read the text of a course file by file_id: PDFs (page-labelled), PowerPoint .pptx (per slide, with speaker notes), Word .docx, and text/code/CSV/HTML files. Long files are paged — call again with start_char to continue. Other types (images, videos, old .ppt/.doc) are saved to the downloads folder instead.",
  {
    file_id: z.union([z.string(), z.number()]),
    start_char: z.number().int().min(0).optional().describe("Offset to continue reading from (default 0)"),
    max_chars: z.number().int().min(1000).max(100000).optional().describe("Characters to return (default 40000)"),
  },
  async ({ file_id, start_char = 0, max_chars = 40000 }) => {
    const key = String(file_id);
    let entry = textCache.get(key);
    if (!entry) {
      const { meta, buf } = await canvas().download(key, { maxBytes: MAX_FILE_BYTES });
      const ex = await extractText(meta, buf);
      if (!ex) {
        const saved = await saveFile(meta, buf);
        return ok({ name: meta.display_name, type: meta["content-type"], note: "Can't extract text from this file type here, so it was saved to your computer.", saved_to: saved });
      }
      entry = { name: meta.display_name, pages: ex.pages, text: ex.text };
      textCache.set(key, entry);
      if (textCache.size > 20) textCache.delete(textCache.keys().next().value);
    }
    const slice = entry.text.slice(start_char, start_char + max_chars);
    const end = start_char + slice.length;
    const header = {
      name: entry.name,
      pages: entry.pages,
      showing: `characters ${start_char}–${end} of ${entry.text.length}`,
      more: end < entry.text.length ? `Call read_file again with start_char=${end} to continue.` : undefined,
      warning: /\.pdf$/i.test(entry.name || "") && entry.text.replace(/--- Page \d+ ---/g, "").trim().length < 50 ? "Almost no text found — this PDF is probably scanned images. Use download_file and open it directly." : undefined,
    };
    return ok(`${JSON.stringify(compact(header), null, 2)}\n\n${slice}`);
  }
);

tool(
  "download_file",
  "Download file",
  "Save a course file to the downloads folder on this computer (default ~/Downloads/Quercus) and return its path.",
  { file_id: z.union([z.string(), z.number()]) },
  async ({ file_id }) => {
    const { meta, buf } = await canvas().download(String(file_id), { maxBytes: MAX_FILE_BYTES * 4 });
    return ok({ name: meta.display_name, size_kb: Math.round(buf.length / 1024), saved_to: await saveFile(meta, buf) });
  }
);

tool(
  "list_discussions",
  "List discussions",
  "Discussion boards in a course, most recently active first.",
  { course: courseArg, search: z.string().optional() },
  async ({ course, search }) => {
    const id = await canvas().resolveCourse(course);
    const list = await canvas().list(`courses/${id}/discussion_topics`, { order_by: "recent_activity", search_term: search, exclude_context_module_locked_topics: true }, { maxItems: 200 });
    return ok(list.map((d) => ({ topic_id: d.id, title: d.title, author: d.author?.display_name || d.user_name, last_reply: when(d.last_reply_at), replies: d.discussion_subentry_count, unread: d.unread_count || undefined, due: when(d.assignment?.due_at), url: d.html_url })));
  }
);

tool(
  "get_discussion",
  "Read discussion",
  "Read a discussion topic's prompt and its replies (threaded, with authors).",
  { course: courseArg, topic_id: z.union([z.string(), z.number()]), max_replies: z.number().int().min(1).max(500).optional().describe("Default 100") },
  async ({ course, topic_id, max_replies = 100 }) => {
    const id = await canvas().resolveCourse(course);
    const t = await canvas().get(`courses/${id}/discussion_topics/${topic_id}`);
    let replies = [];
    try {
      const view = await canvas().get(`courses/${id}/discussion_topics/${topic_id}/view`);
      const who = new Map((view.participants || []).map((p) => [String(p.id), p.display_name]));
      const walk = (entries, depth) => {
        for (const e of entries || []) {
          if (replies.length >= max_replies) return;
          if (!e.deleted) replies.push({ depth, author: who.get(String(e.user_id)) || "Unknown", at: when(e.created_at), text: clip(md(e.message), 3000) });
          walk(e.replies, depth + 1);
        }
      };
      walk(view.view, 0);
    } catch (e) {
      replies = [`(Replies not visible: ${e.message})`];
    }
    return ok({ title: t.title, author: t.author?.display_name, posted: when(t.posted_at), due: when(t.assignment?.due_at), prompt: clip(md(t.message), 20000), replies, url: t.html_url });
  }
);

tool(
  "calendar",
  "Calendar events",
  "Calendar events (lectures, tutorials, office hours, exams the instructor scheduled) and assignment due dates across courses in a date range.",
  {
    start: z.string().optional().describe("Start date YYYY-MM-DD (default today)"),
    end: z.string().optional().describe("End date YYYY-MM-DD (default 14 days after start)"),
    course: courseArg.optional().describe("Limit to one course"),
  },
  async ({ start, end, course }) => {
    const s = start ? new Date(`${start}T00:00:00`) : new Date(new Date().setHours(0, 0, 0, 0));
    const e = end ? new Date(`${end}T23:59:59`) : new Date(s.getTime() + 14 * 864e5);
    if (isNaN(s) || isNaN(e)) throw new CanvasError("Dates must be YYYY-MM-DD.");
    const me = await canvas().get("users/self");
    const ids = course ? [await canvas().resolveCourse(course)] : (await canvas().courses()).map((c) => String(c.id));
    const codes = [...(course ? [] : [`user_${me.id}`]), ...ids.map((x) => `course_${x}`)];
    const names = await courseMap();
    const rows = [];
    for (const type of ["event", "assignment"]) {
      for (let i = 0; i < codes.length; i += 10) {
        const got = await canvas().list("calendar_events", { type, "context_codes[]": codes.slice(i, i + 10), start_date: s.toISOString(), end_date: e.toISOString() });
        rows.push(...got.map((ev) => ({ ...ev, _type: type })));
      }
    }
    return ok(
      rows
        .sort((a, b) => new Date(a.start_at) - new Date(b.start_at))
        .map((ev) => ({
          start: when(ev.start_at),
          end: ev._type === "event" && ev.end_at !== ev.start_at ? when(ev.end_at) : undefined,
          all_day: ev.all_day || undefined,
          kind: ev._type === "assignment" ? "due date" : "event",
          title: ev.title,
          course: names.get(String(ev.context_code?.replace("course_", ""))) || (ev.context_code?.startsWith("user_") ? "personal" : ev.context_name),
          location: [ev.location_name, ev.location_address].filter(Boolean).join(", ") || undefined,
          details: ev.description ? clip(md(ev.description), 1000) : undefined,
          url: ev.html_url,
        }))
    );
  }
);

tool(
  "list_inbox",
  "List inbox messages",
  "Quercus inbox conversations (messages from instructors/TAs/classmates). Does not mark anything as read.",
  { scope: z.enum(["inbox", "unread", "starred", "sent", "archived"]).optional().describe("Default inbox"), limit: z.number().int().min(1).max(100).optional().describe("Default 25") },
  async ({ scope = "inbox", limit = 25 }) => {
    const list = await canvas().list("conversations", { scope: scope === "inbox" ? undefined : scope, per_page: Math.min(limit, 100) }, { maxItems: limit });
    return ok(list.map((c) => ({ id: c.id, subject: c.subject, from: (c.participants || []).map((p) => p.name).join(", "), course: c.context_name, last_message: when(c.last_message_at), preview: clip(c.last_message, 200), unread: c.workflow_state === "unread" || undefined, messages: c.message_count })));
  }
);

tool(
  "get_message",
  "Read inbox conversation",
  "Read a full inbox conversation by id. Does not mark it as read.",
  { conversation_id: z.union([z.string(), z.number()]) },
  async ({ conversation_id }) => {
    const c = await canvas().get(`conversations/${conversation_id}`, { auto_mark_as_read: false });
    const who = new Map((c.participants || []).map((p) => [String(p.id), p.name]));
    return ok({
      subject: c.subject,
      course: c.context_name,
      messages: (c.messages || [])
        .slice()
        .reverse()
        .map((m) => ({ from: who.get(String(m.author_id)), at: when(m.created_at), body: clip(m.body, 8000), attachments: (m.attachments || []).map((a) => ({ file_id: a.id, name: a.display_name })) })),
    });
  }
);

tool(
  "api_get",
  "Raw Canvas API GET",
  "Escape hatch: GET any Canvas REST API endpoint (read-only) when no other tool fits, e.g. 'courses/123/quizzes' or 'users/self/groups'. Path is relative to /api/v1. Follows pagination.",
  {
    path: z.string().describe("e.g. courses/123/quizzes"),
    params: z.record(z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional().describe("Query parameters; arrays become key[]=v"),
    max_items: z.number().int().min(1).max(1000).optional().describe("For list endpoints (default 200)"),
  },
  async ({ path: p, params, max_items = 200 }) => {
    if (/^https?:/i.test(p) && new URL(p).origin !== canvas().origin) throw new CanvasError("Only paths on your Canvas site are allowed.");
    const data = await canvas().list(p, params || {}, { maxItems: max_items });
    const text = JSON.stringify(data, null, 1);
    return ok(clip(text, 80000));
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write(`quercus-mcp ${VERSION} ready (${cfg("CANVAS_BASE_URL") || "https://q.utoronto.ca"})\n`);
