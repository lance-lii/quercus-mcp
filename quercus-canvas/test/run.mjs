import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import os from "node:os";
import path from "node:path";

const dl = path.join(os.tmpdir(), "quercus-test-dl");
const mk = (token) => new StdioClientTransport({
  command: "node",
  args: [process.env.SERVER || new URL("../dist/server/index.js", import.meta.url).pathname],
  env: { ...process.env, CANVAS_BASE_URL: "http://127.0.0.1:8765", CANVAS_API_TOKEN: token, CANVAS_DOWNLOAD_DIR: dl, TZ: "America/Toronto" },
  stderr: "pipe",
});

const client = new Client({ name: "t", version: "1" });
await client.connect(mk("test-token"));
const { tools } = await client.listTools();
console.log("TOOLS", tools.length, tools.map((t) => t.name).join(", "));
console.log("all readOnly:", tools.every((t) => t.annotations?.readOnlyHint));

let fails = 0;
async function call(name, args = {}, expect) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content[0].text;
  const good = expect ? expect(text, r) : !r.isError;
  if (!good) fails++;
  console.log(`\n=== ${good ? "PASS" : "FAIL"} ${name} ${JSON.stringify(args)}${r.isError ? " [isError]" : ""}\n${text.slice(0, 700)}`);
}

await call("whoami", {}, (t) => t.includes("Lance Test"));
await call("list_courses", {}, (t) => t.includes("CIV100") && t.includes("88.5")); // pagination
await call("get_course", { course: "mat186", include_front_page: true }, (t) => t.includes("Midterm 30%") && t.includes("http://127.0.0.1:8765/courses/101/files/555") && t.includes("Hello class"));
await call("get_course", { course: "H1 F" }, (t, r) => r.isError && t.includes("several courses"));
await call("get_course", { course: "PHY999" }, (t, r) => r.isError && t.includes("No course matches"));
await call("upcoming", { days: 7, days_back: 3 }, (t) => t.includes("MISSING") && !t.includes("announcement"));
await call("list_assignments", { course: "101", filter: "upcoming" }, (t) => t.includes("Problem Set 2"));
await call("get_assignment", { course: 101, assignment_id: 201 }, (t) => t.includes("**Q1–5**") && t.includes("Q3 sign error") && t.includes("Nice work") && t.includes("unlimited"));
await call("get_grades", { course: "MAT186" }, (t) => t.includes("20%") && t.includes("missing"));
await call("list_announcements", {}, (t) => t.includes("BA1130") && t.includes("Lab safety") && t.indexOf("Midterm room") < t.indexOf("Lab safety"));
await call("list_announcements", { course: "CIV100", search: "goggles" }, (t) => t.includes("Lab safety") && !t.includes("Midterm"));
await call("list_modules", { course: "MAT186" }, (t) => t.includes('"file_id": "555"') && t.includes("notes-wk2"));
await call("list_pages", { course: "MAT186" });
await call("get_page", { course: "MAT186", page: "Notes wk2" }, (t) => t.includes("# Derivatives") && t.includes("chain rule"));
await call("list_files", { course: "MAT186" }, (t) => t.includes("lec1.pdf"));
await call("list_files", { course: "APS100" }, (t) => t.includes("Welcome.pdf"));
await call("list_files", { course: "CIV100" }, (t) => t.includes("Lab manual") && t.includes("hidden"));
await call("read_file", { file_id: 555 }, (t) => t.includes("Page 2") && t.includes("Epsilon-delta"));
await call("read_file", { file_id: 555, start_char: 20, max_chars: 1000 }, (t) => t.includes("characters 20"));
await call("read_file", { file_id: 556 }, (t) => t.includes("Slide 2") && t.includes("Sum of forces = 0") && t.includes("Moments"));
await call("read_file", { file_id: 557 }, (t) => t.includes("Lab 1 Manual") && t.includes("beam & record"));
await call("read_file", { file_id: 558 }, (t) => t.includes("saved_to") && t.includes("diagram.png"));
await call("read_file", { file_id: 559 }, (t, r) => r.isError && t.includes("MB"));
await call("download_file", { file_id: 555 }, (t) => t.includes("lec1.pdf"));
await call("list_discussions", { course: "MAT186" });
await call("get_discussion", { course: "MAT186", topic_id: "d1" }, (t) => t.includes("Hey Amy") && t.includes('"depth": 1'));
await call("calendar", {}, (t) => t.includes("MY150") && t.includes("due date"));
await call("calendar", { start: "bad" }, (t, r) => r.isError);
await call("list_inbox", { scope: "unread" }, (t) => t.includes("Office hours"));
await call("get_message", { conversation_id: "c1" }, (t) => t.includes("Thursday"));
await call("api_get", { path: "courses/101/quizzes" }, (t) => t.includes("Quiz A"));
await call("api_get", { path: "https://evil.example.com/api/v1/x" }, (t, r) => r.isError);
await call("get_page", { course: "MAT186", page: "nope" }, (t, r) => r.isError);

const logRes = await fetch("http://127.0.0.1:8765/__log", { headers: { Authorization: "Bearer test-token" } }).then((r) => r.json());
console.log("\nSERVER LOG", JSON.stringify(logRes));
const nonGet = logRes.filter((l) => l[0] === "NON-GET");
const markRead = logRes.find((l) => l[0] === "conv");
if (nonGet.length || markRead?.[1] !== "false") { fails++; console.log("FAIL: write calls or mark-as-read", nonGet, markRead); }
await client.close();

// bad token
const c2 = new Client({ name: "t2", version: "1" });
await c2.connect(mk("wrong"));
const r = await c2.callTool({ name: "whoami", arguments: {} });
console.log("\nBAD TOKEN:", r.isError, r.content[0].text);
if (!r.isError || !r.content[0].text.includes("Approved Integrations")) fails++;
await c2.close();

console.log(`\n${fails ? "FAILURES: " + fails : "ALL PASSED"}`);
process.exit(fails ? 1 : 0);
