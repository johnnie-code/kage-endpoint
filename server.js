/**
 * Kage endpoint: an MCP server over Streamable HTTP.
 *
 * One job: let any MCP-capable client (ChatGPT, Claude, a local agent) hand work to the
 * Kage mobile harness and read the result back. The phone polls for tasks, claims one,
 * runs it, and posts the result.
 *
 * Auth is a bearer key. Clients that cannot set headers may pass ?key= instead.
 */
const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT || 8080);
const API_KEY = process.env.KAGE_API_KEY || "";
const VERSION = "1.0.0";

const tasks = new Map();   // id -> task
const devices = new Map(); // id -> device
const skills = new Map();  // slug -> skill
const sessions = new Set();

const json = (res, code, body, extra = {}) => {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "access-control-allow-origin": "*",
    ...extra,
  });
  res.end(payload);
};

const text = (res, code, body) => {
  res.writeHead(code, { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" });
  res.end(body);
};

function authorized(req, url) {
  if (!API_KEY) return false;
  const header = req.headers["authorization"] || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const apiKeyHeader = (req.headers["x-api-key"] || "").trim();
  const query = (url.searchParams.get("key") || "").trim();
  const given = bearer || apiKeyHeader || query;
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Skills survive a deploy: the bundle in skills.json loads at boot, and the API adds on top.
try {
  const bundled = JSON.parse(fs.readFileSync(path.join(__dirname, "skills.json"), "utf8"));
  for (const [slug, k] of Object.entries(bundled)) {
    skills.set(slug, {
      slug, name: k.name || slug, description: k.description || "", body: k.body,
      license: k.license || null, source: k.source || null,
      bytes: Buffer.byteLength(k.body || ""),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
  }
  console.log("loaded bundled skills:", skills.size);
} catch (e) {
  console.log("no bundled skills:", e.message);
}

const html = (res, code, body) => {
  res.writeHead(code, { "content-type": "text/html; charset=utf-8", "access-control-allow-origin": "*" });
  res.end("<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'>" + body);
};

const TOOLS = [
  {
    name: "kage_skill_add",
    description: "Register one agent skill by slug. Body is the SKILL.md text; the phone reads it as instructions.",
    inputSchema: { type: "object", properties: {
      slug: { type: "string" }, name: { type: "string" }, description: { type: "string" },
      body: { type: "string" }, body_base64: { type: "string" }, license: { type: "string" }, source: { type: "string" } },
      required: ["slug", "body"] },
  },
  {
    name: "kage_skill_remove",
    description: "Remove one skill by slug.",
    inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
  },
  {
    name: "kage_skills_list",
    description: "List registered skills, optionally filtered by a search string.",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
  },
  {
    name: "kage_skill_get",
    description: "Read one skill in full by slug.",
    inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
  },
  {
    name: "kage_skill_use",
    description: "Queue a task that runs with a skill's instructions attached.",
    inputSchema: { type: "object", properties: { slug: { type: "string" }, task: { type: "string" } }, required: ["slug", "task"] },
  },
  {
    name: "kage_ping",
    description: "Check that the Kage endpoint is reachable and see how many tasks and devices it knows about.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "kage_task_create",
    description: "Queue a task for the Kage mobile harness. The phone claims it, runs it, and posts the result. Returns the task id.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "What the phone should do, in plain language." },
        repo: { type: "string", description: "Optional GitHub repo, owner/name, to work in." },
        role: { type: "string", description: "Optional role hint, for example engineer or scout." },
      },
      required: ["task"],
      additionalProperties: false,
    },
  },
  {
    name: "kage_task_next",
    description: "Claim the oldest queued task. Called by the Kage app, not by the model.",
    inputSchema: {
      type: "object",
      properties: { deviceId: { type: "string", description: "Id returned by kage_device_register." } },
      required: ["deviceId"],
      additionalProperties: false,
    },
  },
  {
    name: "kage_task_complete",
    description: "Post the result of a claimed task. Called by the Kage app once the work is done or failed.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        result: { type: "string", description: "What happened, including any error." },
        ok: { type: "boolean", description: "False if the task failed." },
      },
      required: ["taskId", "result"],
      additionalProperties: false,
    },
  },
  {
    name: "kage_task_status",
    description: "Read one task by id, including its result if it has finished.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "kage_tasks_list",
    description: "List recent tasks, newest first, with status.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", description: "How many, default 20." } },
      additionalProperties: false,
    },
  },
  {
    name: "kage_device_register",
    description: "Register the Kage phone so tasks can be claimed on it. Returns a device id.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Device name, for example Johnnie's phone." },
        platform: { type: "string", description: "android, ios or desktop." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
];

