'use strict';

const obsidian = require('obsidian');
const CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_RETRIES = 5;
const REQUEST_TIMEOUT = 60000;
const FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,md5Checksum,sha256Checksum,parents,trashed';
function driveError(message, status, reason = '') {
  const error = new Error(message);
  error.status = status; error.reason=reason;
  return error;
}
function validSession(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'www.googleapis.com' || u.hostname === 'upload.googleapis.com') && u.pathname.startsWith('/upload/drive/');
  } catch { return false; }
}
function sameDigest(meta, digest) {
  if (!meta || !digest) return false;
  if (meta.sha256Checksum && digest.sha256) return meta.sha256Checksum.toLowerCase() === digest.sha256;
  if (meta.md5Checksum && digest.md5) return meta.md5Checksum.toLowerCase() === digest.md5;
  return false;
}
function digestAvailable(meta, digest) {
  return Boolean((meta.sha256Checksum && digest.sha256) || (meta.md5Checksum && digest.md5));
}
function remoteOffset(resp, total) {
  const range = resp.headers.get('range');
  if (!range) return 0;
  const match = /^bytes=0-(\d+)$/i.exec(range);
  const offset = match ? Number(match[1]) + 1 : NaN;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > total) throw new Error('잘못된 업로드 응답 범위');
  return offset;
}
function safePath(path) {
  return typeof path === 'string' && path.length > 0 && !path.includes('\\') &&
    !path.includes(String.fromCharCode(0)) && path.split('/').every(p => p && p !== '.' && p !== '..' && !/^[A-Za-z]:/.test(p));
}
// RFC 1321 MD5 for mobile WebViews, where Node crypto is unavailable.
const MD5_K=Array.from({length:64},(_,i)=>Math.floor(Math.abs(Math.sin(i+1))*4294967296)>>>0);
const MD5_S=[7,12,17,22,5,9,14,20,4,11,16,23,6,10,15,21];
function md5Bytes(buffer){
  const bytes=new Uint8Array(buffer), words=new Uint32Array(16);
  let a0=0x67452301,b0=0xefcdab89,c0=0x98badcfe,d0=0x10325476;
  const block=(view,offset)=>{
    for(let i=0;i<16;i++)words[i]=view.getUint32(offset+i*4,true);
    let a=a0,b=b0,c=c0,d=d0;
    for(let i=0;i<64;i++){
      let f,g;
      if(i<16){f=(b&c)|(~b&d);g=i;}
      else if(i<32){f=(d&b)|(~d&c);g=(5*i+1)%16;}
      else if(i<48){f=b^c^d;g=(3*i+5)%16;}
      else{f=c^(b|~d);g=(7*i)%16;}
      const x=(a+f+MD5_K[i]+words[g])>>>0,shift=MD5_S[(i>>>4)*4+(i%4)];
      const oldD=d;d=c;c=b;b=(b+((x<<shift)|(x>>>(32-shift))))>>>0;a=oldD;
    }
    a0=(a0+a)>>>0;b0=(b0+b)>>>0;c0=(c0+c)>>>0;d0=(d0+d)>>>0;
  };
  const whole=bytes.length-bytes.length%64,view=new DataView(buffer);
  for(let offset=0;offset<whole;offset+=64)block(view,offset);
  const tail=new Uint8Array(bytes.length-whole<56?64:128);
  tail.set(bytes.subarray(whole));tail[bytes.length-whole]=128;
  const end=new DataView(tail.buffer), bits=bytes.length*8;
  end.setUint32(tail.length-8,bits>>>0,true);end.setUint32(tail.length-4,Math.floor(bits/4294967296),true);
  for(let offset=0;offset<tail.length;offset+=64)block(end,offset);
  const result=new DataView(new ArrayBuffer(16));[a0,b0,c0,d0].forEach((v,i)=>result.setUint32(i*4,v,true));
  return Array.from(new Uint8Array(result.buffer),v=>v.toString(16).padStart(2,'0')).join('');
}
async function digestBuffer(buffer) {
  if (!obsidian.Platform.isMobile) {
    const crypto = require('crypto');
    return {sha256: crypto.createHash('sha256').update(Buffer.from(buffer)).digest('hex'),
      md5: crypto.createHash('md5').update(Buffer.from(buffer)).digest('hex')};
  }
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  const result={md5:md5Bytes(buffer)};
  if (subtle) {
    try {
      const sha = new Uint8Array(await subtle.digest('SHA-256', buffer));
      result.sha256=Array.from(sha,n=>n.toString(16).padStart(2,'0')).join('');
    } catch {}
  }
  return result;
}
function equalBuffers(a,b) {
  const x=new Uint8Array(a), y=new Uint8Array(b);
  return x.length===y.length && x.every((v,i)=>v===y[i]);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Normalize Korean/Unicode paths to NFC so macOS (NFD) and Android/Windows (NFC) match 100%
function normPath(p) {
  return (p || '').normalize('NFC');
}

const DEFAULT_SETTINGS = {
  clientId: '',
  clientSecret: '',
  refreshToken: '',
  remoteFolderName: 'Obsidian_Archive_Vault',
  remoteRootFolderId: '',
  enableDailyAutoBackup: !obsidian.Platform.isMobile,
  dailyBackupTime: '23:00',
  backupOnStartupIfMissed: !obsidian.Platform.isMobile,
  maxMobileFileSizeMB: 25,
  includeObsidianConfig: false,
  deleteExtraneousOnPull: false,
  deleteExtraneousOnPush: false,
  uploadSessions: {},
  lastBackupDate: '',
  lastPushTimestamp: 0,
  lastPullTimestamp: 0,
  lastStatusSummary: '아직 동기화 기록이 없습니다.'
};

class ObsidianDriveKeeperPlugin extends obsidian.Plugin {
  async onload() {
    await this.loadSettings();
    this.isSyncing = false;
    this.accessToken = '';
    this.accessTokenExpiry = 0;
    this.logs = [];
    this.unloading = false;
    this.activeRequests = new Set();
    this.nextAutoAttempt = 0;

    this.addRibbonIcon('cloud', 'Drive Vault Keeper 열기', () => {
      new DriveKeeperModal(this.app, this).open();
    });

    if (!obsidian.Platform.isMobile) {
      this.statusBarItem = this.addStatusBarItem();
      this.updateStatusBar('☁️ Drive 대기 중');
      this.statusBarItem.onClickEvent(() => {
        new DriveKeeperModal(this.app, this).open();
      });
    }

    this.addCommand({
      id: 'open-drive-keeper-dashboard',
      name: '대시보드 열기 (업로드 / 동기화 관리)',
      callback: () => new DriveKeeperModal(this.app, this).open()
    });

    this.addCommand({
      id: 'push-vault-to-google-drive',
      name: '☁️ 지금 구글 드라이브에 모셔두기 (원본 그대로 업로드 / Push)',
      callback: () => this.runPushBackup(false)
    });

    this.addCommand({
      id: 'pull-vault-from-google-drive',
      name: '📥 지금 구글 드라이브에서 그대로 동기화받기 (내려받기 / Pull)',
      callback: () => this.runPullRestore()
    });

    this.addSettingTab(new DriveKeeperSettingTab(this.app, this));

    this.registerInterval(
      window.setInterval(() => this.checkDailySchedule(), 60 * 1000)
    );

    const startupTimer = window.setTimeout(() => {
      if (!obsidian.Platform.isMobile && this.settings.enableDailyAutoBackup && this.settings.backupOnStartupIfMissed) {
        this.checkDailySchedule(true);
      }
    }, 15000);
    this.register(() => window.clearTimeout(startupTimer));
  }

  onunload() {
    this.unloading = true;
    for (const controller of this.activeRequests || []) controller.abort();
  }

  assertActive() {
    if (this.unloading) throw new Error('플러그인 종료: 다음 실행에서 재개할 수 있습니다.');
  }

  updateStatusBar(text) {
    if (this.statusBarItem) {
      this.statusBarItem.setText(text);
    }
  }

  addLog(msg) {
    const timeStr = new Date().toLocaleTimeString();
    const line = `[${timeStr}] ${msg}`;
    this.logs.unshift(line);
    if (this.logs.length > 80) this.logs.pop();
    if (this.onLogUpdate) this.onLogUpdate(this.logs);
  }

  isConfigured() {
    return Boolean(
      this.settings.clientId.trim() &&
      this.settings.clientSecret.trim() &&
      this.settings.refreshToken.trim()
    );
  }

  getTodayDateString() {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  async checkDailySchedule(isStartupCheck = false) {
    if (obsidian.Platform.isMobile) return;
    if (!this.settings.enableDailyAutoBackup || !this.isConfigured() || this.isSyncing || Date.now() < this.nextAutoAttempt) {
      return;
    }

    const today = this.getTodayDateString();
    if (this.settings.lastBackupDate === today) {
      return;
    }

    const now = new Date();
    const [targetHour, targetMin] = (this.settings.dailyBackupTime || '23:00')
      .split(':')
      .map((n) => parseInt(n, 10));

    const currentMinutes = now.getHours() * 60 + now.getMinutes();
    const targetMinutes = (Number.isInteger(targetHour) && targetHour >= 0 && targetHour < 24 ? targetHour : 23) * 60 + (Number.isInteger(targetMin) && targetMin >= 0 && targetMin < 60 ? targetMin : 0);

    if (currentMinutes >= targetMinutes || (isStartupCheck && this.settings.lastBackupDate !== today)) {
      this.addLog('⏰ 일일 자동 백업 조건 충족 -> 구글 드라이브 업로드를 시작합니다.');
      await this.runPushBackup(true);
    }
  }

  // ==========================================================================
  // Native Fetch Layer with Exponential Backoff
  // Using native fetch instead of obsidian.requestUrl avoids Capacitor bridge
  // Base64 serialization overhead that causes mobile WebView OOM crashes!
  // ==========================================================================
  async fetchOnce(url, options = {}) {
    this.assertActive();
    const controller = new AbortController();
    this.activeRequests ||= new Set();
    this.activeRequests.add(controller);
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
    try { return await window.fetch(url, {...options, signal: controller.signal}); }
    finally { clearTimeout(timer); this.activeRequests.delete(controller); }
  }

  async responseError(resp,message) {
    const body=await resp.clone().json().catch(()=>({}));
    const raw=body.error?.errors?.[0]?.reason || body.error?.status || '';
    const reason=/^[A-Za-z_]+$/.test(raw)?raw:'';
    return driveError(message+' (HTTP '+resp.status+(reason?', '+reason:'')+')',resp.status,reason);
  }

  async retryable(resp) {
    if (resp.status === 429 || resp.status === 408 || resp.status >= 500) return true;
    if (resp.status !== 403) return false;
    const body = await resp.clone().json().catch(() => ({}));
    return (body.error?.errors || []).some(e => ['rateLimitExceeded','userRateLimitExceeded','sharingRateLimitExceeded'].includes(e.reason));
  }

  async retryDelay(attempt, resp) {
    const retryAfter = resp?.headers?.get('retry-after');
    const seconds = Number(retryAfter);
    const suggested = retryAfter && Number.isFinite(seconds) ? seconds * 1000 : 0;
    this.assertActive();
    await sleep(Math.min(60000, Math.max(suggested, 750 * 2**attempt + Math.random()*500)));
    this.assertActive();
  }

  async fetchWithRetry(url, options = {}, maxRetries = MAX_RETRIES) {
    for (let attempt=0;;attempt++) {
      this.assertActive();
      let resp;
      try { resp = await this.fetchOnce(url, options); }
      catch (error) {
        if (attempt >= maxRetries || this.unloading) throw error;
        await this.retryDelay(attempt);
        continue;
      }
      if (attempt >= maxRetries || !(await this.retryable(resp))) return resp;
      await this.retryDelay(attempt, resp);
    }
  }

  async driveFetch(url, options = {}, maxRetries = MAX_RETRIES) {
    for (let attempt=0;attempt<2;attempt++) {
      const token = await this.getValidAccessToken();
      const resp = await this.fetchWithRetry(url, {...options, headers: {...options.headers, Authorization: 'Bearer '+token}}, maxRetries);
      if (resp.status !== 401 || attempt === 1) return resp;
      this.accessToken = ''; this.accessTokenExpiry = 0;
    }
  }

  async getValidAccessToken() {
    if (this.accessToken && Date.now() < this.accessTokenExpiry - 60000) {
      return this.accessToken;
    }
    if (!this.isConfigured()) {
      throw new Error('Google Drive 연결 설정이 완료되지 않았습니다.');
    }

    const body = new URLSearchParams({
      client_id: this.settings.clientId.trim(),
      client_secret: this.settings.clientSecret.trim(),
      refresh_token: this.settings.refreshToken.trim(),
      grant_type: 'refresh_token'
    }).toString();

    const resp = await this.fetchWithRetry('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });

    const data = await resp.json();
    if (!resp.ok || !data || !data.access_token) {
      throw driveError(`Google 액세스 토큰 갱신 실패: HTTP ${resp.status}`, 401);
    }

    this.accessToken = data.access_token;
    this.accessTokenExpiry = Date.now() + (data.expires_in || 3600) * 1000;
    return this.accessToken;
  }

  async driveJsonRequest(url, options = {}) {
    const resp = await this.driveFetch(url, options);
    if (!resp.ok) throw await this.responseError(resp,'Drive API 오류');
    return resp.json();
  }

  async generateId() {
    const data = await this.driveJsonRequest('https://www.googleapis.com/drive/v3/files/generateIds?count=1&space=drive&type=files');
    if (!data.ids?.[0]) throw new Error('Drive ID 생성 실패');
    return data.ids[0];
  }

  async remoteMetadata(id) {
    const resp = await this.driveFetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id)+'?fields='+FILE_FIELDS);
    if (resp.status === 404 || resp.status === 410) return null;
    if (!resp.ok) throw await this.responseError(resp,'Drive 파일 확인 실패');
    return resp.json();
  }

  async createFolder(name, parent) {
    const id = await this.generateId();
    try {
      return await this.driveJsonRequest('https://www.googleapis.com/drive/v3/files?fields=id', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({id,name,parents:[parent],mimeType:'application/vnd.google-apps.folder'})
      });
    } catch(error) {
      if (error.status !== 409) throw error;
      const item=await this.remoteMetadata(id);
      if (!item || item.trashed || item.name!==name || item.mimeType!=='application/vnd.google-apps.folder') throw error;
      return item;
    }
  }

  async ensureRemoteRootFolder() {
    if (this.settings.remoteRootFolderId) {
      const meta = await this.remoteMetadata(this.settings.remoteRootFolderId);
      if (meta && !meta.trashed && meta.mimeType === 'application/vnd.google-apps.folder') return meta.id;
    }


    const folderName = (this.settings.remoteFolderName || 'Obsidian_Archive_Vault').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = encodeURIComponent(
      `name = '${folderName}' and mimeType = 'application/vnd.google-apps.folder' and 'root' in parents and trashed = false`
    );
    const searchData = await this.driveJsonRequest(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=nextPageToken,files(id,name)&spaces=drive`
    );

    if (searchData.files?.length > 1 || searchData.nextPageToken) throw new Error('동일한 이름의 Drive 백업 폴더가 여러 개 있습니다.');
    if (searchData.files && searchData.files.length > 0) {
      this.settings.remoteRootFolderId = searchData.files[0].id;
      await this.saveSettings();
      return this.settings.remoteRootFolderId;
    }

    const createData = await this.createFolder(this.settings.remoteFolderName || 'Obsidian_Archive_Vault', 'root');

    this.settings.remoteRootFolderId = createData.id;
    await this.saveSettings();
    return this.settings.remoteRootFolderId;
  }

  async buildRemoteTree(rootFolderId) {
    const foldersByPath = new Map();
    const filesByPath = new Map();
    const conflicts=new Set();
    foldersByPath.set('', rootFolderId);

    const queue = [{ id: rootFolderId, pathPrefix: '' }];

    while (queue.length > 0) {
      const currentFolder = queue.shift();
      let pageToken = '';
      do {
        const q = encodeURIComponent(`'${currentFolder.id}' in parents and trashed = false`);
        const url = `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=1000&fields=nextPageToken,files(${FILE_FIELDS})&pageToken=${encodeURIComponent(pageToken)}`;
        let data;
        try {data=await this.driveJsonRequest(url);}
        catch(error) {
          // Inaccessible child folders are incomplete, never authorize pruning.
          if(currentFolder.pathPrefix && (error.status===404 || error.status===410 ||
              (error.status===403 && ['insufficientFilePermissions','forbidden','notFound'].includes(error.reason)))){
            conflicts.add(currentFolder.pathPrefix);
            this.addLog('⚠️ Drive 하위 폴더에 접근할 수 없습니다. 해당 경로는 건너뜁니다.');
            break;
          }
          throw error;
        }
        const files = (data && data.files) || [];
        for (const item of files) {
          this.assertActive();
          const cleanName = normPath(item.name);
          if (!safePath(cleanName) || cleanName.includes('/')) {conflicts.add(currentFolder.pathPrefix ? currentFolder.pathPrefix+'/'+cleanName : cleanName);continue;}
          const relPath = normPath(currentFolder.pathPrefix ? `${currentFolder.pathPrefix}/${cleanName}` : cleanName);
          if (foldersByPath.has(relPath) || filesByPath.has(relPath)) {conflicts.add(relPath);continue;}
          if (item.mimeType === 'application/vnd.google-apps.folder') {
            foldersByPath.set(relPath, item.id);
            queue.push({ id: item.id, pathPrefix: relPath });
          } else {
            filesByPath.set(relPath, {
              id: item.id,
              name: cleanName,
              size: item.size == null ? null : Number(item.size),
              mimeType: item.mimeType,
              md5Checksum: item.md5Checksum,
              sha256Checksum: item.sha256Checksum,
              modifiedTime: item.modifiedTime ? new Date(item.modifiedTime).getTime() : 0,
              parentId: currentFolder.id
            });
          }
        }
        pageToken = (data && data.nextPageToken) || '';
      } while (pageToken);
    }

    return { foldersByPath, filesByPath, conflicts };
  }

  hasConflict(remote,path) {
    const conflicts=remote.conflicts; if(!conflicts?.size)return false;
    const parts=path.split('/');let prefix='';
    for(const part of parts){prefix=prefix?prefix+'/'+part:part;if(conflicts.has(prefix))return true;}
    return false;
  }

  async ensureRemoteSubfolder(relFolderPath, foldersByPath) {
    const normFolder = normPath(relFolderPath);
    if (!normFolder) return foldersByPath.get('');
    if (foldersByPath.has(normFolder)) return foldersByPath.get(normFolder);

    const parts = normFolder.split('/');
    let currentPath = '';
    let parentId = foldersByPath.get('');

    for (const part of parts) {
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      if (foldersByPath.has(currentPath)) {
        parentId = foldersByPath.get(currentPath);
      } else {
        const created = await this.createFolder(part, parentId);

        parentId = created.id;
        foldersByPath.set(currentPath, parentId);
      }
    }
    return parentId;
  }

  // Desktop reads and hashes in bounded chunks; mobile obeys the existing size limit.
  async openSource(file) {
    const adapter=this.app.vault.adapter;
    if (!obsidian.Platform.isMobile && typeof adapter.getBasePath === 'function') {
      const fs=require('fs').promises, path=require('path'), crypto=require('crypto');
      const root=await fs.realpath(adapter.getBasePath());
      const full=await fs.realpath(path.resolve(root,file.rawPath));
      if (!full.startsWith(root+path.sep)) throw new Error('볼트 외부 파일은 백업하지 않습니다.');
      const handle=await fs.open(full,'r');
      try {
        const initial=await handle.stat();
        if (!initial.isFile() || initial.size!==file.size) throw new Error('파일이 스캔 중 변경되었습니다.');
        const read=async (start,length)=>{
          const b=Buffer.allocUnsafe(length); let done=0;
          while(done<length) {
            const {bytesRead}=await handle.read(b,done,length-done,start+done);
            if (!bytesRead) throw new Error('파일 읽기 중 크기가 변경되었습니다.');
            done+=bytesRead;
          }
          return b;
        };
        const md5=crypto.createHash('md5'), sha256=crypto.createHash('sha256');
        for(let offset=0;offset<initial.size;offset+=CHUNK_BYTES) {
          this.assertActive();
          const b=await read(offset,Math.min(CHUNK_BYTES,initial.size-offset));
          md5.update(b); sha256.update(b);
        }
        const verify=async()=>{
          const now=await fs.stat(full), opened=await handle.stat();
          if (now.ino!==initial.ino || opened.size!==initial.size || opened.mtimeMs!==initial.mtimeMs || now.mtimeMs!==initial.mtimeMs)
            throw new Error('전송 중 로컬 파일이 변경되었습니다. 다시 실행해 주세요.');
        };
        await verify();
        return {size:initial.size,digest:{md5:md5.digest('hex'),sha256:sha256.digest('hex')},read,verify,close:()=>handle.close()};
      } catch(error){ await handle.close(); throw error; }
    }
    const buffer=await adapter.readBinary(file.rawPath);
    if(buffer.byteLength!==file.size) throw new Error('파일이 스캔 중 변경되었습니다.');
    const digest=await digestBuffer(buffer);
    return {size:buffer.byteLength,digest,buffer,read:async(start,length)=>new Uint8Array(buffer,start,length),
      verify:async()=>{const stat=await adapter.stat(file.rawPath); if(!stat || stat.size!==file.size || stat.mtime!==file.mtime) throw new Error('전송 중 로컬 파일이 변경되었습니다.');},
      close:async()=>{}};
  }

  async identical(source, remote) {
    if (!remote || source.size!==remote.size) return false;
    if (digestAvailable(remote,source.digest)) return sameDigest(remote,source.digest);
    // Older Drive objects may lack SHA-256 on mobile. Compare bounded bytes, never just size.
    if (source.buffer && remote.size <= 30*1024*1024) {
      const actual=await this.downloadBinaryFile(remote.id,remote.size);
      return equalBuffers(source.buffer, actual);
    }
    return false;
  }

  async sessionState(url,size) {
    return this.fetchWithRetry(url,{method:'PUT',headers:{'Content-Range':'bytes */'+size},body:new Blob([])});
  }

  async uploadBinaryFile(relPath, source, parentFolderId, existingFileId = null, progress = null) {
    const size=source.size;
    const key=JSON.stringify([parentFolderId,relPath]);
    const sessions=this.settings.uploadSessions ||= {};
    const fingerprint=source.digest.sha256 || source.digest.md5 || null;
    let state=Object.hasOwn(sessions,key)?sessions[key]:null;
    if (!state || !fingerprint || state.hash!==fingerprint || state.size!==size ||
        (existingFileId && state.id!==existingFileId) || state.parent!==parentFolderId) {
      state={id:existingFileId || await this.generateId(), existing:Boolean(existingFileId),parent:parentFolderId,hash:fingerprint,size};
      sessions[key]=state;
      await this.saveSettings();
    }
    const finish=async()=>{
      await source.verify();
      const meta=await this.remoteMetadata(state.id);
      if (!meta || meta.trashed || Number(meta.size)!==size ||
         (digestAvailable(meta,source.digest) ? !sameDigest(meta,source.digest) : !(await this.identical(source,{...meta,size:Number(meta.size)})))) {
        throw new Error('Drive 업로드 검증 실패: '+relPath);
      }
      delete sessions[key]; await this.saveSettings();
      if(progress) progress(size,size);
    };
    for(let sessionAttempt=0;sessionAttempt<3;sessionAttempt++) {
      this.assertActive();
      let offset=0;
      if (validSession(state.url)) {
        const resp=await this.sessionState(state.url,size);
        if(resp.ok) {await finish();return;}
        if(resp.status===308) offset=remoteOffset(resp,size);
        else if(resp.status===404 || resp.status===410) {delete state.url;await this.saveSettings();}
        else throw await this.responseError(resp,'업로드 상태 확인 실패');
      } else delete state.url;
      if(!state.url) {
        // Stable pre-generated ID avoids a second file if the final response was lost.
        const old=await this.remoteMetadata(state.id);
        if(old && !old.trashed && Number(old.size)===size && await this.identical(source,{...old,size:Number(old.size)})) {await finish();return;}
        if(old && !old.trashed) state.existing=true;
        const metadata={name:normPath(relPath.split('/').pop())};
        if(!state.existing) Object.assign(metadata,{id:state.id,parents:[parentFolderId]});
        const initUrl='https://www.googleapis.com/upload/drive/v3/files'+(state.existing?'/'+encodeURIComponent(state.id):'')+'?uploadType=resumable&fields='+FILE_FIELDS;
        const resp=await this.driveFetch(initUrl,{method:state.existing?'PATCH':'POST',headers:{
          'Content-Type':'application/json; charset=UTF-8','X-Upload-Content-Type':'application/octet-stream','X-Upload-Content-Length':String(size)
        },body:JSON.stringify(metadata)});
        if(resp.status===409 && !state.existing) {state.existing=true;await this.saveSettings();continue;}
        if(!resp.ok) throw await this.responseError(resp,'업로드 세션 생성 실패');
        const url=resp.headers.get('location');
        if(!validSession(url)) throw new Error('Drive 업로드 세션 URL 확인 실패 (CORS 또는 잘못된 주소)');
        state.url=url; await this.saveSettings(); offset=0;
      }
      if(progress) progress(offset,size);
      let stalled=0, expired=false;
      while(true) {
        this.assertActive(); await source.verify();
        let resp;
        const start=offset, length=Math.min(obsidian.Platform.isMobile?4*1024*1024:CHUNK_BYTES,size-start);
        try {
          const body=length?new Blob([await source.read(start,length)]):new Blob([]);
          const headers={'Content-Type':'application/octet-stream'};
          if(size) headers['Content-Range']=length?'bytes '+start+'-'+(start+length-1)+'/'+size:'bytes */'+size;
          resp=await this.fetchOnce(state.url,{method:'PUT',headers,body});
        } catch(error) {
          if(this.unloading) throw error;
          await this.retryDelay(stalled);
          resp=await this.sessionState(state.url,size);
        }
        if(await this.retryable(resp)) {
          await this.retryDelay(stalled,resp);
          resp=await this.sessionState(state.url,size);
        }
        if(resp.ok) {await finish();return;}
        if(resp.status===404 || resp.status===410) {delete state.url;await this.saveSettings();expired=true;break;}
        if(resp.status!==308) throw await this.responseError(resp,'파일 업로드 실패');
        offset=remoteOffset(resp,size);
        if(offset<start) throw new Error('업로드 응답 위치가 이전보다 작습니다. 다음 실행에서 재개합니다.');
        if(offset<=start) {
          if(++stalled>MAX_RETRIES) throw new Error('업로드 진행이 중단되었습니다. 다음 실행 시 이어서 시도합니다.');
          await this.retryDelay(stalled);
        } else stalled=0;
        if(progress) progress(offset,size);
      }
      if(!expired) break;
    }
    throw new Error('업로드 세션 만료가 반복되었습니다. 다음 실행에서 재개합니다.');
  }

  async downloadBinaryFile(fileId, expectedSize) {
    const resp=await this.driveFetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(fileId)+'?alt=media');
    if(!resp.ok) throw await this.responseError(resp,'파일 다운로드 실패');
    // Bound each body read and verify full length before any local write.
    if(!resp.body?.getReader) {
      const buffer=await resp.arrayBuffer();
      if(expectedSize!=null && buffer.byteLength!==expectedSize) throw new Error('다운로드 크기 불일치');
      return buffer;
    }
    const reader=resp.body.getReader(); const chunks=[]; let total=0;
    try {
      while(true) {
        this.assertActive(); let timer;
        const {done,value}=await Promise.race([reader.read(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('다운로드 응답 시간 초과')),REQUEST_TIMEOUT);})]).finally(()=>clearTimeout(timer));
        if(done) break;
        total+=value.byteLength;
        if(expectedSize!=null && total>expectedSize) throw new Error('다운로드 크기 불일치');
        chunks.push(value);
      }
      if(expectedSize!=null && total!==expectedSize) throw new Error('다운로드 크기 불일치');
      const result=new Uint8Array(total); let offset=0;
      for(const chunk of chunks){result.set(chunk,offset);offset+=chunk.byteLength;}
      return result.buffer;
    } catch(error){await reader.cancel().catch(()=>{});throw error;}
    finally{reader.releaseLock();}
  }

  shouldIgnorePath(relPath) {
    const norm = normPath(relPath);
    const name = norm.split('/').pop();
    if (name === '.DS_Store' || name === 'Thumbs.db' || name === 'desktop.ini') {
      return true;
    }
    if (name.startsWith('.dvk-part-') || norm.startsWith('.git/') || norm === '.git' || norm.includes('/.git/')) {
      return true;
    }
    if (!this.settings.includeObsidianConfig) {
      const configDir = this.app.vault.configDir || '.obsidian';
      if (norm === configDir || norm.startsWith(`${configDir}/`)) {
        return true;
      }
    } else {
      const ownDataPath = `${this.app.vault.configDir || '.obsidian'}/plugins/${this.manifest.id}/data.json`;
      if (norm === ownDataPath || norm.endsWith('drive-keeper/data.json') || norm.includes('/drive-vault-keeper/') && /data\.json(?:\.|$)/.test(name)) return true;
    }
    return false;
  }

  async listAllLocalFiles() {
    const adapter = this.app.vault.adapter;
    const allFiles = [];
    const paths=new Set();
    const queue = [''];

    while (queue.length > 0) {
      const currentDir = queue.shift();
      const listed = await adapter.list(currentDir);

      for (const folder of listed.folders) {
        if (!this.shouldIgnorePath(folder)) {
          const n=normPath(folder);
          if(!safePath(n)||paths.has(n)) throw new Error('중복 또는 잘못된 로컬 경로: '+n);
          paths.add(n); queue.push(folder);
        }
      }

      for (const file of listed.files) {
        if (!this.shouldIgnorePath(file)) {
          const n=normPath(file);
          if(!safePath(n)||paths.has(n)) throw new Error('중복 또는 잘못된 로컬 경로: '+n);
          paths.add(n);
          const stat = await adapter.stat(file);
          if (!stat || !Number.isSafeInteger(stat.size) || stat.size<0) throw new Error('파일 정보 확인 실패: '+n);
          allFiles.push({
            rawPath: file,              // exact path on current OS filesystem (NFD on Mac, NFC on Android)
            normRelPath: normPath(file), // normalized NFC key for cross-platform comparison
            size: stat ? stat.size : 0,
            mtime: stat ? stat.mtime : 0
          });
        }
      }
    }
    return allFiles;
  }

  async ensureLocalParentDirs(relFilePath) {
    const parts = relFilePath.split('/');
    parts.pop();
    if (parts.length === 0) return;

    const adapter = this.app.vault.adapter;
    if(!obsidian.Platform.isMobile && typeof adapter.getBasePath==='function'){
      if(!safePath(relFilePath))throw new Error('잘못된 로컬 경로');
      const fs=require('fs').promises,path=require('path'),root=await fs.realpath(adapter.getBasePath());
      let current=root;
      for(const part of parts){
        const next=path.resolve(current,part);
        try {await fs.mkdir(next);} catch(e){if(e.code!=='EEXIST')throw e;}
        current=await fs.realpath(next);
        if(!current.startsWith(root+path.sep))throw new Error('볼트 외부 경로에는 쓰지 않습니다.');
      }
      return;
    }
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const exists = await adapter.exists(current);
      if (!exists) {
        await adapter.mkdir(current);
      }
    }
  }

  // Continue unaffected files after individual errors, but report partial work honestly.
  async runPushBackup(isSilentAuto = false, progressCallback = null) {
    if(this.isSyncing || !this.isConfigured()) {new obsidian.Notice(this.isSyncing?'이미 동기화 작업이 진행 중입니다.':'Google Drive 계정을 연결해주세요.');return;}
    this.isSyncing=true; this.nextAutoAttempt=Date.now()+10*60*1000;
    this.updateStatusBar('☁️ Drive 업로드 중...'); this.addLog('🚀 업로드 / Push: 파일 목록 확인 중...');
    let uploaded=0, equal=0, limited=0, failed=0, consecutiveTransient=0;
    try {
      const root=await this.ensureRemoteRootFolder();
      const [local,remote]=await Promise.all([this.listAllLocalFiles(),this.buildRemoteTree(root)]);
      const limit=(this.settings.maxMobileFileSizeMB||25)*1024*1024;
      if(remote.conflicts?.size){failed+=remote.conflicts.size;this.addLog('⚠️ Drive 중복/잘못된 경로 '+remote.conflicts.size+'개: 해당 경로는 건드리지 않습니다.');}
      for(let i=0;i<local.length;i++) {
        this.assertActive(); const file=local[i], path=file.normRelPath, old=remote.filesByPath.get(path);
        let source;
        try {
          if(this.hasConflict(remote,path) || remote.foldersByPath.has(path) || (old && old.size===null)) throw new Error('동일 경로에 파일 이외의 Drive 항목이 있습니다.');
          if(obsidian.Platform.isMobile && file.size>limit){limited++;this.addLog('⚠️ 모바일 용량 제한: '+path);continue;}
          if(progressCallback)progressCallback(i,local.length,'내용 비교: '+path);
          source=await this.openSource(file);
          if(await this.identical(source,old)){
            await source.verify();
            const oldKey=JSON.stringify([old.parentId,path]);
            if(this.settings.uploadSessions?.[oldKey]){delete this.settings.uploadSessions[oldKey];await this.saveSettings();}
            equal++;consecutiveTransient=0;continue;
          }
          if(isSilentAuto && old && old.modifiedTime>file.mtime+5000){throw new Error('Drive 쪽 파일이 더 최근에 변경되었습니다. 수동 Push/Pull을 선택하세요.');}
          const parent=await this.ensureRemoteSubfolder(path.slice(0,Math.max(0,path.lastIndexOf('/'))),remote.foldersByPath);
          await this.uploadBinaryFile(path,source,parent,old?.id||null,(done,total)=>{
            if(progressCallback)progressCallback(i+(total?done/total:1),local.length,'업로드 '+Math.round(total?done/total*100:100)+'%: '+path);
          });
          uploaded++;consecutiveTransient=0;this.addLog('✅ 업로드 검증 완료: '+path);
        } catch(error){
          failed++;this.addLog('❌ '+path+': '+error.message);
          if(this.unloading || error.status===401 || (error.status===403 && !['rateLimitExceeded','userRateLimitExceeded','sharingRateLimitExceeded'].includes(error.reason))) throw error;
          if(error instanceof TypeError || error.name==='AbortError' || error.status===429 || error.status===403 || error.status>=500){if(++consecutiveTransient>=3)throw new Error('연속 네트워크 오류: 요청을 중단했습니다. 다음 Push에서 이어서 시도합니다.');}else consecutiveTransient=0;
        } finally{if(source)await source.close();}
      }
      if(!failed && !limited){this.settings.lastBackupDate=this.getTodayDateString();this.settings.lastPushTimestamp=Date.now();}
      const result='업로드 '+uploaded+' / 동일 '+equal+' / 제한 '+limited+' / 실패 '+failed;
      this.settings.lastStatusSummary=(failed||limited?'부분 백업: ':'백업 완료: ')+result;
      await this.saveSettings();this.addLog(this.settings.lastStatusSummary);
      this.updateStatusBar(failed||limited?'⚠️ Drive 부분 백업':'☁️ Drive 백업 완료');
      new obsidian.Notice(this.settings.lastStatusSummary);
    } catch(error){
      this.settings.lastStatusSummary='백업 중단: '+error.message+' (업로드 '+uploaded+' / 동일 '+equal+' / 제한 '+limited+' / 실패 '+failed+')';
      if(!this.unloading)await this.saveSettings().catch(()=>{});
      this.addLog(this.settings.lastStatusSummary);this.updateStatusBar('⚠️ Drive 오류');new obsidian.Notice(this.settings.lastStatusSummary);
    } finally{this.isSyncing=false;if(progressCallback)progressCallback(1,1,'대기 중',true);}
  }

  async runPullRestore(progressCallback = null) {
    if(this.isSyncing || !this.isConfigured()) {new obsidian.Notice(this.isSyncing?'이미 동기화 작업이 진행 중입니다.':'Google Drive 계정을 연결해주세요.');return;}
    this.isSyncing=true; this.updateStatusBar('📥 Drive 동기화 중...');
    let downloaded=0,equal=0,limited=0,failed=0,deleted=0;
    try {
      const root=await this.ensureRemoteRootFolder();
      const [local,remote]=await Promise.all([this.listAllLocalFiles(),this.buildRemoteTree(root)]);
      const indexed=new Map(local.map(f=>[f.normRelPath,f]));
      if(remote.conflicts?.size){failed+=remote.conflicts.size;this.addLog('⚠️ Drive 중복/잘못된 경로 '+remote.conflicts.size+'개: 해당 경로는 건드리지 않습니다.');}
      const entries=Array.from(remote.filesByPath).filter(([path])=>!this.shouldIgnorePath(path));
      const limit=(this.settings.maxMobileFileSizeMB||25)*1024*1024, adapter=this.app.vault.adapter;
      for(let i=0;i<entries.length;i++){
        this.assertActive(); const [path,file]=entries[i], old=indexed.get(path);
        let source;
        try {
          if(this.hasConflict(remote,path) || file.size==null || !Number.isSafeInteger(file.size) || file.size<0) throw new Error('바이너리가 아닌 Drive 항목은 복원할 수 없습니다.');
          if(obsidian.Platform.isMobile && file.size>limit){limited++;this.addLog('⚠️ 모바일 용량 제한: '+path);continue;}
          if(progressCallback)progressCallback(i,entries.length,'내용 비교: '+path);
          if(old && old.size===file.size){
            if(obsidian.Platform.isMobile && old.size>limit){limited++;continue;}
            source=await this.openSource(old);
            if(await this.identical(source,file)){await source.verify();equal++;continue;}
          }
          const target=old?old.rawPath:path;
          if(progressCallback)progressCallback(i,entries.length,'다운로드: '+path);
          // Use a staging file on desktop; don't overwrite a note until bytes and checksum match.
          await this.restoreFile(file,target,old,source);
          downloaded++;this.addLog('📥 내려받기 검증 완료: '+path);
        } catch(error){
          failed++;this.addLog('❌ '+path+': '+error.message);
          if(this.unloading || error.status===401 || error.status===403)throw error;
        } finally{if(source)await source.close();}
      }
      // A partial scan/restore must never trigger pruning.
      if(!failed && !limited && this.settings.deleteExtraneousOnPull) {
        for(const file of local){
          this.assertActive();
          if(!remote.filesByPath.has(file.normRelPath)){
            const stat=await adapter.stat(file.rawPath);
            if(!stat || stat.size!==file.size || stat.mtime!==file.mtime){failed++;continue;}
            await adapter.remove(file.rawPath);deleted++;
          }
        }
      }
      if(!failed && !limited)this.settings.lastPullTimestamp=Date.now();
      this.settings.lastStatusSummary=(failed||limited?'부분 동기화: ':'동기화 완료: ')+'다운로드 '+downloaded+' / 동일 '+equal+' / 제한 '+limited+' / 실패 '+failed+' / 삭제 '+deleted;
      await this.saveSettings();this.addLog(this.settings.lastStatusSummary);this.updateStatusBar(failed||limited?'⚠️ Drive 부분 동기화':'☁️ Drive 동기화됨');new obsidian.Notice(this.settings.lastStatusSummary);
    } catch(error){
      this.settings.lastStatusSummary='동기화 중단: '+error.message;
      if(!this.unloading)await this.saveSettings().catch(()=>{});
      this.addLog(this.settings.lastStatusSummary);this.updateStatusBar('⚠️ Drive 오류');new obsidian.Notice(this.settings.lastStatusSummary);
    } finally{this.isSyncing=false;if(progressCallback)progressCallback(1,1,'대기 중',true);}
  }

  async restoreFile(file,target,old,source){
    const adapter=this.app.vault.adapter;
    const verifyOld=async()=>{
      this.assertActive();
      if(source)await source.verify();
      else if(old){const stat=await adapter.stat(target);if(!stat||stat.size!==old.size||stat.mtime!==old.mtime)throw new Error('로컬 파일 변경 감지: 덮어쓰지 않았습니다.');}
      else if(await adapter.exists(target))throw new Error('새 로컬 파일 감지: 덮어쓰지 않았습니다.');
    };
    if(!safePath(target))throw new Error('잘못된 로컬 경로');
    if(!obsidian.Platform.isMobile && typeof adapter.getBasePath==='function'){
      const fs=require('fs').promises,path=require('path'),crypto=require('crypto');
      await this.ensureLocalParentDirs(target);
      const root=await fs.realpath(adapter.getBasePath()), full=path.resolve(root,target);
      const parent=await fs.realpath(path.dirname(full));
      if(parent!==root&&!parent.startsWith(root+path.sep))throw new Error('볼트 외부 경로에는 쓰지 않습니다.');
      if(old && (await fs.lstat(full)).isSymbolicLink())throw new Error('심볼릭 링크는 덮어쓰지 않습니다.');
      const temp=path.join(parent,'.dvk-part-'+crypto.randomBytes(12).toString('hex'));
      const handle=await fs.open(temp,'wx',0o600);let reader,closed=false;
      try{
        const resp=await this.driveFetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(file.id)+'?alt=media');
        if(!resp.ok)throw await this.responseError(resp,'파일 다운로드 실패');
        if(!resp.body?.getReader)throw new Error('스트리밍 다운로드를 지원하지 않습니다.');
        reader=resp.body.getReader();
        const md5=crypto.createHash('md5'),sha=crypto.createHash('sha256');let total=0;
        while(true){
          this.assertActive();let timer;
          const {done,value}=await Promise.race([reader.read(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('다운로드 응답 시간 초과')),REQUEST_TIMEOUT);})]).finally(()=>clearTimeout(timer));
          if(done)break;
          total+=value.byteLength;if(total>file.size)throw new Error('다운로드 크기 불일치');
          md5.update(value);sha.update(value);
          let written=0;while(written<value.byteLength){const {bytesWritten}=await handle.write(value,written,value.byteLength-written,null);if(!bytesWritten)throw new Error('파일 쓰기 실패');written+=bytesWritten;}
        }
        const digest={md5:md5.digest('hex'),sha256:sha.digest('hex')};
        if(total!==file.size || !sameDigest(file,digest))throw new Error('다운로드 내용 검증 실패');
        if(old){const mode=(await fs.stat(full)).mode&0o777;await handle.chmod(mode);}
        await handle.sync();await handle.close();closed=true;
        await verifyOld();await fs.rename(temp,full);
      }finally{
        if(reader){await reader.cancel().catch(()=>{});reader.releaseLock();}
        if(!closed)await handle.close().catch(()=>{});
        await fs.unlink(temp).catch(()=>{});
      }
      return;
    }
    const buffer=await this.downloadBinaryFile(file.id,file.size);
    const digest=await digestBuffer(buffer);
    if(digestAvailable(file,digest)){
      if(!sameDigest(file,digest))throw new Error('다운로드 내용 검증 실패');
    } else {
      // Without a digest supported by the mobile WebView, independently read twice.
      const second=await this.downloadBinaryFile(file.id,file.size);
      if(!equalBuffers(buffer,second))throw new Error('다운로드 내용 검증 실패');
    }
    await this.ensureLocalParentDirs(target);await verifyOld();await adapter.writeBinary(target,buffer);
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, {uploadSessions:{}}, await this.loadData());
    if(!this.settings.uploadSessions || typeof this.settings.uploadSessions!=='object' || Array.isArray(this.settings.uploadSessions)) this.settings.uploadSessions={};
    if (obsidian.Platform.isMobile) {
      this.settings.backupOnStartupIfMissed = false;
      this.settings.enableDailyAutoBackup = false;
      if (!Number.isFinite(this.settings.maxMobileFileSizeMB) || this.settings.maxMobileFileSizeMB < 1 || this.settings.maxMobileFileSizeMB > 30) {
        this.settings.maxMobileFileSizeMB = 25;
      }
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

class DriveKeeperModal extends obsidian.Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('odk-modal-container');

    const header = contentEl.createDiv({ cls: 'odk-hero-header' });
    header.createDiv({ cls: 'odk-hero-title', text: '☁️ Drive Vault Keeper (v1.0.4)' });

    const connected = this.plugin.isConfigured();
    header.createSpan({
      cls: `odk-badge ${connected ? 'odk-badge-connected' : 'odk-badge-disconnected'}`,
      text: connected ? 'Google Drive 연결됨' : '계정 연결 필요'
    });

    const statusCard = contentEl.createDiv({ cls: 'odk-status-card' });
    this.addStatusRow(statusCard, '구글 드라이브 폴더', `/${this.plugin.settings.remoteFolderName}`);
    this.addStatusRow(
      statusCard,
      '하루 1번 자동 업로드',
      this.plugin.settings.enableDailyAutoBackup && !obsidian.Platform.isMobile
        ? `켜짐 (매일 ${this.plugin.settings.dailyBackupTime})`
        : '꺼짐 (수동 명령 전용)'
    );
    this.addStatusRow(statusCard, '오늘 자동 백업 여부', this.plugin.settings.lastBackupDate || '기록 없음');
    this.addStatusRow(statusCard, '최근 작업 요약', this.plugin.settings.lastStatusSummary);

    const progressWrapper = contentEl.createDiv({ cls: 'odk-progress-wrapper' });
    const progressBg = progressWrapper.createDiv({ cls: 'odk-progress-bar-bg' });
    const progressFill = progressBg.createDiv({ cls: 'odk-progress-bar-fill' });
    const progressText = progressWrapper.createDiv({ cls: 'odk-progress-text', text: '준비 중...' });

    const updateProgress = (current, total, label, done = false) => {
      if (done) {
        progressWrapper.removeClass('is-active');
        return;
      }
      progressWrapper.addClass('is-active');
      const pct = total > 0 ? Math.round((current / total) * 100) : 0;
      progressFill.style.width = `${pct}%`;
      progressText.setText(`${label}`);
    };

    const grid = contentEl.createDiv({ cls: 'odk-action-grid' });

    const pullBtn = grid.createEl('button', { cls: 'odk-action-btn odk-primary' });
    pullBtn.createDiv({ cls: 'odk-btn-title', text: '📥 구글 드라이브에서 동기화받기 (Pull)' });
    pullBtn.createDiv({
      cls: 'odk-btn-desc',
      text: '구글 드라이브에 보관된 아카이브 중 새로 추가/변경된 파일만 현재 기기로 빠르게 내려받습니다.'
    });
    pullBtn.addEventListener('click', async () => {
      await this.plugin.runPullRestore(updateProgress);
      this.onOpen();
    });

    const pushBtn = grid.createEl('button', { cls: 'odk-action-btn' });
    pushBtn.createDiv({ cls: 'odk-btn-title', text: '☁️ 이 기기에서 구글 드라이브로 올리기 (Push)' });
    pushBtn.createDiv({
      cls: 'odk-btn-desc',
      text: '이 기기에서 새로 작성하거나 수정한 파일을 구글 드라이브에 업로드합니다.'
    });
    pushBtn.addEventListener('click', async () => {
      await this.plugin.runPushBackup(false, updateProgress);
      this.onOpen();
    });

    contentEl.createEl('h4', { text: '실시간 작업 로그' });
    const logBox = contentEl.createDiv({ cls: 'odk-log-box' });
    const renderLogs = (logs) => {
      logBox.setText(logs.length ? logs.join('\n') : '아직 실행된 작업 로그가 없습니다.');
    };
    renderLogs(this.plugin.logs);
    this.plugin.onLogUpdate = renderLogs;
  }

  addStatusRow(parent, label, value) {
    const row = parent.createDiv({ cls: 'odk-status-row' });
    row.createSpan({ cls: 'odk-status-label', text: label });
    row.createSpan({ cls: 'odk-status-value', text: value });
  }

  onClose() {
    this.plugin.onLogUpdate = null;
    this.contentEl.empty();
  }
}

class DriveKeeperSettingTab extends obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl('h2', { text: '☁️ Drive Vault Keeper 설정 (v1.0.4)' });

    new obsidian.Setting(containerEl)
      .setName('Google OAuth Client ID')
      .setDesc('Google Cloud에서 발급한 본인 OAuth 자격증명을 입력하세요.')
      .addText((text) =>
        text
          .setValue(this.plugin.settings.clientId)
          .onChange(async (value) => {
            this.plugin.settings.clientId = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName('Google OAuth Client Secret')
      .setDesc('Google Cloud에서 발급한 본인 OAuth 자격증명을 입력하세요.')
      .addText((text) => {
        text.inputEl.type='password';
        text.setValue(this.plugin.settings.clientSecret).onChange(async (value)=>{
          this.plugin.settings.clientSecret=value.trim();await this.plugin.saveSettings();
        });
      });

    new obsidian.Setting(containerEl)
      .setName('Refresh Token')
      .setDesc('발급된 Google Drive Refresh Token (다른 기기에 그대로 복사해 사용 가능)')
      .addText((text) => {
        text.inputEl.type='password';
        text.setValue(this.plugin.settings.refreshToken).onChange(async (value)=>{
          this.plugin.settings.refreshToken=value.trim();await this.plugin.saveSettings();
        });
      });

    new obsidian.Setting(containerEl)
      .setName('구글 드라이브 보관 폴더 이름')
      .addText((text) =>
        text
          .setValue(this.plugin.settings.remoteFolderName)
          .onChange(async (value) => {
            this.plugin.settings.remoteFolderName = value.trim() || 'Obsidian_Archive_Vault';
            this.plugin.settings.remoteRootFolderId = '';
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName('모바일/태블릿 단일 파일 최대 크기 제한 (MB)')
      .setDesc('태블릿 앱 메모리 보호를 위해 이 용량을 넘는 대용량 PDF는 태블릿에서 건너뜁니다. (기본: 25MB)')
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxMobileFileSizeMB || 25))
          .onChange(async (value) => {
            const num = parseInt(value, 10);
            this.plugin.settings.maxMobileFileSizeMB = !Number.isFinite(num) ? 25 : Math.max(1,Math.min(30,num));
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName('이 기기에서 하루 1번 자동 업로드 사용 (데스크톱 전용)')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.enableDailyAutoBackup).onChange(async (value) => {
          this.plugin.settings.enableDailyAutoBackup = value;
          await this.plugin.saveSettings();
        })
      );

    new obsidian.Setting(containerEl)
      .setName('일일 자동 업로드 시각 (24시간 형식)')
      .addText((text) =>
        text
          .setValue(this.plugin.settings.dailyBackupTime)
          .onChange(async (value) => {
            this.plugin.settings.dailyBackupTime = value.trim() || '23:00';
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName('옵시디언 설정 폴더(.obsidian)도 함께 보관/동기화')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.includeObsidianConfig).onChange(async (value) => {
          this.plugin.settings.includeObsidianConfig = value;
          await this.plugin.saveSettings();
        })
      );

    new obsidian.Setting(containerEl)
      .setName('내려받기(Pull) 시 원격에 없는 로컬 파일 정리 (완전 1:1 미러링)')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.deleteExtraneousOnPull).onChange(async (value) => {
          this.plugin.settings.deleteExtraneousOnPull = value;
          await this.plugin.saveSettings();
        })
      );
  }
}

module.exports = ObsidianDriveKeeperPlugin;
