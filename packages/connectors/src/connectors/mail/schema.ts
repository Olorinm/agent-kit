import { z } from "zod";
import { ConnectorError } from "../../connector.js";
import { hostName } from "../public-host.js";

const domains = { "gmail.com": "gmail.com", "googlemail.com": "gmail.com",
  "163.com": "163.com", "126.com": "126.com", "yeah.net": "yeah.net", "qq.com": "qq.com", "foxmail.com": "qq.com" } as const;
export const server = z.strictObject({ host: z.string().min(1).max(253), port: z.number().int().min(1).max(65535) });
export const mailboxInput = z.strictObject({ provider: z.enum(["gmail", "netease", "qq", "custom"]), email: z.email().max(200),
  password: z.string().min(1).max(512).regex(/^[^\r\n\0]+$/), imap: server.optional(), smtp: server.optional() });
export type Mailbox = z.infer<typeof mailboxInput>;
export function mailServers(box: Mailbox, personal = false) {
  if (box.provider === "custom") {
    if (!box.imap || !box.smtp) throw new ConnectorError("mail_servers_required");
    return { imap: { ...box.imap, host: hostName(box.imap.host,personal) }, smtp: { ...box.smtp, host: hostName(box.smtp.host,personal) } };
  }
  const domain = box.email.split("@")[1] as keyof typeof domains;
  if (box.imap || box.smtp || !Object.hasOwn(domains, domain) || (domains[domain] === "gmail.com" ? "gmail" : domains[domain] === "qq.com" ? "qq" : "netease") !== box.provider)
    throw new ConnectorError("mail_domain_invalid");
  return { imap: { host: "imap." + domains[domain], port: 993 }, smtp: { host: "smtp." + domains[domain], port: 465 } };
}
export function normalizeMailbox(input: Mailbox, personal = false): Mailbox {
  const box = { ...input, email: input.email.toLowerCase() };
  mailServers(box,personal);
  if (box.provider === "custom") return box;
  box.password = box.password.trim();
  if (box.provider === "gmail") box.password = box.password.replaceAll(" ", "");
  if (!/^[a-zA-Z0-9]{16}$/.test(box.password)) throw new ConnectorError("mail_code_invalid");
  return box;
}
const oneLine = z.string().min(1).max(256).regex(/^[^\r\n\0]+$/);
const folder = oneLine;
const address = z.email().max(254);
const recipients = z.union([address, z.array(address).min(1).max(50)]);
const header = z.string().regex(/^<[^<>\s\x00-\x1f]{1,253}>$/);
const message = { to: recipients, cc: recipients.optional(), subject: oneLine, text: z.string().min(1).max(24_000),
  inReplyTo: header.optional(), references: z.array(header).min(1).max(50).optional() };
const ref = { id: z.string().regex(/^(?:[A-Za-z0-9_-]{1,1366}:)?[1-9]\d{0,15}:[1-9]\d{0,9}$/), folder: folder.optional() };
export const inputs = {
  folders: z.strictObject({}),
  search: z.strictObject({ folder: folder.optional(), from: oneLine.optional(), subject: oneLine.optional(), text: oneLine.optional(),
    unread: z.boolean().optional(), limit: z.number().int().min(1).max(50).optional() }),
  read: z.strictObject(ref),
  download: z.strictObject({ ...ref, attachmentId: z.string().regex(/^[a-f0-9]{64}$/) }),
  send: z.strictObject(message),
  draft: z.strictObject({ ...message, folder: folder.optional() }),
  flags: z.strictObject({ ...ref, flag: z.enum(["seen","starred"]), value: z.boolean() }),
  move: z.strictObject({ ...ref, destination: folder }),
  archive: z.strictObject(ref),
};
export type Action = keyof typeof inputs;
export type ParametersFor<A extends Action> = z.infer<typeof inputs[A]>;
