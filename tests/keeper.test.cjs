const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const Module=require('node:module'),real=Module._load;
const obsidian={Plugin:class{},Modal:class{},PluginSettingTab:class{},Notice:class{},Platform:{isMobile:false}};
Module._load=function(name,...args){return name==='obsidian'?obsidian:real.call(this,name,...args)};
const Plugin=require('../main.js');
Module._load=real;
const C=8*1024*1024;
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const md5=b=>crypto.createHash('md5').update(b).digest('hex');
const response=(status,headers={},json=null)=>new Response(json===null?null:JSON.stringify(json),{status,headers});
const session='https://www.googleapis.com/upload/drive/v3/files?upload_id=synthetic-test';
function plugin(){
 const p=new Plugin();p.settings={uploadSessions:{},clientId:'fake',clientSecret:'fake',refreshToken:'fake',maxMobileFileSizeMB:25};p.logs=[];p.accessToken='fake';p.accessTokenExpiry=Date.now()+3600000;p.isSyncing=false;p.retryDelay=async()=>{};p.saveSettings=async()=>{};p.addLog=x=>p.logs.push(x);p.updateStatusBar=()=>{};p.manifest={id:'drive-vault-keeper'};p.app={vault:{configDir:'.obsidian',adapter:{}}};return p;
}
function source(bytes){
 return {size:bytes.length,digest:{sha256:sha(bytes),md5:md5(bytes)},read:async(o,l)=>bytes.subarray(o,o+l),verify:async()=>{},close:async()=>{}};
}
function server(p, bytes, mode){
 let accepted=0,gen=0,inits=0,queries=0,puts=[],complete=false,first=true;
 p.generateId=async()=>{gen++;return 'id1'};
 p.remoteMetadata=async()=>complete?{id:'id1',size:String(bytes.length),sha256Checksum:sha(bytes)}:null;
 p.driveFetch=async()=>{inits++;return response(200,{location:session})};
 p.fetchOnce=async(url,o)=>{
  const range=o.headers['Content-Range'];
  if(range==='bytes */'+bytes.length){
   queries++;return complete?response(200):response(308,accepted?{range:'bytes=0-'+(accepted-1)}:{});
  }
  if(bytes.length===0){complete=true;return response(200);}
  const m=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);assert.ok(m);
  let start=Number(m[1]),end=Number(m[2])+1;puts.push(start);
  assert.equal(start,accepted);assert.deepEqual(Buffer.from(await o.body.arrayBuffer()),bytes.subarray(start,end));
  if(first&&mode==='interrupted'){first=false;accepted=start+262144;throw new TypeError('network disconnected');}
  if(first&&mode==='expired'){first=false;accepted=0;return response(404);}
  if(first&&mode==='drop-final'){first=false;accepted=end;complete=true;throw new TypeError('lost final response');}
  if(first&&mode==='rate'){first=false;accepted=0;return response(429);}
  accepted=end;if(end===bytes.length){complete=true;return response(200);}
  return response(308,{range:'bytes=0-'+(end-1)});
 };
 return {get stats(){return {gen,inits,queries,puts,complete}}};
}
test('chunked upload resumes at server-confirmed partial offset after connection loss',async()=>{
 const p=plugin(),bytes=crypto.randomBytes(2*C+123),srv=server(p,bytes,'interrupted');
 await p.uploadBinaryFile('file.bin',source(bytes),'parent');
 assert.deepEqual(srv.stats.puts,[0,262144,262144+C]); // final third chunk
 assert.equal(srv.stats.gen,1);assert.equal(srv.stats.queries,1);assert.deepEqual(p.settings.uploadSessions,{});
});
test('expired session restarts using the same generated ID',async()=>{
 const p=plugin(),bytes=Buffer.from('hello'),srv=server(p,bytes,'expired');
 await p.uploadBinaryFile('file.bin',source(bytes),'parent');
 assert.equal(srv.stats.gen,1);assert.equal(srv.stats.inits,2);assert.equal(srv.stats.complete,true);
});
test('lost final response recovers without duplicate creation',async()=>{
 const p=plugin(),bytes=Buffer.from('hello'),srv=server(p,bytes,'drop-final');
 await p.uploadBinaryFile('file.bin',source(bytes),'parent');
 assert.equal(srv.stats.gen,1);assert.equal(srv.stats.queries,1);assert.equal(srv.stats.inits,1);
});
test('rate limit queries status and retries correct range',async()=>{
 const p=plugin(),bytes=Buffer.from('hello'),srv=server(p,bytes,'rate');
 await p.uploadBinaryFile('file.bin',source(bytes),'parent');
 assert.deepEqual(srv.stats.puts,[0,0]);assert.equal(srv.stats.queries,1);
});
test('zero-byte file uploads and verifies',async()=>{
 const p=plugin(),bytes=Buffer.alloc(0),srv=server(p,bytes);
 await p.uploadBinaryFile('empty',source(bytes),'parent');assert.equal(srv.stats.complete,true);
});
test('separate invocation resumes persisted session from server Range',async()=>{
 const p=plugin(),bytes=crypto.randomBytes(C+9);let seen=[];
 p.settings.uploadSessions[JSON.stringify(['parent','a'])]={id:'id1',parent:'parent',hash:sha(bytes),size:bytes.length,url:session,existing:false};
 p.generateId=async()=>{throw Error('must not generate duplicate')};p.driveFetch=async()=>{throw Error('must not initialize')};
 p.sessionState=async()=>response(308,{range:'bytes=0-'+(C-1)});
 p.fetchOnce=async(u,o)=>{seen.push(o.headers['Content-Range']);assert.deepEqual(Buffer.from(await o.body.arrayBuffer()),bytes.subarray(C));return response(200)};
 p.remoteMetadata=async()=>({size:String(bytes.length),sha256Checksum:sha(bytes)});
 await p.uploadBinaryFile('a',source(bytes),'parent');assert.deepEqual(seen,['bytes '+C+'-'+(bytes.length-1)+'/'+bytes.length]);
});
test('same-size content changes are not skipped (MD and binary); matching checksum skips',async()=>{
 const p=plugin(),local=source(Buffer.from('abc'));assert.equal(await p.identical(local,{size:3,md5Checksum:md5(Buffer.from('xyz'))}),false);
 assert.equal(await p.identical(local,{size:3,sha256Checksum:sha(Buffer.from('abc'))}),true);
});
test('mobile MD5 matches Node crypto for empty, padding boundaries, Unicode and random bytes',async()=>{
 obsidian.Platform.isMobile=true;try {
 const p=plugin();for(const n of [0,1,55,56,63,64,65,127,128,4097,1000000]){
  const b=crypto.randomBytes(n);p.app.vault.adapter={readBinary:async()=>b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength),stat:async()=>({size:n,mtime:10})};
  const src=await p.openSource({rawPath:'한글.md',size:n,mtime:10});assert.equal(src.digest.md5,md5(b));assert.equal(await p.identical(src,{size:n,md5Checksum:md5(b)}),true);
 }
 }finally{obsidian.Platform.isMobile=false}
});
test('desktop source hashes and reads large file by chunks',async()=>{
 const p=plugin(),dir=await fs.mkdtemp(path.join(os.tmpdir(),'dvk-source-'));
 try {const b=crypto.randomBytes(C+1);await fs.writeFile(path.join(dir,'a'),b);p.app.vault.adapter.getBasePath=()=>dir;const src=await p.openSource({rawPath:'a',size:b.length});assert.equal(src.digest.sha256,sha(b));assert.deepEqual(await src.read(C,1),b.subarray(C));await src.close();}finally{await fs.rm(dir,{recursive:true,force:true})}
});
test('per-file error continues successful upload; no false full-backup timestamp',async()=>{
 const p=plugin();p.ensureRemoteRootFolder=async()=> 'root';p.listAllLocalFiles=async()=>['a','b'].map(rawPath=>({rawPath,normRelPath:rawPath,size:3}));
 p.buildRemoteTree=async()=>({foldersByPath:new Map([['','root']]),filesByPath:new Map()});p.openSource=async()=>source(Buffer.from('abc'));
 p.uploadBinaryFile=async(name)=>{if(name==='a')throw Error('simulated error')};await p.runPushBackup();
 assert.match(p.settings.lastStatusSummary,/부분 백업: 업로드 1 .*실패 1/);assert.equal(p.settings.lastBackupDate,undefined);assert.equal(p.isSyncing,false);
});
test('mobile limit reported separately, not as identical or successful backup',async()=>{
 const p=plugin();obsidian.Platform.isMobile=true;
 try{p.ensureRemoteRootFolder=async()=> 'root';p.listAllLocalFiles=async()=>[{rawPath:'big',normRelPath:'big',size:26*1024*1024}];p.buildRemoteTree=async()=>({foldersByPath:new Map([['','root']]),filesByPath:new Map()});p.openSource=async()=>{throw Error('should not read')};await p.runPushBackup();assert.match(p.settings.lastStatusSummary,/동일 0 \/ 제한 1 \/ 실패 0/);assert.equal(p.settings.lastBackupDate,undefined);}finally{obsidian.Platform.isMobile=false}
});
test('desktop corrupt download preserves old file; valid download replaces atomically',async()=>{
 const p=plugin(),dir=await fs.mkdtemp(path.join(os.tmpdir(),'dvk-restore-'));
 try{
 const target=path.join(dir,'a'),old=Buffer.from('old'),fresh=Buffer.from('new');await fs.writeFile(target,old);
 p.app.vault.adapter={getBasePath:()=>dir,exists:async()=>true,stat:async()=>({size:3,mtime:1})};
 p.driveFetch=async()=>new Response('bad');
 await assert.rejects(p.restoreFile({id:'id',size:3,sha256Checksum:sha(fresh)},'a',{size:3,mtime:1}),/검증 실패/);
 assert.deepEqual(await fs.readFile(target),old);assert.deepEqual(await fs.readdir(dir),['a']);
 p.driveFetch=async()=>new Response(fresh);
 await p.restoreFile({id:'id',size:3,sha256Checksum:sha(fresh)},'a',{size:3,mtime:1});assert.deepEqual(await fs.readFile(target),fresh);assert.deepEqual(await fs.readdir(dir),['a']);
 }finally{await fs.rm(dir,{recursive:true,force:true})}
});
test('pull error prevents deletion of unrelated local file',async()=>{
 const p=plugin();p.settings.deleteExtraneousOnPull=true;p.ensureRemoteRootFolder=async()=> 'root';
 p.listAllLocalFiles=async()=>[{rawPath:'keep',normRelPath:'keep',size:3,mtime:1}];
 p.buildRemoteTree=async()=>({filesByPath:new Map([['remote',{id:'id',size:3}]])});p.restoreFile=async()=>{throw Error('failed')} ;
 p.app.vault.adapter.remove=async()=>{throw Error('must not remove')};await p.runPullRestore();assert.match(p.settings.lastStatusSummary,/부분 동기화.*실패 1.*삭제 0/);assert.equal(p.settings.lastPullTimestamp,undefined);
});
test('only rate limit 403 retried, not permissions; 401 refreshes once',async()=>{
 const p=plugin();assert.equal(await p.retryable(response(403,{}, {error:{errors:[{reason:'insufficientPermissions'}]}})),false);
 assert.equal(await p.retryable(response(403,{}, {error:{errors:[{reason:'rateLimitExceeded'}]}})),true);
 let calls=0;p.getValidAccessToken=async()=>p.accessToken||'new';p.fetchWithRetry=async(u,o)=>{calls++;return response(calls===1?401:200)};
 assert.equal((await p.driveFetch('https://www.googleapis.com/drive/v3/files')).status,200);assert.equal(calls,2);
});
test('duplicate remote paths are isolated, other files remain available',async()=>{
 const p=plugin();p.driveJsonRequest=async()=>({files:[{id:'a',name:'dup',mimeType:'application/octet-stream',size:'3'},{id:'b',name:'dup',mimeType:'application/octet-stream',size:'3'},{id:'c',name:'ok',mimeType:'application/octet-stream',size:'2'}]});
 const tree=await p.buildRemoteTree('root');assert.equal(p.hasConflict(tree,'dup'),true);assert.equal(tree.filesByPath.get('ok').id,'c');assert.equal(p.hasConflict(tree,'ok'),false);
});
test('automatic push leaves a newer differing remote file untouched',async()=>{
 const p=plugin();p.ensureRemoteRootFolder=async()=> 'root';p.listAllLocalFiles=async()=>[{rawPath:'a',normRelPath:'a',size:3,mtime:1}];
 p.buildRemoteTree=async()=>({foldersByPath:new Map([['','root']]),filesByPath:new Map([['a',{id:'old',size:3,modifiedTime:100000,md5Checksum:md5(Buffer.from('xyz'))}]])});
 p.openSource=async()=>source(Buffer.from('abc'));p.uploadBinaryFile=async()=>{throw Error('must not upload')};await p.runPushBackup(true);assert.match(p.settings.lastStatusSummary,/부분 백업.*실패 1/);
});
test('an inaccessible child folder is marked incomplete; root listing errors still abort',async()=>{
 const p=plugin();p.driveJsonRequest=async(url)=>{
  if(url.includes(encodeURIComponent("'child' in parents"))){const e=new Error('forbidden');e.status=403;e.reason='insufficientFilePermissions';throw e;}
  return {files:[{id:'child',name:'private',mimeType:'application/vnd.google-apps.folder'},{id:'file',name:'safe',mimeType:'application/octet-stream',size:'3'}]};
 };
 const tree=await p.buildRemoteTree('root');assert.equal(p.hasConflict(tree,'private/x'),true);assert.equal(tree.filesByPath.has('safe'),true);
 p.driveJsonRequest=async()=>{throw Object.assign(new Error('forbidden'),{status:403})};
 await assert.rejects(p.buildRemoteTree('root'),/forbidden/);
});
test('fresh install has empty credentials, existing saved credentials are preserved',async()=>{
 const p=plugin();
 p.loadData=async()=>null;await p.loadSettings();assert.equal(p.isConfigured(),false);
 p.loadData=async()=>({clientId:'existing-id',clientSecret:'existing-secret',refreshToken:'existing-token'});await p.loadSettings();assert.equal(p.isConfigured(),true);assert.equal(p.settings.clientSecret,'existing-secret');
});
