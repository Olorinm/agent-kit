#!/usr/bin/env node
/**
 * Runs a connector CLI command through the Agent Host, e.g. `agent-host-relay gws gmail +triage`.
 * Installed in the sandbox under the CLI's own name. Credentials and approvals stay with the
 * product: this client only forwards the arguments of the shell command that invoked it.
 */
import { relayIdentity } from "./relay-session.js";
import { readFileSync } from "node:fs";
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
      if (!/^--(text|body|to|from|subject|limit)$/.test(option) || !argv.length) fail("Unknown or incomplete mail option");
      const value = argv.shift()!;
      options[option === "--body" ? "text" : option.slice(2)] = option === "--limit" ? Number(value) : value;
    }
  }
  return options;
}
async function mail(call: Call, account: Account, action: string, argv: string[]) {
  const qualify = (item: Json) => item && typeof item === "object" && !Array.isArray(item) && typeof item.id === "string"
    ? { ...item, id: account.id + ":" + item.id } : item;
  if (action === "search") {
    const out = await call("search_inbox", mailOptions(argv));
    if (Array.isArray(out.result?.messages)) out.result.messages = out.result.messages.map(qualify);
    return out;
  }
  if (action === "send") return call("send_message", mailOptions(argv));
  if (action !== "read" && action !== "reply") return fail("usage: mau-mail [--account id|email] accounts|search|read|send|reply");
  const ref = argv.shift() ?? "";
  if (!ref.startsWith(account.id + ":")) fail("The message reference belongs to another account.");
  if (action === "read" && argv.length) fail("usage: mau-mail read <account:validity:uid>");
  const read = await call("read_message", { id: ref.slice(account.id.length + 1) });
  if (!read.result || read.status !== "completed") return read;
  if (action === "read") return { ...read, result: qualify(read.result) };
  const { replyTo, messageId, subject } = read.result;
  if (typeof replyTo !== "string") return fail("No reply address on message.");
  const input = mailOptions(argv);
  if (Object.keys(input).some(key => key !== "text")) fail("A reply takes only --text or --stdin.");
  return call("send_message", { to: replyTo, subject: "Re: " + String(subject ?? "").replace(/^Re:\s*/i, ""),
    ...(typeof messageId === "string" && { inReplyTo: messageId }), ...input });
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
  const accounts = directory.accounts?.filter(a => prefix === "mail" ? ["gmail", "netease"].includes(a.kind)
    : a.kind === (prefix === "cli" ? "feishu" : "google")) ?? [];
  if (argv[0] === "accounts") { process.exitCode = print(accounts); return; }
  const reference = prefix === "mail" && ["reply", "read"].includes(argv[0] ?? "") ? argv[1]?.split(":")[0] : undefined;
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
