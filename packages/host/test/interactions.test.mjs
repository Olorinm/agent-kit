import assert from "node:assert/strict";
import test from "node:test";
import {
  InteractionUnanswered,
  UNANSWERED,
  unlessUnanswered,
} from "../dist/interactions.js";

test("an unanswered interaction becomes the kernel's own reply, and other failures still fail", async () => {
  assert.equal(
    await unlessUnanswered(Promise.reject(new InteractionUnanswered()), {
      behavior: "deny",
      message: UNANSWERED,
    }).then((reply) => reply.message),
    "No one answered this request before it expired.",
  );
  assert.deepEqual(
    await unlessUnanswered(Promise.resolve({ behavior: "allow" }), {
      behavior: "deny",
    }),
    { behavior: "allow" },
  );
  await assert.rejects(
    unlessUnanswered(Promise.reject(new Error("boom")), { behavior: "deny" }),
    /boom/,
  );
});
