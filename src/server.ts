#!/usr/bin/env node
/**
 * Yandex Wiki CLI + MCP server (TypeScript port of wiki.py).
 *
 * Modes
 * -----
 * 1) CLI (skill mode):
 *      node server.js <tool_name> '<json_args>'
 *    example:
 *      node server.js page_get '{"slug":"users/foo/bar","fields":"content"}'
 *
 * 2) MCP (default): no args — runs as stdio MCP server.
 *
 * Credentials (YANDEX_TOKEN, YANDEX_ORG_ID / YANDEX_CLOUD_ORG_ID) are read
 * from environment or .env discovered near the script / project root / cwd.
 *
 * Wiki API v1: https://yandex.ru/support/wiki/ru/api-ref/
 */

import { existsSync, mkdirSync, readFileSync, statSync, openSync, readSync, closeSync, createWriteStream } from "node:fs";
import { dirname, join, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

// ── Config ───────────────────────────────────────────────────────────

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** Load .env from project root as fallback for missing env vars.
 *  Searches: parent of script dir, then a .claude/skills/ya-wiki/scripts root, then CWD and its parents. */
function loadDotenv(): void {
  const candidates: string[] = [];
  candidates.push(join(dirname(__dirname), ".env"));
  // Project root if scripts are placed at .claude/skills/ya-wiki/scripts/
  candidates.push(
    resolve(__dirname, "..", "..", "..", "..", "..", ".env"),
  );
  candidates.push(join(process.cwd(), ".env"));
  let p = process.cwd();
  for (let i = 0; i < 5; i++) {
    p = dirname(p);
    candidates.push(join(p, ".env"));
  }

  for (const envPath of candidates) {
    if (!existsSync(envPath)) continue;
    let text: string;
    try {
      text = readFileSync(envPath, "utf-8");
    } catch {
      continue;
    }
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const eq = line.indexOf("=");
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim();
      if (key && (!(key in process.env) || !process.env[key])) {
        process.env[key] = val;
      }
    }
    return;
  }
}

loadDotenv();

const VAR_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

function resolveVarRef(value: string | undefined): string {
  if (typeof value !== "string") return "";
  const m = VAR_REF_RE.exec(value);
  if (m && process.env[m[1]]) return process.env[m[1]] as string;
  return value;
}

const WIKI_TOKEN = resolveVarRef(process.env.YANDEX_TOKEN);
const WIKI_ORG_ID = resolveVarRef(process.env.YANDEX_ORG_ID);
const WIKI_CLOUD_ORG_ID = resolveVarRef(process.env.YANDEX_CLOUD_ORG_ID);
const BASE = resolveVarRef(process.env.WIKI_BASE_URL) || "https://api.wiki.yandex.net";
const DOWNLOAD_DIR =
  resolveVarRef(process.env.WIKI_DOWNLOAD_DIR) ||
  join(process.cwd(), "downloads");

process.stderr.write(
  `[ya-wiki] TOKEN=${WIKI_TOKEN ? "yes" : "MISSING"} ` +
    `ORG_ID=${WIKI_ORG_ID || "MISSING"} ` +
    `CLOUD_ORG_ID=${WIKI_CLOUD_ORG_ID || "none"} ` +
    `CWD=${process.cwd()}\n`,
);

// ── HTTP helpers ─────────────────────────────────────────────────────

type Headers = Record<string, string>;

function authHeaders(contentType: string = "application/json"): Headers {
  const h: Headers = {
    Authorization: `OAuth ${WIKI_TOKEN}`,
    "Content-Type": contentType,
  };
  if (WIKI_CLOUD_ORG_ID) h["X-Cloud-Org-Id"] = WIKI_CLOUD_ORG_ID;
  else if (WIKI_ORG_ID) h["X-Org-Id"] = WIKI_ORG_ID;
  return h;
}

