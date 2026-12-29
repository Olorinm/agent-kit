import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { randomBytes } from "node:crypto";
import express from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { attachmentRoutes } from "./blobs-web.js";
import { ATTACHMENT_LIMITS, type OwnerAttachments } from "./blobs-hub.js";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { digest } from "../execution/protocol.js";
import { WorkError } from "../execution/work.js";
import { LIMITS, type HubSocket, type OwnerHubs } from "./hub.js";
import { personId, type PersonRegistry } from "./registry.js";
import { quoteSegment, type WebIngress } from "./surfaces.js";
import type { LedgerControl } from "./control.js";
import { isRoomChat } from "./rooms.js";
import { mountRoomRoutes } from "./rooms-web.js";
import type { OwnerAuthenticator, OwnerPrincipal, OwnerRequest } from "../auth/edge-identity.js";
import type { Identities } from "./identity.js";
import { identityRoutes } from "./identity-web.js";

export type { OwnerPrincipal, OwnerAuthenticator, OwnerRequest } from "../auth/edge-identity.js";
export interface OwnerWork {
  /** Trusted product links for reports the owner just read. Never accepted in a web request. */
  readTargets?(owner: string, inputs: import("./ledger.js").LedgerEvent[]): import("./hub.js").ReadTarget[];
  allows(owner: string, agent: string, session: string): boolean;
  validate(text: string): void;
  record(session: string, event: import("./ledger.js").LedgerEvent, withdrawn: boolean): void;
}
export interface WebLedgerDependencies {
  beforeChatPurge?(owner: string, agent: string, session: string, throughWindow: number, nativeSessions: string[]): void;
  ownerWork?(): OwnerWork | undefined;
  sessions?(agent: string): Promise<import("../execution/sessions.js").WorkSessions | undefined>;
  hubs: OwnerHubs; persons: PersonRegistry; authenticator: OwnerAuthenticator;
  /** Opens the agent runtime (and so its ledger) when a chat names an agent that is not running yet. */
  open(agentId: string): Promise<void>;
  owned(ownerId: string): Array<{ id: string; name: string }>;
  /** The agent's web channel (owner messages and redactions); undefined when the agent has no channel runtime. */
  channel(agentId: string): Promise<WebIngress | undefined>;
  /** The agent's card and control ledger; undefined when the agent has no channel runtime. */
  control(agentId: string): Promise<LedgerControl | undefined>;
  /** Wakes the room fan-out worker after a room message. */
  kick(): void;
  /** The identity page and pairing codes (ADR 0005 section 18). */
  identity: Identities;
  /** Attachments (ADR 0005 16.5). */
  attachments: OwnerAttachments;
}
/** The request's credentials, kept in memory with a socket ticket so the socket can be re-checked. */
const credentials = (req: IncomingMessage): OwnerRequest => ({ headers: Object.fromEntries(["authorization", "cf-access-jwt-assertion"]
  .flatMap((name) => req.headers[name] === undefined ? [] : [[name, req.headers[name]]])) });
const baseLimits = { textBytes: 1_000_000, eventBytes: 256 * 1024, historyPage: LIMITS.pageEvents, historyBytes: LIMITS.pageBytes,
  attachmentBytes: ATTACHMENT_LIMITS.uploadBytes, attachmentMessageBytes: ATTACHMENT_LIMITS.messageBytes, attachmentsPerMessage: ATTACHMENT_LIMITS.perMessage, socketsPerPerson: 10, sendsPerMinute: 60 };
