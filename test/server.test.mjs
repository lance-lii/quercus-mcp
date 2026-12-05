// Runs the built server over stdio against a local fake Canvas API: `npm test` (builds first).
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const requests = [];
let canvas;
let client;

before(async () => {
  canvas = http.createServer((req, res) => {
    requests.push({ url: req.url, auth: req.headers.authorization });
    res.setHeader("Content-Type", "application/json");
    if (req.url.startsWith("/api/v1/courses/1/assignments")) {
      // A next link to another host must never be followed (the token would go with it).
      res.setHeader("Link", '<http://localhost:1/api/v1/stolen>; rel="next"');
      res.end(JSON.stringify([{ id: 1, name: "A1" }]));
    } else if (req.url.startsWith("/api/v1/courses")) {
      const second = req.url.includes("page=2");
      if (!second) res.setHeader("Link", `<http://127.0.0.1:${canvas.address().port}/api/v1/courses?page=2>; rel="next"`);
      res.end(JSON.stringify(second ? [{ id: 2 }] : [{ id: 1 }]));
    } else {
      res.end(JSON.stringify({ path: req.url }));
    }
  });
  await new Promise((resolve) => canvas.listen(0, "127.0.0.1", resolve));
  client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: {
        ...process.env,
        QUERCUS_API_TOKEN: "test-token",
        QUERCUS_BASE_URL: `http://127.0.0.1:${canvas.address().port}/api/v1`,
      },
    })
  );
});

after(async () => {
  await client?.close();
  canvas?.close();
});

const call = (name, args) => client.callTool({ name, arguments: args });
const text = (r) => r.content.map((c) => c.text).join("");

test("lists all 11 tools", async () => {
  const { tools } = await client.listTools();
  assert.equal(tools.length, 11);
});

test("sends the token and follows same-host pagination", async () => {
  requests.length = 0;
  const r = await call("list_courses", {});
  assert.deepEqual(JSON.parse(text(r)).map((c) => c.id), [1, 2]);
  assert.ok(requests.every((q) => q.auth === "Bearer test-token"));
});

test("does not follow a next link to another host", async () => {
  requests.length = 0;
  const r = await call("list_assignments", { course_id: "1" });
  assert.equal(JSON.parse(text(r)).length, 1);
  assert.equal(requests.length, 1);
});

test("ids with path or query characters are rejected before any request", async () => {
  requests.length = 0;
  for (const course_id of ["../users/self/profile", "1/files", "1?x=y", "1#", "..", "", "a b"]) {
    const r = await call("get_course_modules", { course_id });
    assert.equal(r.isError, true, `course_id ${JSON.stringify(course_id)} was accepted`);
  }
  const r = await call("get_file_download_url", { file_id: "../courses" });
  assert.equal(r.isError, true);
  const r2 = await call("list_announcements", { course_ids: ["1", "../x"] });
  assert.equal(r2.isError, true);
  assert.equal(requests.length, 0);
});

test("numeric, cross-shard and SIS ids are accepted and stay in one path segment", async () => {
  requests.length = 0;
  await call("get_file_download_url", { file_id: "123" });
  await call("get_file_download_url", { file_id: "1234~5678" });
  await call("get_file_download_url", { file_id: "sis_course_id:ABC.1" });
  assert.deepEqual(
    requests.map((q) => q.url),
    ["/api/v1/files/123", "/api/v1/files/1234~5678", "/api/v1/files/sis_course_id%3AABC.1"]
  );
});
