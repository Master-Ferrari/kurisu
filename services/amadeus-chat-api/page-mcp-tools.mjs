export const PAGE_TOOLS = [
  {
    name: "read_pages_guide",
    description:
      "Read the guide for Amadeus Web Pages: URL format /<username>/<pagename>, immutable publication id, single-file HTML format, optional window.amadeus.auth Telegram widget, personal SQLite API (window.amadeus.db), access levels, and row-level SQL trigger recipes using amadeus_user_id().",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_pages",
    description:
      "List all web pages owned by the current user with their immutable id, slug (pagename), title, url, published status, access settings, approved users, HTML size, and SQLite DB size. Always use the returned id as the primary identifier for subsequent updates.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "read_page",
    description: "Read metadata and full single-file HTML of a web page by its immutable id (preferred) or slug.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "Immutable page id from list_pages / publish_page (preferred)." },
        slug: { type: "string", description: "Optional fallback pagename if id is unknown." },
      },
    },
  },
  {
    name: "publish_page",
    description:
      "Publish a new single-file HTML web page at /<username>/<slug> (returns immutable id and public url), or update and publish an existing page when id is provided. Max 4 MiB single-file HTML.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["html"],
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "Omit for a new page; pass existing immutable id to update and publish." },
        slug: { type: "string", description: "URL pagename (1-64 chars: a-z, 0-9, -, _). Required for new pages." },
        title: { type: "string", description: "Optional display title (max 120 chars)." },
        html: { type: "string", description: "Complete self-contained single-file HTML document (max 4 MiB)." },
        published: { type: "boolean", description: "Default true. Pass false to save unpublished." },
        viewAccess: {
          enum: ["public", "amadeus", "approved", "owner"],
          description: "Who can view the page (default public). Restricted modes hide HTML behind Telegram login gate.",
        },
        sqlEnabled: { type: "boolean", description: "Enable personal SQLite database for this page (default false)." },
        sqlWriteAccess: {
          enum: ["owner", "approved", "amadeus", "public"],
          description: "Who can write (DML) to SQLite when enabled (default owner). Only owner gets DDL.",
        },
        approvedUsers: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of approved Telegram @usernames or numeric IDs.",
        },
      },
    },
  },
  {
    name: "update_page",
    description:
      "Update an existing web page by its immutable id. Supply only the fields you want to change (html, slug, title, published, viewAccess, sqlEnabled, sqlWriteAccess, approvedUsers).",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "Immutable page id." },
        slug: { type: "string", description: "New URL pagename." },
        title: { type: "string", description: "New display title." },
        html: { type: "string", description: "New full single-file HTML content." },
        published: { type: "boolean", description: "Publish (true) or unpublish (false)." },
        viewAccess: { enum: ["public", "amadeus", "approved", "owner"] },
        sqlEnabled: { type: "boolean" },
        sqlWriteAccess: { enum: ["owner", "approved", "amadeus", "public"] },
        approvedUsers: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "unpublish_page",
    description:
      "Unpublish a web page by its immutable id so its public URL returns 404 while keeping its HTML and SQLite database intact.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "Immutable page id." },
      },
    },
  },
  {
    name: "delete_page",
    description: "Permanently delete a web page and its personal SQLite database by its immutable id.",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "Immutable page id." },
      },
    },
  },
  {
    name: "page_sql",
    description:
      "Run SQL (single statement or atomic statements batch) against a page's personal SQLite database by immutable id with owner DDL+DML privileges. Ideal for initializing tables, CHECK constraints, and row-protection triggers using amadeus_user_id()/amadeus_username()/amadeus_is_owner().",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "Immutable page id." },
        sql: { type: "string", description: "Single parameterized SQL statement." },
        params: { type: "array", items: {}, description: "Optional bound parameters for sql." },
        statements: {
          type: "array",
          description: "Optional batch of up to 32 { sql, params? } statements executed in one transaction.",
          items: {
            type: "object",
            required: ["sql"],
            additionalProperties: false,
            properties: {
              sql: { type: "string" },
              params: { type: "array", items: {} },
            },
          },
        },
      },
    },
  },
];

export const PAGE_TOOL_NAMES = new Set([
  "list_pages",
  "read_page",
  "publish_page",
  "update_page",
  "unpublish_page",
  "delete_page",
  "page_sql",
]);
