import { AcpAgent, type AcpAgentOptions } from "../acp/session.js";
export { getHermesGatewayCapabilities } from "../capabilities.js";

export interface HermesGatewayAgentOptions extends Omit<
  AcpAgentOptions,
  "command" | "compaction"
> {
  command?: string;
}

/**
 * Hermes's official ACP viewer of its canonical Gateway authority.
 * Hermes owns daemon discovery, authentication, durable admissions and shared approvals.
 * Closing this client detaches the viewer; it does not shut down the shared Gateway.
 * Configuration and lifecycle operations remain negotiated through native ACP.
 */
export class HermesGatewayAgent extends AcpAgent {
  constructor(options: HermesGatewayAgentOptions = {}) {
    super({
      ...options,
      command: options.command ?? "hermes",
      args: options.args ?? ["acp"],
    });
  }
}
