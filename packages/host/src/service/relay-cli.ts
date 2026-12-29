#!/usr/bin/env node
/**
 * Runs a connector CLI command through the Agent Host, e.g. `agent-host-relay gws gmail +triage`.
 * Installed in the sandbox under the CLI's own name. Credentials and approvals stay with the
 * product: this client only forwards the arguments of the shell command that invoked it.
 */
import { relayIdentity } from "./relay-session.js";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

// The connector exposes `<connection>__<prefix>_read` and `<connection>__<prefix>_write`.
const prefixes: Record<string, string> = { gws: "gws", "lark-cli": "cli", "mau-mail": "mail" };


type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const fail = (message: string, code = 2): never => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};

async function relay(url: string, tool: string, input: Json): Promise<unknown> {
  const response = await fetch(new URL("/v1/relay", url), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...relayIdentity(process.env), tool, input }),
  });
  const body = await response.json().catch(() => ({})) as { result?: { success?: boolean; contentItems?: Array<{ text?: string }> }; error?: string };
  if (!response.ok) fail(`relay refused: ${body.error ?? response.status}`);
  if (!body.result?.success) fail(body.result?.contentItems?.map(item => item.text).join(" ") || "connector call failed", 1);
  const text = body.result?.contentItems?.map((item) => item.text ?? "").join("") ?? "";
  try { return JSON.parse(text); } catch { return text; }
}

function print(outcome: unknown): number {
  const value = outcome as { status?: string; error?: string; result?: unknown; detail?: unknown } | string;
  if (typeof value === "string") { process.stdout.write(value.endsWith("\n") ? value : `${value}\n`); return 0; }
  if (value?.status && value.status !== "completed") {
    process.stderr.write(`${value.error ?? value.status}${value.detail ? ` ${JSON.stringify(value.detail)}` : ""}\n`);
    return 1;
  }
  const result = (value?.result ?? value) as { output?: unknown; attachments?: unknown } | undefined;
  const output = typeof result?.output === "string" ? result.output : JSON.stringify(result, null, 2);
  process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
  if (Array.isArray(result?.attachments) && result.attachments.length)
    process.stderr.write(`attachments: ${JSON.stringify(result.attachments)}\n`);
  return 0;
}

type Account = { id: string; kind: string; email?: string };
type Outcome = { status: string; error?: string; result?: Record<string, Json> };
type Call = (tool: string, args: Record<string, Json>) => Promise<Outcome>;