const view = (t) => ({
  id: t.id, task: t.task, repo: t.repo || null, role: t.role || null,
  status: t.status, deviceId: t.deviceId || null, result: t.result || null,
  ok: t.ok ?? null, skill: t.skill || null, createdAt: t.createdAt, updatedAt: t.updatedAt,
});

function callTool(name, args) {
  switch (name) {
    case "kage_skill_add": {
      if (!args || typeof args.slug !== "string" || !args.slug.trim()) throw new Error("slug is required");
      if (typeof args.body_base64 === "string" && args.body_base64.trim()) {
        args.body = Buffer.from(args.body_base64, "base64").toString("utf8");
      }
      if (typeof args.body !== "string" || !args.body.trim()) throw new Error("body or body_base64 is required");
      const slug = args.slug.trim().toLowerCase();
      const now = new Date().toISOString();
      const existing = skills.get(slug);
      const skill = {
        slug,
        name: (args.name || slug).trim(),
        description: (args.description || "").trim(),
        body: args.body,
        license: args.license || null,
        source: args.source || null,
        bytes: Buffer.byteLength(args.body),
        createdAt: existing ? existing.createdAt : now,
        updatedAt: now,
      };
      skills.set(slug, skill);
      return { slug, name: skill.name, bytes: skill.bytes, replaced: Boolean(existing), total: skills.size };
    }
    case "kage_skill_remove": {
      const slug = String((args && args.slug) || "").toLowerCase().trim();
      if (!skills.has(slug)) throw new Error("no skill '" + slug + "'");
      skills.delete(slug);
      return { removed: slug, total: skills.size };
    }
    case "kage_skills_list": {
      const q = ((args && args.query) || "").toLowerCase().trim();
      const all = [...skills.values()]
        .filter((k) => !q || k.slug.includes(q) || k.name.toLowerCase().includes(q) || k.description.toLowerCase().includes(q))
        .map((k) => ({ slug: k.slug, name: k.name, description: k.description.slice(0, 140), bytes: k.bytes, license: k.license }))
        .sort((a, b) => a.slug.localeCompare(b.slug));
      return { count: all.length, skills: all };
    }
    case "kage_skill_get": {
      const k = skills.get(String((args && args.slug) || "").toLowerCase().trim());
      if (!k) throw new Error("no skill '" + (args && args.slug) + "'");
      return k;
    }
    case "kage_skill_use": {
      const k = skills.get(String((args && args.slug) || "").toLowerCase().trim());
      if (!k) throw new Error("no skill '" + (args && args.slug) + "'");
      if (!args.task || !String(args.task).trim()) throw new Error("task is required");
      const now = new Date().toISOString();
      const t = {
        id: "tsk_" + crypto.randomBytes(6).toString("hex"),
        task: String(args.task).trim(), repo: null, role: null, skill: k.slug,
        status: "queued", deviceId: null, result: null, ok: null,
        createdAt: now, updatedAt: now,
      };
      tasks.set(t.id, t);
      return view(t);
    }
    case "kage_ping":
      return { open: [...tasks.values()].filter((t) => t.status === "queued").length, devices: devices.size, version: VERSION };
    case "kage_task_create": {
      if (!args || typeof args.task !== "string" || !args.task.trim()) throw new Error("task is required");
      const now = new Date().toISOString();
      const t = {
        id: "tsk_" + crypto.randomBytes(6).toString("hex"),
        task: args.task.trim(), repo: args.repo || null, role: args.role || null,
        status: "queued", deviceId: null, result: null, ok: null,
        createdAt: now, updatedAt: now,
      };
      tasks.set(t.id, t);
      return view(t);
    }
    case "kage_task_next": {
      if (!args?.deviceId) throw new Error("deviceId is required");
      const next = [...tasks.values()].filter((t) => t.status === "queued").sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (!next) return { task: null };
      next.status = "claimed"; next.deviceId = args.deviceId; next.updatedAt = new Date().toISOString();
      const claimed = view(next);
      // A claimed task carries its skill instructions, so the phone runs the skill, not a memory of it.
      if (next.skill && skills.has(next.skill)) {
        claimed.skillInstructions = skills.get(next.skill).body;
      }
      return claimed;
    }
    case "kage_task_complete": {
      const t = tasks.get(args?.taskId);
      if (!t) throw new Error("unknown task " + args?.taskId);
      t.result = String(args.result ?? ""); t.ok = args.ok !== false;
      t.status = t.ok ? "done" : "failed"; t.updatedAt = new Date().toISOString();
      return view(t);
    }
    case "kage_task_status": {
      const t = tasks.get(args?.taskId);
      if (!t) throw new Error("unknown task " + args?.taskId);
      return view(t);
    }
    case "kage_tasks_list": {
      const limit = Math.min(Math.max(Number(args?.limit) || 20, 1), 100);
      return [...tasks.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit).map(view);
    }
    case "kage_device_register": {
      if (!args?.name) throw new Error("name is required");
      const d = {
        id: "dev_" + crypto.randomBytes(4).toString("hex"),
        name: String(args.name), platform: String(args.platform || "android"),
        registeredAt: new Date().toISOString(),
      };
      devices.set(d.id, d);
      return d;
    }
    default:
      throw new Error("unknown tool " + name);
  }
}

