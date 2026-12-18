import test from "node:test";
import assert from "node:assert/strict";
import {projectProgress} from "../dist/progress.js";
const project=(method,params)=>projectProgress({type:"native.notification",runId:"r",notification:{method,params}}).at(-1);
test("preserve model, usage semantics and separate cache writes",()=>{
  const a=project("claude.message",{type:"assistant",message:{id:"a",model:"m",usage:{cache_creation_input_tokens:9}}});
  assert.deepEqual([a.responseId,a.model,a.cacheWriteInputTokens,a.semantics],["a","m",9,"incremental"]);
  assert.equal(project("claude.message",{type:"result",total_cost_usd:0.03,usage:{}}).costUsd,0.03);
  const p=project("pi/message_end",{event:{type:"message_end",message:{role:"assistant",provider:"p",usage:{cacheWrite:12}}}});
  assert.deepEqual([p.provider,p.cacheWriteInputTokens],["p",12]);
});
test("respect nested command errors and interruptions",()=>{
  const tool=item=>project("item/completed",{item:{type:"commandExecution",...item}});
  assert.equal(tool({rawOutput:{exit_code:9}}).status,"failed");
  assert.equal(tool({status:"interrupted"}).status,"interrupted");
});
test("preserve native provider spellings without inferring a provider from a model",()=>{
  const projectTotal=total=>project("thread/tokenUsage/updated",{tokenUsage:{total}});
  for(const key of ["modelProvider","model_provider"])
    assert.equal(projectTotal({[key]:"backend"}).provider,"backend");
  assert.equal(projectTotal({model:"model-only"}).provider,undefined);
});
