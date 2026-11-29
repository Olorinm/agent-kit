import { createRequire } from "node:module";

const { version } = createRequire(import.meta.url)("../../../package.json") as { version: string };
export const loadConfigBotAgent = () => `AgentRouter/${version}`;
export const loadConfigRouteTag = (): undefined => undefined;
export const listIndexedWeixinAccountIds = (): string[] => [];
export const loadWeixinAccount = (_id: string): undefined => undefined;
