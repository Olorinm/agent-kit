import test from "node:test";
import assert from "node:assert/strict";
import { ConnectorService, Sealer, mailConnector, remoteConnector, builtinConnectors, ConnectorError } from "../dist/index.js";
import { publicAddress, publicUrl, resolvePublic } from "../dist/connectors/public-host.js";
import { setup, signal } from "./fixture.mjs";

test("public destinations reject private, special, mixed and rebound answers",async () => {
  for (const address of ["127.0.0.1","0.0.0.0","10.0.0.1","172.16.2.1","192.168.1.1","192.0.2.1","169.254.169.254",
    "100.64.0.1","224.0.0.1","198.18.1.1","255.255.255.255","::","::1","::ffff:127.0.0.1","fe80::1","fc00::1","2001:db8::1","2002:7f00:1::"]) {
    assert.equal(publicAddress(address),false,address);
  }
  for (const url of ["https://localhost","http://example.org","https://127.1/a","https://0x7f000001","https://[::1]","https://user@host.example"]) {
    assert.throws(() => publicUrl(url), /public_host_required/);
  }
  const good = { address:"1.1.1.1", family:4 }, privateIp = { address:"127.0.0.1",family:4 };
  assert.equal(publicAddress("2606:4700:4700::1111"),true);
  assert.deepEqual(await resolvePublic("cloud.example", async () => [good]), [good]);
  for (const answers of [[],[good,privateIp],[privateIp]])
    await assert.rejects(resolvePublic("cloud.example",async () => answers),/public_host_required/);
});

