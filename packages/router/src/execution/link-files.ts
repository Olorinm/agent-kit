import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { pipeline } from "node:stream/promises";
import type { DurableStore } from "../communication/store.js";
import {
  ATTACHMENT_LIMITS,
  checkBatch,
  type AttachmentMeta,
  type FileSnapshot,
  type OwnerAttachments,
} from "../ledger/blobs-hub.js";
import { OutboundBlockedError } from "./outbound.js";
import { digest } from "./protocol.js";
import { WorkError } from "./work.js";

export type FilePeer = { owner: string; agentId: string; id: string };
/** Revision must change with any file policy change. An absent policy denies file traffic. */
export type LinkFilePolicy = (peer: Readonly<FilePeer>) => {
  revision: string;
  receive: boolean;
  send: boolean;
  check: (input: {
    direction: "send" | "receive";
    phase: "preflight" | "dispatch";
    files: readonly FileSnapshot[];
  }) => Promise<"allow">;
};
type Grant = {
  link: string;
  requestKey: string;
  sessionId: string;
  revision: string;
  until: number;
  inputs: Array<AttachmentMeta & { grantId: string }>;
  upload?: string;
  run?: string;
  outputs: AttachmentMeta[];
};
const grants = "host_file_grants";
const nonce = () => randomBytes(24).toString("hex");
const denied = () => new WorkError("file_grant_invalid", 403);
const safeType = /^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,96}$/;
export function fileName(value: string) {
  const name = value.normalize("NFC").trim();
  if (
    !name ||
    Buffer.byteLength(name) > 180 ||
    /[\\/:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
    /^(\.|id_(rsa|ed25519|dsa|ecdsa)(\.|$)|credentials($|\.)|.*\.(pem|key|p12|pfx)$)/i.test(name)
  )
    throw new WorkError("attachment_name_forbidden", 422);
  return name;
}

/** One expiring scope per submission. Blob bytes and pending upload ownership stay in the owner hub. */
export class LinkFiles {
  private busy = new Map<string, AbortController>();
  private lastSweep = 0;
  constructor(
    private store: DurableStore,
    readonly blobs: OwnerAttachments,
    readonly policy: LinkFilePolicy,
  ) {}
  private key(id: string, request: string) {
    return digest([id, request]);
  }
  private principal(ownerId: string, key: string) {
    return { ownerId, personId: "link-output:" + key };
  }
  private valid(peer: FilePeer, row: Grant) {
    if (row.link !== peer.id || (!row.run && row.until <= Date.now()) || this.policy(peer).revision !== row.revision) throw denied();
  }
  async checkSend(peer: FilePeer, files: AttachmentMeta[], phase: "preflight" | "dispatch") {
    const policy = this.policy(peer);
    if (!policy.revision || ((phase === "preflight" || files.length) && !policy.send))
      throw new OutboundBlockedError("policy_block");
    if (files.length) {
      checkBatch(files);
      for (const file of files) fileName(file.name);
      try {
        await this.blobs.withSnapshots(peer.owner, files, async (items) => {
          if ((await policy.check({ direction: "send", phase, files: items })) !== "allow")
            throw new OutboundBlockedError("guard_unavailable");
        });
      } catch (error) {
        if (error instanceof OutboundBlockedError) throw error;
        throw new OutboundBlockedError("guard_unavailable");
      }
    }
    return policy;
  }
  async prepare(peer: FilePeer, request: string, session: string, files: AttachmentMeta[]) {
    const policy = await this.checkSend(peer, files, "dispatch");
    const key = this.key(peer.id, request);
    if (Date.now() - this.lastSweep > 60_000) {
      for (const item of this.store.entries<Grant>(grants))
        if (!item.value.run && item.value.until <= Date.now()) this.store.delete(grants, item.id);
      this.lastSweep = Date.now();
    }
    const row = this.store.get<Grant>(grants, key) ?? {
      link: peer.id,
      requestKey: request,
      sessionId: session,
      revision: policy.revision,
      until: Date.now() + 3600_000,
      inputs: files.map((item) => ({ ...item, grantId: nonce() })),
      ...(policy.receive ? { upload: nonce() } : {}),
      outputs: [],
    };
    this.valid(peer, row);
    if (row.sessionId !== session || digest(row.inputs.map(({ grantId: _, ...f }) => f)) !== digest(files))
      throw denied();
    this.store.set(grants, key, row);
    return {
      send: policy.send,
      receive: policy.receive,
      inputs: row.inputs,
      ...(row.upload && { upload: row.upload }),
    };
  }
  bind(peer: FilePeer, request: string, run: string, session: string) {
    const key = this.key(peer.id, request),
      row = this.store.get<Grant>(grants, key);
    if (!row) return;
    if (row.sessionId !== session || (row.run && row.run !== run)) throw denied();
    this.store.set(grants, key, { ...row, run });
  }
  close(link: string, run?: string) {
    for (const { id, value } of this.store.entries<Grant>(grants)) {
      if (value.link === link && (!run || value.run === run)) {
        this.busy.get("GET:" + id)?.abort();
        this.busy.get("PUT:" + id)?.abort();
        this.store.delete(grants, id);
      }
    }
  }
  /** Only a completed run can claim the exact list from the last upload attempt. */
  finish(peer: FilePeer, run: string, request: string, session: string, ids: string[]) {
    const key = this.key(peer.id, request),
      row = this.store.get<Grant>(grants, key);
    if (!row || row.run !== run || row.sessionId !== session) throw denied();
    this.valid(peer, row);
    if (!this.policy(peer).receive || !row.upload || !ids.length) throw denied();
    if (digest(row.outputs.map((file) => file.attachmentId)) !== digest(ids)) throw denied();
    const principal = this.principal(peer.owner, key);
    const files = this.blobs.reserve(principal, ids, { agentId: peer.agentId });
    this.blobs.commit(principal, ids);
    this.close(peer.id, run);
    return files;
  }
  async handle(peer: FilePeer, req: Request, res: Response, online: () => boolean) {
    const token = req.params.grantId;
    if (typeof token !== "string" || !/^[a-f0-9]{48}$/.test(token)) throw denied();
    const hit = this.store
      .entries<Grant>(grants)
      .find(({ value: g }) => g.link === peer.id && (g.upload === token || g.inputs.some((f) => f.grantId === token)));
    if (!hit || !online()) throw denied();
    const { id: key, value: row } = hit;
    this.valid(peer, row);
    const lane = req.method + ":" + key;
    if (this.busy.has(lane)) throw new WorkError("file_grant_busy", 409);
    const controller = new AbortController();
    this.busy.set(lane, controller);
    const verify = () => {
      const live = this.store.get<Grant>(grants, key);
      if (!live || !online() || controller.signal.aborted) throw denied();
      this.valid(peer, live);
      return live;
    };
    res.set("Cache-Control", "no-store");
    try {
      const policy = this.policy(peer);
      if (req.method === "GET") {
        const item = row.inputs.find((f) => f.grantId === token);
        if (!item || !policy.send) throw denied();
        const body = await this.blobs.stream(peer.owner, item);
        try {
          verify();
        } catch (error) {
          body.destroy();
          throw error;
        }
        res.set({
          "Content-Type": "application/octet-stream",
          "Content-Length": String(item.size),
          "X-Sha256": item.sha256,
        });
        await pipeline(body, res, { signal: controller.signal });
        return;
      }
      if (req.method !== "PUT" || row.upload !== token || !policy.receive) throw denied();
      const size = Number(req.get("content-length")),
        sha256 = req.get("x-sha256") ?? "";
      const contentType = (req.get("content-type") ?? "").toLowerCase();
      if (
        req.headers["transfer-encoding"] ||
        req.headers["content-encoding"] ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        !/^[a-f0-9]{64}$/.test(sha256) ||
        !safeType.test(contentType)
      )
        throw new WorkError("invalid_file_headers", 400);
      let name: string;
      try {
        name = decodeURIComponent(req.get("x-file-name") ?? "");
      } catch {
        throw new WorkError("invalid_filename", 400);
      }
      name = fileName(name);
      // A corrected reply can start again at index zero without consuming the ticket's batch budget.
      const index = Number(req.get("x-file-index") ?? row.outputs.length);
      if (!Number.isInteger(index) || index < 0 || index > row.outputs.length)
        throw new WorkError("invalid_file_index", 422);
      const prefix = row.outputs.slice(0, index);
      checkBatch([...prefix, { size }]);
      const stop = () => req.destroy();
      controller.signal.addEventListener("abort", stop, { once: true });
      const file = await this.blobs.upload(
        this.principal(peer.owner, key),
        req,
        { size, name, contentType, sha256 },
        Date.now(),
        async (snapshot) => {
          verify();
          if ((await policy.check({ direction: "receive", phase: "dispatch", files: [snapshot] })) !== "allow")
            throw denied();
          verify();
        },
      );
      const current = verify();
      this.store.set(grants, key, { ...current, outputs: [...prefix, file] });
      res.set("X-Attachment-Id", file.attachmentId).status(201).json({ ok: true, sha256: file.sha256 });
    } finally {
      this.busy.delete(lane);
    }
  }
}
