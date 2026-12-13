import {DurableObject} from 'cloudflare:workers';
import {equalSecret} from '../../src/security.mjs';
import {rotate,checkArchive,uploadPath,sizeAllowed,uploadSources,securityCheck,backupRecipients,assertRecipient} from './policy.mjs';
interface Env { BACKUP_POLICY?:string; SOURCE_REVISION?:string; BACKUPS:R2Bucket; INGEST:DurableObjectNamespace<BackupIngress>; UPLOAD_TOKENS:string; STATUS_TOKEN:string; RECOVERY_TOKEN:string; HEALTH_CHECK_URL:string; BACKUP_RECIPIENTS?:string; }
const json=(x:unknown,status=200)=>Response.json(x,{status,headers:{'Cache-Control':'no-store'}});
export default {
 async fetch(request:Request,env:Env) {
  const url=new URL(request.url);
  if(url.pathname==='/health')return json({service:'mau-backups',revision:env.SOURCE_REVISION??null});
  if(request.headers.has('Origin'))return json({error:'unauthorized'},401);
  if(url.pathname==='/v1/restore'&&request.method==='GET'&&env.RECOVERY_TOKEN&&await equalSecret(request.headers.get('Authorization'),`Bearer ${env.RECOVERY_TOKEN}`)) {
   const key=url.searchParams.get('key')??'';
   if(!/^(daily|weekly|rolling)\/(router|relay|agents)\/[a-f0-9/.-]+\/(\d{5}\.agepart|manifest\.json)$/.test(key)||key.includes('..'))return json({error:'invalid_key'},400);
   const object=await env.BACKUPS.get(key);if(!object)return json({error:'missing'},404);
   return new Response(object.body,{headers:{'Content-Type':'application/octet-stream','Content-Length':String(object.size),'Cache-Control':'no-store'}});
  }
  if(url.pathname==='/v1/status'&&env.STATUS_TOKEN&&await equalSecret(request.headers.get('Authorization'),`Bearer ${env.STATUS_TOKEN}`)) {
   const entries=await Promise.all(uploadSources(env.UPLOAD_TOKENS).map(async s=>[s,await env.INGEST.getByName(s).status()]));
   return json(Object.fromEntries(entries));
  }
  if(!env.UPLOAD_TOKENS)return json({error:'not_configured'},503);
  for(const [source,token] of Object.entries(JSON.parse(env.UPLOAD_TOKENS))) {
   if(typeof token!=='string'||!token||!await equalSecret(request.headers.get('Authorization'),`Bearer ${token}`))continue;
   if(request.method!=='PUT')return json({error:'upload_only'},405);
   if (url.pathname.startsWith("/v1/upload/rolling/") && env.BACKUP_POLICY!=="rolling") return json({error:"rolling_disabled"},403);
   try {uploadPath(url.pathname,source);} catch{return json({error:'path_refused'},403);}
   return env.INGEST.getByName(source).fetch(request);
  }
  return json({error:'unauthorized'},401);
 },
 async scheduled(_event:ScheduledController,env:Env) {
  const sources=await Promise.all(uploadSources(env.UPLOAD_TOKENS).map(async source=>({source,...await env.INGEST.getByName(source).status()})));
  let healthy=false,unchanged=false;
  // The runtime rejects redirect:'error'. A redirect answer is not ok, so it fails the check as well.
  try {
   const result=await fetch(env.HEALTH_CHECK_URL,{signal:AbortSignal.timeout(10000),redirect:"manual"});
   healthy=result.ok;
   unchanged=healthy && env.BACKUP_POLICY==="rolling" && result.headers.get("X-Mau-Backup")==="unchanged";
  } catch {}
  const checks=await Promise.all(sources.map(async s=>{
    if (s.source!=="router" || !s.lastArchive?.startsWith("rolling/")) return s;
    try {
      await checkArchive(env.BACKUPS,"rolling/router/",s.lastArchive);
      return {...s,unchanged};
    } catch {return {...s,lastSuccess:0};}
  }));
  const check=securityCheck(healthy,checks);
  (check.ok?console.log:console.error)(JSON.stringify({event:'mau_security_check',...check}));
  // A failed check is a failed invocation, so an alert on this Worker's failures sees it.
  if(!check.ok)throw new Error('security_check_failed');
 }
} satisfies ExportedHandler<Env>;
export class BackupIngress extends DurableObject<Env> {
 async status(){return {lastSuccess:await this.ctx.storage.get<number>('lastSuccess')??0,lastArchive:await this.ctx.storage.get<string>('lastArchive')??null};}
 async fetch(request:Request) {
  const url=new URL(request.url),key=url.pathname.slice('/v1/upload/'.length),size=Number(request.headers.get('Content-Length'));
  if(!sizeAllowed(size)||!request.body)return json({error:'invalid_size'},413);
  const checksum=request.headers.get('X-Content-SHA256');if(!checksum||!/^[a-f0-9]{64}$/.test(checksum))return json({error:'checksum_required'},400);
  const day=new Date().toISOString().slice(0,10);
  // Reserved first so concurrent uploads cannot pass the limit together; a request that stores nothing gives it back.
  const charge=(sign:1|-1)=>this.ctx.storage.transaction(async txn=>{
   const old=await txn.get<{day:string;bytes:number;objects:number}>('usage');
   const usage=old?.day===day?old:{day,bytes:0,objects:0};
   if(sign>0&&(usage.bytes+size>4*1024**3||usage.objects>=200))return false;
   await txn.put('usage',{day,bytes:Math.max(0,usage.bytes+sign*size),objects:Math.max(0,usage.objects+sign)});return true;
  });
  if(!await charge(1))return json({error:'daily_backup_quota'},429);
  let stored=false;
  try {
   if(key.endsWith('/manifest.json')) {
    if(size>65536)return json({error:'manifest_too_large'},413);
    const text=await request.text(),manifest=JSON.parse(text),prefix=key.slice(0,key.lastIndexOf('/')+1);
    if(manifest.format!=='age-v1-chunks'||!Array.isArray(manifest.parts)||!manifest.parts.length||manifest.parts.length>100)throw Error('manifest');
    let total=0;
    for(let i=0;i<manifest.parts.length;i++) {
     const part=manifest.parts[i];if(part.name!==`${String(i).padStart(5,'0')}.agepart`)throw Error('part_name');
     const object=await this.env.BACKUPS.head(prefix+part.name);
     if(!object||object.size!==part.bytes||object.customMetadata?.sha256!==part.sha256)throw Error('missing_part');
     total+=part.bytes;
    }
    if(total!==manifest.encryptedBytes)throw Error('size');
    const first=await this.env.BACKUPS.get(prefix+manifest.parts[0].name,{range:{offset:0,length:4096}});
    if(!first)throw Error('missing_part');
    assertRecipient(manifest,new Uint8Array(await first.arrayBuffer()),backupRecipients(this.env.BACKUP_RECIPIENTS));
    const saved=await this.env.BACKUPS.put(key,text,{sha256:checksum,onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{contentType:'application/json'}});
    if(!saved)return json({error:'already_exists'},409);
    stored=true;
    const published={lastSuccess:Date.now(),lastArchive:key};
    if (key.startsWith("rolling/")) {
      await this.ctx.blockConcurrencyWhile(()=>rotate(this.env.BACKUPS,this.ctx.storage,"rolling/"+key.split("/")[1]+"/",key,published));
    } else await this.ctx.storage.put(published);
    console.log(JSON.stringify({event:'backup_complete',source:key.split('/')[1],bytes:total}));
   } else {
    const saved=await this.env.BACKUPS.put(key,request.body,{sha256:checksum,onlyIf:{etagDoesNotMatch:'*'},customMetadata:{sha256:checksum}});
    if(!saved)return json({error:'already_exists'},409);
    stored=true;
   }
   return json({ok:true});
  }catch(error){return json({error:error instanceof Error&&['not_an_age_archive','recipient_refused'].includes(error.message)?error.message:'upload_incomplete'},409);}
  finally {if(!stored)await charge(-1);}
 }
}
