import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:tls";
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeMailbox } from "../dist/index.js";
import { createMailTransport } from "../dist/connectors/mail/transport.js";

test("mail uses TLS, PEEK, bounded MIME downloads, Draft, UID updates and the approved envelope", async t => {
  const local = { imap: 0, smtp: 0, ca: Buffer.alloc(0), hosts: [] };
  const mailTransport = createMailTransport(async (host,port,protocol) => {
    local.hosts.push(host + ":" + port);
    return { address:"127.0.0.1", port:local[protocol], servername:"localhost", ca:local.ca };
  });
  const cleanup = [];
  t.after(() => { for (const close of cleanup.reverse()) close(); });
  const dir = mkdtempSync(join(tmpdir(), "mau-mail-tls-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir,"tls.cnf"), "[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n");
  execFileSync("openssl", ["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-config","tls.cnf",
    "-subj","/CN=localhost","-keyout","key","-out","cert"], { cwd: dir, stdio: "ignore" });
  local.ca = readFileSync(join(dir,"cert"));
  async function listen(greeting, handler) {
    const server = createServer({ key: readFileSync(join(dir,"key")), cert: local.ca }, socket => {
      const line = handler(socket);
      let buffer = "";
      socket.on("error", () => {});
      socket.on("data", chunk => {
        const lines = (buffer + chunk.toString()).split("\r\n");
        buffer = lines.pop();
        for (const command of lines) line(command);
      });
      socket.write(greeting + "\r\n");
    });
    cleanup.push(() => { server.close(); });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return (server.address()).port;
  }
  const commands = [], envelope = [], deliveries = [];
  const mime = data => ["From: Test <test@example.test>", "Subject: Hello", "Message-ID: <m@example.test>",
    'Content-Type: multipart/mixed; boundary="test0"', "", "--test0", "Content-Type: text/plain; charset=utf-8", "",
    "An inbox fixture.", "--test0", "Content-Type: application/octet-stream", 'Content-Disposition: attachment; filename="sample.txt"',
    "Content-Transfer-Encoding: base64", "", data, "--test0--", ""].join("\r\n");
  let source = mime("YWJj"), useAll = false;
  const drafts = [];
  local.imap = await listen("* OK Ready", socket => {
    let append;
    return line => {
      if (append) {
        append.message += line + "\r\n";
        if (append.message.length >= append.size + 2) {
          drafts.push(append.message.slice(0, append.size));
          socket.write(append.tag + " OK done\r\n");
          append = undefined;
        }
        return;
      }
      const [tag, verb] = line.split(" ");
      if (verb !== "LOGIN") commands.push(line);
      const reply = (value) => socket.write("* " + value + "\r\n");
      switch (verb) {
        case "CAPABILITY": reply("CAPABILITY IMAP4rev1 ID NAMESPACE MOVE SPECIAL-USE"); break;
        case "ID": reply("ID NIL"); break;
        case "NAMESPACE": reply('NAMESPACE (("" "/")) NIL NIL'); break;
        case "LIST":
          reply('LIST (\\HasNoChildren) "/" "INBOX"');
          reply('LIST (\\Drafts) "/" "Drafts"');
          reply(useAll ? 'LIST (\\All) "/" "All Mail"' : 'LIST (\\Archive) "/" "Archive"');
          break;
        case "APPEND":
          append = { tag, size: Number(line.match(/\{(\d+)\}$/)[1]), message: "" };
          socket.write("+ continue\r\n");
          return;
        case "SELECT":
        case "EXAMINE": reply("1 EXISTS"); reply("OK [UIDVALIDITY 123] valid"); break;
        case "UID":
          if (/\b(?:MOVE|STORE)\b/.test(line)) break;
          if (line.includes(" SEARCH ")) reply("SEARCH 4");
          else if (line.includes("BODY.PEEK")) reply(`1 FETCH (UID 4 RFC822.SIZE ${source.length} BODY[]<0> {${source.length}}\r\n${source})`);
          else reply('1 FETCH (UID 4 FLAGS () ENVELOPE (NIL "Hello" (("Test" NIL "test" "example.test")) NIL NIL NIL NIL NIL NIL NIL))');
          break;
      }
      socket.write(tag + " OK done\r\n");
    };
  });
  local.smtp = await listen("220 fixture SMTP", socket => {
    let data, auth = false;
    return line => {
      if (data && line !== ".") { data.push(line); return; }
      if (data) { deliveries.push(data.join("\n")); data = undefined; }
      if (line.startsWith("EHLO")) socket.write("250-fixture\r\n250 AUTH PLAIN\r\n");
      else if (line === "AUTH PLAIN") { auth = true; socket.write("334 \r\n"); }
      else if (auth || line.startsWith("AUTH PLAIN ")) { auth = false; socket.write("235 OK\r\n"); }
      else if (line === "QUIT") socket.end("221 Bye\r\n");
      else if (line === "DATA") { data = []; socket.write("354 Send\r\n"); }
      else { if (/^(MAIL FROM|RCPT TO)/.test(line)) envelope.push(line); socket.write("250 OK\r\n"); }
    };
  });
  const email = domain => ["mau.fixture", domain].join("@");
  const mailbox = normalizeMailbox({ email: email("163.com"), provider: "netease", password: "mock".repeat(4) });
  const gmail = normalizeMailbox({ email: email("gmail.com"), provider: "gmail", password: "mock ".repeat(4) });
  assert.equal(gmail.password,"mock".repeat(4));
  const signal = AbortSignal.timeout(30_000);
  await mailTransport.verify(mailbox, signal);
  await mailTransport.verify(gmail, signal);
  assert.deepEqual(local.hosts,["imap.163.com:993","smtp.163.com:465","imap.gmail.com:993","smtp.gmail.com:465"]);
  assert.deepEqual(deliveries,[]);
  const found = await mailTransport.search(mailbox, { unread:true }, signal);
  assert.equal(found.messages[0].id,"123:4");
  const scoped = await mailTransport.search(mailbox,{folder:"Projects"},signal);
  assert.match(scoped.messages[0].id,/:123:4$/);
  await assert.rejects(mailTransport.read(mailbox, { id:"124:4" }, signal),{code:"mail_message_stale"});
  assert.match((await mailTransport.read(mailbox,{ id:"123:4" },signal)).text,/An inbox fixture/);
  for (const verb of [" ID "," EXAMINE ","BODY.PEEK"]) assert.ok(commands.some(command => command.includes(verb)));
  assert.ok(!commands.some(command => command.includes(" SELECT ")));
  const ref = { id:scoped.messages[0].id };
  const mail = await mailTransport.read(mailbox, ref, signal);
  assert.equal(mail.attachments[0].filename,"sample.txt");
  assert.equal(mail.messageId,"<m@example.test>");
  const file = { ...ref, attachmentId: mail.attachments[0].attachmentId };
  assert.equal((await mailTransport.download(mailbox,file,signal)).bytes.toString(),"abc");
  await assert.rejects(mailTransport.download(mailbox,{ ...file, folder:"INBOX" },signal),{code:"mail_folder_invalid"});
  source = mime(Buffer.alloc(6 * 1024 * 1024 + 1).toString("base64"));
  await assert.rejects(mailTransport.download(mailbox,file,signal),{code:"mail_attachment_not_found"});
  const [big] = (await mailTransport.read(mailbox,ref,signal)).attachments;
  const binary = await mailTransport.download(mailbox,{ ...ref, attachmentId:big.attachmentId },signal);
  assert.equal(binary.bytes.length,6 * 1024 * 1024 + 1);
  const { folders } = await mailTransport.folders(mailbox,{},signal);
  assert.ok(folders.some(item => item.path === "Drafts"));
  await mailTransport.draft(mailbox,{to:"a@example.test",subject:"Draft note",text:"Saved"},signal);
  assert.match(drafts[0],/Subject: Draft note/);
  assert.deepEqual(deliveries,[]);
  await mailTransport.flags(mailbox,{...ref,flag:"starred",value:true},signal);
  await mailTransport.flags(mailbox,{...ref,flag:"seen",value:false},signal);
  await mailTransport.move(mailbox,{...ref,destination:"Later"},signal);
  await mailTransport.archive(mailbox,ref,signal);
  useAll = true;
  await mailTransport.archive(gmail,ref,signal);
  for (const pattern of [/APPEND .*Drafts.*\\Draft\b/, /UID STORE 4 \+FLAGS.*\\Flagged/, /UID STORE 4 -FLAGS.*\\Seen/,
    /UID MOVE 4 .*Later/, /UID MOVE 4 .*Archive/, /UID MOVE 4 .*All Mail/]) assert.match(commands.join("\n"),pattern);
  const sent = await mailTransport.send(mailbox,{to:["a@example.test","b@example.test"],cc:"c@example.test",
    subject:"Fixture",text:"Demo",inReplyTo:"<m@example.test>",references:["<root@example.test>"]},signal);
  assert.equal(sent.accepted,3);
  assert.deepEqual(envelope,[`MAIL FROM:<${mailbox.email}>`,"RCPT TO:<a@example.test>","RCPT TO:<b@example.test>","RCPT TO:<c@example.test>"]);
  assert.equal(deliveries.length,1);
  assert.match(deliveries[0],/In-Reply-To: <m@example.test>/);
  assert.match(deliveries[0],/References: <root@example.test> <m@example.test>/);
});