function mailOptions(argv: string[]) {
  const options: Record<string, Json> = {};
  while (argv.length) {
    const option = argv.shift()!;
    if (option === "--unread") options.unread = true;
    else if (option === "--stdin") options.text = readFileSync(0, "utf8");
    else {
      if (!/^--(text|body|to|cc|from|subject|limit|folder|destination|inReplyTo|references)$/.test(option) || !argv.length) fail("Unknown or incomplete mail option");
      const value = argv.shift()!;
      const key = option === "--body" ? "text" : option.slice(2);
      if (["to","cc","references"].includes(key)) {
        const values = [options[key] ?? [], ...value.split(",").map(v => v.trim())].flat() as string[];
        options[key] = values.length === 1 && key !== "references" ? values[0]! : values;
      } else options[key] = option === "--limit" ? Number(value) : value;
    }
  }
  return options;
}
async function mail(call: Call, account: Account, action: string, argv: string[]) {
  const qualify = (item: Json) => item && typeof item === "object" && !Array.isArray(item) && typeof item.id === "string"
    ? { ...item, id: account.id + ":" + item.id } : item;
  if (action === "folders" && !argv.length) return call("list_folders", {});
  if (action === "draft") return call("save_draft", mailOptions(argv));
  if (action === "search") {
    const out = await call("search_inbox", mailOptions(argv));
    if (Array.isArray(out.result?.messages)) out.result.messages = out.result.messages.map(qualify);
    return out;
  }
  if (action === "send") return call("send_message", mailOptions(argv));
  if (!["read","reply","download","seen","unread","star","unstar","move","archive"].includes(action))
    return fail("usage: mau-mail [--account id|email] accounts|folders|search|read|download|send|reply|draft|seen|unread|star|unstar|move|archive");
  const ref = argv.shift() ?? "";
  if (!ref.startsWith(account.id + ":")) fail("The message reference belongs to another account.");
  const id = ref.slice(account.id.length + 1);
  if (action === "download") {
    const [attachmentId, flag, output] = argv;
    if (!attachmentId || flag !== "--out" || !output || argv.length !== 3)
      return fail("usage: mau-mail download <message> <attachmentId> --out <new-file>");
    const out = await call("download_attachment", { id, attachmentId });
    if (out.status !== "completed") return out;
    const data = out.result?.data;
    if (typeof data !== "string" || data.length > 699052) return fail("Invalid attachment");
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > 524288 || bytes.length !== out.result?.size || bytes.toString("base64") !== data)
      return fail("Invalid attachment");
    try { writeFileSync(output, bytes, { flag: "wx", mode: 0o600 }); }
    catch { return fail("Cannot create attachment file. Choose a new writable path."); }
    return { status: "completed", result: { saved: output, size: bytes.length } };
  }
  const options = mailOptions(argv);
  if (action === "move") return call("move_message", { id, ...options });
  if (action === "archive") return call("archive_message", { id, ...options });
  if (["seen","unread","star","unstar"].includes(action))
    return call("set_flag", { id, ...options, flag: action.includes("star") ? "starred" : "seen", value: !action.startsWith("un") });
  const read = await call("read_message", { id, ...(options.folder && { folder: options.folder }) });
  if (!read.result || read.status !== "completed") return read;
  if (action === "read") return { ...read, result: qualify(read.result) };
  const { replyTo, messageId, subject, references } = read.result;
  if (typeof replyTo !== "string") return fail("No reply address on message.");
  if (Object.keys(options).some(key => !["text", "cc", "folder"].includes(key))) fail("Use --text or --stdin and optional --cc for replies.");
  const { folder: _folder, ...input } = options;
  const chain = [...new Set([...(Array.isArray(references) ? references : []), ...(typeof messageId === "string" ? [messageId] : [])])].slice(-50);
  return call("send_message", { to: replyTo, subject: "Re: " + String(subject ?? "").replace(/^Re:\s*/i, ""),
    ...(typeof messageId === "string" && { inReplyTo: messageId }), ...(chain.length && { references: chain }), ...input });
}

async function main() {
  const invoked = basename(process.argv[1] ?? "");
  const argv = process.argv.slice(2);
  const command = Object.hasOwn(prefixes, invoked) ? invoked : argv.shift() ?? "";
  if (!Object.hasOwn(prefixes, command)) fail(`usage: agent-host-relay <${Object.keys(prefixes).join("|")}> [args...]`);
  if (!relayIdentity(process.env)) fail(`${command} runs through the product's connector; call it from the Agent's shell.`);
  const prefix = prefixes[command], url = process.env.AGENT_HOST_RELAY_URL ?? "http://127.0.0.1:37420";
  const requested = argv[0] === "--account";
  if (requested) argv.shift();
  const selector = requested ? argv.shift() : undefined;
  if (requested && !selector || argv.some(arg => arg === "--account" || arg.startsWith("--account=")))
    fail("Use --account <id|email> before the first command.");
  const directory = await relay(url, "connected_apps", { action: "accounts" }) as { accounts?: Account[] };
  const accounts = directory.accounts?.filter(a => prefix === "mail" ? a.kind === "mail"
    : a.kind === (prefix === "cli" ? "feishu" : "google")) ?? [];
  if (argv[0] === "accounts") { process.exitCode = print(accounts); return; }
  const reference = prefix === "mail" && !["accounts","search","folders","send","draft"].includes(argv[0] ?? "") ? argv[1]?.split(":")[0] : undefined;
  const matches = accounts.filter(a => selector ? selector === a.id || selector === a.email : !reference || a.id === reference);
  if (matches.length !== 1) fail(`Select one connected account with --account <id|email>. See ${command} accounts.`);
  const account = matches[0]!;
  const call: Call = (tool, args) => relay(url, "connected_apps", { action: "call",
    name: account.id.replaceAll("-", "_") + "__" + tool, arguments: args }) as Promise<Outcome>;
  if (prefix === "mail") { process.exitCode = print(await mail(call, account, argv.shift() ?? "", argv)); return; }
  let outcome = await call(prefix + "_read", { args: argv });
  if (outcome.status === "failed" && outcome.error?.endsWith("_command_requires_write_tool"))
    outcome = await call(prefix + "_write", { args: argv });
  process.exitCode = print(outcome);
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error), 1));
