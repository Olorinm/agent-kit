// Rotate only complete collections made by the new policy. Never list or delete
// anything under daily/ or weekly/. Each caller owns one serialized namespace.
export function maintenance(record, saved, now) {
  if (!record.snapshot || record.status !== "paused") return "skip";
  if (saved?.version !== 2 || saved?.snapshot !== record.snapshot.id ||
      !saved?.key?.startsWith("rolling/")) return "archive";
  const last = saved.restoredAt ?? saved.createdAt;
  return now - last >= 21*86400000 ? "renew" : "skip";
}

export async function checkArchive(bucket, scope, key) {
  if (!/^rolling\/(?:router|relay|agents\/[a-f0-9-]{36})\/$/.test(scope) ||
      !key.startsWith(scope) || !/^\d{4}-\d{2}-\d{2}-[a-f0-9-]{36}\/manifest\.json$/.test(key.slice(scope.length)))
    throw Error("unsafe_archive_scope");
  const object = await bucket.get(key);
  if (!object || object.size > 65536) throw Error("archive_missing");
  const manifest = await object.json();
  if (manifest.format !== "age-v1-chunks" || manifest.source !== scope.split("/")[1] ||
      (manifest.source === "agents" && manifest.environmentId !== scope.split("/")[2]) ||
      !Array.isArray(manifest.parts) || !manifest.parts.length || manifest.parts.length>100)
    throw Error("bad_archive");
  const prefix = key.slice(0,-"manifest.json".length);
  const keys = [];
  let total = 0;
  for (const [i,part] of manifest.parts.entries()) {
    if (part.name !== String(i).padStart(5,"0")+".agepart" || !/^[0-9a-f]{64}$/.test(part.sha256))
      throw Error("bad_part");
    const head = await bucket.head(prefix+part.name);
    // R2 validates SHA-256 while writing. Require the server-computed checksum on re-read.
    if (!head || !head.size || head.size !== part.bytes || head.checksums?.toJSON().sha256 !== part.sha256)
      throw Error("bad_checksum");
    keys.push(prefix+part.name);
    total+=head.size;
  }
  if (total!==manifest.encryptedBytes) throw Error("size_mismatch");
  return [...keys,key];
}

export async function rotate(bucket, storage, scope, current, publication) {
  const history = await storage.get("rollingHistory") ?? [];
  const archives = [...new Set([current,...history])];
  // Only Mau and its sandboxes opt into one generation. Preserve Relay's policy.
  const keep = scope === "rolling/relay/" ? 2 : 1;
  if ((publication.backup?.key ?? publication.lastArchive) !== current) throw Error("wrong_archive_pointer");
  for (const key of archives.slice(0,keep)) await checkArchive(bucket,scope,key);

  // Publish the recovery pointer atomically with its history before pruning.
  // A storage write or checksum failure must leave the previous copy intact.
  await storage.put({...publication,rollingHistory:archives});
  const remaining = new Set(archives);
  for (const key of archives.slice(keep)) {
    let own;
    try { own = await checkArchive(bucket,scope,key); }
    catch (error) {
      // Recover a completed delete interrupted before the history update.
      if (error.message !== "archive_missing" || await bucket.head(key)) throw error;
    }
    if (own) await bucket.delete(own);
    remaining.delete(key);
    await storage.put("rollingHistory",[...remaining]);
  }
}
