import { test } from "node:test";
import assert from "node:assert/strict";
import { checkArchive, maintenance, rotate } from "../src/rotation.mjs";

test("paused and unchanged skips export; only renew after 21 days, or export a new snapshot",()=>{
  const saved={createdAt:0,version:2,key:"rolling/agents/x/manifest.json",snapshot:"A"};
  const r={status:"paused",snapshot:{id:"A"}};
  assert.equal(maintenance(r,saved,20*86400000),"skip");
  assert.equal(maintenance(r,saved,21*86400000),"renew");
  assert.equal(maintenance(r,{...saved,restoredAt:21*86400000},22*86400000),"skip");
  assert.equal(maintenance(r,{...saved,snapshot:"B"},1),"archive");
  assert.equal(maintenance(r,{...saved,key:"daily/agents/x"},1),"archive");
  assert.equal(maintenance({...r,status:"running"},saved,21*86400000),"skip");
});

function fixture(scope="rolling/router/") {
  const state = new Map();
  const removed=[];
  const keys=[1,2,3].map(i=>scope+"2026-01-10-"+String(i).repeat(36)+"/manifest.json");
  const sha256="a".repeat(64);
  const manifest={format:"age-v1-chunks",source:scope.split("/")[1],environmentId:scope.split("/")[2],
    encryptedBytes:14,parts:[{name:"00000.agepart",bytes:14,sha256}]};
  const storage = {
    get:k=>state.get(k),
    put(k,v){
      if (this.fail) throw Error("commit_failed");
      if (typeof k==="string") state.set(k,v);
      else for (const [key,value] of Object.entries(k)) state.set(key,value);
    }
  };
  const part=k=>k.replace("manifest.json","00000.agepart");
  const pointer=()=>state.get("backup")?.key ?? state.get("lastArchive");
  const bucket={
    get:async k=>keys.includes(k)&&!removed.includes(k)?{size:200,json:async()=>manifest}:null,
    head:async k=>removed.includes(k)?null:{size:14,checksums:{toJSON:()=>({sha256:k===bucket.corrupt?"b".repeat(64):sha256})}},
    delete:async paths=>{
      assert.ok(pointer() && !paths.includes(pointer()),"publish before pruning");
      assert.ok(state.get("rollingHistory").includes(pointer()));
      if (bucket.fail) throw Error("delete_failed");
      removed.push(...paths);
    }
  };
  const publish=k=>rotate(bucket,storage,scope,k,scope.startsWith("rolling/agents/")?{backup:{key:k}}:{lastArchive:k});
  return {bucket,storage,scope,state,removed,keys,part,publish,pointer};
}

for (const scope of ["rolling/router/","rolling/agents/"+"a".repeat(36)+"/"]) {
  test("publish one verified copy per owner, retaining the old one if validation or commit fails: "+scope,async()=>{
    const {bucket,storage,state,removed,keys,part,publish,pointer}=fixture(scope);
    const [a,b]=keys;
    await publish(a);
    bucket.corrupt=part(b);
    await assert.rejects(publish(b),/bad_checksum/);
    bucket.corrupt="";
    storage.fail=true;
    await assert.rejects(publish(b),/commit_failed/);
    storage.fail=false;
    assert.equal(pointer(),a);
    assert.deepEqual(state.get("rollingHistory"),[a]);
    assert.deepEqual(removed,[]);
    await publish(b);
    await publish(b);
    assert.deepEqual(removed,[part(a),a]);
    assert.equal(pointer(),b);
    assert.deepEqual(state.get("rollingHistory"),[b]);
  });
}

test("migrate two previous copies, retry a failed deletion and never delete outside the scope",async()=>{
  const {bucket,storage,state,removed,keys,part,publish,pointer,scope}=fixture();
  const [a,b,c]=keys;
  state.set("rollingHistory",[b,a]);
  bucket.fail=true;
  await assert.rejects(publish(c),/delete_failed/);
  assert.equal(pointer(),c);
  assert.deepEqual(removed,[]);
  bucket.fail=false;
  await publish(c);
  assert.deepEqual(removed,[part(b),b,part(a),a]);
  assert.deepEqual(state.get("rollingHistory"),[c]);
  await assert.rejects(checkArchive(bucket,scope,"daily/router/manifest.json"),/unsafe_archive_scope/);
  await assert.rejects(checkArchive(bucket,"rolling/relay/",a),/unsafe_archive_scope/);
  await assert.rejects(rotate(bucket,storage,scope,c,{lastArchive:a}),/wrong_archive_pointer/);
  state.set("rollingHistory",[c,"weekly/router/manifest.json"]);
  await assert.rejects(publish(c),/unsafe_archive_scope/);
  assert.equal(removed.length,4);
});

test("an unrelated Relay rolling archive retains its original two generations",async()=>{
  const {state,keys,publish,removed,part}=fixture("rolling/relay/");
  for (const key of keys) await publish(key);
  assert.deepEqual(state.get("rollingHistory"),[keys[2],keys[1]]);
  assert.deepEqual(removed,[part(keys[0]),keys[0]]);
});
