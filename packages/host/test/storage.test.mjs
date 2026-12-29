import test from "node:test";
import assert from "node:assert/strict";
import { storageIdentity, piStorageIdentity, gatewayStorageIdentity } from "../dist/storage.js";

test("session storage remains stable across upgrades and credential rotation", () => {
  const windows = process.platform === "win32";
  const cwd = windows ? "C:\\workspace" : "/workspace";
  const pinned = windows ? "storage:48575f1b55568e57726de23ebbc1329ac82c47cad747c8000359299cf6ef68d3" : "storage:43679837c72a6e9f7fb68c4414928ab3711b7eb44dc06f89281e4982b3e0b898";
  const key = env => storageIdentity(cwd, { env }, "/state", "codex");
  assert.equal(key({ HOME: "/home", CODEX_HOME: "/codex" }), pinned);
  assert.equal(key({ CODEX_HOME: "/codex", HOME: "/home", API_TOKEN: "rotated" }), pinned);
  assert.notEqual(key({ HOME: "/different", CODEX_HOME: "/codex" }), pinned);
  assert.equal(piStorageIdentity("/workspace", "/sessions"), "storage:0473c0fad6daa700b15350ed84e407275002ee595a19362b3b4fe0f1e8b891d3");
  assert.equal(gatewayStorageIdentity("ws://localhost", "test"), "storage:0d322ae93e95d759679b7b89cf51c48198d20af7aeb6080cc779567c08bdda54");
});