/** Request bodies of the web routes; `api-reference.ts` publishes them as JSON Schema. */
export const emptyRequest = z.object({}).strict();
export const sendRequest = z.object({
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/), text: z.string().max(1_000_000),
  attachments: z.array(z.string().min(1).max(128)).max(ATTACHMENT_LIMITS.perMessage).optional(),
  mentions: z.object({ agentIds: z.array(z.string().min(1).max(128)).max(50), all: z.boolean().optional() }).strict().optional(),
  replyTo: z.string().min(1).max(64).optional(),
  replySegmentId: z.string().min(1).optional(),
}).strict();
const seq = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const key = sendRequest.shape.idempotencyKey;
export const dmRequest = z.object({ agentId: z.string().min(1).max(128) }).strict();
export const readRequest = z.object({ seq }).strict();
export const redactRequest = z.object({ idempotencyKey: key, deleteReply: z.literal(true).optional() }).strict();
export const answerRequest = z.object({ idempotencyKey: key, choiceId: z.string().min(1).max(16).optional(), text: z.string().min(1).max(baseLimits.textBytes).optional(),
  result: z.json().optional() }).strict().refine((body) => [body.choiceId !== undefined, body.text !== undefined, "result" in body].filter(Boolean).length <= 1, "one_answer_form");
export const steerRequest = z.object({ idempotencyKey: key, text: z.string().max(baseLimits.textBytes),
  attachments: z.array(z.string().min(1).max(128)).max(ATTACHMENT_LIMITS.perMessage).optional() }).strict();
export const resetRequest = z.object({ idempotencyKey: key, cancelActive: z.boolean().optional() }).strict();
export const purgeRequest = z.object({ idempotencyKey: key, confirm: z.string().max(512), cancelActive: z.boolean().optional() }).strict();
const historyQuery = z.object({ before: seq.optional(), after: seq.optional(), generation: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(LIMITS.pageEvents).default(50), strict: z.enum(["true", "false"]).optional() }).strict()
  .refine((query) => query.before === undefined || query.after === undefined, "before_and_after_are_exclusive");
const agentOf = (chatId: string) => /^(?:dm|obs):([^:]+)/.exec(chatId)?.[1];

/** Single-use socket tickets (60 s), kept in memory only. */
class Tickets {
  private readonly tickets = new Map<string, { principal: OwnerPrincipal; credentials: OwnerRequest; expires: number }>();
  issue(principal: OwnerPrincipal, credentials: OwnerRequest) {
    const now = Date.now();
    for (const [id, ticket] of this.tickets) if (ticket.expires <= now) this.tickets.delete(id);
    const ticket = `tk_${randomBytes(24).toString("base64url")}`, expires = now + 60_000;
    this.tickets.set(digest(ticket), { principal, credentials, expires });
    return { ticket, expiresAt: new Date(expires).toISOString() };
  }
  consume(ticket: string) {
    const id = digest(ticket), entry = this.tickets.get(id);
    this.tickets.delete(id);
    return entry && entry.expires > Date.now() ? entry : undefined;
  }
}

/**
 * The web channel API (ADR 0005 section 8): chat index, history, read markers, turn detail, sending, cards, control,
 * groups, identities, attachments and the event socket. Every part is always served.
 */
