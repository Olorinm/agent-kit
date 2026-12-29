import { pathToFileURL } from "node:url";
import type { AcpAgent, AcpRunRequest } from "../acp/session.js";
import type { AgentCapabilities } from "../capabilities.js";
import type { JsonObject } from "../types.js";
import type { ServiceRuntime } from "./runtime.js";

/** Shared ACP transport wiring; each native harness owns its negotiated behavior. */
export function createAcpServiceRuntime(
  agent: AcpAgent,
  config: {
    cwd: string;
    model?: string;
    effort?: string;
    effortSetting?: string;
    fastMode?: string;
    runOptions?: Pick<
      AcpRunRequest,
      "config" | "additionalDirectories" | "beforeTurn" | "mcpServers"
    >;
    capabilities(): AgentCapabilities;
  },
) {
  const run: ServiceRuntime["run"] = async function* (request) {
    const promptCapabilities = agent.getCapabilities(await agent.connect())
      .promptCapabilities as JsonObject | undefined;
    const media: JsonObject[] = [];
    for (const item of request.attachments ?? []) {
      if (request.workspaceAttachments?.length && promptCapabilities?.image !== true) continue;
      if (item.mediaType.startsWith("image/"))
        media.push({
          type: "image",
          data: item.data,
          mimeType: item.mediaType,
        });
      else if (
        item.mediaType.startsWith("audio/") &&
        promptCapabilities?.audio === true
      )
        media.push({
          type: "audio",
          data: item.data,
          mimeType: item.mediaType,
        });
      else if (promptCapabilities?.embeddedContext === true)
        media.push({ type: "resource", resource: embeddedResource(item) });
    }
    const effort = request.settings?.[config.effortSetting ?? "effort"];
    const tier = request.settings?.fastMode ?? config.fastMode;
    yield* agent.run({
      ...config.runOptions,
      ...request,
      input: media.length
        ? [{ type: "text", text: request.input }, ...media]
        : request.input,
      cwd: config.cwd,
      model:
        typeof request.settings?.model === "string"
          ? request.settings.model
          : config.model,
      effort: typeof effort === "string" ? effort : config.effort,
      config: {
        ...config.runOptions?.config,
        ...request.policy?.config,
        ...(request.settings?.config as JsonObject | undefined),
        ...(typeof tier === "string" ? { service_tier: tier } : {}),
      },
    });
  };
  const discover = async (refresh = false) => {
    const client = await agent.connect();
    const native = agent.getCapabilities(client);
    const operations = agent.getOperationSupport(client);
    const capabilities = config.capabilities();
    const session = native.sessionCapabilities as JsonObject | undefined;
    for (const [feature, enabled] of [
      [
        "input.images",
        (native.promptCapabilities as JsonObject)?.image === true,
      ],
      [
        "input.audio",
        (native.promptCapabilities as JsonObject)?.audio === true,
      ],
      [
        "input.documents",
        (native.promptCapabilities as JsonObject)?.embeddedContext === true,
      ],
      ["sessions.resume", operations.resume],
      ["sessions.history", operations.history],
      ["sessions.delete", operations.delete],
      ["sessions.fork", Boolean(session?.fork)],
      ["sessions.list", Boolean(session?.list)],
    ] as const)
      capabilities.features[feature] = {
        status: enabled ? "supported" : "unsupported",
        details: capabilities.features[feature].details,
        ...(enabled ? {} : { reason: "native_not_supported" as const }),
      };
    if (
      !operations.resume &&
      (native.loadSession === true || session?.resume != null)
    )
      capabilities.features["sessions.resume"] = {
        status: "unsupported",
        reason: "configuration_required",
        details: "Session resumption is disabled by the service-owner profile.",
      };
    if (capabilities.kernel === "opencode" || capabilities.kernel === "agy") {
      const meta = native._meta as JsonObject | undefined;
      // Only advertise steering when the ACP server explicitly negotiates `_meta.steering.supported`.
      // Sending a second `session/prompt` to Antigravity ACP aborts the active tool step.
      const supported = (meta?.steering as JsonObject | undefined)?.supported === true;
      capabilities.features["controls.steer"] = supported
        ? { status: "supported", details: "Steering is scoped to an active native prompt." }
        : { status: "unsupported", reason: "native_not_supported", details: "The connected harness offers no safe steering method." };
    }
    if (!operations.compact && capabilities.features["controls.compact"].status !== "unsupported")
      capabilities.features["controls.compact"] = {
        status: "unsupported",
        reason: "host_not_integrated",
        details:
          "No configured native compaction path with a verifiable completion receipt.",
      };
    return {
      capabilities,
      native: {
        ...native,
        ...(agent.getTransport(client) && { agyTransport: agent.getTransport(client)! }),
        initialization: agent.getInitialization(client),
        models: (await agent.modelOptions(client, config.cwd, refresh)).map(({ id, name, ...levels }) => ({ id, displayName: name, ...levels })),
      },
    };
  };
  return {
    run,
    discover,
    sessions: agent.sessions,
    close: () => agent.close(),
  };
}

/** Text resources bypass provider binary-file modality restrictions without losing bytes. */
function embeddedResource(item: {
  path: string;
  mediaType: string;
  data: string;
}) {
  const resource = {
    uri: pathToFileURL(item.path).href,
    mimeType: item.mediaType,
  };
  const [mime = "", ...parameters] = item.mediaType.toLowerCase().split(";");
  const charset = parameters.join(";").match(/charset\s*=\s*"?([^;"\s]+)/)?.[1];
  if (
    (!charset || ["utf-8", "utf8", "us-ascii"].includes(charset)) &&
    (mime.startsWith("text/") ||
      /^(application\/(json|xml|yaml|x-yaml|javascript)|application\/.+\+(json|xml))$/.test(
        mime,
      ))
  ) {
    try {
      return {
        ...resource,
        text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          Buffer.from(item.data, "base64"),
        ),
      };
    } catch {
      // Invalid UTF-8 remains binary; never silently replace invalid bytes.
    }
  }
  return { ...resource, blob: item.data };
}
