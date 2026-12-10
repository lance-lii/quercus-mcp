// Mock Canvas API for testing. Serves realistic shapes; paginates /courses.
import http from "node:http";
import fs from "node:fs";

const PORT = Number(process.env.PORT || 8765);
const O = `http://127.0.0.1:${PORT}`;
const TOKEN = "test-token";
const now = Date.now();
const iso = (d) => new Date(now + d * 864e5).toISOString();
const log = [];

const courses = [
  { id: "101", name: "MAT186H1 F LEC0101 Calculus I", course_code: "MAT186H1 F", term: { name: "2026 Fall" }, enrollments: [{ type: "student", computed_current_score: 88.5, computed_current_grade: "A-" }] },
  { id: "102", name: "APS100H1 F Orientation to Engineering", course_code: "APS100H1 F", term: { name: "2026 Fall" }, enrollments: [{ type: "student" }] },
  { id: "103", name: "CIV100H1 F Mechanics", course_code: "CIV100H1 F", term: { name: "2026 Fall" }, enrollments: [{ type: "student" }] },
];

const routes = [
  [/^\/api\/v1\/users\/self\/profile$/, () => ({ id: "9", name: "Lance Test", primary_email: "l@mail.utoronto.ca", login_id: "testl", time_zone: "America/Toronto" })],
  [/^\/api\/v1\/users\/self$/, () => ({ id: "9", name: "Lance Test" })],
  [/^\/api\/v1\/courses$/, (q, res) => {
    const page = Number(q.get("page") || 1);
    if (page === 1) res.setHeader("Link", `<${O}/api/v1/courses?page=2&per_page=2>; rel="next", <${O}/api/v1/courses?page=1>; rel="first"`);
    return page === 1 ? courses.slice(0, 2) : courses.slice(2);
  }],
  [/^\/api\/v1\/courses\/101$/, () => ({ ...courses[0], syllabus_body: '<h2>Grading</h2><p>Midterm 30%, Final 50%. See <a href="/courses/101/files/555">outline</a>.</p>', teachers: [{ display_name: "Prof. Havrot" }], apply_assignment_group_weights: true })],
  [/^\/api\/v1\/courses\/101\/front_page$/, () => ({ title: "Welcome", body: "<p>Hello class</p>" })],
  [/^\/api\/v1\/planner\/items$/, () => [
    { plannable_type: "assignment", plannable_date: iso(2), context_name: "MAT186H1 F", course_id: "101", plannable_id: "201", plannable: { title: "Problem Set 2", points_possible: 10 }, submissions: { submitted: false, missing: false }, html_url: "/courses/101/assignments/201" },
    { plannable_type: "quiz", plannable_date: iso(-1), context_name: "CIV100H1 F", course_id: "103", plannable_id: "301", plannable: { title: "Quiz 1" }, submissions: { submitted: false, missing: true }, html_url: "/courses/103/quizzes/301" },
    { plannable_type: "announcement", plannable_date: iso(0), context_name: "APS100H1 F", plannable: { title: "Welcome" }, submissions: false },
  ]],
  [/^\/api\/v1\/courses\/101\/assignments$/, (q) => { log.push(["assignments", q.toString()]); return [
    { id: "201", name: "Problem Set 2", due_at: iso(2), points_possible: 10, submission_types: ["online_upload"], submission: { workflow_state: "unsubmitted" }, html_url: `${O}/courses/101/assignments/201` },
  ]; }],
  [/^\/api\/v1\/courses\/101\/assignments\/201$/, () => ({ id: "201", name: "Problem Set 2", due_at: iso(2), points_possible: 10, description: "<p>Do <strong>Q1–5</strong>.</p>", submission_types: ["online_upload"], allowed_extensions: ["pdf"], allowed_attempts: -1, rubric: [{ id: "r1", description: "Correctness", points: 8, ratings: [{ points: 8, description: "Full" }, { points: 0, description: "None" }] }] })],
  [/^\/api\/v1\/courses\/101\/assignments\/201\/submissions\/self$/, () => ({ workflow_state: "graded", score: 7, grade: "7", submitted_at: iso(-1), rubric_assessment: { r1: { points: 7, comments: "Q3 sign error" } }, submission_comments: [{ author_name: "TA Sam", created_at: iso(0), comment: "Nice work" }] })],
  [/^\/api\/v1\/courses\/101\/assignment_groups$/, () => [
    { name: "Problem Sets", group_weight: 20, rules: { drop_lowest: 1 }, assignments: [{ id: "201", name: "PS2", points_possible: 10, submission: { score: 7, grade: "7", workflow_state: "graded" } }] },
    { name: "Midterm", group_weight: 30, rules: {}, assignments: [{ id: "202", name: "Midterm", points_possible: 100, submission: { missing: true } }] },
  ]],
  [/^\/api\/v1\/announcements$/, (q) => { log.push(["announcements", q.getAll("context_codes[]").join(",")]); return [
    { id: "1", title: "Midterm room change", context_code: "course_101", posted_at: iso(-1), author: { display_name: "Prof. H" }, message: "<p>Now in <b>BA1130</b></p>", html_url: `${O}/courses/101/discussion_topics/1` },
    { id: "2", title: "Lab safety", context_code: "course_103", posted_at: iso(-3), user_name: "Prof. C", message: "<p>Wear goggles</p>" },
  ].filter((a) => q.getAll("context_codes[]").includes(a.context_code)); }],
  [/^\/api\/v1\/courses\/101\/modules$/, () => [
    { id: "m1", name: "Week 1", state: "unlocked", items_count: 2, items: [
      { title: "Lecture 1 slides", type: "File", content_id: "555" },
      { title: "PS2", type: "Assignment", content_id: "201", content_details: { due_at: iso(2), points_possible: 10 } },
    ] },
    { id: "m2", name: "Week 2", items_count: 1, unlock_at: iso(5) },
  ]],
  [/^\/api\/v1\/courses\/101\/modules\/m2\/items$/, () => [{ title: "Notes wk2", type: "Page", page_url: "notes-wk2" }]],
  [/^\/api\/v1\/courses\/101\/pages$/, () => [{ title: "Notes wk2", url: "notes-wk2", updated_at: iso(-2) }]],
  [/^\/api\/v1\/courses\/101\/pages\/notes-wk2$/, () => ({ title: "Notes wk2", body: "<h1>Derivatives</h1><ul><li>chain rule</li></ul>", html_url: `${O}/courses/101/pages/notes-wk2` })],
  [/^\/api\/v1\/courses\/101\/files$/, () => [{ id: "555", display_name: "lec1.pdf", "content-type": "application/pdf", size: 2000, updated_at: iso(-1) }, { id: "556", display_name: "slides.pptx", "content-type": "application/vnd.openxmlformats-officedocument.presentationml.presentation", size: 10 }]],
  [/^\/api\/v1\/courses\/103\/files$/, () => { throw 403; }],
  [/^\/api\/v1\/courses\/102\/files$/, () => { throw 401; }],
  [/^\/api\/v1\/courses\/102\/modules$/, () => [{ id: "y", name: "Intro", items: [{ title: "Welcome.pdf", type: "File", content_id: "888" }] }]],
  [/^\/api\/v1\/courses\/103\/modules$/, () => [{ id: "x", name: "Labs", items: [{ title: "Lab manual", type: "File", content_id: "777" }] }]],
  [/^\/api\/v1\/files\/555$/, () => ({ id: "555", display_name: "lec1.pdf", "content-type": "application/pdf", size: 2000, url: `${O}/files/555/download?verifier=abc` })],
  [/^\/api\/v1\/files\/556$/, () => ({ id: "556", display_name: "slides.pptx", "content-type": "application/vnd.openxmlformats-officedocument.presentationml.presentation", size: 10, url: `${O}/files/556/download?verifier=x` })],
  [/^\/api\/v1\/files\/557$/, () => ({ id: "557", display_name: "lab.docx", "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 10, url: `${O}/files/557/download?verifier=x` })],
  [/^\/api\/v1\/files\/558$/, () => ({ id: "558", display_name: "diagram.png", "content-type": "image/png", size: 10, url: `${O}/files/558/download?verifier=x` })],
  [/^\/api\/v1\/files\/559$/, () => ({ id: "559", display_name: "big.mp4", size: 9e9, url: `${O}/files/559/download?verifier=x` })],
  [/^\/api\/v1\/courses\/101\/discussion_topics$/, () => [{ id: "d1", title: "Intro yourself", user_name: "Prof", discussion_subentry_count: 2, last_reply_at: iso(0) }]],
  [/^\/api\/v1\/courses\/101\/discussion_topics\/d1$/, () => ({ title: "Intro yourself", message: "<p>Say hi</p>", author: { display_name: "Prof" } })],
  [/^\/api\/v1\/courses\/101\/discussion_topics\/d1\/view$/, () => ({ participants: [{ id: "5", display_name: "Amy" }, { id: "6", display_name: "Ben" }], view: [{ user_id: "5", message: "<p>Hi I'm Amy</p>", created_at: iso(0), replies: [{ user_id: "6", message: "<p>Hey Amy</p>", created_at: iso(0) }] }] })],
  [/^\/api\/v1\/calendar_events$/, (q) => { log.push(["calendar", q.get("type"), q.getAll("context_codes[]").join(",")]); return q.get("type") === "event"
    ? [{ title: "MAT186 Tutorial", start_at: iso(1), end_at: iso(1.05), context_code: "course_101", location_name: "MY150" }]
    : [{ title: "PS2 due", start_at: iso(2), end_at: iso(2), context_code: "course_101" }]; }],
  [/^\/api\/v1\/conversations$/, () => [{ id: "c1", subject: "Office hours", participants: [{ name: "Prof H" }], context_name: "MAT186", last_message_at: iso(0), last_message: "Moved to Thursday", workflow_state: "unread", message_count: 1 }]],
  [/^\/api\/v1\/conversations\/c1$/, (q) => { log.push(["conv", q.get("auto_mark_as_read")]); return { subject: "Office hours", participants: [{ id: "1", name: "Prof H" }], messages: [{ author_id: "1", created_at: iso(0), body: "Moved to Thursday", attachments: [] }] }; }],
  [/^\/api\/v1\/courses\/101\/quizzes$/, () => [{ id: "q1", title: "Quiz A" }]],
];

const server = http.createServer((req, res) => {
  const u = new URL(req.url, O);
  if (u.pathname.startsWith("/files/")) {
    if (u.searchParams.get("verifier") == null) { res.statusCode = 403; return res.end(); }
    const f = { "555": "lec1.pdf", "556": "slides.pptx", "557": "lab.docx" }[u.pathname.split("/")[2]];
    return res.end(f ? fs.readFileSync(new URL("./" + f, import.meta.url)) : Buffer.from("GIF89a"));
  }
  if (req.method !== "GET") { res.statusCode = 405; log.push(["NON-GET", req.method, u.pathname]); return res.end(); }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.statusCode = 401; res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ errors: [{ message: "Invalid access token." }] })); }
  if (u.pathname === "/__log") return res.end(JSON.stringify(log));
  for (const [re, fn] of routes) {
    if (re.test(u.pathname)) {
      try {
        const body = fn(u.searchParams, res);
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify(body));
      } catch (code) {
        res.statusCode = typeof code === "number" ? code : 500;
        return res.end(JSON.stringify({ status: "unauthorized", errors: [{ message: "user not authorized to perform that action" }] }));
      }
    }
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ errors: [{ message: "The specified resource does not exist." }] }));
});
server.listen(PORT, "127.0.0.1", () => console.log(`mock canvas on ${O}`));
