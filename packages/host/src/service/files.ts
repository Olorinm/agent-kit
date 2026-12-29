import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  fsyncSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { open, link, rm, statfs } from "node:fs/promises";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { HostError } from "./protocol.js";

function inside(root: string, path: string): string {
  const base = realpathSync(root);
  if (isAbsolute(path) || path.includes("\0"))
    throw new HostError(403, "workspace_path_outside_root");
  const target = resolve(base, path);
  const rel = relative(base, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new HostError(403, "workspace_path_outside_root");
  let current = base;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    // Disallow symlinks altogether, including dangling ones, in this optional file API.
    try {
      if (lstatSync(current).isSymbolicLink())
        throw new HostError(403, "workspace_symlink_not_allowed");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return target;
}
const revision = (content: Buffer) =>
  createHash("sha256").update(content).digest("hex");
export function readWorkspaceFile(
  root: string,
  path: string,
  encoding: "utf8" | "base64" = "utf8",
) {
  const target = inside(root, path);
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new HostError(400, "workspace_not_a_file");
    if (stat.size > (encoding === "base64" ? 30 * 1024 * 1024 : 1_000_000))
      throw new HostError(413, "workspace_file_too_large");
    const content = readFileSync(fd);
    return {
      path,
      content: content.toString(encoding),
      ...(encoding === "base64" ? { encoding } : {}),
      revision: revision(content),
    };
  } finally {
    closeSync(fd);
  }
}
export function listWorkspaceFiles(root: string, path: string) {
  return readdirSync(inside(root, path), { withFileTypes: true })
    .slice(0, 1_000)
    .filter((entry) => !entry.isSymbolicLink())
    .map((entry) => ({
      path: join(path, entry.name).split(sep).join("/"),
      directory: entry.isDirectory(),
    }));
}
export function writeWorkspaceFile(
  root: string,
  path: string,
  content: string,
  expectedRevision?: string | null,
  encoding: "utf8" | "base64" = "utf8",
) {
  const bytes = Buffer.from(content, encoding);
  if (bytes.length > (encoding === "base64" ? 30 * 1024 * 1024 : 1_000_000))
    throw new HostError(413, "workspace_file_too_large");
  const target = inside(root, path);
  if (target === realpathSync(root))
    throw new HostError(400, "workspace_file_path_required");
  const previous = existsSync(target)
    ? readWorkspaceFile(root, path, "base64").revision
    : null;
  if (expectedRevision !== undefined && expectedRevision !== previous)
    throw new HostError(409, "workspace_revision_conflict");
  mkdirSync(dirname(target), { recursive: true });
  inside(root, path);
  if (path.startsWith(".agent-host/")) ignoreHostFiles(root);
  const temporary = `${target}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, target);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return {
    path,
    content,
    revision: revision(bytes),
    ...(encoding === "base64" ? { encoding } : {}),
  };
}

/** Product results belong to one active run. Never take path components from a caller. */
export function temporaryResult(root: string, content: string) {
  const path = ".agent-host/results/" + randomUUID() + ".json";
  writeWorkspaceFile(root, path, Buffer.from(content).toString("base64"), null, "base64");
  return { path, dispose() {
    try { unlinkSync(inside(root, path)); }
    catch { /* The runtime may already have removed the temporary file. */ }
  } };
}

/** Turn inputs are immutable, content-addressed files inside the selected runtime workspace. */
export function saveRunAttachment(
  root: string,
  sessionId: string,
  item: { name: string; data: string },
) {
  const bytes = Buffer.from(item.data, "base64");
  return attachmentPath(sessionId, revision(bytes), item.name, root, bytes);
}

function filePath(sessionId: string, hash: string, original: string) {
  const sanitized =
    original.replace(/[^\p{L}\p{N}_.-]/gu, "_").replace(/^\.+/, "_") ||
    "attachment";
  let name = "";
  for (const character of sanitized) {
    if (Buffer.byteLength(name + character) > 200) break;
    name += character;
  }
  return `.agent-host/attachments/${sessionId}/${hash}/${name}`;
}
function attachmentPath(sessionId: string, hash: string, original: string, root: string, bytes: Buffer) {
  const path = filePath(sessionId, hash, original);
  const target = inside(root, path);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  inside(root, path);
  ignoreHostFiles(root);
  try {
    const fd = openSync(
      target,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (readWorkspaceFile(root, path, "base64").revision !== revision(bytes))
      throw new HostError(409, "attachment_content_conflict");
  }
  return target;
}
function ignoreHostFiles(root: string) {
  const ignore = inside(root, ".agent-host/.gitignore");
  try {
    writeFileSync(ignore, "*\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

type StreamMeta = { name: string; size: number; sha256: string };

export async function exportFile(root: string, path: string) {
  if (path.split(/[\\/]/).some(part => !part || part.startsWith(".") ||
      /^(id_(rsa|ed25519|dsa|ecdsa)(\.|$)|credentials($|\.)|.*\.(pem|key|p12|pfx)$)/i.test(part)))
    throw new HostError(403,"attachment_name_forbidden");
  const handle = await open(inside(root,path), constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new HostError(400,"workspace_not_a_file");
    if (stat.nlink > 1) throw new HostError(403,"attachment_hardlink_forbidden");
    if (stat.size > 256 * 1024 ** 2) throw new HostError(413,"attachment_too_large");
    return { size:stat.size, body:handle.createReadStream({end: Math.max(0,stat.size-1)}) };
  } catch (error) { await handle.close(); throw error; }
}

export async function verifiedInput(root: string, session: string, item: StreamMeta) {
  return (await readVerifiedInput(root, session, item, false)).path;
}

export async function readVerifiedInput(root: string, session: string, item: StreamMeta, collect: boolean) {
  const target = inside(root,filePath(session,item.sha256,item.name));
  const handle = await open(target,constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== item.size || stat.nlink !== 1)
      throw new HostError(409,"attachment_content_conflict");
    const sha = createHash("sha256");
    // Retain only the bounded range whose digest we verify, on this same file descriptor.
    const bytes = collect ? Buffer.alloc(item.size) : undefined;
    let offset = 0;
    for await (const chunk of handle.createReadStream({ autoClose:false, end: item.size })) {
      if (offset + chunk.length > item.size) throw new HostError(409,"attachment_content_conflict");
      sha.update(chunk);
      if (bytes) chunk.copy(bytes, offset);
      offset += chunk.length;
    }
    if (offset !== item.size) throw new HostError(409,"attachment_content_conflict");
    if (sha.digest("hex") !== item.sha256) throw new HostError(409,"attachment_content_conflict");
    return { path: target, bytes };
  } finally { await handle.close(); }
}

/** Publish only a fully verified file. Hard-link creation is exclusive on the same volume. */
export async function streamInput(root: string, session: string, item: StreamMeta, source: Readable) {
  const path = filePath(session,item.sha256,item.name);
  const target = inside(root,path);
  const disk = await statfs(root, { bigint:true });
  if (disk.bavail * disk.bsize < BigInt(item.size)) throw new HostError(507,"attachment_disk_full");
  mkdirSync(dirname(target), {recursive:true,mode:0o700});
  inside(root,path);
  ignoreHostFiles(root);
  const temp = target + "." + randomUUID();
  const file = await open(temp,"wx",0o600);
  try {
    let n = 0;
    const sha = createHash("sha256");
    const meter = new Transform({transform(chunk: Buffer, _enc, done) {
      n += chunk.length;
      if (n > item.size) return done(new HostError(413,"attachment_too_large"));
      sha.update(chunk);
      done(null,chunk);
    }});
    await pipeline(source,meter,file.createWriteStream({flush:true}));
    if (n !== item.size || sha.digest("hex") !== item.sha256) throw new HostError(422,"sha256_mismatch");
    inside(root,path);
    try { await link(temp,target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await verifiedInput(root, session, item);
    }
  } finally { await file.close(); await rm(temp,{force:true}); }
}
