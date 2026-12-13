import { it, vi, expect } from "vitest";
import { feishuEvents, FeishuChannel } from "../src/channels/feishu/channel.js";
import { DurableStore } from "../src/communication/store.js";
import { CliWork } from "../src/execution/work.js";
import { CommunicationCore } from "../src/communication/core.js";

it("webhook mode uses the real router receipt, sender checks and deduplication without opening a socket",async()=>{
  vi.stubEnv("MAU_DEMAND_TOKEN","test");
  vi.stubEnv("MAU_FEISHU_WEBHOOK_APP","fixture");
  const store=new DurableStore(":memory:","agent"), core=new CommunicationCore("agent",store,new CliWork(store));
  const channel=new FeishuChannel({appId:"fixture",appSecret:"test"});
  const ws=vi.spyOn(channel.channel as unknown as {connectWebSocket(timeout:number):Promise<void>},"connectWebSocket").mockResolvedValue();
  vi.spyOn(channel.channel.rawClient,"request").mockResolvedValue({code:0,bot:{open_id:"bot",app_name:"fixture"}});
  core.register({id:"feishu",ownerAddresses:["owner"]},channel);
  try {
    await core.start();
    expect(ws).not.toHaveBeenCalled();
    expect(feishuEvents.ready("fixture")).toBe(true);
    const kind="im.message.receive_v1";
    const event={sender:{sender_id:{open_id:"owner"},sender_type:"user"},
      message:{message_id:"one",chat_id:"chat",chat_type:"p2p",message_type:"text",
        content:JSON.stringify({text:"test"}),create_time:String(Date.now())}};
    await expect(feishuEvents.accept("other",kind,event)).rejects.toThrow("not_ready");
    await feishuEvents.accept("fixture",kind,event);
    await feishuEvents.accept("fixture",kind,event);
    await feishuEvents.accept("fixture",kind,{...event,message:{...event.message,chat_type:"group",message_id:"two"}});
    expect(core.status().inbox).toHaveLength(1);
  } finally {await core.stop();store.close();vi.unstubAllEnvs();vi.restoreAllMocks();}
  expect(feishuEvents.ready("fixture")).toBe(false);
});
