import {
  amadeusExec,
  amadeusList,
  amadeusRead,
  amadeusSearch,
  amadeusStatus,
  amadeusWrite,
} from "./core.mjs";

function toToolResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

function wrap(fn) {
  return async (_toolCallId, rawParams) => {
    try {
      const result = await fn(rawParams && typeof rawParams === "object" ? rawParams : {});
      return toToolResult(result);
    } catch (err) {
      return toToolResult({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

export default {
  id: "amadeus-bridge",
  name: "Amadeus workspace bridge",
  register(api) {
    api.registerTool(
      (ctx) => ({
        name: "amadeus_status",
        label: "Amadeus Status",
        description:
          "Check whether the current user's desktop PC is connected via Amadeus, what folder is mounted, and which PCs are paired.",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        execute: wrap(() => amadeusStatus(ctx.sessionKey)),
      }),
      { name: "amadeus_status" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_list",
        label: "Amadeus List Files",
        description:
          "List files and folders inside the user's connected Amadeus desktop project folder.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Relative path inside the project root (default '.').",
            },
            depth: {
              type: "integer",
              minimum: 1,
              maximum: 5,
              description: "Directory traversal depth (1-5, default 2).",
            },
          },
          additionalProperties: false,
        },
        execute: wrap((params) => amadeusList(ctx.sessionKey, params)),
      }),
      { name: "amadeus_list" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_read",
        label: "Amadeus Read File",
        description:
          "Read a UTF-8 text file from the user's connected Amadeus desktop project folder (up to 400 lines per call).",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Relative path to the file inside the project root.",
            },
            startLine: {
              type: "integer",
              minimum: 1,
              description: "1-based start line (default 1).",
            },
            endLine: {
              type: "integer",
              minimum: 1,
              description: "1-based inclusive end line.",
            },
          },
          required: ["path"],
          additionalProperties: false,
        },
        execute: wrap((params) => amadeusRead(ctx.sessionKey, params)),
      }),
      { name: "amadeus_read" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_write",
        label: "Amadeus Write/Edit File",
        description:
          "Create, overwrite (mode='write'), or patch (mode='replace') a UTF-8 text file inside the user's connected Amadeus desktop project folder.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Relative path to the file inside the project root.",
            },
            mode: {
              type: "string",
              enum: ["write", "replace"],
              description: "'write' creates/overwrites the file; 'replace' replaces an exact target snippet.",
            },
            content: {
              type: "string",
              description: "Full file content (required when mode='write').",
            },
            target: {
              type: "string",
              description: "Exact substring to replace (required when mode='replace').",
            },
            replacement: {
              type: "string",
              description: "Replacement substring (required when mode='replace').",
            },
            replaceAll: {
              type: "boolean",
              description: "Replace all occurrences in mode='replace' (default false).",
            },
          },
          required: ["path", "mode"],
          additionalProperties: false,
        },
        execute: wrap((params) => amadeusWrite(ctx.sessionKey, params)),
      }),
      { name: "amadeus_write" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_search",
        label: "Amadeus Search Files",
        description:
          "Case-insensitive search for text or filenames inside the user's connected Amadeus desktop project folder.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Substring to search for.",
            },
            path: {
              type: "string",
              description: "Optional relative subdirectory to restrict search.",
            },
          },
          required: ["query"],
          additionalProperties: false,
        },
        execute: wrap((params) => amadeusSearch(ctx.sessionKey, params)),
      }),
      { name: "amadeus_search" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_exec",
        label: "Amadeus Run Shell Command",
        description:
          "Run a command in the user's connected Amadeus project root on their PC (PowerShell on Windows, /bin/zsh -f -c on macOS). The user reviews/approves commands on their PC.",
        parameters: {
          type: "object",
          properties: {
            command: {
              type: "string",
              description: "Command string to execute in the attached project folder.",
            },
          },
          required: ["command"],
          additionalProperties: false,
        },
        execute: wrap((params) => amadeusExec(ctx.sessionKey, params)),
      }),
      { name: "amadeus_exec" }
    );
  },
};
