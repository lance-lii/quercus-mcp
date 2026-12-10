# Quercus (Canvas LMS) connector for Claude

Read-only MCP server for U of T Quercus or any Canvas LMS. Source is in `src/`, and `node build.mjs` rebuilds `dist/`.

Tools: whoami, list_courses, get_course, upcoming, list_assignments, get_assignment, get_grades,
list_announcements, list_modules, list_pages, get_page, list_files, read_file, download_file,
list_discussions, get_discussion, calendar, list_inbox, get_message, api_get.

Only GET requests are ever sent. Inbox reads use auto_mark_as_read=false.
Downloads go to ~/Downloads/Quercus (override with the CANVAS_DOWNLOAD_DIR env var).

## Build the .mcpb

```
npm ci
node build.mjs          # writes dist/server/index.js and dist/manifest.json
npx @anthropic-ai/mcpb pack dist quercus-canvas.mcpb
```

Install the resulting `.mcpb` in Claude Desktop (Settings → Extensions) on macOS or Windows and paste your Quercus access token.
