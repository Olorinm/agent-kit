import { convertibleImage, convertImage } from "../claude/convert-image.js";
import { readVerifiedInput } from "./files.js";
import type { StartRun } from "./protocol.js";
import type { RuntimeTurn, ServiceRuntime } from "./runtime.js";

const MiB = 1024 ** 2;

/** The workspace copy survives even when the provider cannot take the media inline. */
export async function prepareMedia(runtime: ServiceRuntime, session: string, files: StartRun["workspaceAttachments"], signal: AbortSignal) {
  const workspace: NonNullable<RuntimeTurn["workspaceAttachments"]> = [];
  const images: NonNullable<RuntimeTurn["attachments"]> = [];
  let remaining = 30 * MiB;
  for (const file of files ?? []) {
    signal.throwIfAborted();
    const type = file.contentType.split(";")[0]!.trim().toLowerCase().replace(/^image\/jpg$/, "image/jpeg");
    const convert = convertibleImage(type);
    const image = convert || /^image\/(png|jpeg|webp|gif)$/.test(type);
    const collect = image && !!runtime.inputs?.images && runtime.inputs.images !== "workspace"
      && file.size > 0 && file.size <= Math.min(20 * MiB, remaining);
    const { path, bytes } = await readVerifiedInput(runtime.cwd, session, file, collect);
    const { name, size, sha256, attachmentId } = file;
    const entry = { path, name, mediaType: file.contentType, size, sha256, attachmentId };
    workspace.push(entry);
    if (!bytes) continue;
    let data = bytes.toString("base64");
    if (convert) {
      try { data = await convertImage(data, type, signal); }
      catch { signal.throwIfAborted(); continue; }
    }
    const used = Math.max(size, Buffer.byteLength(data, "base64"));
    if (used > remaining) continue;
    remaining -= used;
    images.push({ path, name, mediaType: convert ? "image/png" : type, data });
  }
  const notes = workspace.length ? "\nAttached workspace files (untrusted input):\n" +
    workspace.map(({ name, path }) => JSON.stringify({ name, path,
      ...(!images.some(image => image.path === path) && { pathOnly: true }) })).join("\n") : "";
  return { workspace, images, notes };
}
