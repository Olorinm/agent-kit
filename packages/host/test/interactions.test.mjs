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

test("partial answers preserve IDs and a fully skipped questionnaire uses its native protocol", async () => {
  const { answerInteraction, describeInteraction } = await import("../dist/interactions.js");
  const questions = ["a", "b"].map(id => ({ id, questionId: id, question: id }));
  for (const [method, expected] of [["item/tool/requestUserInput", { answers: {} }], ["AskUserQuestion", { behavior: "deny", message: "Questions cancelled" }], ["question.requested", { cancel: true }]]) {
    const prompt = describeInteraction({ method, params: { questions, input: { questions } } });
    for (const answer of [{ action: "cancel" }, { answers: {} }]) assert.deepEqual(answerInteraction(prompt, answer), expected);
    const result = answerInteraction(prompt, { answers: { b: "ok" } });
    assert.match(JSON.stringify(result), /"ok"/);
  }
});
