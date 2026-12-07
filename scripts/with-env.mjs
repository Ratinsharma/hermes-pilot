/** Load project .env into process.env then run a sibling script. No secrets logged. */
import {readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {dirname,join,resolve} from 'node:path';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const envPath=join(root,'.env');
try{
  for(const line of readFileSync(envPath,'utf8').split(/\r?\n/)){
    const m=line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if(!m||line.trimStart().startsWith('#')) continue;
    if(process.env[m[1]]===undefined) process.env[m[1]]=m[2];
  }
}catch(e){
  if(e.code!=='ENOENT') throw e;
}
const target=process.argv[2];
if(!target){console.error('usage: node scripts/with-env.mjs <script> [args...]');process.exit(2);}
const child=spawn(process.execPath,[target,...process.argv.slice(3)],{stdio:'inherit',env:process.env,cwd:root});
child.on('exit',code=>process.exit(code??1));
