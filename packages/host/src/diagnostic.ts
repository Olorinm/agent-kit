import { createHash } from "node:crypto";

type Diagnostic = {
  category: "mcp" | "plugin" | "auth" | "runtime";
  code: "timeout" | "method_not_found" | "warning" | "error" | "mcp_startup_failed" | "mcp_call_failed";
  source: string;
  timestamp: string;
  server?: string;
};

// Keep the category first for existing client.onDiagnostic subscribers.
export type DiagnosticHandler = (category: string, details: Diagnostic) => void;

const publicServers = new Set(["node_repl", "cua_repl", "codex_apps", "codex_app", "agent_host"]);
function serverLabel(value: unknown) {
  if (typeof value !== "string" || !value) return {};
  // Private registrations can include URLs, user names or credentials.
  return { server: publicServers.has(value) ? value : "mcp-" + createHash("sha256").update(value).digest("hex").slice(0, 12) };
}

export function mcpFailure(code: "mcp_startup_failed" | "mcp_call_failed", server: unknown): Diagnostic {
  return { category: "mcp", code, source: code === "mcp_startup_failed" ? "mcpServer/startupStatus/updated" : "item/completed",
    timestamp: new Date().toISOString(), ...serverLabel(server) };
}

const sources = new Set(["codex_mcp", "codex_skills", "codex_core", "codex_app_server",
  "codex_models_manager", "codex_rmcp_client", "rmcp"]);

function classify(line: string): Diagnostic | undefined {
  const clean = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
  if (!clean) return;
  let message = clean, target = "", level = "";
  if (clean.startsWith("{")) {
    try {
      const row = JSON.parse(clean);
      level = typeof row.level === "string" ? row.level : "";
      target = typeof row.target === "string" ? row.target : "";
      message = typeof row.message === "string" ? row.message :
        typeof row.fields?.message === "string" ? row.fields.message : "";
    } catch { return; }
  } else {
    // Rust tracing places spans (including auth_mcp and mcp.runtime_config) before
    // the target. Only the final target and the message describe this record.
    const prefix = /^(?:\d{4}-\d\d-\d\dT\S+\s+)?\[?(trace|debug|info|warn(?:ing)?|error|fatal)\b\]?:?\s*/i.exec(clean);
    level = prefix?.[1] ?? "";
    message = clean.slice(prefix?.[0].length ?? 0);
    const module = /(?:^|\s|}:)((?:codex_\w+|rmcp)(?:::\w+)*):\s+/.exec(message);
    if (module) {
      target = module[1]!;
      message = message.slice(module.index + module[0].length);
    } else {
      const separator = message.indexOf(": ");
      if (separator >= 0 && /[{}]|\bmcp\.runtime_config\b/.test(message.slice(0, separator)))
        message = message.slice(separator + 2);
    }
  }
  if (level ? !/^(warn(?:ing)?|error|failed|fatal)$/i.test(level) : !/\b(warn(?:ing)?|error|failed|fatal)\b/i.test(message)) return;
  const root = target.split("::", 1)[0] ?? "";
  const source = sources.has(root) ? root : "stderr";
  const category = /^(codex_mcp|codex_rmcp_client|rmcp)$/.test(source) || /\bmcp\b(?!\.\w)/i.test(message) ? "mcp" :
    source === "codex_skills" || /\b(plugin|extension)\b/i.test(message) ? "plugin" :
    /\b(auth|login|credential)\b/i.test(message) ? "auth" : "runtime";
  const code = /\b(?:timed out|timeout)\b/i.test(message) ? "timeout" :
    /-32601\b/.test(message) && category === "mcp" ? "method_not_found" :
    /^warn/i.test(level || message) ? "warning" : "error";
  const name = category === "mcp" && /\bmcp server\s+['"`]?([\w-]+)/i.exec(message)?.[1];
  return { category, code, source, timestamp: new Date().toISOString(),
    ...(name && publicServers.has(name) ? { server: name } : {}) };
}

/** Bound both pending text and per-run cardinality. Never forward stderr text. */
export function diagnosticObserver(report: DiagnosticHandler) {
  const seen = new Set<string>();
  let tail = "", overflow = false;
  const consume = (part: string, complete: boolean) => {
    if (tail.length + part.length > 8192) overflow = true;
    if (!overflow) tail += part;
    if (!complete) return;
    const info = overflow || seen.size >= 16 ? undefined : classify(tail);
    tail = "";
    overflow = false;
    if (!info) return;
    const key = [info.category, info.source, info.code, info.server].join("/");
    if (seen.has(key)) return;
    seen.add(key);
    report(info.category, info);
  };
  const observe = (chunk: string) => {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      consume(chunk.slice(start, end), true);
      start = end + 1;
    }
    consume(chunk.slice(start), false);
  };
  return Object.assign(observe, { flush: () => consume("", true) });
}