function buildUrl(path: string, params?: Record<string, unknown> | null): string {
  const url = new URL(`${BASE}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null) continue;
      url.searchParams.append(k, String(v));
    }
  }
  return url.toString();
}

async function parseBody(r: Response): Promise<unknown> {
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function httpGet(
  path: string,
  params?: Record<string, unknown> | null,
): Promise<[number, unknown]> {
  const r = await fetch(buildUrl(path, params), {
    method: "GET",
    headers: authHeaders(),
  });
  return [r.status, await parseBody(r)];
}

async function httpPost(
  path: string,
  body?: unknown,
  params?: Record<string, unknown> | null,
): Promise<[number, unknown]> {
  const r = await fetch(buildUrl(path, params), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(body ?? {}),
  });
  return [r.status, await parseBody(r)];
}

async function httpPutOctet(
  path: string,
  data: Uint8Array,
  params?: Record<string, unknown> | null,
): Promise<[number, unknown]> {
  // Copy into a plain ArrayBuffer to match fetch's BodyInit (BufferSource
  // requires ArrayBufferView<ArrayBuffer>, not the wider ArrayBufferLike that
  // Node's Buffer/Uint8Array is typed with).
  const ab = new ArrayBuffer(data.byteLength);
  new Uint8Array(ab).set(data);
  const r = await fetch(buildUrl(path, params), {
    method: "PUT",
    headers: authHeaders("application/octet-stream"),
    body: ab,
  });
  return [r.status, await parseBody(r)];
}

async function httpDelete(path: string): Promise<[number, unknown]> {
  const r = await fetch(buildUrl(path), {
    method: "DELETE",
    headers: authHeaders(),
  });
  return [r.status, await parseBody(r)];
}

/** Download a binary file from the Wiki API to local disk. */
async function httpDownload(
  path: string,
  dest: string,
  params?: Record<string, unknown> | null,
): Promise<[number, string | null]> {
  const headers = authHeaders();
  delete headers["Content-Type"];
  const r = await fetch(buildUrl(path, params), {
    method: "GET",
    headers,
    redirect: "follow",
  });
  if (r.status === 200 && r.body) {
    mkdirSync(dirname(dest), { recursive: true });
    // Convert Web ReadableStream → Node stream and pipe to file
    const nodeStream = Readable.fromWeb(r.body as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(nodeStream, createWriteStream(dest));
    return [r.status, null];
  }
  const text = await r.text();
  return [r.status, text];
}

// ── Result types & formatters ────────────────────────────────────────

type TextContent = { type: "text"; text: string };

function ok(data: unknown): TextContent[] {
  if (typeof data === "string") return [{ type: "text", text: data }];
  return [{ type: "text", text: JSON.stringify(data, null, 2) }];
}

function err(status: number | string, text: unknown): TextContent[] {
  const body = typeof text === "string" ? text : JSON.stringify(text);
  return [{ type: "text", text: `Error ${status}: ${body}` }];
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function fmtUser(d: unknown): unknown {
  if (!d) return null;
  if (typeof d === "string") return d;
  if (!isObject(d)) return null;
  return (
    d.username ||
    d.login ||
    d.display ||
    d.id ||
    (isObject(d.identity) ? (d.identity as Record<string, unknown>).uid : undefined)
  );
}

function fmtPage(d: unknown): unknown {
  if (!isObject(d)) return d;
  const result: Record<string, unknown> = {
    id: d.id,
    slug: d.slug,
    title: d.title,
    page_type: d.page_type,
  };
  if (isObject(d.attributes)) {
    const attr = d.attributes;
    result.created_at = attr.created_at;
    result.modified_at = attr.modified_at;
    result.author = fmtUser(attr.author);
    result.lang = attr.lang;
    result.is_readonly = attr.is_readonly;
    result.comments_count = attr.comments_count;
  }
  if (Array.isArray(d.breadcrumbs)) {
    result.breadcrumbs = d.breadcrumbs.map((b) =>
      isObject(b)
        ? { id: b.id, slug: b.slug, title: b.title }
        : b,
    );
  }
  if (d.content !== undefined && d.content !== null) result.content = d.content;
  if (d.redirect) result.redirect = d.redirect;
  return result;
}

function fmtAttachment(d: unknown): unknown {
  if (!isObject(d)) return d;
  return {
    id: d.id,
    name: d.name,
    size: d.size,
    mimetype: d.mimetype,
    created_at: d.created_at,
    author: fmtUser(d.user || d.author),
    download_url: d.download_url,
    check_status: d.check_status,
  };
}

function fmtComment(d: unknown): unknown {
  if (!isObject(d)) return d;
  return {
    id: d.id,
    body: d.body,
    author: fmtUser(d.author),
    created_at: d.created_at,
    is_deleted: d.is_deleted,
    resolved: d.resolved,
    thread_id: d.thread_id,
    parent_id: d.parent_id,
  };
}

function fmtSession(d: unknown): unknown {
  if (!isObject(d)) return d;
  return {
    session_id: d.session_id,
    file_name: d.file_name,
    file_size: d.file_size,
    status: d.status,
    created_at: d.created_at,
    finished_at: d.finished_at,
    storage_type: d.storage_type,
  };
}

// ── Tool definitions ─────────────────────────────────────────────────

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOLS: ToolDef[] = [
  // Pages — read
  {
    name: "page_get",
    description:
      "Get Wiki page by slug. Use 'fields' query (csv) to include extra blocks: attributes, breadcrumbs, content, redirect.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Page slug, e.g. 'users/foo/bar'" },
        fields: {
          type: "string",
          description:
            "CSV list of optional fields to include. Common: 'content,breadcrumbs,attributes'",
        },
        raise_on_redirect: { type: "boolean", default: false },
        revision_id: { type: "integer" },
      },
      required: ["slug"],
    },
  },
  {
    name: "page_get_by_id",
    description: "Get Wiki page by numeric ID.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        fields: { type: "string" },
        raise_on_redirect: { type: "boolean", default: false },
        revision_id: { type: "integer" },
      },
      required: ["page_id"],
    },
  },
  {
    name: "page_get_subpages",
    description:
      "Get descendants (all levels) of a page by ID. Cursor-paginated.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        actuality: { type: "string", description: "'actual' or 'obsolete'" },
        cursor: { type: "string" },
        include_self: { type: "boolean", default: false },
        page_size: { type: "integer", default: 50 },
      },
      required: ["page_id"],
    },
  },
  {
    name: "page_get_subpages_by_slug",
    description:
      "Get descendants (all levels) of a page by slug. Cursor-paginated.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        actuality: { type: "string" },
        cursor: { type: "string" },
        include_self: { type: "boolean", default: false },
        page_size: { type: "integer", default: 50 },
      },
      required: ["slug"],
    },
  },
  {
    name: "page_get_url",
    description: "Build the web URL for a Wiki page from its slug.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },

  // Pages — write
  {
    name: "page_create",
    description: "Create a new Wiki page. Required: title, slug, content.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "1-255 chars" },
        slug: { type: "string" },
        content: { type: "string" },
        is_silent: {
          type: "boolean",
          default: false,
          description: "Don't notify subscribers",
        },
        fields: {
          type: "string",
          description: "CSV of extra fields to return",
        },
      },
      required: ["title", "slug", "content"],
    },
  },
  {
    name: "page_update",
    description: "Update a Wiki page by ID. Updatable: title, content, redirect.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        title: { type: "string" },
        content: { type: "string" },
        redirect: { type: "object", description: "{ page: { id|slug } }" },
        allow_merge: { type: "boolean" },
        is_silent: { type: "boolean" },
      },
      required: ["page_id"],
    },
  },
  {
    name: "page_delete",
    description:
      "Delete a Wiki page by ID. Returns recovery_token for restoration.",
    inputSchema: {
      type: "object",
      properties: { page_id: { type: "integer" } },
      required: ["page_id"],
    },
  },
  {
    name: "page_clone",
    description: "Clone (copy) a Wiki page to a new slug.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        target: { type: "string", description: "Target slug for the new page" },
        title: { type: "string" },
        subscribe_me: { type: "boolean", default: false },
      },
      required: ["page_id", "target"],
    },
  },
  {
    name: "page_append_content",
    description: "Append content to an existing page.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        content: { type: "string", description: "Min length 1" },
        location: {
          type: "string",
          description: "'top' or 'bottom' (default backend behaviour)",
        },
        section_id: { type: "integer" },
        anchor_name: { type: "string" },
      },
      required: ["page_id", "content"],
    },
  },

  // Page resources / dynamic tables
  {
    name: "page_get_grids",
    description: "Get dynamic tables (grids) attached to a Wiki page by ID.",
    inputSchema: {
      type: "object",
      properties: { page_id: { type: "integer" } },
      required: ["page_id"],
    },
  },

  // Attachments
  {
    name: "page_get_attachments",
    description: "List attachments on a Wiki page by ID.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        cursor: { type: "string" },
        page_size: { type: "integer", default: 50 },
      },
      required: ["page_id"],
    },
  },
  {
    name: "attachment_download_by_id",
    description: "Download an attachment by page ID + file ID.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        file_id: { type: "integer" },
        filename: {
          type: "string",
          description: "Save filename (used for local path)",
        },
      },
      required: ["page_id", "file_id", "filename"],
    },
  },
  {
    name: "attachment_download_by_slug",
    description:
      "Download an attachment by slug + filename. Builds the .files/ URL automatically.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        filename: { type: "string" },
        save_as: {
          type: "string",
          description: "Local filename override (default: same as filename)",
        },
      },
      required: ["slug", "filename"],
    },
  },
  {
    name: "page_upload_attachment",
    description:
      "Upload a file as an attachment to a Wiki page (full pipeline: create session → upload → finish → attach).",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        file_path: { type: "string", description: "Absolute local path" },
        filename: {
          type: "string",
          description: "Override filename (default: basename)",
        },
      },
      required: ["page_id", "file_path"],
    },
  },
  {
    name: "attachment_delete",
    description: "Delete an attachment by page ID + file ID.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        file_id: { type: "integer" },
      },
      required: ["page_id", "file_id"],
    },
  },

  // Comments
  {
    name: "page_get_comments",
    description: "List comments on a Wiki page.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        cursor: { type: "string" },
        order_direction: {
          type: "string",
          description: "'asc' or 'desc' (default 'asc')",
        },
        page_size: { type: "integer", default: 50 },
        status_filter: {
          type: "string",
          description: "'resolved' or 'unresolved'",
        },
      },
      required: ["page_id"],
    },
  },
  {
    name: "page_add_comment",
    description: "Add a comment to a Wiki page. Body is the comment text.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        body: { type: "string" },
        inline_text: { type: "string" },
        parent_id: {
          type: "integer",
          description: "ID of parent comment for replies",
        },
        thread_id: { type: "integer" },
      },
      required: ["page_id", "body"],
    },
  },
  {
    name: "comment_delete",
    description: "Delete a comment from a Wiki page.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        comment_id: { type: "integer" },
      },
      required: ["page_id", "comment_id"],
    },
  },
  {
    name: "page_get_comment_thread",
    description: "Get a comment thread on a Wiki page.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        thread_id: { type: "integer" },
        cursor: { type: "string" },
        page_size: { type: "integer", default: 50 },
      },
      required: ["page_id", "thread_id"],
    },
  },

  // Users
  {
    name: "users_get_current",
    description:
      "Get info about the current authenticated user (doctor probe).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_myself",
    description: "Alias for users_get_current.",
    inputSchema: { type: "object", properties: {} },
  },

  // Upload sessions (low-level — page_upload_attachment uses these internally)
  {
    name: "upload_session_create",
    description: "Create an upload session for a file.",
    inputSchema: {
      type: "object",
      properties: {
        file_name: { type: "string" },
        file_size: { type: "integer" },
      },
      required: ["file_name", "file_size"],
    },
  },
  {
    name: "upload_session_get",
    description: "Get info about an upload session.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" } },
      required: ["session_id"],
    },
  },
  {
    name: "upload_session_finish",
    description: "Finish (complete) an upload session.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" } },
      required: ["session_id"],
    },
  },
  {
    name: "upload_session_abort",
    description: "Abort an upload session.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" } },
      required: ["session_id"],
    },
  },

  // Operations
  {
    name: "operation_get",
    description: "Get status of an async operation (clone/restore/etc).",
    inputSchema: {
      type: "object",
      properties: { operation_id: { type: "string" } },
      required: ["operation_id"],
    },
  },

  // Restoration
  {
    name: "page_restore",
    description: "Restore a deleted Wiki page using its recovery_token.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "integer" },
        recovery_token: { type: "string" },
      },
      required: ["page_id", "recovery_token"],
    },
  },
];

// ── Tool dispatch ────────────────────────────────────────────────────

type Args = Record<string, any>;

function pickDefined(
  src: Args,
  keys: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (src[k] !== undefined && src[k] !== null) out[k] = src[k];
  }
  return out;
}

async function dispatch(name: string, a: Args): Promise<TextContent[]> {
  // ── Pages: read ─────────────────────────────────────────
  if (name === "page_get") {
    const params: Record<string, unknown> = { slug: a.slug };
    if (a.fields) params.fields = a.fields;
    if (a.raise_on_redirect) params.raise_on_redirect = "true";
    if (a.revision_id !== undefined && a.revision_id !== null)
      params.revision_id = a.revision_id;
    const [st, data] = await httpGet("/v1/pages", params);
    if (st !== 200) return err(st, data);
    return ok(fmtPage(data));
  }

  if (name === "page_get_by_id") {
    const params: Record<string, unknown> = {};
    if (a.fields) params.fields = a.fields;
    if (a.raise_on_redirect) params.raise_on_redirect = "true";
    if (a.revision_id !== undefined && a.revision_id !== null)
      params.revision_id = a.revision_id;
    const [st, data] = await httpGet(
      `/v1/pages/${a.page_id}`,
      Object.keys(params).length ? params : null,
    );
    if (st !== 200) return err(st, data);
    return ok(fmtPage(data));
  }

  if (name === "page_get_subpages") {
    const params = pickDefined(a, [
      "actuality",
      "cursor",
      "include_self",
      "page_size",
    ]);
    const [st, data] = await httpGet(
      `/v1/pages/${a.page_id}/descendants`,
      Object.keys(params).length ? params : null,
    );
    if (st !== 200) return err(st, data);
    if (isObject(data)) {
      const results = Array.isArray(data.results) ? data.results : [];
      return ok({
        results: results.map((p: unknown) => fmtPage(p)),
        next_cursor: data.next_cursor,
        prev_cursor: data.prev_cursor,
      });
    }
    return ok(data);
  }

  if (name === "page_get_subpages_by_slug") {
    const params: Record<string, unknown> = { slug: a.slug };
    for (const k of ["actuality", "cursor", "include_self", "page_size"]) {
      if (a[k] !== undefined && a[k] !== null) params[k] = a[k];
    }
    const [st, data] = await httpGet("/v1/pages/descendants", params);
    if (st !== 200) return err(st, data);
    if (isObject(data)) {
      const results = Array.isArray(data.results) ? data.results : [];
      return ok({
        results: results.map((p: unknown) => fmtPage(p)),
        next_cursor: data.next_cursor,
        prev_cursor: data.prev_cursor,
      });
    }
    return ok(data);
  }

  if (name === "page_get_url") {
    const slug = String(a.slug).replace(/^\/+|\/+$/g, "");
    return ok(`https://wiki.yandex.ru/${slug}`);
  }

  // ── Pages: write ────────────────────────────────────────
  if (name === "page_create") {
    const body: Record<string, unknown> = {
      title: a.title,
      slug: a.slug,
      content: a.content,
    };
    const params: Record<string, unknown> = {};
    if (a.is_silent) params.is_silent = "true";
    if (a.fields) params.fields = a.fields;
    const [st, data] = await httpPost(
      "/v1/pages",
      body,
      Object.keys(params).length ? params : null,
    );
    if (st !== 200 && st !== 201) return err(st, data);
    return ok(fmtPage(data));
  }

  if (name === "page_update") {
    const body: Record<string, unknown> = {};
    for (const k of [
      "title",
      "content",
      "redirect",
      "allow_merge",
      "is_silent",
    ]) {
      if (a[k] !== undefined && a[k] !== null) body[k] = a[k];
    }
    if (Object.keys(body).length === 0) return err(400, "No fields to update");
    const [st, data] = await httpPost(`/v1/pages/${a.page_id}`, body);
    if (st !== 200 && st !== 201) return err(st, data);
    return ok(isObject(data) ? fmtPage(data) : data);
  }

  if (name === "page_delete") {
    const [st, data] = await httpDelete(`/v1/pages/${a.page_id}`);
    if (st !== 200 && st !== 204) return err(st, data);
    const token = isObject(data) ? data.recovery_token : null;
    return ok({ deleted: a.page_id, recovery_token: token });
  }

  if (name === "page_clone") {
    const body: Record<string, unknown> = { target: a.target };
    if (a.title) body.title = a.title;
    if (a.subscribe_me !== undefined && a.subscribe_me !== null)
      body.subscribe_me = a.subscribe_me;
    const [st, data] = await httpPost(`/v1/pages/${a.page_id}/clone`, body);
    if (st !== 200 && st !== 201 && st !== 202) return err(st, data);
    return ok(data);
  }

  if (name === "page_append_content") {
    const body: Record<string, unknown> = { content: a.content };
    if (a.location) body.body = { location: a.location };
    if (a.section_id !== undefined && a.section_id !== null)
      body.section = { id: a.section_id };
    if (a.anchor_name) body.anchor = { name: a.anchor_name };
    const [st, data] = await httpPost(
      `/v1/pages/${a.page_id}/append-content`,
      body,
    );
    if (st !== 200 && st !== 201) return err(st, data);
    return ok(data);
  }

  // ── Page resources / grids ──────────────────────────────
  if (name === "page_get_grids") {
    const [st, data] = await httpGet(`/v1/pages/${a.page_id}/grids`);
    if (st !== 200) return err(st, data);
    return ok(data);
  }

  // ── Attachments ─────────────────────────────────────────
  if (name === "page_get_attachments") {
    const params = pickDefined(a, ["cursor", "page_size"]);
    const [st, data] = await httpGet(
      `/v1/pages/${a.page_id}/attachments`,
      Object.keys(params).length ? params : null,
    );
    if (st !== 200) return err(st, data);
    if (isObject(data)) {
      const results = Array.isArray(data.results) ? data.results : [];
      return ok({
        results: results.map((x: unknown) => fmtAttachment(x)),
        next_cursor: data.next_cursor,
        prev_cursor: data.prev_cursor,
      });
    }
    return ok(data);
  }

  if (name === "attachment_download_by_id") {
    const dest = join(DOWNLOAD_DIR, String(a.page_id), a.filename);
    const [st, errText] = await httpDownload(
      `/v1/pages/${a.page_id}/attachments/${a.file_id}/download`,
      dest,
    );
    if (st !== 200)
      return err(st, errText || `Download failed for file ${a.file_id}`);
    const size = statSync(dest).size;
    return ok({ downloaded: dest, size, name: a.filename });
  }

  if (name === "attachment_download_by_slug") {
    const slug = String(a.slug).replace(/^\/+|\/+$/g, "");
    const filename: string = a.filename;
    const saveAs: string = a.save_as || filename;
    const urlParam = `${slug}/.files/${filename}`;
    const params = { url: urlParam, download: "true" };
    const dest = join(DOWNLOAD_DIR, slug, saveAs);
    const [st, errText] = await httpDownload(
      "/v1/pages/attachments/download_by_url",
      dest,
      params,
    );
    if (st !== 200)
      return err(st, errText || `Download failed for ${urlParam}`);
    const size = statSync(dest).size;
    return ok({ downloaded: dest, size, name: saveAs });
  }

  if (name === "page_upload_attachment") {
    return uploadPipeline(a.page_id, a.file_path, a.filename);
  }

  if (name === "attachment_delete") {
    const [st, data] = await httpDelete(
      `/v1/pages/${a.page_id}/attachments/${a.file_id}`,
    );
    if (st !== 200 && st !== 204) return err(st, data);
    return ok({ deleted: a.file_id, page_id: a.page_id });
  }

  // ── Comments ────────────────────────────────────────────
  if (name === "page_get_comments") {
    const params = pickDefined(a, [
      "cursor",
      "order_direction",
      "page_size",
      "status_filter",
    ]);
    const [st, data] = await httpGet(
      `/v1/pages/${a.page_id}/comments`,
      Object.keys(params).length ? params : null,
    );
    if (st !== 200) return err(st, data);
    if (isObject(data)) {
      const results = Array.isArray(data.results) ? data.results : [];
      return ok({
        results: results.map((c: unknown) => fmtComment(c)),
        next_cursor: data.next_cursor,
        prev_cursor: data.prev_cursor,
      });
    }
    return ok(data);
  }

  if (name === "page_add_comment") {
    const body: Record<string, unknown> = { body: a.body };
    for (const k of ["inline_text", "parent_id", "thread_id"]) {
      if (a[k] !== undefined && a[k] !== null) body[k] = a[k];
    }
    const [st, data] = await httpPost(
      `/v1/pages/${a.page_id}/comments`,
      body,
    );
    if (st !== 200 && st !== 201) return err(st, data);
    return ok(isObject(data) ? fmtComment(data) : data);
  }

  if (name === "comment_delete") {
    const [st, data] = await httpDelete(
      `/v1/pages/${a.page_id}/comments/${a.comment_id}`,
    );
    if (st !== 200 && st !== 204) return err(st, data);
    return ok({
      deleted: a.comment_id,
      page_id: a.page_id,
      result: data,
    });
  }

  if (name === "page_get_comment_thread") {
    const params = pickDefined(a, ["cursor", "page_size"]);
    const [st, data] = await httpGet(
      `/v1/pages/${a.page_id}/comments/${a.thread_id}/thread`,
      Object.keys(params).length ? params : null,
    );
    if (st !== 200) return err(st, data);
    if (isObject(data)) {
      const results = Array.isArray(data.results) ? data.results : [];
      return ok({
        results: results.map((c: unknown) => fmtComment(c)),
        next_cursor: data.next_cursor,
        prev_cursor: data.prev_cursor,
      });
    }
    return ok(data);
  }

  // ── Users ───────────────────────────────────────────────
  if (name === "users_get_current" || name === "get_myself") {
    const [st, data] = await httpGet("/v1/users/me");
    if (st !== 200) return err(st, data);
    const ident = isObject(data) && isObject(data.identity) ? data.identity : {};
    const org = isObject(data) && isObject(data.org) ? data.org : {};
    return ok({
      username: isObject(data) ? data.username : undefined,
      home_cluster: isObject(data) ? data.home_cluster : undefined,
      uid: (ident as Record<string, unknown>).uid,
      cloud_uid: (ident as Record<string, unknown>).cloud_uid,
      dir_id: (org as Record<string, unknown>).dir_id,
      collab_id: (org as Record<string, unknown>).collab_id,
    });
  }

  // ── Upload sessions ─────────────────────────────────────
  if (name === "upload_session_create") {
    const body = { file_name: a.file_name, file_size: a.file_size };
    const [st, data] = await httpPost("/v1/upload_sessions", body);
    if (st !== 200 && st !== 201) return err(st, data);
    return ok(fmtSession(data));
  }

  if (name === "upload_session_get") {
    const [st, data] = await httpGet(`/v1/upload_sessions/${a.session_id}`);
    if (st !== 200) return err(st, data);
    return ok(isObject(data) ? fmtSession(data) : data);
  }

  if (name === "upload_session_finish") {
    const [st, data] = await httpPost(
      `/v1/upload_sessions/${a.session_id}/finish`,
    );
    if (st !== 200 && st !== 201) return err(st, data);
    return ok(isObject(data) ? fmtSession(data) : data);
  }

  if (name === "upload_session_abort") {
    const [st, data] = await httpPost(
      `/v1/upload_sessions/${a.session_id}/abort`,
    );
    if (st !== 200 && st !== 201 && st !== 204) return err(st, data);
    return ok({ aborted: a.session_id });
  }

  // ── Operations ──────────────────────────────────────────
  if (name === "operation_get") {
    const [st, data] = await httpGet(`/v1/operations/${a.operation_id}`);
    if (st !== 200) return err(st, data);
    return ok(data);
  }

  // ── Restoration ─────────────────────────────────────────
  if (name === "page_restore") {
    const params = { recovery_token: a.recovery_token };
    const [st, data] = await httpPost(
      `/v1/pages/${a.page_id}/restore`,
      null,
      params,
    );
    if (st !== 200 && st !== 201) return err(st, data);
    return ok(data);
  }

  return [{ type: "text", text: `Unknown tool: ${name}` }];
}