export function createWebLedger(dependencies: WebLedgerDependencies) {
  const { hubs, persons, authenticator } = dependencies, tickets = new Tickets(), epoch = `ep_${randomBytes(8).toString("hex")}`;
  const limits = baseLimits;
  const router = express.Router();
  // Its own bound before authentication; the service-wide 1200/min also applies.
  router.use(rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: "draft-8", legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? "unknown"), message: { error: "rate_limit_exceeded" } }));
  router.use(async (req, res, next) => {
    try { res.locals.principal = await authenticator.authenticate(req); next(); } catch (error) { next(error); }
  });
  const principal = (res: express.Response) => res.locals.principal as OwnerPrincipal;
  const hub = (res: express.Response) => hubs.hub(principal(res).ownerId);
  const chat = async (res: express.Response, chatId: string) => {
    if (isRoomChat(chatId)) {
      // Room chats are the owner's own; member agents open so their sessions and in-flight text can be read.
      const target = hub(res), roomId = target.rooms.roomOf(chatId), owned = new Set(dependencies.owned(principal(res).ownerId).map((agent) => agent.id));
      for (const agentId of target.rooms.agentIds(roomId)) if (owned.has(agentId)) await dependencies.open(agentId).catch(() => undefined);
      return target;
    }
    const agentId = agentOf(chatId);
    if (!agentId || !dependencies.owned(principal(res).ownerId).some((agent) => agent.id === agentId)) throw new WorkError("chat_not_found", 404);
    await dependencies.open(agentId);
    return hub(res);
  };
  router.get("/me", (_req, res) => {
    const { personId: id, ownerId, via, email, expiresAt } = principal(res);
    res.json({ person: { id, name: persons.person(id)?.displayName ?? ownerId }, ownerId, identities: persons.identities(id),
      limits: { ...limits, attachmentQuotaBytes: dependencies.attachments.quotaBytes },
      auth: { via, ...(email ? { email } : {}), ...(expiresAt ? { expiresAt: new Date(expiresAt).toISOString() } : {}) } });
  });
  router.post("/socket-tickets", (req, res) => {
    emptyRequest.parse(req.body ?? {});
    res.set("Cache-Control", "no-store").json(tickets.issue(principal(res), credentials(req)));
  });
  router.get("/chats", (req, res) => {
    const query = z.object({ archived: z.enum(["true", "false"]).default("false"), cursor: z.string().regex(/^\d{1,9}$/).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50) }).strict().parse(req.query);
    res.json(hub(res).chats(principal(res).personId, { archived: query.archived === "true", cursor: query.cursor, limit: query.limit }));
  });
  /** Creates the agent's owner DM chat (session and web conversation) when it does not exist yet. Idempotent. */
  router.post("/chats/dm", async (req, res) => {
    const body = dmRequest.parse(req.body);
    const chatId = `dm:${body.agentId}`, target = await chat(res, chatId);
    target.openDm(body.agentId, principal(res).personId);
    const summary = target.summary(chatId, principal(res).personId);
    if (!summary) throw new WorkError("chat_not_found", 404);
    res.json(summary);
  });
  router.get("/chats/:chatId", async (req, res) => {
    const target = await chat(res, req.params.chatId);
    const summary = target.summary(req.params.chatId, principal(res).personId);
    if (!summary) throw new WorkError("chat_not_found", 404);
    if (isRoomChat(req.params.chatId)) { res.json({ ...summary, members: target.rooms.members(target.rooms.roomOf(req.params.chatId)) }); return; }
    res.json({ ...summary, members: [{ type: "person", id: principal(res).personId, name: persons.person(principal(res).personId)?.displayName ?? principal(res).ownerId },
      ...summary.agentIds.map((id) => ({ type: "agent", id, name: dependencies.owned(principal(res).ownerId).find((agent) => agent.id === id)?.name ?? id }))] });
  });
  router.get("/chats/:chatId/events", async (req, res) => {
    const query = historyQuery.parse(req.query);
    res.json((await chat(res, req.params.chatId)).page(req.params.chatId, { ...query, strict: query.strict === "true" }));
  });
  router.post("/chats/:chatId/read", async (req, res) => {
    const body = readRequest.parse(req.body);
    res.json((await chat(res, req.params.chatId)).read(req.params.chatId, principal(res).personId, body.seq, dependencies.ownerWork?.()?.readTargets));
  });
  router.get("/chats/:chatId/turns/:turnId", async (req, res) => res.json((await chat(res, req.params.chatId)).turn(req.params.chatId, req.params.turnId)));
  // Per person, after authentication: each send may start a turn.
  const sends = rateLimit({ windowMs: 60_000, limit: baseLimits.sendsPerMinute, standardHeaders: "draft-8", legacyHeaders: false,
    keyGenerator: (_req, res) => `person:${principal(res).personId}`,
    handler: (req, res) => {
      const reset = (req as express.Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
      res.status(429).json({ error: "rate_limit_exceeded", retryAfterMs: Math.max(0, (reset?.getTime() ?? Date.now() + 60_000) - Date.now()) });
    } });
  const writable = async (res: express.Response, chatId: string) => {
    const target = await chat(res, chatId), resolved = target.resolve(chatId);
    const work = resolved.kind === "observed" ? dependencies.ownerWork?.() : undefined;
    if (resolved.kind === "observed" && !work?.allows(principal(res).ownerId, resolved.agentId, resolved.sessionKey))
      throw new WorkError("chat_read_only", 403);
    return { target, resolved, work };
  };
  const ingress = async (agent: string) => {
    const channel = await dependencies.channel(agent);
    if (!channel) throw new WorkError("agent_channels_not_configured", 409);
    return channel;
  };
  const rendered = (target: ReturnType<typeof hubs.hub>, chatId: string, resolved: ReturnType<ReturnType<typeof hubs.hub>["resolve"]>, event: import("./ledger.js").LedgerEvent) =>
    target.render(chatId, resolved.agentId, resolved.ledger, resolved.ledger.session(resolved.sessionKey)?.generation ?? 1, event, true);
  router.post("/chats/:chatId/messages", sends, async (req, res) => {
    const body = sendRequest.parse(req.body), chatId = req.params.chatId as string;
    if (isRoomChat(chatId)) {
      // Room send (17.1): same validation order as a DM; the hub fans out to the addressed member agents.
      const target = await chat(res, chatId), roomId = target.rooms.roomOf(chatId);
      if (target.rooms.room(roomId)!.archived) throw new WorkError("chat_read_only", 403);
      if (Buffer.byteLength(body.text) > baseLimits.textBytes) throw new WorkError("message_too_large", 413);
      if (body.attachments?.length) throw new WorkError("attachments_unsupported", 422);
      if (!body.text.trim()) throw new WorkError("message_empty", 422);
      const result = target.rooms.send(roomId, principal(res).personId, body);
      dependencies.kick();
      res.json({ status: result.duplicate ? "duplicate" : "accepted", event: result.event, addressed: result.addressed });
      return;
    }
    const { target, resolved, work } = await writable(res, chatId);
    if (Buffer.byteLength(body.text) > baseLimits.textBytes) throw new WorkError("message_too_large", 413);
    // The channel binds attachments to the message (ADR 16.5).
    const attachmentIds = body.attachments ?? [];
    if (body.mentions && body.mentions.agentIds.some((id) => id !== resolved.agentId)) throw new WorkError("mention_not_member", 422);
    if (!body.text.trim() && !attachmentIds.length) throw new WorkError("message_empty", 422);
    const quoted = body.replyTo ? resolved.ledger.event(body.replyTo) : undefined;
    if (body.replyTo && quoted?.sessionKey !== resolved.sessionKey) throw new WorkError("reply_target_not_found", 422);
    const replySegment = quoteSegment(quoted?.body, body.replySegmentId);
    if (work) {
      work.validate(body.text);
      if ((body.replyTo && !replySegment) || body.mentions) throw new WorkError("work_reply_unsupported", 422);
      const agentId = resolved.agentId, sessionId = resolved.sessionKey, owner = principal(res).ownerId;
      const sessions = await dependencies.sessions?.(agentId);
      if (!sessions) throw new WorkError("host_sessions_unavailable", 409);
      const eventId = "po-" + digest([owner, agentId, sessionId, body.idempotencyKey]).slice(0, 32);
      const prior = sessions.lookup(eventId);
      const result = await sessions.submit({ eventId, sessionId, input: body.text, clientKey: body.idempotencyKey,
        ...(replySegment ? { replySegment, replyTo: body.replyTo, context: { quoted: replySegment.text } } : {}),
        ...(attachmentIds.length ? { attachments: attachmentIds } : {}), admission: { kind: "owner", owner, agentId, reference: eventId } });
      const event = resolved.ledger.eventByKey(sessionId, "work:" + eventId);
      if (!event) throw new WorkError("work_event_unavailable", 503);
      if (!prior && !event.body.redacted) work.record(sessionId, event, false);
      res.json({ status: prior ? "duplicate" : "accepted", event: rendered(target, chatId, resolved, event),
        eventId, turnId: result.taskId, addressed: [{ agentId, state: "queued" }] });
      return;
    }
    const channel = await ingress(resolved.agentId);
    const result = channel.submit({ personId: principal(res).personId, idempotencyKey: body.idempotencyKey, text: body.text, replyTo: body.replyTo, replySegment,
      ...(attachmentIds.length ? { attachments: attachmentIds } : {}) });
    res.json({ status: result.duplicate ? "duplicate" : "accepted", event: rendered(target, chatId, resolved, result.event),
      addressed: [{ agentId: resolved.agentId, state: result.inputState === "control" ? "control" : "queued" }] });
  });
  router.post("/chats/:chatId/events/:eventId/redact", sends, async (req, res) => {
    const body = redactRequest.parse(req.body ?? {});
    const chatId = req.params.chatId as string, eventId = req.params.eventId as string;
    if (body.deleteReply && isRoomChat(chatId)) {
      const { rooms } = await chat(res, chatId);
      const result = rooms.deleteReply(rooms.roomOf(chatId), eventId, principal(res).personId);
      res.json({ status: result.duplicate ? "duplicate" : "accepted", event: result.event, dropped: false });
      return;
    }
    const { target, resolved, work } = await writable(res, chatId);
    if (body.deleteReply) {
      const { ledger, sessionKey } = resolved;
      const original = ledger.event(eventId);
      if (!original || original.sessionKey !== sessionKey) throw new WorkError("event_not_found", 404);
      const idempotencyKey = "delete-reply:" + eventId;
      const prior = ledger.eventByKey(sessionKey, idempotencyKey);
      const released: string[] = [];
      const event = prior ?? ledger.atomic(() => {
        if (original.kind !== "message" || original.role !== "assistant" || !original.body.final)
          throw new WorkError("redaction_not_allowed", 403);
        released.push(...ledger.detachAttachments(eventId));
        ledger.redactBody(eventId);
        return ledger.append(sessionKey, { kind: "redaction", role: "system", senderType: "person",
          senderId: principal(res).personId, refEventId: eventId, idempotencyKey, body: { targetEventId: eventId } }).event;
      });
      if (released.length) dependencies.attachments.releaseAgent(principal(res).ownerId, resolved.agentId, released);
      res.json({ status: prior ? "duplicate" : "accepted", event: rendered(target, chatId, resolved, event), dropped: false });
      return;
    }
    if (work) {
      const control = await dependencies.control(resolved.agentId);
      if (!control) throw new WorkError("host_sessions_unavailable", 409);
      const eventId = req.params.eventId as string, original = resolved.ledger.event(eventId);
      const result = await control.redactWork(resolved.sessionKey, eventId, principal(res).personId, body.idempotencyKey);
      if (original && !result.duplicate) work.record(resolved.sessionKey, original, true);
      res.json({ status: result.duplicate ? "duplicate" : "accepted", event: rendered(target, chatId, resolved, result.event), dropped: result.dropped });
      return;
    }
    const channel = await ingress(resolved.agentId);
    const result = channel.redact(principal(res).personId, resolved.sessionKey, req.params.eventId as string, body.idempotencyKey);
    const redactedTarget = resolved.ledger.event(req.params.eventId as string);
    if (redactedTarget?.turnId && resolved.ledger.turn(redactedTarget.turnId)?.state === "queued" && resolved.ledger.allInputsRedacted(redactedTarget.turnId)) {
      const control = await dependencies.control(resolved.agentId);
      if (control && resolved.ledger.turn(redactedTarget.turnId)?.state === "queued"
          && resolved.ledger.allInputsRedacted(redactedTarget.turnId)) {
        result.dropped = await control.cancelUnsubmitted(redactedTarget.turnId);
      }
    }
    res.json({ status: result.duplicate ? "duplicate" : "accepted", event: rendered(target, chatId, resolved, result.event), dropped: result.dropped });
  });
  const commands = rateLimit({ windowMs: 60_000, limit: baseLimits.sendsPerMinute, standardHeaders: "draft-8", legacyHeaders: false,
    keyGenerator: (_req, res) => `control:${principal(res).personId}`,
    handler: (req, res) => {
      const reset = (req as express.Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
      res.status(429).json({ error: "rate_limit_exceeded", retryAfterMs: Math.max(0, (reset?.getTime() ?? Date.now() + 60_000) - Date.now()) });
    } });
  const controlled = async (res: express.Response, chatId: string, write: boolean, allowWork = false) => {
    const { target, resolved, work } = write ? await writable(res, chatId) : await chat(res, chatId).then(target => ({ target, resolved: target.resolve(chatId), work: undefined }));
    if (work && !allowWork) throw new WorkError("chat_read_only", 403);
    const control = await dependencies.control(resolved.agentId);
    if (!control) throw new WorkError("agent_channels_not_configured", 409);
    const render = (event: import("./ledger.js").LedgerEvent) =>
      target.render(chatId, resolved.agentId, resolved.ledger, resolved.ledger.session(resolved.sessionKey)?.generation ?? 1, event, true);
    return { target, resolved, control, render, work };
  };
  /**
   * `hub_commands` idempotency: the same key and request return the stored response; another request is 409. The row
   * is written before the work runs, so a retry after a crash runs it again (each step is itself idempotent).
   */
  const once = async (res: express.Response, target: ReturnType<typeof hubs.hub>, idempotencyKey: string, request: unknown,
    run: () => Promise<Record<string, unknown>>, options: { keep?: (response: Record<string, unknown>) => boolean; duplicate?: (stored: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown> } = {}) => {
    const person = principal(res).personId, hash = digest(["web-command", request]), prior = target.command(person, idempotencyKey);
    if (prior && prior.hash !== hash) throw new WorkError("idempotency_key_reused", 409);
    if (prior && !prior.response.planned) return options.duplicate ? options.duplicate(prior.response) : prior.response;
    if (!prior) target.saveCommand(person, idempotencyKey, hash, { planned: true });
    const response = await run();
    if (options.keep?.(response) ?? true) target.saveCommand(person, idempotencyKey, hash, response);
    return response;
  };
  const scoped = (control: LedgerControl, cardId: string, sessionKey: string) => {
    const card = control.card(cardId);
    if (!card || card.sessionKey !== sessionKey) throw new WorkError("card_not_found", 404);
    return card;
  };
  router.get("/chats/:chatId/cards/:cardId", async (req, res) => {
    const { resolved, control } = await controlled(res, req.params.chatId, false);
    scoped(control, req.params.cardId, resolved.sessionKey);
    res.set("Cache-Control", "no-store").json(await control.view(req.params.cardId, true));
  });
  router.post("/chats/:chatId/cards/:cardId/answer", commands, async (req, res) => {
    const body = answerRequest.parse(req.body ?? {}), chatId = req.params.chatId as string, cardId = req.params.cardId as string;
    const { target, resolved, control } = await controlled(res, chatId, true, true);
    const card = scoped(control, cardId, resolved.sessionKey);
    if (resolved.kind === "observed" && card.source === "router" && body.choiceId !== "1" &&
        (body.choiceId !== "0" || !(await control.view(cardId)).canRetry)) throw new WorkError("invalid_answer", 422);
    const { idempotencyKey, ...answer } = body, person = principal(res).personId;
    res.json(await once(res, target, idempotencyKey, ["card.answer", chatId, cardId, answer], async () => control.answer(cardId, {
      key: `web:${person}:${idempotencyKey}`, by: person, surface: "web", choiceId: answer.choiceId, text: answer.text,
      ...("result" in answer ? { result: answer.result, hasResult: true } : {}) }) as unknown as Record<string, unknown>, {
      keep: (response) => response.status === "accepted",
      duplicate: async () => ({ status: "duplicate", card: await control.view(cardId) }) }));
  });
  router.post("/chats/:chatId/turns/:turnId/cancel", commands, async (req, res) => {
    emptyRequest.parse(req.body ?? {});
    const chatId = req.params.chatId as string, turnId = req.params.turnId as string;
    if (isRoomChat(chatId)) {
      const { rooms } = await chat(res, chatId);
      const { agentId, turn } = rooms.resolveTurn(chatId, turnId);
      if (!dependencies.owned(principal(res).ownerId).some(agent => agent.id === agentId) ||
          !rooms.agentIds(rooms.roomOf(chatId)).includes(agentId)) throw new WorkError("turn_not_found", 404);
      const control = await dependencies.control(agentId);
      if (!control) throw new WorkError("agent_channels_not_configured", 409);
      res.json(await control.cancel(turn.sessionKey, turnId));
      return;
    }
    const { resolved, control } = await controlled(res, chatId, true, true);
    res.json(await control.cancel(resolved.sessionKey, turnId));
  });
  router.post("/chats/:chatId/turns/:turnId/steer", commands, async (req, res) => {
    const body = steerRequest.parse(req.body ?? {});
    if (Buffer.byteLength(body.text) > baseLimits.textBytes) throw new WorkError("message_too_large", 413);
    if (!body.text.trim() && !body.attachments?.length) throw new WorkError("message_empty", 422);
    const chatId = req.params.chatId as string, turnId = req.params.turnId as string, { target, resolved, control, render, work } = await controlled(res, chatId, true, true);
    work?.validate(body.text);
    res.json(await once(res, target, body.idempotencyKey, ["turn.steer", chatId, turnId, body.text, body.attachments ?? []], async () => {
      const result = await control.steer(resolved.sessionKey, turnId, { personId: principal(res).personId, ...body });
      if (work && result.status === "accepted" && !resolved.ledger.event(result.event.eventId)?.body.redacted)
        work.record(resolved.sessionKey, result.event, false);
      return result.status === "accepted" ? { status: "accepted", event: render(result.event) } : result;
    }, { keep: (response) => response.status === "accepted" }));
  });
  router.post("/chats/:chatId/reset", commands, async (req, res) => {
    const body = resetRequest.parse(req.body ?? {});
    const chatId = req.params.chatId as string, { target, resolved, control, render } = await controlled(res, chatId, true);
    res.json(await once(res, target, body.idempotencyKey, ["chat.reset", chatId, Boolean(body.cancelActive)], async () => {
      const result = await control.reset(resolved.sessionKey, { cancelActive: Boolean(body.cancelActive) });
      return { window: result.window, event: render(result.event) };
    }));
  });
  router.post("/chats/:chatId/purge", commands, async (req, res) => {
    const body = purgeRequest.parse(req.body ?? {});
    const chatId = req.params.chatId as string;
    if (body.confirm !== chatId) throw new WorkError("purge_confirmation_required", 422);
    const { target, resolved, control } = await controlled(res, chatId, true);
    res.json(await once(res, target, body.idempotencyKey, ["chat.purge", chatId, Boolean(body.cancelActive)], async () => {
      const result = await control.purge(resolved.sessionKey, { cancelActive: Boolean(body.cancelActive),
        beforeCommit: (window, native) => dependencies.beforeChatPurge?.(principal(res).ownerId, resolved.agentId, resolved.sessionKey, window - 1, native) });
      target.clearRead(chatId);
      return result;
    }));
  });
  mountRoomRoutes(router, { principal, hub, owned: dependencies.owned, open: dependencies.open, kick: () => dependencies.kick() });
  identityRoutes(router, dependencies.identity, principal);
  attachmentRoutes(router, dependencies.attachments, principal);

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const live = new Set<WebSocket>();
  const frame = z.discriminatedUnion("method", [
    z.object({ type: z.literal("req"), id: z.string().max(64), method: z.literal("subscribe"), params: z.object({
      chats: z.array(z.object({ chatId: z.string().min(1).max(512), afterSeq: z.number().int().min(0).optional(), generation: z.number().int().min(1).optional() }).strict()).max(LIMITS.subscriptions).default([]),
      index: z.boolean().optional() }).strict() }).strict(),
    z.object({ type: z.literal("req"), id: z.string().max(64), method: z.literal("unsubscribe"), params: z.object({ chatIds: z.array(z.string().max(512)).max(LIMITS.subscriptions) }).strict() }).strict(),
  ]);
  /** HTTP upgrade for `/_agent-router/v1/web/socket?ticket=…`. Returns false for other paths. */
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const url = new URL(req.url ?? "/", "http://router.invalid");
    if (url.pathname !== "/_agent-router/v1/web/socket") return false;
    const ticket = tickets.consume(url.searchParams.get("ticket") ?? "");
    if (!ticket) { socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return true; }
    // Browsers always send Origin on an upgrade; an edge ticket needs an allowed one, and no ticket accepts a foreign one.
    const origin = { headers: req.headers };
    if ((ticket.principal.via !== "bearer" || req.headers.origin !== undefined) && authenticator.allowsOrigin && !authenticator.allowsOrigin(origin)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return true;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => connect(ws, ticket.principal, ticket.credentials));
    return true;
  };
  const connect = (ws: WebSocket, owner: OwnerPrincipal, credentials: OwnerRequest) => {
    const target = hubs.hub(owner.ownerId);
    const open = [...target.sockets].filter((item) => item.personId === owner.personId).length;
    if (open >= limits.socketsPerPerson) { ws.close(4429, "too_many_sockets"); return; }
    live.add(ws);
    const client: HubSocket = { personId: owner.personId, index: false, subscriptions: new Map(), send: (data) => {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > 1024 * 1024) { ws.close(4408, "backpressure"); return; }
      const frame = JSON.stringify(data);
      if (data.type === "event" && data.event === "chat.stream" && Buffer.byteLength(frame) > 512 * 1024) return;
      ws.send(frame);
    } };
    target.sockets.add(client);
    // The credential is re-checked every 10 minutes; a revoked session closes the socket. An edge principal closes at its `exp`.
    const recheck = setInterval(() => { authenticator.authenticate(credentials).catch(() => ws.close(4401, "token_invalid")); }, 600_000);
    recheck.unref();
    const expiry = owner.expiresAt === undefined ? undefined
      : setTimeout(() => ws.close(4401, "token_expired"), Math.min(Math.max(0, owner.expiresAt - Date.now()), 2_147_483_647));
    expiry?.unref();
    ws.on("close", () => { clearInterval(recheck); clearTimeout(expiry); target.sockets.delete(client); live.delete(ws); });
    // Requests are handled one at a time so responses and replays keep the order of the requests.
    let queue = Promise.resolve();
    const handle = async (text: string) => {
      let id = "";
      try {
        const parsed = JSON.parse(text) as { id?: unknown };
        id = typeof parsed.id === "string" ? parsed.id : "";
        const request = frame.parse(parsed);
        if (request.method === "unsubscribe") { target.unsubscribe(client, request.params.chatIds); client.send({ type: "res", id, ok: true, result: {} }); return; }
        // Agent runtimes (and so their ledgers) open lazily, as for HTTP; foreign agents are never opened.
        const owned = new Set(dependencies.owned(owner.ownerId).map((agent) => agent.id));
        const roomAgents = request.params.chats.filter((item) => isRoomChat(item.chatId)).flatMap((item) => {
          try { return target.rooms.agentIds(target.rooms.roomOf(item.chatId)); } catch { return []; }
        });
        for (const agentId of new Set([...request.params.chats.map((item) => agentOf(item.chatId)), ...roomAgents])) {
          if (agentId && owned.has(agentId)) await dependencies.open(agentId).catch(() => undefined);
        }
        if (ws.readyState !== ws.OPEN) return;
        const subscribed = target.subscribe(client, request.params.chats, request.params.index);
        client.send({ type: "res", id, ok: true, result: subscribed.result });
        subscribed.then();
      } catch (error) {
        const code = error instanceof WorkError ? error.message : error instanceof z.ZodError || error instanceof SyntaxError ? "invalid_request" : "operation_failed";
        client.send({ type: "res", id, ok: false, error: { code } });
      }
    };
    ws.on("message", (raw, binary) => {
      const text = raw.toString();
      if (!binary && text === "ping") { ws.send("pong"); return; }
      queue = queue.then(() => handle(text));
    });
    client.send({ type: "event", event: "hello", data: { socketId: `so_${randomBytes(8).toString("hex")}`, epoch, heartbeatMs: 30_000,
      limits: { maxSubscriptions: LIMITS.subscriptions, maxReplayEvents: LIMITS.socketReplayEvents } } });
  };
  const close = () => { for (const ws of live) ws.close(1012, "restart"); sockets.close(); };
  return { router, upgrade, close };
}
