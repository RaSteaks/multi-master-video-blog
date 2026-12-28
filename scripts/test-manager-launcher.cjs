const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const { createServer } = require('node:net');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const { test } = require('node:test');
const script = path.resolve(__dirname,'../deployment/windows/manager-service.ps1');

test('Manager launcher start, restart, stop and early failure on an isolated port', {skip:process.platform!=='win32', timeout:90000}, async()=>{
 const probe=createServer();
 await new Promise((resolve,reject)=>probe.once('error',reject).listen(0,'127.0.0.1',resolve));
 const port=String(probe.address().port);
 await new Promise(resolve=>probe.close(resolve));
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'manager-launch-'));
 await fs.mkdir(path.join(root,'scripts'));
 const fake=path.join(root,'scripts/manager-dashboard.cjs');
 await fs.writeFile(fake, `const http=require('node:http');http.createServer((q,s)=>s.end('fixture')).listen(Number(process.env.MANAGER_PORT),'127.0.0.1');`);
 const invoke=(action,...args)=>exec('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script,action,'-ProjectRoot',root,'-Port',port,'-WaitSeconds','8',...args],{windowsHide:true,timeout:25000});
 let owner;
 try {
  const first=await invoke('start');
  assert.match(first.stdout,/Manager started/);
  const firstPid=first.stdout.match(/PID: (\d+)/)[1];
  owner=firstPid;
  assert.equal(await (await fetch('http://127.0.0.1:'+port)).text(),'fixture');
  assert.match((await invoke('start')).stdout,/already listening/);
  await assert.rejects(invoke('restart','-ExpectedPid',String(process.pid)),e=>/no longer owns/.test(e.stderr));
  assert.match((await invoke('status')).stdout,new RegExp('PID: '+firstPid));
  const restarted=await invoke('restart','-ExpectedPid',firstPid,'-NodePath',process.execPath);
  assert.match(restarted.stdout,/Checking listener.*Checking command line.*Stopping Manager.*Waiting for port.*Starting Manager.*Manager started/s);
  owner=restarted.stdout.match(/PID: (\d+)/)[1];
  assert.notEqual(owner,firstPid);
  assert.match((await invoke('stop','-ExpectedPid',owner)).stdout,/not listening/);
  owner=null;
  assert.match((await invoke('stop')).stdout,/not listening/);
  await fs.writeFile(fake,'process.exit(7)');
  await assert.rejects(invoke('start'),e=>{assert.match(e.stderr,/exited during startup/);return true;});
 } finally {
  if(owner) await invoke('stop','-ExpectedPid',owner);
  await fs.rm(root,{recursive:true,force:true,maxRetries:3});
 }
});
