import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Per-environment markers survive provider restarts and never contain command data. */
export class ExecutionUncertainty {
  constructor(private readonly scope: string, private readonly directory = join(homedir(), ".agent-kit", "uncertain")) {}
  private file(id: string) {
    return join(this.directory, createHash("sha256").update(JSON.stringify([this.scope, id])).digest("hex"));
  }
  has(id: string) { return existsSync(this.file(id)); }
  add(id: string) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    writeFileSync(this.file(id), "", { mode: 0o600 });
  }
  delete(id: string) { rmSync(this.file(id), { force: true }); }
}
