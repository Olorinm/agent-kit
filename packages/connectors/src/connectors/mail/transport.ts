import { lookup } from "node:dns/promises";
import { createHash } from "node:crypto";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { createTransport } from "nodemailer";
import { ConnectorError } from "../../connector.js";
import type { Json } from "../../canonical.js";
import { resolvePublic } from "../public-host.js";
import { mailServers, type Action, type Mailbox, type ParametersFor } from "./schema.js";

export type MailFile = { bytes: Buffer; name: string; mediaType: string };
export type MailTransport = { verify(box: Mailbox, signal: AbortSignal): Promise<void> } &
  { [A in Action]: (box: Mailbox, input: ParametersFor<A>, signal: AbortSignal) => Promise<A extends "download" ? MailFile : Json> };
// The MIME parser materializes the source and decoded parts. Bound a single parse.
const maxMessage = 128 * 1024 * 1024;
type Dial = (host: string, port: number, protocol: "imap" | "smtp") => Promise<{ address: string; port: number; servername: string; ca?: Buffer }>;
const publicDial: Dial = async (host,port) => ({ address:(await resolvePublic(host))[0]!.address, port, servername:host });

// Only injectable by the service composition root. Never read socket overrides from account settings.
export function createMailTransport(dial: Dial = publicDial, personal = false): MailTransport {
  const options = async (box: Mailbox, protocol: "imap" | "smtp") => {
    const { host, port } = mailServers(box, personal)[protocol];
    const secure = !(protocol === "smtp" ? port === 587 : port === 143);
    const peer = await dial(host,port,protocol);
    return { host: peer.address, port:peer.port, servername: peer.servername, secure,
      ...(secure ? {} : protocol === "smtp" ? { requireTLS: true } : { doSTARTTLS: true }),
      auth: { user: box.email, pass: box.password }, tls: { servername: peer.servername, ...(peer.ca && { ca:peer.ca }), rejectUnauthorized: true, minVersion: "TLSv1.2" as const },
      connectionTimeout: 12_000, greetingTimeout: 12_000, socketTimeout: 25_000, logger: false as const };
  };
  async function smtp(box: Mailbox) {
    return createTransport({ ...await options(box,"smtp"), disableFileAccess: true, disableUrlAccess: true, debug: false });
  }
  function failure(error: unknown, protocol: "imap" | "smtp") {
    if (error instanceof ConnectorError) return error;
    const e = error as { authenticationFailed?: boolean; code?: string; responseCode?: number } | undefined;
    return new ConnectorError(e?.authenticationFailed || e?.code === "EAUTH" || e?.responseCode === 535
      ? "mail_auth_failed" : "mail_" + protocol + "_unavailable");
  }
  async function imap<T>(box: Mailbox, signal: AbortSignal, work: (client: ImapFlow) => Promise<T>) {
    const client = new ImapFlow({ ...await options(box,"imap"),
      clientInfo: { name: "Mau", version: "1.0", vendor: "Mau" }, disableAutoIdle: true, maxLiteralSize: maxMessage + 1024 });
    const close = () => client.close();
    client.on("error", close);
    signal.addEventListener("abort", close, { once: true });
    try {
      signal.throwIfAborted();
      await client.connect();
      return await work(client);
    } catch (error) {
      if (error instanceof Dispatched) throw error;
      throw failure(error, "imap");
    } finally { signal.removeEventListener("abort", close); close(); }
  }
  // A lost reply after APPEND, STORE or MOVE must never be reported as safe to retry.
  class Dispatched extends Error {}
  async function changed(call: () => Promise<unknown>) {
    try { if (await call()) return { updated: true }; }
    catch { throw new Dispatched("mail_outcome_unknown"); }
    throw new Dispatched("mail_update_unconfirmed");
  }
  async function special(client: ImapFlow, use: string) {
    const folders = await client.list();
    // Gmail exposes its archive as All Mail.
    const folder = folders.find(item => item.specialUse === use) ??
      (use === "\\Archive" ? folders.find(item => item.specialUse === "\\All") : undefined);
    if (!folder) throw new ConnectorError("mail_folder_not_found");
    return folder.path;
  }
  async function select(client: ImapFlow, ref: ParametersFor<"read">, readOnly: boolean) {
    const parts = ref.id.split(":"), uid = parts.pop()!, epoch = parts.pop()!;
    const folder = parts.length ? Buffer.from(parts[0]!, "base64url").toString("utf8") : ref.folder ?? "INBOX";
    if (!folder || folder.length > 256 || /[\r\n\0]/.test(folder) || ref.folder && folder !== ref.folder ||
      parts.length && Buffer.from(folder).toString("base64url") !== parts[0]) throw new ConnectorError("mail_folder_invalid");
    const selected = await client.mailboxOpen(folder, { readOnly });
    if (epoch !== String(selected.uidValidity)) throw new ConnectorError("mail_message_stale");
    if (!readOnly) {
      const existing = await client.fetchOne(uid, { uid: true }, { uid: true });
      if (!existing || existing.uid !== Number(uid)) throw new ConnectorError("mail_message_not_found");
    }
    return uid;
  }
  async function parse(client: ImapFlow, ref: ParametersFor<"read">) {
    const uid = await select(client, ref, true);
    const message = await client.fetchOne(uid, { size: true, source: { start: 0, maxLength: maxMessage + 1 } }, { uid: true });
    if (!message || !message.source || message.uid !== Number(uid)) throw new ConnectorError("mail_message_not_found");
    if ((message.size ?? 0) > maxMessage || message.source.length > maxMessage) throw new ConnectorError("mail_message_too_large");
    return simpleParser(message.source, { skipTextToHtml: true, keepCidLinks: true, maxHtmlLengthToParse: 1_000_000 });
  }
  const attachmentKey = (id: string, i: number, content: Buffer) =>
    createHash("sha256").update(JSON.stringify([id,i])).update(content).digest("hex");
  function outgoing(box: Mailbox, input: ParametersFor<"send">) {
    const { to, cc, subject, text, inReplyTo, references } = input;
    const chain = [...new Set([...(references ?? []), ...(inReplyTo ? [inReplyTo] : [])])];
    return { from: box.email, to, cc, subject, text, inReplyTo, ...(chain.length && { references: chain }),
      envelope: { from: box.email, to: [to, cc ?? []].flat() } };
  }

  return {
    async verify(box, signal) {
      await imap(box, signal, async client => { await client.mailboxOpen("INBOX", { readOnly: true }); return null; });
      const sender = await smtp(box);
      try { signal.throwIfAborted(); await sender.verify(); }
      catch (error) { throw failure(error, "smtp"); }
      finally { sender.close(); }
    },
    folders(box, _input, signal) {
      return imap(box, signal, async client => ({ folders: (await client.list()).slice(0,500)
        .map(f => ({ path: f.path, specialUse: f.specialUse ?? null })) }));
    },
    search(box, { folder = "INBOX", from, subject, text, unread, limit = 15 }, signal) {
      return imap(box, signal, async client => {
        const selected = await client.mailboxOpen(folder, { readOnly: true });
        const prefix = (folder === "INBOX" ? "" : Buffer.from(folder).toString("base64url") + ":") + selected.uidValidity + ":";
        const hits = await client.search({ ...(!from && !subject && !text && !unread ? { all: true } : {}),
          ...(from ? { from } : {}), ...(subject ? { subject } : {}), ...(text ? { text } : {}),
          ...(unread ? { seen: false } : {}) }, { uid: true });
        if (!hits) throw new ConnectorError("mail_search_failed");
        if (!hits.length) return { messages: [], total: 0 };
        const messages = await client.fetchAll(hits.sort((a,b) => b-a).slice(0,limit), { envelope: true, flags: true }, { uid: true });
        return { total: hits.length, messages: messages.sort((a, b) => b.uid - a.uid).map(m => ({
          id: prefix + m.uid, folder, subject: (m.envelope?.subject ?? "").slice(0, 500),
          from: (m.envelope?.from?.[0]?.address ?? "").slice(0, 254), date: m.envelope?.date instanceof Date ? m.envelope.date.toISOString() : m.envelope?.date ?? "",
          unread: !m.flags?.has("\\Seen"), starred: !!m.flags?.has("\\Flagged"),
        })) };
      });
    },
    read(box, ref, signal) {
      return imap(box, signal, async client => {
        const mail = await parse(client, ref), text = mail.text ?? "";
        const replyTo = mail.replyTo?.value[0]?.address ?? mail.from?.value[0]?.address;
        return { id: ref.id, ...(replyTo && { replyTo }), ...(mail.messageId && { messageId: mail.messageId }),
          references: [mail.references ?? []].flat().slice(-49), from: mail.from?.text.slice(0, 500) ?? "", subject: mail.subject?.slice(0, 500) ?? "",
          date: mail.date?.toISOString() ?? "", text: text.slice(0, 32_000), truncated: text.length > 32_000,
          attachments: mail.attachments.slice(0, 50).map((a,i) => ({ attachmentId: attachmentKey(ref.id,i,a.content),
            filename: a.filename?.slice(0, 256) ?? "", size: a.content.length })) };
      });
    },
    download(box, ref, signal) {
      return imap(box, signal, async client => {
        const mail = await parse(client, ref);
        const item = mail.attachments.slice(0,50).find((a,i) => attachmentKey(ref.id,i,a.content) === ref.attachmentId);
        if (!item) throw new ConnectorError("mail_attachment_not_found");
        return { bytes: item.content, name: item.filename?.slice(0,256) || "attachment", mediaType: item.contentType };
      });
    },
    draft(box, input, signal) {
      return imap(box, signal, async client => {
        const folder = input.folder ?? await special(client, "\\Drafts");
        const composer = createTransport({ streamTransport: true, buffer: true, newline: "windows", disableFileAccess: true, disableUrlAccess: true });
        const { message } = await composer.sendMail(outgoing(box,input));
        return changed(() => client.append(folder, message as Buffer, ["\\Draft"]));
      });
    },
    flags(box, ref, signal) {
      return imap(box, signal, async client => {
        const uid = await select(client, ref, false), flags = [ref.flag === "seen" ? "\\Seen" : "\\Flagged"];
        return changed(() => ref.value ? client.messageFlagsAdd(uid, flags, { uid: true }) : client.messageFlagsRemove(uid, flags, { uid: true }));
      });
    },
    move(box, ref, signal) {
      return imap(box, signal, async client => {
        const uid = await select(client, ref, false);
        return changed(() => client.messageMove(uid, ref.destination, { uid: true }));
      });
    },
    archive(box, ref, signal) {
      return imap(box, signal, async client => {
        const destination = await special(client, "\\Archive");
        const uid = await select(client, ref, false);
        return changed(() => client.messageMove(uid, destination, { uid: true }));
      });
    },
    async send(box, input, signal) {
      const sender = await smtp(box);
      try {
        signal.throwIfAborted();
        const receipt = await sender.sendMail(outgoing(box,input));
        return { messageId: receipt.messageId, accepted: receipt.accepted.length, rejected: receipt.rejected.length };
      } catch (error) {
        const reason = failure(error, "smtp");
        if (reason.code === "mail_auth_failed") throw reason;
        throw new Error("mail_send_uncertain");
      } finally { sender.close(); }
    },
  };
}
export const mailTransport = createMailTransport();
export const personalMailTransport = createMailTransport(async (host, port) =>
  ({ address:(await lookup(host)).address, port, servername:host }), true);
