import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import windowless from './worker-windowless.cjs';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const SHA=/^[a-f0-9]{40}$/;
export const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function requireThat(ok,reason){if(!ok)throw new Error(reason);}
export function parseArgs(args){
  const out={mode:'prepare'};let selected=false;
  for(let i=0;i<args.length;i++){
    const a=args[i];
    if(['--prepare','--publish','--verify'].includes(a)){requireThat(!selected,'multiple modes');selected=true;out.mode=a.slice(2);}
    else if(['--revision','--artifact','--report','--token-file','--wrangler-dist'].includes(a)){requireThat(args[i+1]&&!args[i+1].startsWith('--'),'missing argument');out[a.slice(2)]=args[++i];}
    else throw new Error('unknown argument');
  }
  requireThat(SHA.test(out.revision||'')&&out.artifact&&out.report,'revision, artifact and report required');
  requireThat(path.resolve(out.report)!==path.resolve(out['token-file']||''),'report cannot overwrite credential');
  return out;
}
export function run(exe,args,options={},executor=execFile){
  const env={...process.env,...options.env};
  env.PATH=['C:/Program Files/Git/cmd',path.dirname(process.execPath),env.PATH||env.Path||''].join(path.delimiter);
  delete env.Path;
  return new Promise((resolve,reject)=>executor(exe,args,{cwd:ROOT,timeout:120000,maxBuffer:32*1024*1024,encoding:'utf8',...options,env:windowless.windowlessEnv(env),windowsHide:true,shell:false},(err,stdout)=>err?reject(new Error('hidden child failed')):resolve(stdout)));
}
const git=(...args)=>run('C:/Program Files/Git/cmd/git.exe',['-c','core.filemode=false','-c','credential.interactive=false',...args]);
export async function freshSource(revision,gitFn=git){
  requireThat(['https://github.com/bergvictor/aimoney','git@github.com:bergvictor/aimoney'].includes((await gitFn('remote','get-url','origin')).trim().replace(/\.git$/,'')),'unexpected origin');
  const remote=(await gitFn('ls-remote','origin','refs/heads/master')).trim();
  requireThat(remote===revision+'\trefs/heads/master','authoritative master differs');
  requireThat((await gitFn('rev-parse','HEAD')).trim()===revision,'HEAD differs');
  requireThat(!(await gitFn('status','--porcelain=v1','--untracked-files=no')).trim(),'tracked source dirty');
  return revision;
}
export function extractTar(bytes){
  const files=new Map();let offset=0;
  while(offset+512<=bytes.length){
    const h=bytes.subarray(offset,offset+512);if(h.every(v=>v===0))break;
    const txt=(a,n)=>h.subarray(a,a+n).toString('utf8').split('\0')[0];
    const name=[txt(345,155),txt(0,100)].filter(Boolean).join('/'),size=parseInt(txt(124,12).trim(),8),type=txt(156,1);
    requireThat(Number.isSafeInteger(size)&&size>=0&&size<=8*1024*1024&&offset+512+size<=bytes.length,'invalid archive size');
    requireThat(!name.startsWith('/')&&!name.includes('\\')&&!name.split('/').includes('..'),'unsafe archive path');
    offset+=512;
    if(type==='0'||type===''){requireThat(!files.has(name),'duplicate archive member');files.set(name,Buffer.from(bytes.subarray(offset,offset+size)));}
    else requireThat(['5','g','x'].includes(type),'unsupported archive member');
    offset+=Math.ceil(size/512)*512;
  }
  requireThat(files.has('public/index.html')&&files.has('functions/api/[[path]].js')&&files.has('worker/src/index.js'),'incomplete runtime archive');
  return files;
}
export function stampFiles(files,revision,manifest){
  requireThat(SHA.test(revision),'full revision required');
  const config=files.get('worker/wrangler.toml')?.toString('utf8')||'';
  const cronLine=config.match(/^crons\s*=\s*(\[[^\n]+\])/m);
  requireThat(cronLine&&same(JSON.parse(cronLine[1]),manifest.worker.crons),'unexpected worker crons');
  requireThat(config.includes('database_id = "'+manifest.database_id+'"')&&config.includes('binding = "AI"'),'unexpected worker bindings');
  const rev=files.get('worker/src/rev.js')?.toString('utf8')||'';
  requireThat(rev.includes('export const WORKER_REV = "unknown";'),'unexpected revision stamp');
  files.set('worker/src/rev.js',Buffer.from(rev.replace('export const WORKER_REV = "unknown";','export const WORKER_REV = "'+revision+'";')));
  files.set('public/release.json',Buffer.from(JSON.stringify({project:'aimoney',revision,release:JSON.parse(files.get('package.json')).version})+'\n'));
  return files;
}
async function runtimeFiles(revision,manifest){
  const archive=await run('C:/Program Files/Git/cmd/git.exe',['archive','--format=tar',revision,'--','public','functions','worker','wrangler.toml','package.json'],{encoding:null});
  return stampFiles(extractTar(archive),revision,manifest);
}
async function prepare(directory,files,revision){
  await fs.mkdir(directory,{recursive:false});
  for(const [name,bytes]of files){const target=path.join(directory,name);await fs.mkdir(path.dirname(target),{recursive:true});await fs.writeFile(target,bytes);}
  const proof={revision,files:Object.fromEntries([...files].map(([n,b])=>[n,hash(b)]))};
  await fs.writeFile(path.join(directory,'cockpit-artifact.json'),JSON.stringify(proof,null,2)+'\n');
  return proof;
}
async function checkArtifact(directory,files,revision){
  const proof=JSON.parse(await fs.readFile(path.join(directory,'cockpit-artifact.json'),'utf8'));
  requireThat(proof.revision===revision&&same(proof.files,Object.fromEntries([...files].map(([n,b])=>[n,hash(b)]))),'artifact source differs');
  for(const [name,bytes]of files)requireThat(hash(await fs.readFile(path.join(directory,name)))===hash(bytes),'artifact file differs');
  // Reject injected runtime code as well as modified committed files.
  async function walk(dir,prefix=''){for(const entry of await fs.readdir(dir,{withFileTypes:true})){const rel=prefix+entry.name;requireThat(!entry.isSymbolicLink(),'artifact symlink refused');if(entry.isDirectory())await walk(path.join(dir,entry.name),rel+'/');else requireThat(files.has(rel),'unexpected runtime file');}}
  for(const dir of ['public','functions','worker'])await walk(path.join(directory,dir),dir+'/');
  return proof;
}
async function credential(options){
  let token;
  if(options['token-file']){const filename=await fs.realpath(path.resolve(options['token-file']));requireThat(!filename.toLowerCase().startsWith(ROOT.toLowerCase()+path.sep),'external token required');token=(await fs.readFile(filename,'utf8')).trim();}
  else{const s=await fs.readFile(path.join(os.homedir(),'.wrangler/config/default.toml'),'utf8');token=s.match(/^oauth_token\s*=\s*"([^"\r\n]+)"/m)?.[1];const expiry=s.match(/^expiration_time\s*=\s*"([^"\r\n]+)"/m)?.[1];requireThat(!expiry||Date.parse(expiry)>Date.now()+60000,'OAuth expired: refresh Wrangler authentication first');}
  requireThat(token&&!/\s/.test(token),'Cloudflare credential unavailable');return token;
}
function provider(token,manifest){return async(route,body)=>{
  const r=await fetch('https://api.cloudflare.com/client/v4/accounts/'+manifest.account_id+route,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(30000)});
  requireThat(r.ok,'Cloudflare API HTTP '+r.status);const data=await r.json();requireThat(data.success===true,'Cloudflare API rejected request');return data.result;
};}
export function schemaProof(results,required){
  const names=new Set(results.flatMap(r=>r.results||[]).map(r=>r.name));
  requireThat(required.every(n=>names.has(n)),'required D1 tables missing; migrations must be applied separately');
  return required;
}
export function bindingProof(settings,manifest){
  const rows=settings.bindings||[];
  requireThat(rows.find(x=>x.name==='ADMIN_TOKEN')?.type==='secret_text','ADMIN_TOKEN secret missing');
  requireThat(rows.find(x=>x.name==='AI')?.type==='ai','AI binding missing');
  const db=rows.find(x=>x.name==='DB');requireThat(db?.type==='d1'&&(db.id||db.database_id)===manifest.database_id,'D1 binding differs');
  requireThat(rows.every(x=>['ADMIN_TOKEN','AI','DB','GITHUB_TOKEN'].includes(x.name)),'unknown binding would be overwritten');
  return rows.map(x=>({name:x.name,type:x.type,...(x.name==='DB'?{database_id:manifest.database_id}:{})})).sort((a,b)=>a.name.localeCompare(b.name));
}
async function privateSnapshot(cf,manifest){
  const settings=await cf('/workers/scripts/'+manifest.worker.name+'/settings');
  const project=await cf('/pages/projects/'+manifest.pages.project);
  const production=project.deployment_configs?.production;
  requireThat(production?.env_vars?.ADMIN_TOKEN?.type==='secret_text','Pages ADMIN_TOKEN secret missing');
  requireThat(production?.d1_databases?.DB?.id===manifest.database_id,'Pages D1 binding differs');
  return {worker:bindingProof(settings,manifest),pagesEnvironment:JSON.stringify(production.env_vars),pagesDatabase:JSON.stringify(production.d1_databases)};
}
export async function verifyPublic(manifest,revision,files,fetchFn=fetch){
  const request=async(origin,p)=>{const u=new URL(p,origin);u.searchParams.set('verify',revision+'-'+Date.now());return fetchFn(u,{headers:{'Cache-Control':'no-cache','Accept-Encoding':'identity'},redirect:'manual',signal:AbortSignal.timeout(15000)});};
  const release=await request(manifest.pages.url,'/release.json');requireThat(release.status===200&&(await release.json()).revision===revision,'Pages revision differs');
  const hashes=[];
  for(const source of manifest.pages.public_assets){const p=source==='public/index.html'?'/':'/'+source.slice(7);const r=await request(manifest.pages.url,p);requireThat(r.status===200&&hash(Buffer.from(await r.arrayBuffer()))===hash(files.get(source)),'Pages asset differs: '+p);hashes.push({path:p,sha256:hash(files.get(source))});}
  const health=await request(manifest.pages.url,'/api/health');requireThat(health.status===200&&(await health.json()).ok===true,'Pages health failed');
  const denied=await request(manifest.pages.url,'/api/today');requireThat([401,403].includes(denied.status),'private cockpit exposed or unavailable');await denied.body?.cancel();
  const worker=await request(manifest.worker.url,'/');const status=await worker.json();requireThat(worker.status===200&&status.ok===true&&status.rev===revision,'worker revision differs');
  return {revision,public_asset_hashes:hashes,health:true,unauthenticated_today_status:denied.status,worker:{ok:true,rev:status.rev}};
}
export async function main(args=process.argv.slice(2)){
  const options=parseArgs(args),report={mode:options.mode,revision:options.revision,complete:false,started_at:new Date().toISOString()};
  requireThat(process.platform==='win32'&&os.hostname().toUpperCase()==='VLADDYDADDY','MAIN required');
  const directory=path.resolve(options.artifact),reportPath=path.resolve(options.report);
  requireThat(!reportPath.toLowerCase().startsWith(directory.toLowerCase()+path.sep),'report must be outside artifact');
  const lockPath=path.join(os.tmpdir(),'aimoney-cockpit-delivery.lock');let lock;
  try{
    lock=await fs.open(lockPath,'wx');await lock.writeFile(JSON.stringify({pid:process.pid,started_at:report.started_at}));
    const manifest=JSON.parse(await fs.readFile(path.join(ROOT,'deploy/cockpit-delivery.json'),'utf8'));
    requireThat(manifest.executor_host==='MAIN'&&manifest.account_id==='97120bae9770152d66a6881976a2a2d4','unexpected delivery target');
    await freshSource(options.revision);
    const files=await runtimeFiles(options.revision,manifest);
    const cli=await fs.realpath(path.resolve(options['wrangler-dist']||path.join(ROOT,'node_modules/wrangler/wrangler-dist/cli.js')));
    requireThat(path.basename(cli)==='cli.js'&&path.basename(path.dirname(cli))==='wrangler-dist','direct Wrangler distribution required');
    const toolPackage=path.dirname(path.dirname(cli)),toolModules=path.dirname(toolPackage);
    requireThat(JSON.parse(await fs.readFile(path.join(toolPackage,'package.json'),'utf8')).version===manifest.wrangler_version,'Wrangler pin differs');
    requireThat(JSON.parse(await fs.readFile(path.join(toolModules,'esbuild/package.json'),'utf8')).version==='0.28.1','esbuild pin differs');
    if(options.mode==='prepare'){report.artifact=await prepare(directory,files,options.revision);report.prepared=true;}
    else{
      await checkArtifact(directory,files,options.revision);
      const token=await credential(options),cf=provider(token,manifest),before=await privateSnapshot(cf,manifest);
      report.schema_tables=schemaProof(await cf('/d1/database/'+manifest.database_id+'/query',{sql:"SELECT name FROM sqlite_master WHERE type='table'"}),manifest.required_tables);
      if(options.mode==='publish'){
        await freshSource(options.revision);report.publication_started=true;
        const env={CLOUDFLARE_ACCOUNT_ID:manifest.account_id,CLOUDFLARE_API_TOKEN:token,WRANGLER_SEND_METRICS:'false',CI:'true'};
        const invoke=argv=>run(process.execPath,['--require',path.join(ROOT,'deploy/worker-windowless.cjs'),cli,...argv],{cwd:directory,env,timeout:300000});
        await invoke(['pages','deploy','public','--project-name',manifest.pages.project,'--branch','master','--commit-hash',options.revision,'--commit-dirty=false']);report.pages_published=true;
        await invoke(['deploy','--config','worker/wrangler.toml','--keep-vars','--message','git:'+options.revision]);report.worker_published=true;
      }
      let last;
      for(let attempt=0;attempt<(options.mode==='publish'?6:1);attempt++){
        try{report.live=await verifyPublic(manifest,options.revision,files);last=null;break;}catch(e){last=e;if(attempt<5&&options.mode==='publish')await new Promise(resolve=>setTimeout(resolve,3000));}
      }
      if(last)throw last;
      const after=await privateSnapshot(cf,manifest);requireThat(same(before,after),'bindings or Pages environment changed');
      const schedules=await cf('/workers/scripts/'+manifest.worker.name+'/schedules');
      report.crons=(schedules.schedules||[]).map(s=>s.cron).sort();requireThat(same(report.crons,[...manifest.worker.crons].sort()),'live cron schedules differ');
      await freshSource(options.revision);report.bindings=after.worker;report.complete=true;
    }
  }catch(error){report.error=error.message==='hidden child failed'?'hidden child failed; inspect local Wrangler log':String(error.message).replace(/Bearer\s+\S+/gi,'Bearer [redacted]');process.exitCode=1;}
  finally{if(lock){await lock.close();await fs.unlink(lockPath);}report.finished_at=new Date().toISOString();await fs.mkdir(path.dirname(reportPath),{recursive:true});await fs.writeFile(reportPath,JSON.stringify(report,null,2)+'\n');}
  console.log(JSON.stringify(report));return report;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(()=>{console.error('Cockpit delivery failed before execution');process.exitCode=1;});