// ── Upload pipeline (4 steps wrapped) ────────────────────────────────

// Wiki API multipart spec: parts 5–16 MB except last. For one-shot upload of
// small files we send the whole file as part 1 (no minimum part size on the
// last part).
const PART_SIZE = 8 * 1024 * 1024;

async function uploadPipeline(
  pageId: number,
  filePath: string,
  filename?: string,
): Promise<TextContent[]> {
  if (!existsSync(filePath)) return err(404, `File not found: ${filePath}`);
  let st0;
  try {
    st0 = statSync(filePath);
  } catch (e) {
    return err(500, `stat error: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!st0.isFile()) return err(400, `Not a regular file: ${filePath}`);

  const fname = filename || basename(filePath);
  const fsize = st0.size;

  // 1. Create upload session
  const [st, sessRaw] = await httpPost("/v1/upload_sessions", {
    file_name: fname,
    file_size: fsize,
  });
  if ((st !== 200 && st !== 201) || !isObject(sessRaw)) return err(st, sessRaw);
  const sess = sessRaw;
  const sessionId = sess.session_id as string | undefined;
  if (!sessionId)
    return err(500, `upload session created without session_id: ${JSON.stringify(sess)}`);

  // 2. Upload parts (single part for files ≤ PART_SIZE)
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch (e) {
    return err(500, `read error: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    let partNumber = 1;
    let totalRead = 0;
    if (fsize === 0) {
      // empty file: still send a single empty part
      const [pst, ppayload] = await httpPutOctet(
        `/v1/upload_sessions/${sessionId}/upload_part`,
        Buffer.alloc(0),
        { part_number: 1 },
      );
      if (pst !== 200 && pst !== 201 && pst !== 204) return err(pst, ppayload);
    } else {
      const buf = Buffer.allocUnsafe(PART_SIZE);
      while (totalRead < fsize) {
        const n = readSync(fd, buf, 0, PART_SIZE, totalRead);
        if (n <= 0) break;
        const chunk = n === PART_SIZE ? Buffer.from(buf) : Buffer.from(buf.subarray(0, n));
        const [pst, ppayload] = await httpPutOctet(
          `/v1/upload_sessions/${sessionId}/upload_part`,
          chunk,
          { part_number: partNumber },
        );
        if (pst !== 200 && pst !== 201 && pst !== 204) return err(pst, ppayload);
        partNumber += 1;
        totalRead += n;
      }
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }

  // 3. Finish session
  {
    const [fst, fin] = await httpPost(
      `/v1/upload_sessions/${sessionId}/finish`,
    );
    if (fst !== 200 && fst !== 201) return err(fst, fin);
  }

  // 4. Attach to page
  const [ast, att] = await httpPost(`/v1/pages/${pageId}/attachments`, {
    upload_sessions: [sessionId],
  });
  if (ast !== 200 && ast !== 201) return err(ast, att);
  if (isObject(att) && Array.isArray(att.results)) {
    return ok({
      uploaded: fname,
      size: fsize,
      session_id: sessionId,
      attachments: att.results.map((x: unknown) => fmtAttachment(x)),
    });
  }
  return ok({
    uploaded: fname,
    size: fsize,
    session_id: sessionId,
    result: att,
  });
}

// ── MCP server wiring ────────────────────────────────────────────────

async function runMcp(): Promise<void> {
  const server = new Server(
    { name: "ya-wiki", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Args;
    try {
      const content = await dispatch(name, args);
      return { content };
    } catch (exc) {
      const msg = exc instanceof Error ? exc.message : String(exc);
      return { content: [{ type: "text", text: `Error: ${msg}` }] };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// ── CLI entry point ──────────────────────────────────────────────────

function printHelp(): void {
  process.stdout.write(
    "Yandex Wiki CLI + MCP server.\n\n" +
      "Usage:\n" +
      "  node server.js <tool_name> '<json_args>'\n" +
      "  node server.js list-tools\n" +
      "  node server.js                    # run as stdio MCP server\n\n" +
      "Available tools (call: node server.js <tool> '<json_args>'):\n",
  );
  for (const t of TOOLS) process.stdout.write(`  ${t.name}\n`);
}

async function runCli(argv: string[]): Promise<void> {
  if (!argv.length || argv[0] === "-h" || argv[0] === "--help") {
    printHelp();
    process.exit(0);
  }

  if (argv[0] === "list-tools") {
    for (const t of TOOLS) {
      const name = t.name.padEnd(35, " ");
      process.stdout.write(`${name} ${t.description}\n`);
    }
    process.exit(0);
  }

  const tool = argv[0];
  const argsJson = argv.length > 1 ? argv[1] : "{}";

  if (
    argsJson.startsWith("--") ||
    argv.slice(1).some((x) => x.startsWith("--"))
  ) {
    process.stderr.write(
      `Error: argparse-style flags не поддерживаются. Параметры передаются JSON-строкой.\n\n` +
        `❌ НЕ ТАК:\n` +
        `  node server.js ${tool} --slug team/handbook\n` +
        `  node server.js ${tool} --page_id 123 --content 'X'\n\n` +
        `✓ ПРАВИЛЬНО (JSON позиционным аргументом):\n` +
        `  node server.js ${tool} '{"slug":"team/handbook","fields":"content"}'\n` +
        `  node server.js page_update '{"page_id":123,"content":"X"}'\n\n` +
        `См. .claude/docs/orchestrator/skills-rules.md §«Нотация вызовов».\n`,
    );
    process.exit(1);
  }

  let args: Args;
  try {
    args = argsJson ? JSON.parse(argsJson) : {};
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(
      `Error: invalid JSON in args — ${msg}\n\n` +
        `Параметры скрипту передаются ОДНОЙ JSON-строкой вторым аргументом:\n` +
        `  node server.js ${tool} '{"slug":"team/handbook"}'\n`,
    );
    process.exit(1);
  }

  if (!WIKI_TOKEN) {
    process.stderr.write(
      "Error: YANDEX_TOKEN not set. Fill it in .env (see config/README.md)\n",
    );
    process.exit(2);
  }

  let result: TextContent[];
  try {
    result = await dispatch(tool, args);
  } catch (exc) {
    const msg = exc instanceof Error ? exc.message : String(exc);
    result = [{ type: "text", text: `Error: ${msg}` }];
  }
  for (const tc of result) process.stdout.write(`${tc.text}\n`);
}

// ── Bootstrap ────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
if (argv.length > 0) {
  runCli(argv).catch((e) => {
    process.stderr.write(`Fatal: ${e instanceof Error ? e.stack || e.message : String(e)}\n`);
    process.exit(1);
  });
} else {
  runMcp().catch((e) => {
    process.stderr.write(`Fatal: ${e instanceof Error ? e.stack || e.message : String(e)}\n`);
    process.exit(1);
  });
}
