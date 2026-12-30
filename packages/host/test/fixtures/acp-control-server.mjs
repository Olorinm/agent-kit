import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

function record(method, params) {
  if (process.env.ACP_CONTROL_LOG)
    appendFileSync(
      process.env.ACP_CONTROL_LOG,
      JSON.stringify({ method, params }) + "\n",
    );
}
const steering = process.env.ACP_STEERING;
let finishPrompt;
const behavior = process.env.ACP_CONTROL_RECEIPT ?? "confirmed";
  const send = (value) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
  const update = (sessionId, text) =>
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      },
    });
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    record(method, params);
    const reply = (result) => send({ id, result });
    if (method === "initialize")
      reply({
        protocolVersion: 1,
        ...(steering === "top" && { _meta: { steering: { supported: true } } }),
        agentCapabilities: {
          loadSession: true,
          ...(steering === "nested" && { _meta: { steering: { supported: true } } }),
        },
      });
    else if (method === "_session/steering") {
      if (params.prompt[0].text === "idle")
        reply({ outcome: "promptRequired", reason: "noRunningTurn" });
      else {
        reply({ outcome: "injected" });
        finishPrompt({ stopReason: "end_turn" });
      }
    }
    else if (method === "session/new")
      reply({ sessionId: "native-control-session" });
    else if (method === "session/load") reply({ sessionId: params.sessionId });
    else if (method === "session/cancel")
      update(params.sessionId, "Compaction cancelled");
    else if (method === "session/prompt") {
      const input = params.prompt.map((item) => item.text ?? "").join("\n");
      if (steering && input === "hold") {
        finishPrompt = reply;
        update(params.sessionId, "ready");
      } else if (input === "/compact" || input.startsWith("/compact ")) {
        if (behavior === "missing") reply({ stopReason: "end_turn" });
        else {
          update(params.sessionId, "Context compaction started");
          reply({ stopReason: "end_turn" });
          if (behavior !== "hang")
            setTimeout(
              () =>
                update(
                  params.sessionId,
                  `Compaction completed. Tokens before: 1,000 Tokens after: ${behavior === "larger" ? "1,200" : "200"}`,
                ),
              80,
            );
        }
      } else {
        update(params.sessionId, "Native reply");
        reply({ stopReason: "end_turn" });
      }
    } else send({ id, error: { code: -32601, message: method } });
  }
