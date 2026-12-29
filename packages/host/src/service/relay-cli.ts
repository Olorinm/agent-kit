#!/usr/bin/env node
/** Relay an arbitrary configured product tool, with a JSON object on stdin. */
import { readFileSync } from "node:fs";
import { relayIdentity } from "./relay-session.js";

async function main() {
  const tool = process.argv[2];
  const identity = relayIdentity(process.env);
  if (!tool || !identity) throw new Error("A configured tool and an active Agent shell are required.");
  const url = process.env.AGENT_HOST_RELAY_URL ?? "http://127.0.0.1:37420";
  const input: unknown = JSON.parse(readFileSync(0, "utf8") || "{}");
  const response = await fetch(new URL("/v1/relay", url), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...identity, tool, input }),
  });
  if (!response.ok) throw new Error("relay refused: " + response.status);
  const body = await response.json() as { result?: { success?: boolean } };
  process.stdout.write(JSON.stringify(body.result) + "\n");
  if (!body.result?.success) process.exitCode = 1;
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "relay_failed");
  process.exitCode = 2;
});
