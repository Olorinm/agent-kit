import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { HostTransport } from "./host.js";

const version = z.number().int().nonnegative();
const cursor = z.object({ epoch: z.string().min(1), version, workVersion: version.optional(),
  nativeVersion: version.optional(), nativeVersions: z.record(z.string(), version).optional() });
interface Member { http: HostTransport; runtimeId: string; wake(): void; native(): void }
interface Group { members: Set<Member>; controller: AbortController; source: Member }

/** One outstanding request per Host binding, within one Router. Never use a removed member's credentials. */
export class HostChanges {
  private groups = new Map<string, Group>();
  subscribe(key: string, member: Member) {
    let group = this.groups.get(key);
    if (!group) {
      group = { members: new Set([member]), controller: new AbortController(), source: member };
      this.groups.set(key, group);
      void this.watch(group);
    } else group.members.add(member);
    return () => {
      if (!group.members.delete(member) || group.source !== member) return;
      group.controller.abort();
      const next = group.members.values().next().value;
      if (!next) { this.groups.delete(key); return; }
      group.controller = new AbortController();
      group.source = next;
      void this.watch(group);
    };
  }
  private async watch({ controller: { signal }, members, source }: Group) {
    let last: z.infer<typeof cursor> | undefined;
    while (!signal.aborted) {
      try {
        const query = last ? new URLSearchParams({ epoch: last.epoch, after: String(last.version), waitMs: "20000" }) : "waitMs=0";
        const start = Date.now();
        const next = cursor.parse(await source.http.request("/v1/changes?" + query, { signal }));
        if (signal.aborted) return;
        if (!last || next.epoch !== last.epoch || next.version !== last.version) {
          // Older hosts only expose the aggregate cursor. Keep their conservative wakeups.
          const reset = !last || next.epoch !== last.epoch;
          const work = reset || next.workVersion === undefined || next.workVersion !== last?.workVersion;
          for (const member of members) {
            if (work) member.wake();
            const native = next.nativeVersions && last?.nativeVersions
              ? next.nativeVersions[member.runtimeId] !== last.nativeVersions[member.runtimeId]
              : next.nativeVersion !== last?.nativeVersion;
            if (reset || native) member.native();
          }
          last = next;
        } else if (Date.now() - start < 1000) throw new Error("change_wait_unsupported");
      } catch {
        if (signal.aborted) return;
        last = undefined;
        await delay(1000, undefined, { signal, ref: false }).catch(() => {});
      }
    }
  }
}
