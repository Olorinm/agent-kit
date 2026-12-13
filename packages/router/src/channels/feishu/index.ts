import { z } from "zod";
import { Client, Domain } from "@larksuiteoapi/node-sdk";
import { configFile, connectionFields, defineChannel, key } from "../api.js";
import { loadFeishuCredentials } from "../../services/feishu/cli.js";
import { FeishuChannel } from "./channel.js";

export { FeishuChannel, feishuEvents } from "./channel.js";
export { feishuActivity } from "./activity.js";
export { FEISHU_EMOJIS } from "./emojis.js";

const ownerMismatch = (addresses: string[], ownerOpenId: string) => addresses.length && (addresses.length !== 1 || addresses[0] !== ownerOpenId);

export const feishuChannel = defineChannel({
  kind: "feishu",
  schema: z.object({ ...connectionFields, kind: z.literal("feishu"),
    credentialsFile: configFile, domain: z.enum(["feishu", "lark"]).default("feishu") }).strict(),
  account: (config, { files }) => {
    const credentials = loadFeishuCredentials(files.path(config.credentialsFile)).credentials;
    if (ownerMismatch(config.ownerAddresses, credentials.ownerOpenId)) throw new Error("feishu_owner_binding_mismatch");
    return key(credentials.domain, credentials.appId);
  },
  create: (config, { files }) => {
    const credentialsFile = files.path(config.credentialsFile);
    const { credentials, appSecret } = loadFeishuCredentials(credentialsFile);
    if (ownerMismatch(config.ownerAddresses, credentials.ownerOpenId)) throw new Error("feishu_owner_binding_mismatch");
    return {
      adapter: new FeishuChannel({ appId: credentials.appId, appSecret, domain: credentials.domain }),
      reload: () => {
        const loaded = loadFeishuCredentials(credentialsFile);
        if (loaded.credentials.ownerOpenId !== credentials.ownerOpenId) throw new Error("feishu_owner_binding_mismatch");
        return new FeishuChannel({ appId: loaded.credentials.appId, appSecret: loaded.appSecret, domain: loaded.credentials.domain });
      },
      ownerAddresses: [credentials.ownerOpenId], namespace: credentials.appId,
    };
  },
  check: async (config, files) => {
    const { credentials, appSecret } = loadFeishuCredentials(files.path(config.credentialsFile));
    const client = new Client({ appId: credentials.appId, appSecret, domain: credentials.domain === "lark" ? Domain.Lark : Domain.Feishu,
      logger: { error() {}, warn() {}, info() {}, debug() {}, trace() {} } });
    const result = await client.request({ method: "GET", url: "/open-apis/bot/v3/info", timeout: 15_000 });
    if (result.code !== 0 || !result.bot?.open_id) throw new Error("feishu_bot_unavailable");
    return { status: "verified", detail: "Bot identity verified" } as const;
  },
});
