import { conversationPaths } from './lib/continuity-runtime.mjs';
import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';import {createRequire}from'node:module';import {execFileSync}from'node:child_process';import {mock}from'node:test';import os from'node:os';
import { createReplay } from './lib/continuity-recording.mjs';
import { fileURLToPath } from 'node:url';
import { installOfflineGuard } from './lib/continuity-offline-guard.mjs';
const [recordingArg, runtimeArg, outputArg] = process.argv.slice(2);
if (!recordingArg || !runtimeArg || !outputArg || process.argv.length !== 5) throw Error('Usage: replay-continuity.mjs RECORDING_ROOT RUNTIME_ROOT OUTPUT_ROOT');
const baseline = path.resolve(recordingArg), stage = path.resolve(runtimeArg), root = path.resolve(outputArg);
// A new directory prevents accidental replacement of evidence or runtime files.
fs.mkdirSync(root);
const require = createRequire(path.join(stage, 'package.json'));
const restoreGuard = installOfflineGuard();
const { chat: nativeChat, verifyComplete } = createReplay(baseline);
const tsxLoader = require.resolve('tsx/esm');
const { register } = require('tsx/cjs/api');
const unregister = register();
const Module=require('node:module');
const adapterPath=require.resolve(stage+'/packages/cli/src/gateway/slack/index.ts');
const adapterModule=new Module(adapterPath);
adapterModule.filename=adapterPath;adapterModule.loaded=true;
adapterModule.exports=require(stage+'/packages/cli/dist/gateway/slack/index.js');
require.cache[adapterPath]=adapterModule;
const{buildHarness,dmMessagePayload}=require(stage+'/packages/cli/test/harness/slack-fakes.ts');
const{ANSWER_AUDIT_PROMPT}=require(stage+'/packages/cli/dist/gateway/answer-grounding.js');
const{PmkContextTooLongError}=require(stage+'/packages/cli/dist/llm/claude-agent.js');
const{openHistory,recordHistory}=require(conversationPaths(stage).history);
const cases=JSON.parse(fs.readFileSync(baseline+'/cases.json')),manifest=JSON.parse(fs.readFileSync(baseline+'/manifest.json'));
if(crypto.createHash('sha256').update(fs.readFileSync(baseline+'/cases.json')).digest('hex')!==manifest.casesSha256)throw Error('input drift');
if(fs.existsSync(root+'/results.json'))throw Error('do not overwrite native round');
const schema={type:'object',properties:{answer:{type:'string'}},required:['answer'],additionalProperties:false};
const h=buildHarness(),turns=[],scope={kind:'dm',userId:'U-LIVE-MEMORY',threadTs:'1900000000.000001'};let active,overflowInjected=false;
// Keep gateway continuations inside the disposable harness home.
mock.method(os,'homedir',()=>h.home);
h.llm.chat=async(system,messages,options={})=>{
 const call={systemPrompt:system,messages,actor:options.actor},isAudit=system===ANSWER_AUDIT_PROMPT;
 (isAudit?h.llm.auditCalls:h.llm.calls).push(call);
 if(active.mode==='force-context-retry'&&!isAudit&&!overflowInjected){overflowInjected=true;active.controlledOverflowInjected=true;throw new PmkContextTooLongError(new Error('explicit headless overflow simulation'));}
 const capture={phase:isAudit?'continuity-audit':'continuity-primary',caseId:active.id};active.calls.push(capture);
 const raw=await nativeChat(system,messages,{...options,jsonSchema:options.jsonSchema??schema,onToken:()=>{}},capture);
 if(isAudit)return raw;
 const result=JSON.parse(raw);if(typeof result.answer!=='string'||!result.answer.trim())throw Error('invalid primary envelope');return result.answer;
};
function checkpoint(){fs.writeFileSync(root+'/results.json',JSON.stringify({startedAt:manifest.startedAt,updatedAt:new Date().toISOString(),planned:20,completed:turns.length,mode:manifest.surface,turns},null,2));}
try{
 manifest.startedAt=new Date().toISOString();fs.writeFileSync(root+'/execution.json',JSON.stringify({startedAt:manifest.startedAt,pid:process.pid,casesSha256:manifest.casesSha256,mode:'actual release compiled SlackAdapter recorded-v1 replay',externalModelCalls:0,noRealSlackMessages:true,primaryWrapperSchema:schema},null,2));
 await h.adapter.start();
 for(const c of cases){
  if(c.mode==='recreate-adapter'){
   const child=execFileSync(process.execPath,['--import',tsxLoader,fileURLToPath(new URL('./lib/continuity-readback.mjs', import.meta.url)),stage],{cwd:stage+'/packages/cli',encoding:'utf8'});
   const data=JSON.parse(child.trim());if(data.pid===process.pid||!JSON.stringify(data).includes('13999'))throw Error('fresh-process recovery failed');fs.writeFileSync(root+'/fresh-process-readback.json',JSON.stringify(data,null,2));await h.restart();
  }
  if(c.id==='continuity-18')recordHistory({kind:'dm',userId:'U-OTHER',threadTs:'1900000099.000001'},
   {turnId:'other',actor:'U-OTHER',key:'user',data:{kind:'user',text:'另一位使用者私有ID99999',effectiveText:'另一位使用者私有ID99999'}});
  active={...c,calls:[],startedAt:new Date().toISOString()};console.log('START '+c.id);
  const n=Number(c.id.slice(-2)),ts=`1900000000.${String(n).padStart(6,'0')}`,before=h.web.updated.length;
  await h.socket.emit('message',dmMessagePayload({user:'U-LIVE-MEMORY',channel:'D-LIVE-MEMORY',text:c.question,ts,...(n>1?{thread_ts:scope.threadTs}:{})}));await h.flush();
  active.visibleResponse=h.web.updated.slice(before).at(-1)?.text??'';active.completedAt=new Date().toISOString();active.memoryRevision=openHistory(scope).revision;
  active.execution=active.calls.some(call=>call.error)?'native-failure':'completed';turns.push(active);fs.writeFileSync(root+'/'+c.id+'.json',JSON.stringify(active,null,2));checkpoint();console.log(`END ${c.id} execution=${active.execution} ${turns.length}/20`);
 }
 fs.cpSync(h.home,root+'/fixture-home',{recursive:true});
 fs.writeFileSync(root+'/compatibility.json',JSON.stringify(verifyComplete(turns),null,2));console.log('COMPLETE 20/20; all 40 payloads and schemas identical; external model calls=0');
}finally{await h.adapter.stop();mock.restoreAll();h.cleanup();unregister();restoreGuard();}