test("mail coexists with configured connectors, restores sealed accounts and enforces every operation", async t => {
  const s = await setup(); t.after(s.cleanup);
  const calls = [], secret = "fixture".repeat(3);
  const transport = Object.fromEntries(["folders","search","read","download","draft","send","flags","move","archive"].map(action =>
    [action, async (box,input) => { calls.push([action,input]); return action === "download" ? { bytes:Buffer.alloc(600000), name:"test.pdf", mediaType:"application/pdf" } : { action, sender:box.email }; }]));
  transport.verify = async box => { if (box.password !== secret) throw new ConnectorError("mail_auth_failed"); };
  const builtins = builtinConnectors({ baseDirectory:s.directory,stateDirectory:s.directory });
  for (const kind of ["mail","remote","github","notion","feishu","google"]) assert.ok(builtins.some(c => c.kind === kind));
  const opts = { connections:s.connections, connectors:[s.connector,mailConnector(transport),remoteConnector("remote")], store:s.store, sealer:new Sealer(s.sealingKey) };
  let service = new ConnectorService(opts);
  const configuration = { provider:"custom", email:"sample@example.test", password:secret,
    imap:{host:"imap.example.test",port:993},smtp:{host:"smtp.example.test",port:465} };
  const raw = { owner:"@alice", kind:"mail", configuration };
  for (const host of ["127.0.0.1","10.0.0.1","::1","localhost","[::ffff:192.168.0.1]","mail.internal"]) {
    for (const protocol of ["imap","smtp"]) await assert.rejects(service.enroll({ ...raw, configuration:{ ...configuration,
      [protocol]:{ host, port:99 } } },signal()), /public_host_required/);
  }
  const { id } = await service.enroll(raw,signal());
  await assert.rejects(service.enroll(raw,signal()),/mail_already_connected/);
  await assert.rejects(service.enroll({ ...raw, replace:id, owner:"@other" },signal()),/connector_account_not_found/);
  assert.ok(!s.store.credential(id).includes(secret));
  assert.ok(!JSON.stringify(s.store.db.prepare("SELECT * FROM managed_connections").all()).includes(configuration.email));
  service = new ConnectorService(opts);
  await service.restoreManaged();
  const accounts = await service.connections(signal());
  assert.ok(accounts.some(c => c.id === "alice-notes"));
  assert.ok(accounts.some(c => c.id === id && c.account.status === "connected"));
  assert.ok(!JSON.stringify(accounts).includes(secret));
  const caller = await s.verifier.caller(await s.callerToken({ connections:[id] }));
  const prefix = id.replaceAll("-","_") + "__";
  const call = (name,args,c = caller) => service.call(c,prefix+name,args,signal());
  const grant = async op => s.verifier.grant(await s.grant(await service.operation(op.operationId)));
  const ref = { id:"123:7" }, mail = { to:["a@example.test","b@example.test"], cc:["c@example.test"], subject:"Subject", text:"Reply",
    inReplyTo:"<m@example.test>", references:["<root@example.test>"] };
  const checks = [
    ["list_folders",{}, "folders"], ["search_inbox",{folder:"Projects"},"search"], ["read_message",ref,"read"],
    ["download_attachment",{...ref,attachmentId:"a".repeat(64)},"download"],
    ["send_message",mail,"send"], ["save_draft",mail,"draft"], ["set_flag",{...ref,flag:"seen",value:false},"flags"],
    ["move_message",{...ref,destination:"Projects"},"move"], ["archive_message",ref,"archive"],
  ];
  for (const [name,args,action] of checks) {
    const tool = service.tools(caller).find(item => item.name === prefix+name);
    const read = ["folders","search","read","download"].includes(action);
    assert.equal(tool.risk,read ? "read" : "write");
    assert.equal((await call(name,args,{...caller,owner:"other"})).status,"failed");
    assert.equal((await call(name,args,{...caller,connections:[]})).status,"failed");
    if (!read) {
      assert.equal((await call(name,args,{...caller,readOnly:true})).status,"failed");
      const denied = await call(name,args);
      assert.equal(denied.status,"approval_required");
      if (args.to) for (const value of [configuration.email,...mail.to,...mail.cc,mail.subject]) assert.ok(denied.summary.includes(value));
      const approval = await grant(denied);
      service.deny(denied.operationId);
      await assert.rejects(service.approve(approval,signal()),/denied/);
    }
    const op = await call(name,args);
    const outcome = read ? op : await service.approve(await grant(op),signal());
    assert.equal(outcome.status,"completed");
    assert.equal(calls.at(-1)[0],action);
    if (action === "download") {
      const {fileId,size} = outcome.result;
      assert.equal(size,600000);
      assert.ok(JSON.stringify(outcome).length < 500);
      assert.throws(() => service.takeFile(fileId,caller.owner,"other"),/file_not_found/);
      assert.equal(service.takeFile(fileId,caller.owner,caller.agentId).length,size);
      assert.throws(() => service.takeFile(fileId,caller.owner,caller.agentId),/file_not_found/);
    }
    await service.setPolicy(id,{ settings:{ ["mail."+action]:"deny" } },signal());
    assert.equal((await call(name,args)).status,"failed");
    assert.ok(!service.tools(caller).some(item => item.name === prefix+name));
    await service.resetPolicy(id,signal());
  }
  assert.equal(calls.length,checks.length);
  for (const bad of [{cc:"a@example.test\nBcc:other@example.test"},{inReplyTo:"<a>\nBcc: bad"},{references:["invalid"]},{from:"other@example.test"}])
    assert.equal((await call("send_message",{...mail,...bad})).error,"invalid_arguments");
  const pending = await grant(await call("save_draft",mail));
  await service.enroll({ ...raw,replace:id },signal());
  await assert.rejects(service.approve(pending,signal()),/expired/);
  const revoked = await grant(await call("move_message",{...ref,destination:"Archive"}));
  service.revokePending(id,"@alice",caller.agentId);
  await assert.rejects(service.approve(revoked,signal()),/expired/);
  await service.account(id,"disconnect",signal());
  assert.equal((await call("list_folders",{})).status,"failed");
  assert.equal(s.store.credential(id),undefined);
});

test("personal mail and MCP allow private networks and proxy DNS while shared deployments keep address checks", async () => {
  const { mailServers } = await import("../dist/connectors/mail/schema.js");
  for (const host of ["10.0.0.5","198.18.0.2","198.19.255.1","mail.lan"]) {
    const box = { provider:"custom", imap:{host,port:993}, smtp:{host,port:465} };
    assert.equal(mailServers(box,true).imap.host,host);
    assert.throws(() => mailServers(box), /public_host_required/);
    assert.equal(publicUrl("https://" + host + "/mcp",true).hostname,host);
    assert.throws(() => publicUrl("https://" + host + "/mcp"), /public_host_required/);
    assert.throws(() => publicUrl("http://" + host + "/mcp",true));
  }
  for (const domain of ["qq.com","foxmail.com"]) {
    const servers = mailServers({provider:"qq",email:["test",domain].join("@")});
    assert.equal(servers.imap.host,"imap.qq.com");
    assert.equal(servers.smtp.host,"smtp.qq.com");
  }
});