function rpc(msg) {
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "kage-endpoint", version: VERSION },
        instructions: "Kage is Johnnie's mobile harness. Queue work with kage_task_create; the phone claims and runs it.",
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const name = params?.name;
      try {
        const result = callTool(name, params?.arguments || {});
        return ok({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
      } catch (e) {
        return ok({ content: [{ type: "text", text: "error: " + e.message }], isError: true });
      }
    }
    case "resources/list":
      return ok({ resources: [] });
    case "prompts/list":
      return ok({ prompts: [] });
    default:
      return fail(-32601, "method not found: " + method);
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, content-type, x-api-key, mcp-session-id, mcp-protocol-version",
      "access-control-allow-methods": "GET, POST, OPTIONS",
    });
    return res.end();
  }

  if (url.pathname === "/" && req.method === "GET") {
    return text(res, 200,
      "kage-endpoint " + VERSION + "\n\nMCP endpoint: POST /mcp\nHealth: GET /health\nAuth: Authorization: Bearer <KAGE_API_KEY>\n");
  }

  // Skills as files, so they can be imported on the phone without an app update.
  if (url.pathname === "/skills" && req.method === "GET") {
    if (!authorized(req, url)) return text(res, 401, "unauthorized");
    const rows = [...skills.values()].sort((a, b) => a.slug.localeCompare(b.slug)).map((k) =>
      `<li><a href="/skills/${k.slug}.md?key=${encodeURIComponent(url.searchParams.get("key") || "")}">${k.slug}</a> — ${(k.description || "").slice(0, 90)}</li>`
    ).join("\n");
    return html(res, 200, `<h1>Kage skills (${skills.size})</h1><p>Open one, copy all of it, paste into Import skill on the phone with the same name.</p><ul>${rows}</ul>`);
  }

  const skillFile = url.pathname.match(/^\/skills\/([a-z0-9-]+)\.md$/);
  if (skillFile && req.method === "GET") {
    if (!authorized(req, url)) return text(res, 401, "unauthorized");
    const k = skills.get(skillFile[1]);
    if (!k) return text(res, 404, "no such skill");
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": `inline; filename="${k.slug}.md"` });
    return res.end(k.body);
  }

  if (url.pathname === "/health") {
    return json(res, 200, { status: "ok", version: VERSION, tools: TOOLS.length, tasks: tasks.size, devices: devices.size, skills: skills.size, authConfigured: Boolean(API_KEY) });
  }

  if (url.pathname === "/mcp" && req.method === "GET") {
    // Streamable HTTP allows a server to decline the optional SSE stream.
    return json(res, 405, { error: "use POST /mcp" }, { allow: "POST" });
  }

  if (url.pathname !== "/mcp") return text(res, 404, "not found");

  if (req.method !== "POST") return text(res, 405, "use POST");

  if (!authorized(req, url)) {
    return json(res, 401, { jsonrpc: "2.0", error: { code: -32001, message: "unauthorized: send Authorization: Bearer <KAGE_API_KEY>" } }, { "www-authenticate": "Bearer" });
  }

  let body = "";
  req.on("data", (c) => { body += c; if (body.length > 2_000_000) req.destroy(); });
  req.on("end", () => {
    let payload;
    try { payload = JSON.parse(body); }
    catch { return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }

    const headers = {};
    const sid = req.headers["mcp-session-id"];
    if (sid) sessions.add(String(sid));

    const handle = (msg) => {
      if (!msg || typeof msg.method !== "string") return null;
      if (msg.id === undefined || msg.id === null) return null; // notification: no response
      return rpc(msg);
    };

    if (Array.isArray(payload)) {
      const out = payload.map(handle).filter(Boolean);
      return out.length ? json(res, 200, out, headers) : (res.writeHead(202).end());
    }

    if (payload.method === "initialize") headers["mcp-session-id"] = crypto.randomUUID();
    const response = handle(payload);
    if (!response) { res.writeHead(202, headers); return res.end(); }
    return json(res, 200, response, headers);
  });
});

server.listen(PORT, () => {
  console.log("kage-endpoint " + VERSION + " listening on " + PORT + " (auth configured: " + Boolean(API_KEY) + ")");
});
