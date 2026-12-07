import {DesktopAdapter} from '../src/desktop-adapter.mjs';
const adapter=new DesktopAdapter();
try {console.log(JSON.stringify(await adapter.status(),null,2));}
catch(e){console.error('agent-desktop is not installed or could not run on this machine:',e.code||e.message);process.exitCode=1;}
