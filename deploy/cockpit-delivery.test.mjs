import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {parseArgs,run,freshSource,stampFiles,schemaProof,bindingProof,verifyPublic,hash} from './cockpit-delivery.mjs';
const revision='a'.repeat(40);
const manifest=JSON.parse(await fs.readFile(new URL('./cockpit-delivery.json',import.meta.url),'utf8'));
test('explicit modes and required full revision',()=>{
 assert.equal(parseArgs(['--publish','--revision',revision,'--artifact','C:/stage','--report','C:/receipt','--wrangler-dist','C:/tools/cli.js']).mode,'publish');
 assert.throws(()=>parseArgs(['--prepare','--publish']));
 assert.throws(()=>parseArgs(['--revision','short','--artifact','a','--report','r']));
});
test('every native child is hidden, shell-free and inherits preload and Git PATH',async()=>{
 let captured;await run('example.exe',['argument'],{env:{CUSTOM:'yes'}},(exe,args,options,callback)=>{captured=options;callback(null,'ok');});
 assert.equal(captured.windowsHide,true);assert.equal(captured.shell,false);assert.match(captured.env.NODE_OPTIONS,/worker-windowless.cjs/);assert.match(captured.env.PATH,/Git[\\/]cmd/);assert.equal(captured.env.CUSTOM,'yes');
});
test('fresh source rejects stale authoritative master or tracked modifications',async()=>{
 const git=async(...a)=>a[0]==='remote'?'https://github.com/bergvictor/aimoney.git':a[0]==='ls-remote'?revision+'\trefs/heads/master':a[0]==='rev-parse'?revision:'';
 assert.equal(await freshSource(revision,git),revision);
 await assert.rejects(freshSource('b'.repeat(40),git),/authoritative master/);
 await assert.rejects(freshSource(revision,async(...a)=>a[0]==='status'?' M public/app.js':git(...a)),/dirty/);
});
test('stamps exact worker and Pages revision and refuses cron drift',()=>{
 const files=()=>new Map([['worker/wrangler.toml',Buffer.from('crons = '+JSON.stringify(manifest.worker.crons)+'\ndatabase_id = "'+manifest.database_id+'"\nbinding = "AI"')],['worker/src/rev.js',Buffer.from('export const WORKER_REV = "unknown";\n')],['package.json',Buffer.from('{"version":"0.1.0"}')]]);
 const result=stampFiles(files(),revision,manifest);assert.match(result.get('worker/src/rev.js').toString(),new RegExp(revision));assert.equal(JSON.parse(result.get('public/release.json')).revision,revision);
 const drift=files();drift.set('worker/wrangler.toml',Buffer.from('crons = []'));assert.throws(()=>stampFiles(drift,revision,manifest),/crons/);
});
test('schema verification reads tables and fails instead of seeding',()=>{
 assert.deepEqual(schemaProof([{results:manifest.required_tables.map(name=>({name}))}],manifest.required_tables),manifest.required_tables);
 assert.throws(()=>schemaProof([{results:[]}],manifest.required_tables),/migrations must be applied separately/);
});
test('required Worker bindings preserve exact database and refuse unknown additions',()=>{
 const bindings=[{name:'DB',type:'d1',id:manifest.database_id},{name:'AI',type:'ai'},{name:'ADMIN_TOKEN',type:'secret_text'}];
 assert.equal(bindingProof({bindings},manifest).length,3);assert.throws(()=>bindingProof({bindings:[...bindings,{name:'QUEUE',type:'queue'}]},manifest),/unknown binding/);
 assert.throws(()=>bindingProof({bindings:bindings.filter(b=>b.name!=='ADMIN_TOKEN')},manifest),/secret missing/);
});
test('live proof requires exact served bytes, private denial and worker revision',async()=>{
 const files=new Map(manifest.pages.public_assets.map(n=>[n,Buffer.from(n)]));
 const fetcher=async url=>{const u=new URL(url);if(u.hostname.includes('workers.dev'))return Response.json({ok:true,rev:revision});if(u.pathname==='/release.json')return Response.json({revision});if(u.pathname==='/api/health')return Response.json({ok:true});if(u.pathname==='/api/today')return new Response('Unauthorized',{status:401});const key=u.pathname==='/'?'public/index.html':'public'+u.pathname;return new Response(files.get(key));};
 const proof=await verifyPublic(manifest,revision,files,fetcher);assert.equal(proof.unauthenticated_today_status,401);assert.equal(proof.public_asset_hashes[0].sha256,hash(files.get('public/index.html')));
 await assert.rejects(verifyPublic(manifest,revision,files,async u=>new URL(u).pathname==='/api/today'?Response.json({private:'leak'}):fetcher(u)),/private cockpit/);
 await assert.rejects(verifyPublic(manifest,revision,files,async u=>new URL(u).pathname==='/app.js'?new Response('stale'):fetcher(u)),/asset differs/);
});
test('delivery source never seeds, migrates, triggers collectors or invokes a shell',async()=>{
 const source=await fs.readFile(new URL('./cockpit-delivery.mjs',import.meta.url),'utf8');
 assert.doesNotMatch(source,/seed\.sql|d1\/migrations|\/run\?|shell:true|npx/);assert.match(source,/sqlite_master/);assert.match(source,/--keep-vars/);
});
