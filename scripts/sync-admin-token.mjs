import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const args=process.argv.slice(2);const at=args.indexOf('--report');const reportPath=at>=0?args[at+1]:null;
if((!args.includes('--rotate')&&!args.includes('--resume'))||!reportPath)throw new Error('--rotate or --resume and external --report required');
const manifest=JSON.parse(await fs.readFile(path.join(root,'deploy/cockpit-delivery.json'),'utf8'));
if(os.hostname().toUpperCase()!=='VLADDYDADDY')throw new Error('MAIN required');
const config=await fs.readFile(path.join(os.homedir(),'.wrangler/config/default.toml'),'utf8');
const oauth=config.match(/^oauth_token\s*=\s*"([^"\r\n]+)"/m)?.[1];
if(!oauth)throw new Error('Wrangler authentication unavailable');
const call=async(route,method='GET',body)=>{const r=await fetch('https://api.cloudflare.com/client/v4/accounts/'+manifest.account_id+route,{method,headers:{Authorization:'Bearer '+oauth,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000)});const d=await r.json();if(!r.ok||!d.success)throw new Error('Cloudflare rejected '+method+' '+route+' HTTP '+r.status);return d.result;};
const report={started_at:new Date().toISOString(),complete:false};
try{
 const project=await call('/pages/projects/'+manifest.pages.project);
 const production=project.deployment_configs.production;
 const localPath=path.join(root,'.dev.vars');const local=await fs.readFile(localPath,'utf8');
 const recovery=path.join(root,'.admin-token.pending');
 const secret=args.includes('--resume')?(await fs.readFile(recovery,'utf8')).trim():crypto.randomBytes(32).toString('base64url');
 if(!/^[A-Za-z0-9_-]{43}$/.test(secret))throw new Error('invalid recovery credential');
 // Keep a private recovery value if either provider update fails; --resume retries that same value.
 if(!args.includes('--resume'))await fs.writeFile(recovery,secret+'\n',{mode:0o600,flag:'wx'});
 await call('/workers/scripts/'+manifest.worker.name+'/secrets','PUT',{name:'ADMIN_TOKEN',type:'secret_text',text:secret});report.worker_updated=true;
 await call('/pages/projects/'+manifest.pages.project,'PATCH',{deployment_configs:{production:{wrangler_config_hash:production.wrangler_config_hash,env_vars:{ADMIN_TOKEN:{type:'secret_text',value:secret},RESEARCH_WORKER_URL:{type:'plain_text',value:manifest.worker.url}}}}});report.pages_updated=true;
 const next=/^(?:export\s+)?ADMIN_TOKEN\s*=/m.test(local)?local.replace(/^(?:export\s+)?ADMIN_TOKEN\s*=.*$/m,'ADMIN_TOKEN='+secret):local.trimEnd()+'\nADMIN_TOKEN='+secret+'\n';
 await fs.writeFile(localPath,next,{mode:0o600});report.local_updated=true;await fs.unlink(recovery);report.complete=true;
}catch(e){report.error=e.message;process.exitCode=1;}
report.finished_at=new Date().toISOString();await fs.mkdir(path.dirname(path.resolve(reportPath)),{recursive:true});await fs.writeFile(reportPath,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
