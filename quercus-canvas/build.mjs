// Bundles the server and writes dist/manifest.json with the tool list pulled from the live server.
import { execSync } from "node:child_process";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

execSync(
  `npx esbuild src/index.js --bundle --platform=node --format=esm --target=node18 --minify-syntax --outfile=dist/server/index.js --banner:js="import{createRequire as __cr}from'module';const require=__cr(import.meta.url);" --log-level=warning`,
  { stdio: "inherit" }
);
fs.copyFileSync("icon.png", "dist/icon.png");
fs.copyFileSync("README.md", "dist/README.md");
fs.writeFileSync("dist/server/package.json", JSON.stringify({ type: "module" }));

const c = new Client({ name: "build", version: "1" });
await c.connect(new StdioClientTransport({ command: "node", args: ["dist/server/index.js"], env: { ...process.env, CANVAS_API_TOKEN: "x" }, stderr: "ignore" }));
const { tools } = await c.listTools();
await c.close();

const manifest = {
  $schema: "https://raw.githubusercontent.com/anthropics/mcpb/main/schemas/mcpb-manifest-v0.3.schema.json",
  manifest_version: "0.3",
  name: "quercus-canvas",
  display_name: "Quercus (Canvas LMS)",
  version: "1.0.0",
  description: "Read-only access to your UofT Quercus (or any Canvas LMS) courses: deadlines, assignments, grades, announcements, modules, pages, files, and more.",
  long_description:
    "Connects Claude to Quercus, U of T's Canvas-based learning platform, using your personal access token. It is read-only: Claude can see what you can see in Quercus, but it cannot submit, post, or change anything. It reads PDFs, PowerPoint and Word files so Claude can study from lecture slides, and it works with any Canvas school if you change the Canvas URL. Not affiliated with or endorsed by the University of Toronto or Instructure.",
  author: { name: "Lance" },
  icon: "icon.png",
  server: {
    type: "node",
    entry_point: "server/index.js",
    mcp_config: {
      command: "node",
      args: ["${__dirname}/server/index.js"],
      env: {
        CANVAS_API_TOKEN: "${user_config.canvas_token}",
        CANVAS_BASE_URL: "${user_config.canvas_url}",
      },
    },
  },
  tools: tools.map((t) => ({ name: t.name, description: t.description })),
  keywords: ["canvas", "quercus", "uoft", "lms", "university", "courses", "assignments", "student"],
  license: "MIT",
  compatibility: { platforms: ["darwin", "win32", "linux"], runtimes: { node: ">=18.0.0" } },
  user_config: {
    canvas_token: {
      type: "string",
      title: "Quercus access token",
      description: "In Quercus: Account → Settings → Approved Integrations → + New Access Token. Paste the token here. It is stored in your system keychain.",
      sensitive: true,
      required: true,
    },
    canvas_url: {
      type: "string",
      title: "Canvas URL",
      description: "Your school's Canvas address. Leave as-is for U of T Quercus.",
      default: "https://q.utoronto.ca",
      required: false,
    },
  },
};
fs.writeFileSync("dist/manifest.json", JSON.stringify(manifest, null, 2) + "\n");
console.log(`manifest written with ${tools.length} tools`);
