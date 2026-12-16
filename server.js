require('dotenv').config();
const express = require('express');
const JSZip = require('jszip');
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');
const fs = require('fs/promises');
const path = require('path');

// Local daily diagnostic logs; Render retains its normal console logging.
if (process.env.RENDER !== 'true') {
  const logFs = require('node:fs');
  const {format} = require('node:util');
  const logDir = path.join(__dirname, 'logs');
  const secrets = Object.entries(process.env).filter(([k,v])=>/KEY|TOKEN|SECRET|PASSWORD/i.test(k)&&v&&v.length>=4).map(([,v])=>v);
  let warned = false;
  for (const level of ['log','info','warn','error','debug']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      try {
        const stamp = new Date(Date.now()+9*3600000).toISOString();
        let message = format(...args);
        for (const secret of secrets) message = message.split(secret).join('[REDACTED]').split(encodeURIComponent(secret)).join('[REDACTED]');
        message = message.replace(/((?:authKey|serviceKey|apiKey|access_token)=)[^&\s'"<>]+/gi,'$1[REDACTED]');
        logFs.mkdirSync(logDir,{recursive:true});
        logFs.appendFileSync(path.join(logDir,`rainfall-${stamp.slice(0,10)}.log`),`[${stamp.slice(0,23).replace('T',' ')} KST] [${level.toUpperCase()}] ${message}\n`,'utf8');
      } catch (err) {
        if (!warned) { warned=true; original('[로그 파일 저장 실패]',err.message); }
      }
    };
  }

}

const app = express();
const PORT = Number(process.env.PORT || 3002);
const CITIES = ['부산','울산','거제','김해','밀양','사천','양산','창원','진주','통영','거창','고성','남해','산청','의령','창녕','하동','함안','함양','합천'];
const XML_NS = 'http://www.hancom.co.kr/hwpml/2011/paragraph';
app.use('/api/report',express.json({limit:'52mb'}));
app.use(express.json({limit:'100kb'}));
const {AsyncLocalStorage}=require('node:async_hooks');
const requestContext=new AsyncLocalStorage();
app.use((req,res,next)=>{
  const controller=new AbortController();
  res.on('close',()=>{if(!res.writableFinished){controller.abort();console.log('[조회 중단]',req.path);}});
  requestContext.run(controller.signal,next);
});
function checkCancel(){requestContext.getStore()?.throwIfAborted();}
function requestSignal(ms){const signal=requestContext.getStore();return signal?AbortSignal.any([signal,AbortSignal.timeout(ms)]):AbortSignal.timeout(ms);}
app.use(express.static(path.join(__dirname,'public')));
// Local API health: shared, throttled, independent of report data/cache.
const apiHealth={hour:{state:'checking',failures:0},day:{state:'checking',failures:0}};
let healthJob=null,healthLast=0,healthBusy=0,healthAbort=null;
function healthRecord(kind,ok,ms,reason=''){
 const old=apiHealth[kind],failures=ok?0:old.failures+1;
 apiHealth[kind]={state:ok?(ms<=2000?'good':'slow'):(failures>=2?'down':'slow'),failures,ms,at:Date.now(),reason};
}
async function healthProbe(kind,signal){
 const start=Date.now(),hour=fmtKST(Math.floor(Date.now()/3600000)*3600000-3600000),day=fmtKST(Date.now()-86400000).slice(0,8);
 const u=new URL(kind==='hour'?'https://apihub.kma.go.kr/api/typ01/cgi-bin/url/nph-aws2_min':'https://apihub.kma.go.kr/api/typ01/url/sfc_aws_day.php');
 u.search=new URLSearchParams({... (kind==='hour'?{tm1:hour,tm2:hour,stn:'159',help:'1'}:{tm1:day,tm2:day,stn:'159',obs:'rn_day',help:'0'}),disp:'1',authKey:process.env.KMA_API_KEY||''});
 try{const r=await fetch(u,{signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});if(!r.ok)throw Error('HTTP '+r.status);const body=new TextDecoder('euc-kr').decode(await r.arrayBuffer());
 const valid=kind==='hour'?parseAwsAtHour(body,hour).get('159')!=null:body.split(/\r?\n/).some(l=>{const a=l.split(',');return a[0]===day&&a[1]==='159'&&parseRainValue(a[5])!=null;});
 if(!valid)throw Error('유효 자료 없음');if(!signal.aborted)healthRecord(kind,true,Date.now()-start);
 }catch(e){if(!signal.aborted)healthRecord(kind,false,Date.now()-start,e.name==='TimeoutError'?'응답시간 초과':/^HTTP \d+$/.test(e.message)?e.message:'정상자료 수신 실패');}
}
app.use((req,res,next)=>{if(['/api/preview','/api/daily-probe','/api/report'].includes(req.path)){healthBusy++;healthAbort?.abort();let ended=false;const done=()=>{if(!ended){ended=true;healthBusy--;}};res.once('finish',done);res.once('close',done);}next();});
app.get('/api/health-rain',async(req,res)=>{
 if(process.env.RENDER==='true')return res.json({disabled:true});
 if(!healthBusy&&!healthJob&&Date.now()-healthLast>=(req.query.refresh==='1'?10000:60000)){
  healthAbort=new AbortController();const signal=healthAbort.signal;healthLast=Date.now();
  healthJob=Promise.all([healthProbe('hour',signal),healthProbe('day',signal)]).finally(()=>{healthJob=null;healthAbort=null;});
 }
 if(healthJob&&!healthBusy)await healthJob;
 res.set('Cache-Control','no-store').json({hour:apiHealth.hour,day:apiHealth.day,busy:healthBusy>0,nextCheckInMs:Math.max(0,healthLast+60000-Date.now())});
});
function parseKST(s) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(s)) throw Error('일시는 YYYY-MM-DDTHH:mm 형식이어야 합니다.');
  const ms=Date.parse(s+':00+09:00');
  if(!Number.isFinite(ms) || new Date(ms+9*3600000).toISOString().slice(0,16)!==s) throw Error('잘못된 날짜입니다.');
  return ms;
}
function earliestRainStart(endMs){const hour=3600000,day=24*hour;return Math.floor((endMs+9*hour)/day)*day-5*day-9*hour;}
function fmtKST(ms){return new Date(ms+9*3600000).toISOString().slice(0,16).replace(/[-:T]/g,'');}
function human(ms){const d=new Date(ms+9*3600000).toISOString();return `${d.slice(0,4)}. ${Number(d.slice(5,7))}. ${Number(d.slice(8,10))}.(${d.slice(11,16)})`;}
function reportPeriod(startMs,endMs){const a=new Date(startMs+9*3600000).toISOString(),b=new Date(endMs+9*3600000).toISOString();return a.slice(0,10)===b.slice(0,10)?`${Number(a.slice(5,7))}. ${Number(a.slice(8,10))}. ${a.slice(11,16)} ~ ${b.slice(11,16)}`:`${human(startMs)} ~ ${human(endMs)}`;}
// Existing, approved nph-aws2_min API returns CSV rows.
// Columns: TM, STN, WD1, WS1, WDS, WSS, WD10, WS10, TA, RE,
// RN15, RN60, RN12H, RNDAY, HM, PA, PS, TD ...
function parseRainValue(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n < 10000 ? n : null;
}
function parseAwsAtHour(text, targetTime) {
  const rows = new Map();
  let parsed = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/^\d{12},/.test(trimmed)) continue;
    const values = trimmed.replace(/,=$/, '').split(',').map(v => v.trim());
    if (values.length < 18 || !/^\d+$/.test(values[1])) continue;
    parsed++;
    if (values[0] !== targetTime) continue;
    rows.set(String(Number(values[1])), parseRainValue(values[11]));
  }
  if (!parsed) throw Error('AWS 응답에서 CSV 관측자료를 찾지 못했습니다. API 응답 형식을 확인하세요.');
  if (!rows.size) throw Error(`${targetTime}: 해당 정각의 AWS 관측자료가 없습니다.`);
  return rows;
}
const {setTimeout: wait}=require('node:timers/promises');
// Bounded worker pool; stop scheduling on fatal error or cancellation.
async function fetchRainHours(times, seed=new Map(), ids=new Set(), groups=null) {
  const deadline=Date.now()+50000;
  const poolStarted=Date.now();
  const results=new Map(seed), failures=new Map(), refreshWarnings=new Map(), pending=new Set();
  const valid=v=>parseRainValue(v)!==null;
  let qcIds=new Set(ids);
  const now=Date.now();
  const recent=ms=>ms<=now&&now-ms<=3*3600000;
  const needsRefresh=ms=>!results.has(ms)||(recent(ms)&&usable(results.get(ms))&&[...qcIds].some(id=>!valid(results.get(ms)?.get(id))));
  const updateQcIds=()=>{qcIds=new Set([...ids].filter(id=>times.some(ms=>!results.has(ms))||times.some(ms=>valid(results.get(ms)?.get(id)))));};
  const usable=rows=>[...ids].some(id=>valid(rows?.get(id)));
  const dir=path.join(__dirname,'data','rain-hour-cache-v1');
  for(const ms of times){
    checkCancel();
    if(seed.has(ms)){continue;}
    results.delete(ms);
    try{
      const c=JSON.parse(await fs.readFile(path.join(dir,fmtKST(ms)+'.json'),'utf8'));
      const rows=new Map(c.rows.map(([id,v])=>[String(id),parseRainValue(v)]));
      if(usable(rows)||c.confirmedResponse===true){results.set(ms,rows);continue;}
    }catch(e){checkCancel();}
    pending.add(ms);
  }
  updateQcIds();
  for(const ms of times)if(needsRefresh(ms))pending.add(ms);
  async function pass(queue,round,concurrency,timeout){
    const passStarted=Date.now();
    let next=0;
    async function worker(){
      while(next<queue.length&&Date.now()<deadline){
        checkCancel();const ms=queue[next++];
        console.log(`[AWS 진행 ${round}차] ${next}/${queue.length} ${fmtKST(ms)} (동시 ${concurrency}, 제한 ${timeout/1000}초)`);
        try{
          const fresh=await fetchHourOnce(ms,null,Math.min(timeout,Math.max(1,deadline-Date.now())),true);
          const merged=new Map(results.get(ms)||[]);
          for(const [id,v] of fresh)if(!valid(merged.get(id)))merged.set(id,v);
          results.set(ms,merged);failures.delete(ms);refreshWarnings.delete(ms);
          if(!needsRefresh(ms))pending.delete(ms);
          const file=path.join(dir,fmtKST(ms)+'.json'),temp=file+'.'+require('node:crypto').randomUUID()+'.tmp';
          try{await fs.mkdir(dir,{recursive:true});await fs.writeFile(temp,JSON.stringify({savedAt:Date.now(),confirmedResponse:true,rows:[...merged]}));await fs.rename(temp,file);}catch(e){console.warn('[캐시 저장 실패]',e.message);}
        }catch(e){checkCancel();failures.set(ms,e);refreshWarnings.set(ms,e.message);console.warn('[AWS 미확보/갱신 실패]',fmtKST(ms),e.message);}
      }
    }
    await Promise.all(Array.from({length:Math.min(concurrency,queue.length)},worker));
    console.log(`[AWS 단계 완료] ${round}차 / 대상 ${queue.length} / 시작 ${next} / 잔여 ${pending.size} / ${Date.now()-passStarted}ms`);
  }
  console.log(`[AWS 캐시 정책] 전체 ${times.length}시간 / 캐시 활용 ${results.size}시간 / API 조회 ${pending.size}시간 (최근 3시간 결측 및 미확보 시간)`);
  // Resolve missing responses first, then determine period-wide station absence.
  const initial=[...pending].filter(ms=>!results.has(ms));
  await pass(initial,1,5,10000);
  updateQcIds();
  const recentQueue=times.filter(ms=>results.has(ms)&&needsRefresh(ms)&&!initial.includes(ms));
  await pass(recentQueue,1,3,10000);
  updateQcIds();
  for(const ms of times){if(needsRefresh(ms))pending.add(ms);else pending.delete(ms);}
  function mandatoryReady(){
    if(!groups||results.size/times.length<0.9||Object.keys(groups).length!==20)return false;
    let selectedValid=0;
    for(const stations of Object.values(groups)){
      const ranked=stations.map(st=>{let sum=0,n=0;for(const ms of times){const v=results.get(ms)?.get(st.id);if(valid(v)){sum+=Number(v);n++;}}return {...st,sum,n};}).filter(st=>st.n>0).sort((a,b)=>b.sum-a.sum||b.n-a.n||a.id.localeCompare(b.id));
      if(!ranked.length)return false;selectedValid+=ranked[0].n;
    }
    return selectedValid/(times.length*20)>=0.9;
  }
  for(const [round,concurrency,timeout] of [[2,2,10000],[3,1,10000]]){
    if(pending.size&&mandatoryReady()&&[...pending].every(ms=>results.has(ms)&&recent(ms))) {console.log('[AWS 재조회 조기 종료] 필수 기준 충족 / 최근 지점 결측은 수동 재조회 가능');break;}
    if(round===3&&pending.size&&mandatoryReady()&&![...pending].some(recent)){console.log('[AWS 재조회 조기 종료] 필수 확보율 충족 / 3차 생략');break;}
    if(!pending.size||Date.now()>=deadline)break;
    await wait(Math.min(2000,Math.max(1,deadline-Date.now())),undefined,{signal:requestContext.getStore()});
    checkCancel();
    await pass([...pending],round,concurrency,timeout);
    updateQcIds();
    for(const ms of times){if(needsRefresh(ms))pending.add(ms);else pending.delete(ms);}
  }
  updateQcIds();
  for(const ms of times){if(needsRefresh(ms))pending.add(ms);else pending.delete(ms);}
  for(const ms of pending){if(!results.has(ms)&&!failures.has(ms))failures.set(ms,Error(Date.now()>=deadline?'전체 조회 제한시간 초과':'추가 재조회 미실시'));if(results.has(ms)&&!refreshWarnings.has(ms)&&needsRefresh(ms))refreshWarnings.set(ms,'전체 조회 제한시간 초과');}
  console.log(`[AWS 수집 완료] ${Date.now()-poolStarted}ms / 확보 시간 ${results.size}/${times.length} / 잔여 ${pending.size}`);
  return {results,failures,refreshWarnings,pending,qcIds};
}
async function fetchHourOnce(ms, stationId=null, timeout=5000, bypassCache=false) {
  checkCancel();
  const started=Date.now();
  const cacheDir=path.join(__dirname,'data','rain-hour-cache-v1');
  const cacheFile=path.join(cacheDir,fmtKST(ms)+'.json');
  if(!stationId && !bypassCache) try {
    const cached=JSON.parse(await fs.readFile(cacheFile,'utf8'));
    const age=Date.now()-ms;
    const ttl=age<86400000?3600000:age<3*86400000?86400000:30*86400000;
    if(cached.rows?.length && Date.now()-cached.savedAt<ttl){checkCancel();console.log('[AWS 캐시]',fmtKST(ms),cached.rows.length+'건');return new Map(cached.rows);}
  } catch(e){checkCancel();}
  console.log('[AWS 요청]',fmtKST(ms));
  const target = fmtKST(ms);
  const url = new URL('https://apihub.kma.go.kr/api/typ01/cgi-bin/url/nph-aws2_min');
  url.search = new URLSearchParams({
    tm1: target, tm2: target, stn: stationId || '0', disp: '1', help: '1',
    authKey: process.env.KMA_API_KEY
  }).toString();
  let response;
  try {
    response = await fetch(url, {signal: requestSignal(Math.max(1,timeout))});
  } catch (error) {
    checkCancel();
    healthRecord('hour',false,Date.now()-started,'연결 실패 또는 미응답');
    console.error('기상청 연결 오류:', error, '원인:', error.cause);
    throw Error(`기상청 API ${error.name==='TimeoutError'?'미응답':'연결 실패'}: ${error.message}${error.cause?.code ? ' (' + error.cause.code + ')' : ''}`);
  }
  let body; try {body=await response.text();} catch(e){console.warn("[AWS 본문 수신 실패]",target,e.message);throw e;}
  if (!response.ok) {
    console.error('기상청 API HTTP 오류:', response.status, body.slice(0, 500));
    const e=Error(`기상청 API HTTP ${response.status}: ${body.slice(0, 150)}`); e.retryable=response.status>=500 || response.status===429; throw e;
  }
  checkCancel();
  const rows=parseAwsAtHour(body,target);
  if(stationId && ![...rows.values()].some(v=>v!==null))throw Error("유효 강수자료 없음");
  // Do not cache responses containing no usable rainfall observations.
  if(!stationId && !bypassCache && [...rows.values()].some(v=>v!==null)){
    try {await fs.mkdir(cacheDir,{recursive:true});checkCancel();await fs.writeFile(cacheFile,JSON.stringify({savedAt:Date.now(),rows:[...rows]}));}catch(e){checkCancel();console.warn('[캐시 저장 실패]',e.message);}
  }
  if([...rows.values()].some(v=>v!==null))healthRecord('hour',true,Date.now()-started);
  console.log('[AWS 응답]',target,rows.size+'건',Date.now()-started+'ms');
  return rows;
}
// Refresh only missing observations of selected regional maxima; preserve valid cached values.
async function repairSelected(snapshot){
  const seed=new Map([...snapshot._hourResults].map(([ms,rows])=>[ms,new Map(rows)]));
  const jobs=[];
  for(const city of CITIES){
    const st=snapshot._stationCoverage?.[city]?.find(x=>x.selected);
    if(!st)continue;
    for(const [ms,rows] of seed)if(rows.get(st.id)==null)jobs.push({ms,id:st.id});
  }
  const deadline=Date.now()+60000;
  let next=0,attempted=0,recovered=0;
  const changed=new Set();
  async function worker(){
    while(next<jobs.length&&Date.now()<deadline){
      checkCancel();const {ms,id}=jobs[next++];attempted++;
      try{
        const fresh=await fetchHourOnce(ms,id,Math.min(20000,Math.max(1,deadline-Date.now())));
        const value=fresh.get(id);
        if(value!=null){seed.get(ms).set(id,value);changed.add(ms);recovered++;}
        console.log('[AWS 개별 결측 보완]',fmtKST(ms),id,value??'결측 유지');
      }catch(e){checkCancel();console.warn('[AWS 개별 결측 보완 실패]',fmtKST(ms),id,e.message);}
    }
  }
  await Promise.all([worker(),worker()]);
  for(const ms of changed){
    checkCancel();const file=path.join(__dirname,'data','rain-hour-cache-v1',fmtKST(ms)+'.json');
    try{
      const cached=JSON.parse(await fs.readFile(file,'utf8'));
      const rows=new Map(cached.rows);
      for(const [id,value] of seed.get(ms))if(value!=null&&rows.get(id)==null)rows.set(id,value);
      const temp=file+'.'+require('node:crypto').randomUUID()+'.tmp';
      await fs.writeFile(temp,JSON.stringify({...cached,rows:[...rows]}));await fs.rename(temp,file);
    }catch(e){console.warn('[AWS 보완 캐시 저장 실패]',fmtKST(ms),e.message);}
  }
  return {seed,summary:{target:jobs.length,attempted,recovered}};
}
function cityFromAddress(address){
  const a=String(address||'').replace(/\s+/g,' ');
  if (/부산광역시|부산시/.test(a)) return '부산';
  if (/울산광역시|울산시/.test(a)) return '울산';
  if (!/경상남도|경남/.test(a)) return null;
  const names=['거제','김해','밀양','사천','양산','창원','진주','통영','거창','고성','남해','산청','의령','창녕','하동','함안','함양','합천'];
  return names.find(c=>new RegExp(c+'(?:시|군)').test(a))||null;
}
// Excluded from rainfall aggregation only (not displayed on disaster weather platform).
const RAIN_EXCLUDED_STATIONS = new Set(['153','161','963']);
async function loadStations(){
  let stations;
  try{stations=JSON.parse(await fs.readFile(path.join(__dirname,'public','stations.json'),'utf8'));}
  catch{throw Error('프로젝트 폴더에 stations.json이 없습니다. 기존 AWS_Weather_JS/public/stations.json 파일을 복사하세요.');}
  if(!Array.isArray(stations))throw Error('stations.json은 관측지점 배열이어야 합니다.');
  const groups=Object.fromEntries(CITIES.map(c=>[c,[]]));
  for(const st of stations){
    if(RAIN_EXCLUDED_STATIONS.has(String(Number(st.station??st.stn??st.id))) || (cityFromAddress(st.address)==='부산' && /^오륙도(?:\s*\(등표\))?$/.test(String(st.name||'').trim())))continue;
    const city=cityFromAddress(st.address);
    if(city && /^\d+$/.test(String(st.station??st.stn??st.id??''))){
      groups[city].push({id:String(Number(st.station??st.stn??st.id)),name:st.name||'',stationType:st.stationType??null,lat:st.lat??st.latitude??st.LAT??null,lon:st.lon??st.lng??st.longitude??st.LON??null});
    }
  }
  for(const city of CITIES)if(!groups[city].length)throw Error(`${city}에 해당하는 AWS 지점이 없습니다. stations.json 주소와 관측망 범위를 확인하세요.`);
  return groups;
}
// RN60 represents the preceding hour; use the midpoint for broad time labels.
function rainTime(ms){const d=new Date(ms+9*3600000-1800000),h=d.getUTCHours();return `${d.getUTCDate()}일(${['일','월','화','수','목','금','토'][d.getUTCDay()]}) ${h<6?'새벽':h<9?'아침':h<12?'오전':h<14?'낮':h<16?'오후':h<18?'늦은 오후':h<21?'저녁':'밤'}`;}
const RAIN_REGIONS=[['경남서부내륙',['거창','함양','산청','합천','진주']],['경남중·동부내륙',['의령','함안','창녕','밀양','양산','김해']],['경남남해안',['남해','통영','거제','고성','사천','창원','하동']],['부산·울산',['부산','울산']]];
function rainRegion(cities,detail=false){
 const names=[...new Set(cities)];
 if(names.length>=14)return '부울경 대부분 지역';
 const parts=RAIN_REGIONS.flatMap(([region,members])=>{const hit=members.filter(c=>names.includes(c));if(!hit.length)return [];return [region+(hit.length<members.length?' 일부 지역':'')+(detail?'('+hit.join(', ')+')':'')];});
 const unknown=names.filter(c=>!RAIN_REGIONS.some(([,m])=>m.includes(c)));if(unknown.length)parts.push(unknown.join(', ')+' 지역');
 return parts.length?parts.join(' 및 '):'부울경 일부 지역';
}
function analyzeRain(rows,total,groups){
 const adequate=r=>r.valid>=Math.ceil(total*.8), wet=rows.filter(r=>r.wet>0);
 if(!wet.length)return {text:rows.every(adequate)?'조회기간 중 관측된 강수 없음.':'관측자료 부족으로 강수경과 판단 곤란.',note:'정상 관측자료 기준'};
 const first=wet[0],last=wet.at(-1),i=rows.indexOf(last),tail=rows.slice(i+1),ended=tail.length>=2&&tail.every(r=>adequate(r)&&!r.wet);
 const peak=Math.max(...wet.map(r=>r.cities.length));
 const broad=peak>=14, expanded=peak>=first.cities.length+3;
 const start=rainTime(first.ms)+'부터';
 let text=`${start} ${rainRegion(first.cities)}에서 ${first.maxRain!=null&&first.maxRain<1?'약한 ':''}비가 시작되어`;
 if(expanded)text+=broad?' 차차 부울경 지역으로 확대되었으며,':' 이후 강수지역이 확대되었으며,';else text=text.replace(/시작되어$/,'시작되었으며')+',';
 // Track each wet station's last increment and two consecutive observed dry hours.
 const cityById=new Map(Object.entries(groups).flatMap(([city,stations])=>stations.map(st=>[st.id,city])));
 const participants=new Map();
 rows.forEach((r,i)=>{for(const [id,v] of r.obs||[])if(cityById.has(id)&&v>=0.1)participants.set(id,i);});
 const confirmed=[...participants].map(([id,i])=>({id,i,ok:rows.slice(i+1,i+3).length===2&&rows.slice(i+1,i+3).every(r=>r.obs?.get(id)===0)}));
 const need=Math.ceil(participants.size*.8);
 const majorityAt=rows.findIndex((r,i)=>i>=rows.indexOf(first)&&adequate(r)&&confirmed.filter(x=>x.ok&&x.i<=i).length>=need);
 const remaining=majorityAt<0?[]:[...new Set(confirmed.filter(x=>x.i>majorityAt).map(x=>cityById.get(x.id)))];
 const majority=participants.size>=5&&majorityAt>=0&&rows.slice(majorityAt).every(adequate);
 if(majority&&remaining.length){
  const later=rows.slice(majorityAt+1).filter(r=>r.wet);
  text+=` ${rainTime(rows[majorityAt].ms)}에 대부분 지역에서 비가 그쳤으나, ${rainRegion(remaining,true)}에서는 ${rainTime(last.ms)}까지 곳에 따라 ${later.every(r=>r.maxRain<1)?'약한 ':''}비가 이어졌음.`;
 }else if(ended)text+=` ${rainTime(last.ms)}에 비가 그쳤음.`;
 else if(majority)text+=` ${rainTime(rows[majorityAt].ms)}에 대부분 지역에서 비가 그쳤음.`;
 else if(rows.slice(rows.indexOf(first)).every(adequate)&&participants.size){
  const endIndex=rows.length-1;
  const settled=[...participants].filter(([id,i])=>i<endIndex&&rows.slice(i+1).every(r=>r.obs?.get(id)===0));
  if(settled.length>=need){const t=Math.max(...settled.map(([,i])=>i));text+=` ${rainTime(rows[t].ms)}에 대부분 지역에서 비가 그쳤으나, ${rainRegion(last.cities,true)}에서는 ${rainTime(last.ms)}까지 비가 이어졌음.`;}
  else if(last!==rows.at(-1))text+=` ${rainTime(last.ms)} 이후 비가 그쳤음.`;
  else text+=` ${rainTime(last.ms)}까지 비가 이어졌음.`;
 }else text+=` ${rainTime(last.ms)}까지 ${rainRegion(last.cities)}에서 비가 관측되었음.`;

 return {text,note:`최초 강수 ${rainTime(first.ms)} (${first.wet}지점) / 마지막 강수 ${rainTime(last.ms)} (${last.wet}지점) / 종료 확인 ${ended?'완료':'미확인'}${rows.some(r=>!adequate(r))?' / 일부 시간 자료 부족':''}`};
}
async function collect(start,end,seed=new Map()){
  const started=Date.now();
  checkCancel();
  const a=parseKST(start),b=parseKST(end);
  if(b<=a)throw Error('종료시각은 시작시각보다 늦어야 합니다.');
  if((a%3600000)!==0||(b%3600000)!==0)throw Error('이번 버전은 정각 단위(예: 09:00~03:00)만 지원합니다.');
  const hours=(b-a)/3600000;
  if(a<earliestRainStart(b))throw Error('강수시작은 종료일 기준 5일 전 00시부터 설정할 수 있습니다.');
  if(b>Date.now())throw Error('종료시각은 현재시각 이후로 설정할 수 없습니다.');
  if(!process.env.KMA_API_KEY)throw Error('.env 파일에 KMA_API_KEY를 설정하세요.');
  const groups=await loadStations();
  const allIds=new Set(Object.values(groups).flat().map(s=>s.id));
  const failedHours=[];
  const rainHours=[];
  const totals=new Map([...allIds].map(id=>[id,{sum:0,valid:0}]));
  const times=Array.from({length:hours},(_,i)=>a+(i+1)*3600000);
  const fullDates=[];
  for(let d=Math.ceil((a+9*3600000)/86400000)*86400000-9*3600000;d+86400000<=b;d+=86400000)fullDates.push(fmtKST(d).slice(0,8));
  let dailyResult=null;
  if(fullDates.length){try{dailyResult=await runDailyWorker([...allIds],fullDates);}catch(e){checkCancel();console.warn('[일자료 보완 실패]',e.message);}}
  const dailyValues=new Map(dailyResult?.rows||[]);
  const {results:hourResults,failures,refreshWarnings,pending,qcIds}=await fetchRainHours(times,seed,allIds,groups);
  // Aggregate in chronological order, regardless of response order.
  for(const ms of times){
    checkCancel();
    const obs=hourResults.get(ms);
    if(!obs){const time=fmtKST(ms);failedHours.push({time,reason:failures.get(ms)?.message||'자료 미확보'});rainHours.push({ms,valid:0,wet:0,cities:[]});console.warn(`[AWS 시각 미확보] ${time}`);continue;}
    const validIds=[...allIds].filter(id=>obs.get(id)!=null);
    const wetIds=new Set(validIds.filter(id=>obs.get(id)>=0.1));
    rainHours.push({ms,obs,valid:validIds.length,wet:wetIds.size,maxRain:Math.max(0,...validIds.map(id=>obs.get(id))),cities:CITIES.filter(c=>groups[c].some(st=>wetIds.has(st.id)))});
    for(const id of allIds){
      const rain=obs.get(id);
      if(rain !== undefined && rain !== null){const t=totals.get(id);t.sum+=rain;t.valid++;}
    }
  }
  // Daily totals replace only whole calendar days, never individual hourly observations.
  const actualValid=new Map([...totals].map(([id,t])=>[id,t.valid]));
  let dailyUsed=0;
  for(const d of fullDates){
    const from=parseKST(`${d.slice(0,4)}-${d.slice(4,6)}-${d.slice(6,8)}T00:00`);
    const rows=rainHours.filter(r=>r.ms>from&&r.ms<=from+86400000);
    for(const [id,t] of totals){const v=dailyValues.get(d+':'+id);if(!Number.isFinite(v)||v<0)continue;
      const observed=rows.map(r=>r.obs?.get(id)).filter(x=>x!=null);
      if(observed.length===24)continue;
      t.sum+=v-observed.reduce((n,x)=>n+x,0);t.valid+=24-observed.length;dailyUsed++;
    }
  }
  const acquired=hourResults.size;
  const results={};
  results._stationCoverage={};
  for(const city of CITIES){
    const stations=groups[city].map(st=>({...st,...totals.get(st.id)}));
    const sort=(x,y)=>y.sum-x.sum || y.valid-x.valid || x.id.localeCompare(y.id);
    const valid=stations.filter(st=>acquired>0&&st.valid===acquired).sort(sort);
    const partial=stations.filter(st=>st.valid>0).sort(sort);
    const eligible=partial;
    const top=eligible[0];
    for(const st of [...stations].sort(sort)){
      const pct=(100*st.valid/hours).toFixed(1);
      console.log(`[AWS 지점 집계] ${city} ${st.name}(${st.id}) 유형=${st.stationType??'-'} 강수량=${st.valid?st.sum.toFixed(1)+'mm':'-'} 자료=${st.valid}/${hours}(${pct}%)${st.valid<hours?' 일부/전체 미확보':''}`);
    }
    console.log(`[AWS 지역 선정] ${city}: ${top?`${top.name}(${top.id}) ${top.sum.toFixed(1)}mm${top.valid<hours?'*':''} ${top.valid}/${hours}`:'산출 불가'}`);
    if(!valid.length)console.warn(`[AWS 결측] ${city}: ${stations.map(st=>`${st.name}(${st.id}) ${st.valid}/${hours}`).join(', ')}`);
    results._stationCoverage[city]=stations.sort(sort).map(st=>({id:st.id,name:st.name,value:st.valid?Math.round(st.sum*10)/10:null,valid:actualValid.get(st.id),aggregateValid:st.valid,hours,selected:st.id===top?.id,missing:rainHours.filter(r=>r.obs&&r.obs.get(st.id)==null).map(r=>fmtKST(r.ms))}));
    results[city]={value:top?Math.round(top.sum*10)/10:null,station:top?.name??null,id:top?.id??null,eligible:eligible.length,total:stations.length,partial:!!top&&top.valid<hours,validHours:top?actualValid.get(top.id):0,aggregateValidHours:top?.valid??0,hours};

  }
  const fixed={부산:159,울산:152,창원:155,통영:162,진주:192,거창:284,합천:285,밀양:288,산청:289,거제:294,남해:295};
  results._representatives={times:rainHours.map(r=>fmtKST(r.ms)),stations:CITIES.map(city=>{const list=groups[city];const st=fixed[city]?list.find(x=>x.id===String(fixed[city])):list.filter(x=>x.name.replace(/\s/g,'')===({함양:'함양군',의령:'의령군',양산:'양산시',김해:'김해시'}[city]||city)).sort((a,b)=>Number(a.id)-Number(b.id))[0];return {city,id:st?.id||null,name:st?.name||'대표지점 확인 필요',values:rainHours.map(r=>st?(r.obs?.get(st.id)??null):null)};})};
  // RN60 ending at midnight belongs to the preceding calendar day (KST).
  results._daily=[];
  for(let from=a;from<b;){
    const midnight=(Math.floor((from+9*3600000)/86400000)+1)*86400000-9*3600000;
    const to=Math.min(b,midnight), count=(to-from)/3600000;
    const rows=rainHours.filter(r=>r.ms>from&&r.ms<=to);
    const sums=new Map([...allIds].map(id=>[id,{sum:0,valid:0}]));
    for(const r of rows)for(const [id,t] of sums){const v=r.obs?.get(id);if(v!=null){t.sum+=v;t.valid++;}}
    if(count===24)for(const [id,t] of sums){const v=dailyValues.get(fmtKST(from).slice(0,8)+':'+id);if(t.valid<24&&Number.isFinite(v)&&v>=0){t.sum=v;t.valid=24;}}
    const day={date:fmtKST(from).slice(0,8),start:new Date(from+9*3600000).toISOString().slice(0,16),end:new Date(to+9*3600000).toISOString().slice(0,16),cities:{},points:[],partial:false};
    for(const city of CITIES){const list=groups[city].map(st=>({...st,...sums.get(st.id)}));const top=list.filter(st=>st.valid).sort((x,y)=>y.sum-x.sum||y.valid-x.valid||x.id.localeCompare(y.id))[0];day.cities[city]={value:top?Math.round(top.sum*10)/10:null,partial:!top||top.valid<count};if(day.cities[city].partial)day.partial=true;
      for(const st of list)if(st.valid===count&&st.lat!=null&&st.lon!=null&&Number(st.lat)>33&&Number(st.lat)<39&&Number(st.lon)>124&&Number(st.lon)<132)day.points.push({id:st.id,lat:Number(st.lat),lon:Number(st.lon),value:st.sum});
    }results._daily.push(day);from=to;
  }
  results._rainNarrative=analyzeRain(rainHours,allIds.size,groups);
  if(failedHours.length){
    const wet=rainHours.filter(r=>r.wet>0);
    if(wet.length){
      const first=wet[0],last=wet.at(-1),before=rainHours.some(r=>!r.obs&&r.ms<first.ms),after=rainHours.some(r=>!r.obs&&r.ms>last.ms);
      let text=results._rainNarrative.text;
      if(before)text=text.replace(/비가 시작되었으며|비가 시작되어/g,'비가 관측되었으며');
      if(after)text=`${rainTime(first.ms)}~${rainTime(last.ms)} 사이 ${rainRegion(wet.flatMap(r=>r.cities))}에서 비가 관측되었음. 종료 시점 판단 제한.`;
      results._rainNarrative={text:text+' 일부 시간 자료 미확보(잠정).',note:'잠정 강수경과 · 미확보 시간 제외'};
    }else results._rainNarrative={text:'확보된 자료에서 강수 관측 없음. 미확보 시간의 강수 여부는 확인 불가.',note:'잠정 강수경과'};
  }
  results._coverage={hours,acquired,percent:100*acquired/hours};
  results._mixedDaily={dates:fullDates,used:dailyUsed,cached:dailyResult?.cached||0,hourlyCached:dailyResult?.hourlyCached||0,newlyFetched:dailyResult?.newlyFetched||0,ms:dailyResult?.ms||0};
  console.log('[일자료 병행]',JSON.stringify(results._mixedDaily));
  // The newest completed hour may still be awaiting publication; do not assume a permanent observation gap.
  if(b===Math.floor(Date.now()/3600000)*3600000){
    const obs=hourResults.get(b);
    const valid=[...allIds].filter(id=>obs?.get(id)!=null).length;
    if(valid<allIds.size)results._latestHourPending={time:fmtKST(b),valid,total:allIds.size};
  }
  results._qcPending=[...pending].map(ms=>({time:fmtKST(ms),missing:[...allIds].filter(id=>hourResults.get(ms)?.get(id)==null).length,reason:refreshWarnings.get(ms)||"결측 또는 갱신 대기"}));
  results._qcUnobserved=[...allIds].filter(id=>!qcIds.has(id)).length;
  Object.defineProperty(results,"_retryPending",{value:pending,enumerable:false});
  Object.defineProperty(results,'_hourResults',{value:hourResults,enumerable:false});
  results._rainPoints=Object.values(groups).flat().map(st=>({...st,...totals.get(st.id)})).filter(st=>acquired>0&&st.valid===hours&&st.lat!=null&&st.lon!=null&&Number.isFinite(Number(st.lat))&&Number.isFinite(Number(st.lon))&&Number(st.lat)>33&&Number(st.lat)<39&&Number(st.lon)>124&&Number(st.lon)<132).map(st=>({id:st.id,lat:Number(st.lat),lon:Number(st.lon),value:st.sum}));
  checkCancel();
  console.log(`[AWS 완료] ${hours}시간 / ${Date.now()-started}ms`);
  if(failedHours.length){
    results._failedHours=failedHours;
    console.warn(`[AWS 미확보 요약] ${failedHours.length}/${hours}시간: ${failedHours.map(x=>x.time).join(', ')}`);
  }
  return results;
}
// Preserve the original HWPX XML structure. Replace only text-node contents.
// Do not rebuild tables, remove pictures, or serialize the entire XML document.
function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
function replaceRainNarrative(xml, narrative) {
  // TEST H passed in Hangul: replace narrative runs and remove ONLY this
  // paragraph's cached line-layout data, allowing Hangul to recalculate it.
  // Never remove line-layout data from the rainfall table or other paragraphs.
  const anchor = [...xml.matchAll(/<hp:t>\s*[-]\s*<\/hp:t>/g)].find(m=>m.index>xml.indexOf('(최저)'));
  const at = anchor?.index ?? -1;
  if (at < 0) throw Error('원본 양식의 강수 경과 설명 문단을 찾지 못했습니다.');
  const begin = xml.lastIndexOf('<hp:p ', at);
  const end = xml.indexOf('</hp:p>', at);
  if (begin < 0 || end < 0) throw Error('강수 경과 문단 구조를 확인할 수 없습니다.');
  const original = xml.slice(begin, end + '</hp:p>'.length);
  const pattern = /(<hp:t(?:\s[^>]*)?>)([^<]*)(<\/hp:t>)/g;
  const found = [...original.matchAll(pattern)];
  if (found.length < 2 || !found[0][2].includes('     - '))
    throw Error('원본 강수 경과 설명의 텍스트 구조가 예상과 다릅니다.');
  let count = 0;
  let changed = original.replace(pattern, (full, open, content, close) => {
    const index = count++;
    if (index === 0) return full; // Keep the original bullet and indentation.
    // TEST H: the second text run is blank; narrative goes in the third.
    if (index === 1) return open + xmlEscape(narrative) + close;
    return open + close;
  });
  // Apply grey regular-weight character style only to the narrative run.
  let narrativeRun=0;
  changed=changed.replace(/<hp:run charPrIDRef="(\d+)"/g,(tag)=>{
    const i=narrativeRun++;
    return i===1 ? tag.replace(/charPrIDRef="\d+"/,'charPrIDRef="42"') : tag;
  });
  // Critical difference from TEST G: remove stale layout ONLY for this paragraph.
  changed = changed.replace(/<hp:linesegarray(?:\s[^>]*)?>[\s\S]*?<\/hp:linesegarray>/g, '');
  return xml.slice(0, begin) + changed + xml.slice(end + '</hp:p>'.length);
}

// Insert only the selected forecast into the original three outlook paragraphs.
// Keep the existing table and all images untouched; remove cached line layout only
// from modified forecast paragraphs, as validated by the TEST H approach.
function replaceWeatherOutlook(xml, forecast, rich) {
  const input=String(forecast||'').trim();
  if(input.length>12000)throw Error('기상개황은 12,000자 이내로 입력하세요.');
  const heading=xml.indexOf('기상 전망');
  const at=xml.indexOf('(오늘',heading); 
  if(at<0)throw Error('기상전망 문단 없음');
  const begin=xml.lastIndexOf('<hp:p ',at); let end=xml.indexOf('</hp:p>',at)+7;
  while(true){const next=xml.slice(end).match(/^\s*<hp:p\s[^>]*>(?:(?!<hp:p\s|<\/hp:p>)[\s\S])*<\/hp:p>/);if(!next||!/<hp:t>\s*\((?:내일|모레|글피)/.test(next[0]))break;end+=next[0].length;}
  if(rich){const out=rich.map((line,i)=>{const text=line.runs.map(r=>r.text).join('');const style=/^[*＊※]/.test(text)?36:/^[-–]/.test(text)?37:35;const runs=line.runs.map(r=>`<hp:run charPrIDRef="${r.id}"><hp:t>${xmlEscape(r.text)}</hp:t></hp:run>`).join('')||'<hp:run charPrIDRef="15"><hp:t/></hp:run>';return `<hp:p id="${2147483000+i}" paraPrIDRef="${line.alignStyle || (line.indent?38+line.indent-1:style)}" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0">${runs}</hp:p>`;}).join('');return xml.slice(0,begin)+out+xml.slice(end);}
  if(!input)return xml;
  const groups=[];
  for(const raw of input.split(/\r?\n/)){
    const line=raw.trim().replace(/[ \t\u00a0]+/g,' ');
    if(!line)continue;
    const day=/^(?:[○◯●•]\s*)?\(\s*(?:오늘|내일|모레|글피)(?:\s*[~～∼–-]\s*(?:오늘|내일|모레|글피))?\s*[,，]/.test(line);
    const rain=/^[*＊※]\s*/.test(line);
    const sub=/^[-–]\s*/.test(line);
    if(day||rain||sub||!groups.length){
      groups.push({kind:day?'day':rain?'rain':sub?'sub':'plain',text:line.replace(/^[○◯●•*＊※–-]\s*/,'')});
    }else groups[groups.length-1].text+=' '+line.replace(/^[○◯●•]\s*/,'');
  }
  const out=groups.map((g,i)=>{
    const marker=g.kind==='day'?'○ ':g.kind==='rain'?'* ':g.kind==='sub'?'- ':'';
    const style=g.kind==='day'||g.kind==='plain'?35:g.kind==='rain'?36:37;
    const run=(id,text)=>`<hp:run charPrIDRef="${id}"><hp:t>${xmlEscape(text)}</hp:t></hp:run>`;
    const dayPrefix=g.kind==='day'?g.text.match(/^\([^)]*\)/):null;
    const runs=dayPrefix?run(15,marker)+run(45,dayPrefix[0])+run(15,g.text.slice(dayPrefix[0].length)):run(g.kind==='rain'||g.kind==='sub'?44:15,marker+g.text);
    return `<hp:p id="${2147483000+i}" paraPrIDRef="${style}" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0">${runs}</hp:p>`;
  }).join('');
  return xml.slice(0,begin)+out+xml.slice(end);
}

function expandDailyRainTable(xml,days,headerXml){
  const doc=new DOMParser().parseFromString(xml,'application/xml');
  const children=(node,name)=>Array.from(node.childNodes).filter(n=>n.nodeType===1&&n.localName===name);
  const texts=node=>Array.from(node.getElementsByTagNameNS(XML_NS,'t'));
  const table=Array.from(doc.getElementsByTagNameNS(XML_NS,'tbl')).find(t=>{const rows=children(t,'tr');return rows.length===2&&children(rows[0],'tc').length===21&&CITIES.every((c,i)=>texts(children(rows[0],'tc')[i+1]).map(n=>n.textContent).join('').trim()===c);});
  if(!table)throw Error('일별 강수량 원본 표 구조 확인 실패');
  const original=children(table,'tr')[1];
  const header=new DOMParser().parseFromString(headerXml,'application/xml');
  const defs=name=>Array.from(header.getElementsByTagName('*')).filter(n=>n.localName===name);
  const borders=defs('borderFill'), chars=defs('charPr');
  let nextBorder=Math.max(...borders.map(n=>Number(n.getAttribute('id'))))+1;
  let nextChar=Math.max(...chars.map(n=>Number(n.getAttribute('id'))))+1;
  const borderCache=new Map(),charCache=new Map();
  function border(cell,top,bottom){
    const id=cell.getAttribute('borderFillIDRef'),key=[id,top,bottom].join(':');
    if(!borderCache.has(key)){
      const base=borders.find(n=>n.getAttribute('id')===id);if(!base)throw Error('강수량 표 테두리 서식 없음');
      const clone=base.cloneNode(true),newId=String(nextBorder++);clone.setAttribute('id',newId);
      for(const [side,width] of [['topBorder',top],['bottomBorder',bottom]]){
        const edge=children(clone,side)[0];if(!edge)throw Error('강수량 표 가로선 서식 없음');
        edge.setAttribute('type','SOLID');edge.setAttribute('width',width+' mm');edge.setAttribute('color','#000000');
      }
      base.parentNode.appendChild(clone);borderCache.set(key,newId);
    }cell.setAttribute('borderFillIDRef',borderCache.get(key));
  }
  function blackLabel(cell,bold){
    for(const run of Array.from(cell.getElementsByTagNameNS(XML_NS,'run'))){
      const id=run.getAttribute('charPrIDRef'),key=id+':'+bold;
      if(!charCache.has(key)){
        const base=chars.find(n=>n.getAttribute('id')===id);if(!base)throw Error('강수량 날짜 글자 서식 없음');
        const clone=base.cloneNode(true),newId=String(nextChar++);clone.setAttribute('id',newId);clone.setAttribute('textColor','#000000');
        if(bold&&!children(clone,'bold').length){const b=header.createElementNS(base.namespaceURI,base.prefix+':bold');clone.insertBefore(b,children(clone,'underline')[0]||null);}
        base.parentNode.appendChild(clone);charCache.set(key,newId);
      }run.setAttribute('charPrIDRef',charCache.get(key));
    }
  }

  function fill(cell,value){const ts=texts(cell);if(!ts.length)throw Error('강수량 셀 텍스트 없음');ts[0].textContent=value;for(const t of ts.slice(1))t.textContent='';}
  function address(row,index){for(const cell of children(row,'tc')){const a=children(cell,'cellAddr')[0];if(a)a.setAttribute('rowAddr',String(index));for(const p of Array.from(cell.getElementsByTagNameNS(XML_NS,'linesegarray')))p.parentNode.removeChild(p);}}
  days.forEach((day,i)=>{const row=original.cloneNode(true),cells=children(row,'tc');fill(cells[0],day.date.slice(4,6)+'.'+day.date.slice(6)+(day.partial?'*':''));CITIES.forEach((c,j)=>{const v=day.cities[c].value;fill(cells[j+1],Number.isFinite(v)?v.toFixed(1):'-');});blackLabel(cells[0],false);for(const cell of cells)border(cell,i===0?'0.15':'0.12',i===days.length-1?'0.3':'0.12');address(row,i+1);table.insertBefore(row,original);});
  for(const cell of children(children(table,'tr')[0],'tc'))border(cell,'0.3','0.15');
  for(const cell of children(original,'tc'))border(cell,'0.3','0.3');
  blackLabel(children(original,'tc')[0],true);
  fill(children(original,'tc')[0],'전체 누적');address(original,days.length+1);table.setAttribute('rowCnt',String(days.length+2));
  const size=children(table,'sz')[0], cellSize=children(children(original,'tc')[0],'cellSz')[0];if(size&&cellSize)size.setAttribute('height',String(Number(size.getAttribute('height'))+days.length*Number(cellSize.getAttribute('height'))));
  for(const [group,tag] of [['borderFills','borderFill'],['charProperties','charPr']]){const node=defs(group)[0];node.setAttribute('itemCnt',String(children(node,tag).length));}
  const serializer=new XMLSerializer();return {xml:serializer.serializeToString(doc),header:serializer.serializeToString(header)};
}
function replaceReport(xml, values, start, end, narrative = '', forecast = '', fireRisk = '', details = {}) {
  const startMs = parseKST(start), endMs = parseKST(end);
  const dateTitle = ms => {
    const d = new Date(ms + 9 * 3600000).toISOString();
    return `${Number(d.slice(5,7))}.${Number(d.slice(8,10))}.`;
  };
  const sameDay = new Date(startMs + 9 * 3600000).toISOString().slice(0,10) === new Date(endMs + 9 * 3600000).toISOString().slice(0,10);
  const reportDateTitle = sameDay ? dateTitle(startMs) : `${dateTitle(startMs)}~${dateTitle(endMs)}`;
  const ranked = CITIES.map((city, order) => ({city, val: values[city], order}))
    .filter(x=>Number.isFinite(x.val)).sort((a,b) => b.val - a.val || a.order - b.order);
  const top = ranked[0];
  const bottom = ranked.length?ranked.reduce((best, x) => x.val < best.val ? x : best, ranked[0]):null;

  // Index <hp:t> elements in their original order. Only plain-text elements are changed.
  const pattern = /(<hp:t(?:\s[^>]*)?>)([^<]*)(<\/hp:t>)/g;
  const matches = [...xml.matchAll(pattern)];
  if (matches.length < 60) throw Error('원본 HWPX 텍스트 구조를 확인할 수 없습니다.');
  const decode = s => s.replace(/&amp;/g,'&').replace(/&lt;/g,'<')
    .replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'");
  const texts = matches.map(m => decode(m[2]).trim());
  const edits = new Map();
  const set = (index, value) => {
    if (index < 0) throw Error('원본 HWPX에서 필요한 텍스트를 찾지 못했습니다.');
    // Preserve whitespace around the original hp:t text. HWPX layout may rely on it.
    const original = matches[index][2];
    const leading = (original.match(/^\s*/) || [''])[0];
    const trailing = (original.match(/\s*$/) || [''])[0];
    edits.set(index, leading + xmlEscape(value) + trailing);
  };
  const find = s => {const i=texts.findIndex(t=>s instanceof RegExp?s.test(t):t===s);if(i<0)throw Error('원본 HWPX 항목 없음: '+s);return i;};
  set(find(/관할권역 내 강수량 현황$/),
      `${reportDateTitle} 관할권역 내 강수량 현황`);
  set(find(/^\d{4}\.\s*\d+\.\s*\d+\.\(\d{2}:\d{2}\)\s*~ /),
      reportPeriod(startMs,endMs));
  set(find('(최고)')+1, top ? `${top.city} ${top.val.toFixed(1)}mm ~` : "정상자료 없음");
  set(find('(최저)')+1, bottom ? `${bottom.city} ${bottom.val.toFixed(1)}mm` : "-");
  // Original 21-column by 2-row table: city names followed by 20 values.
  const header = find('강수량');
  if (header < 0 || texts[header + 1] !== '(mm)')
    throw Error('원본 강수량 표의 머리글이 예상과 다릅니다.');
  CITIES.forEach((city, i) => {
    if (texts[header - 20 + i] !== city)
      throw Error(`${city}: 원본 표의 지역 순서가 예상과 다릅니다.`);
    set(header + 2 + i, Number.isFinite(values[city]) ? values[city].toFixed(1) : "-");
  });
  // Keep all other paragraphs, images, captions and original table layout untouched.
  // TEST D/E/F verified that changing only these fields preserves table display.
  let i = 0;
  texts.forEach((t,i)=>{if(/관할권역 내 강수량 현황$/.test(t))set(i,`${reportDateTitle} 관할권역 내 강수량 현황`);});
  const output = xml.replace(pattern, (full, open, content, close) => {
    const next = edits.has(i) ? edits.get(i) : content;
    i++;
    return open + next + close;
  });
  if (i !== matches.length || edits.size < 24) throw Error('HWPX 텍스트 치환 검증에 실패했습니다.');
  // 산불위험지수는 원본 값 대신 '산불위험 지수: -'만 표시합니다.
  // 해당 문단의 글꼴/표/그림 배치를 변경하지 않습니다.
  let result=replaceWeatherOutlook(replaceRainNarrative(output, narrative), forecast, details._forecastRich);
  const fireAt=result.indexOf('산불위험 지수:');
  if(fireAt<0)throw Error('원본 산불위험 지수 문단을 찾지 못했습니다.');
  const fireBegin=result.lastIndexOf('<hp:p ',fireAt),fireEnd=result.indexOf('</hp:p>',fireAt);
  if(fireBegin<0||fireEnd<0)throw Error('산불위험 지수 문단 구조를 확인할 수 없습니다.');
  let fire=result.slice(fireBegin,fireEnd+7);
  // Preserve the original black label. Put the risk description in its own grey, non-bold run.
  // The first hp:run also contains the original square icon, so do not replace it.
  const fireTextRuns=[...fire.matchAll(/<hp:run charPrIDRef="(\d+)"[^>]*>\s*<hp:t>([^<]*)<\/hp:t><\/hp:run>/g)];
  if(fireTextRuns.length<2)throw Error('산불위험지수 원본 글자 구조가 예상과 다릅니다.');
  // Replace only the two trailing text runs; leave icon and label untouched.
  let fireValueRun=0;
  fire=fire.replace(/<hp:run charPrIDRef="(?:15|17)"><hp:t>[^<]*<\/hp:t><\/hp:run>/g,()=>{
    fireValueRun++;
    return fireValueRun===1
      ? '<hp:run charPrIDRef="43"><hp:t> '+xmlEscape(fireRisk||'-')+'</hp:t></hp:run>'
      : '';
  });
  if(fireValueRun!==2)throw Error('산불위험지수 원본 값 2개를 찾지 못했습니다.');
  fire=fire.replace(/<hp:linesegarray(?:\s[^>]*)?>[\s\S]*?<\/hp:linesegarray>/g,'');
  result=result.slice(0,fireBegin)+fire+result.slice(fireEnd+7);
  return result;
}

// 기상청 단기예보 통보문: 기상개황 조회 (기존 HWPX 처리와 독립).
app.get('/api/forecast-situation', async (req,res) => {
  try {
    if (!process.env.KMA_API_KEY) throw Error('.env 파일에 KMA_API_KEY가 없습니다.');
    const stnId = String(req.query.stnId || process.env.KMA_FORECAST_STN_ID || '159');
    if (!/^\d{2,5}$/.test(stnId)) throw Error('발표관서 번호는 숫자로 입력하세요.');
    const url = new URL('https://apihub.kma.go.kr/api/typ02/openApi/VilageFcstMsgService/getWthrSituation');
    url.search = new URLSearchParams({
      pageNo:'1', numOfRows:'10', dataType:'XML', stnId,
      authKey:process.env.KMA_API_KEY
    }).toString();
    const response = await fetch(url, {signal:requestSignal(15000)});
    const body = await response.text();
    if (!response.ok) throw Error(`기상개황 API HTTP ${response.status}: ${body.slice(0,150)}`);
    const doc = new DOMParser().parseFromString(body,'application/xml');
    const get = (element,tag) => element.getElementsByTagName(tag)[0]?.textContent?.trim() || '';
    const code = get(doc,'resultCode');
    const message = get(doc,'resultMsg');
    if (code && code !== '00') throw Error(`기상청 API 응답 ${code}: ${message}`);
    const items = [...doc.getElementsByTagName('item')];
    if (!items.length) throw Error('해당 발표관서의 최근 기상개황이 없습니다. 발표관서 번호를 확인하세요.');
    const forecasts = items.map(item=>({
      stnId:get(item,'stnId'), tmFc:get(item,'tmFc'),
      wfSv1:get(item,'wfSv1'), wn:get(item,'wn'), wr:get(item,'wr')
    })).filter(x=>x.wfSv1);
    if (!forecasts.length) throw Error('기상개황 문장(wfSv1)이 없습니다.');
    forecasts.sort((a,b)=>b.tmFc.localeCompare(a.tmFc));
    res.json({source:'기상청 단기예보 통보문 - 기상개황', ...forecasts[0]});
  } catch(e) {console.error('기상개황 조회 오류:',e);res.status(400).json({error:e.message});}
});


app.get('/api/cities',(req,res)=>res.json(CITIES));
app.get('/api/stations',async(req,res)=>{try{res.json(await loadStations());}catch(e){res.status(400).json({error:e.message});}});
// Server-owned snapshots: the report must use exactly the successful preview.
const {randomUUID}=require('node:crypto');
const previewSnapshots=new Map();
const SNAPSHOT_TTL=24*3600000;
function pruneSnapshots(){const now=Date.now();for(const [id,v] of previewSnapshots)if(now-v.at>=SNAPSHOT_TTL)previewSnapshots.delete(id);}
function saveSnapshot(start,end,details){pruneSnapshots();while(previewSnapshots.size>=100)previewSnapshots.delete(previewSnapshots.keys().next().value);const id=randomUUID();previewSnapshots.set(id,{start,end,details,at:Date.now()});return id;}
function getSnapshot(id,start,end){pruneSnapshots();const v=previewSnapshots.get(id);if(!v||v.start!==start||v.end!==end)throw Error('AWS 조회 결과가 없거나 만료되었습니다. AWS 강수량 조회를 먼저 실행하세요.');console.log('[AWS 보고서 재사용]',start,end);return v.details;}
async function runDailyWorker(ids,dates){
 const result=await new Promise((resolve,reject)=>{
  const {execFile}=require('node:child_process');
  const flags=process.allowedNodeEnvironmentFlags.has('--use-system-ca')?['--use-system-ca']:[];
  execFile(process.execPath,[...flags,path.join(__dirname,'daily-rain.js'),JSON.stringify({ids,dates})],{cwd:__dirname,env:process.env,timeout:35000,maxBuffer:1024*1024,windowsHide:true,signal:requestContext.getStore()},(err,stdout)=>{
   if(err)return reject(Error('일자료 독립 프로세스 실패: '+(err.code||err.name)));
   try{resolve(JSON.parse(stdout));}catch{reject(Error('일자료 응답 형식 오류'));}
  });
 });
 return result;
}
// V1.2.22: isolated daily API test, production aggregation unchanged.
app.get('/api/daily-probe',async(req,res)=>{try{
 const probeStarted=Date.now();
 const end=String(req.query.end||'');if(!/^\d{8}$/.test(end))throw Error('end=YYYYMMDD required');
 const t=Date.UTC(+end.slice(0,4),+end.slice(4,6)-1,+end.slice(6,8));
 if(new Date(t).toISOString().slice(0,10).replace(/-/g,'')!==end||end>=fmtKST(Date.now()).slice(0,8))throw Error('완료된 날짜만 조회 가능합니다.');
 const dates=Array.from({length:5},(_,i)=>new Date(t-(4-i)*86400000).toISOString().slice(0,10).replace(/-/g,''));
 const groups=await loadStations(),ids=[...new Set(Object.values(groups).flat().map(s=>s.id))];
 const result=await runDailyWorker(ids,dates);
 const {rows,...summary}=result;
 // Fall back to the existing hourly collector only for days still missing daily records.
 const missingDates=[...new Set(summary.missing.map(k=>k.split(':')[0]))];
 const values=new Map(rows);let fallback=0;
 if(missingDates.length){
  const times=missingDates.flatMap(d=>{const a=Date.UTC(+d.slice(0,4),+d.slice(4,6)-1,+d.slice(6,8))-9*3600000;return Array.from({length:24},(_,i)=>a+(i+1)*3600000);});
  const {results}=await fetchRainHours(times,new Map(),new Set(ids),null);
  for(const k of summary.missing){const [d,id]=k.split(':');const a=Date.UTC(+d.slice(0,4),+d.slice(4,6)-1,+d.slice(6,8))-9*3600000;let sum=0,n=0;for(let h=1;h<=24;h++){const v=parseRainValue(results.get(a+h*3600000)?.get(id));if(v!==null){sum+=v;n++;}}if(n===24){values.set(k,Math.round(sum*10)/10);fallback++;}}
 }
 res.json({dates,stations:ids.length,...summary,valid:values.size,missing:summary.missing.filter(k=>!values.has(k)),hourlyFallback:fallback,totalMs:Date.now()-probeStarted,...(req.query.detail==='1'?{rows:[...values]}:{})});
 }catch(e){res.status(400).json({error:e.message});}});
app.post('/api/preview',async(req,res)=>{try{const {start,end}=req.body;const snapshot=req.body.retryId?getSnapshot(req.body.retryId,start,end):null;const seed=snapshot?new Map(snapshot._hourResults):new Map();const details=await collect(start,end,seed);checkCancel();const previewId=saveSnapshot(start,end,details);res.json({...details,previewId});}catch(e){res.status(400).json({error:e.message});}});
app.post('/api/attachment',async(req,res)=>{
 try{const {start,end}=req.body||{};if(parseKST(start)<earliestRainStart(parseKST(end)))throw Error('강수시작은 종료일 기준 5일 전 00시부터 설정할 수 있습니다.');const data=await loadAttachment(start);const {date,maps,stations}=data;res.json({fallback:!!data.fallback,older:!!data.older,source:data.source||'hydro',date:stamp(date),periods:{'1m':`${dayLabel(periodStart(date,1))}~${dayLabel(date)}`,'6m':`${dayLabel(periodStart(date,6))}~${dayLabel(date)}`},maps:maps.map(({id,b})=>({id,src:'data:image/png;base64,'+b.toString('base64')})),stations});}catch(e){res.status(400).json({error:e.message});}
});
const missingMap=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAlgAAAHCCAIAAAC8ESAzAAAamUlEQVR4nO3de3ScZZ3A8Wcm95TeS0lt0xZKaQuCIhdFEVhBjh7WRRRQLC5YLiIWXFfYowIrUFBh0RV0FxSRKiqgHqhgFbVHxYIUBAQshV5oSWnpHegtmaTJzP4R6NZe0kmTMkl/n8/Jgek7zzzzZM4pX96Z9503UygUEgBElS31AgCglMrb/zVjxozSrgMA3mQnnHBCskcIQHDlW/6hvY0AsGfb8n1Qe4QAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACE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+cMnTx70wQ92MGyvQw897PHHW9etK+bDs3wut+21F/ItLSmlQmtr+zd5/oNCIaXU1tS07V3l/fp1/Iy76Zvb9v7oR4/tzMU3ZtbUbDec230pthqQUkqFwnZeln+005cCeg4hpDfJVFYePH16USMrKoq8Tu/ia69tuOaa7d614amnHt7iqzu31HDVVQ1XXbXVxqOWLy/ysMyeqYOXYkv55uYdvSyb9faXglB63HEEAPBmskdIdKOnTHERhnZeCmKyRwhAaEIIQGjeGmXPVz1y5NsfeiilVDtuXKnXsivG3X5728aNFQMHdteER86dWygUunhtCthjCCF7vmxNTf/3vKfUq9h1fd761u6dsGrkyO6dEHo1b40CEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhDS+zx7yimPjR07/zOfKfVCOufpf/qnJ484YumNN3bvtC9dd928885b8q1vde+0W3n+rLMeGzv2uTPP3K3PAiUhhPQ+zUuWNC1Y0LJ8eakX8v9evuWWxddeu2b69A7GbHjqqfWPP968ZEmRcxba2vKNjTsdtuZXv1r2/e+/+tvfFjntrml5+eWmBQtali7drc8CJeEK9eyBlt9229xzz+3so7LV1e9tatq1Z1x6442Nzz8/7NxzB5900q7NsNnGv//9peuv3/D0003z5uVbWqrq6/tMmDB04sR9zjwzZTJdnPyVX//6uYkTixx80LRpA449trNPUWhpWXn33eseeST34ou5RYtyDQ3lAwZUjx5dve++NWPG7PPJT9aMHdvZOWG3EkJK5vlPfnLFj39c5OBRl18+esqU3bqekiu0tMyfPHnZbbelfH7zxubFi5sXL37lt79detNN46ZO7XPQQV15ivymTa2vvVbselpbOzV569q1y7773SU33tjy8stbbm9pampZtmzdI4+klBquvXbIySfXX3JJv3e/u1OTw+4jhOzJjpw7t3L48Dfhido2bkwpta5f35VJXrjkkmW33ppSGvC+99Vfemmfgw8u79u38fnnV95119L/+Z/1jz/+7Mknv+OJJ8r799/lpxhy8snHFgrpjf8L6X/00W+fOXPzvY8ffPDG2bOHT568/7e/3dmZm+bNe+aDH8wtXJhSqt5337d85jN9Dz+8etSoqhEjWtetyzU05BYuXHnXXWt++cvV9967+t57R1911aj//M9d/kWgGwkhJTP25pvH/OMhHqvvuWfe+eenlN72xz/2OfjgLe8qq6nZhafI9ulT1qdPF9ZYlLaNG9s/+WucPXuXJ1kzffrSb387pVR/6aX7XX/95u19jzyy75FH7n3aaU8de2zTCy8smDx5/B13dH3N3att3bpnPvCB3KJF2aqqcbfdNvSMM1L2/48/qBgypGLIkL6HHbb3aaflGhrmTpr02h/+8OJXvlJZVzfs/PNLuGxo52AZSqZsr70qBg/e8qe8X7/2u8oHDtzqrmxtbWlX24HG559PhUJKqXHu3EJLS8eD87lc69q17T/5XG7z9uW33ppSqtl//32/9rVtH9XvqKNGfP7zKaWVP/tZ27p13bn67rD461/PLVqUqag48Oc/Hzpx4pYV3Er1qFEH339//2OOSSm98IUvtHVtHxq6hRBCV6198MH2G4XW1pV33tnx4KXf+c7DAwa0/7x4xRWbt2+cMyel1P+9782UlW33gQPe976UUqGlpemFF7pn3d1nxY9+lFLa55OfHPyhD+10cLa2dvztt6dstm3DhtX33rv7Vwc7IYT0IIXNB4lscbRID5dvbHzp+utTStmampTSossuK+achz1J24YNzUuXppQGvu99RT6ker/9qkePTu0701BqQkgP0vrqq6/fKPrIxpJbctNNLStWZCorD3nggWxVVfPSpQu/9KUOxtdfcsmxhUL7z37/9V+bt7cfDrp25sxCW9t2H7j2T39KKWUqK2vGjOnOX6DrdumkjkyXTwWB7iKE9CDNb5yvXfxZ56W1Zvr0hiuvTCkNmzSp/zHHjLjkkpTS0ptuWvC5z7V/ali8unPPTSk1LViw6LLLtr133axZL33zmymloR/7WNkbn6T2EGV9+lSNGJFSeu3Pfy7yIbmGhqZFi1JKtePG7caVQXGEkB5k/aOPtt9Y95e/lHYlxVhz333PfuQj+ebmmrFj249wGX3VVe0n1C+96aY5H/94p3I++KSThl98cUrppeuue+b973/1d79rWbasbf369U88sfDSS58+7rhCS0vN/vuP/c53urLmfC6Xb2xsW78+39LS/sfGuXM3PPnk2pkzX3nggdZ161JK6x59dMHFF8857bSnjj76xSuvLGbauk99KqW0fOrUV3/3u2LWMO/cc1M+X9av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0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQyrf8w4wZM0q1DgAoCXuEAISWKRQKpV4DAJSMPUIAQvs/Yos6GUOvYAgAAAAASUVORK5CYII=','base64');
function readMainMaps(input,sizes){return ['rain','fire'].map((k,i)=>{const v=input?.[k];if(!v)return {id:i+1,b:missingMap,size:100};if(typeof v!=='string'||v.length>8*1024*1024||!/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(v))throw Error('두 본문 지도 PNG를 모두 삽입하세요.');const b=Buffer.from(v.split(',')[1],'base64');if(b.length<33||b.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'||b.toString('ascii',12,16)!=='IHDR'||!b.readUInt32BE(16)||!b.readUInt32BE(20)||Math.max(b.readUInt32BE(16),b.readUInt32BE(20))>2400)throw Error('잘못된 지도 PNG입니다.');const size=Number(sizes?.[k]??100);if(!Number.isFinite(size)||size<30||size>100)throw Error("지도 크기는 30~100% 범위입니다.");return {id:i+1,b,size};});}
function applyMainMaps(zip,xml,maps,fireMapTime){
 const caption=/&lt;산불위험도&gt;\s*\([^<]*기준\s*\)/;if(!caption.test(xml))throw Error("산불위험도 기준시각 위치 없음");xml=xml.replace(caption,()=>"&lt;산불위험도&gt;"+(fireMapTime?" ("+xmlEscape(fireMapTime)+")":""));
 for(const {id,b,size} of maps){zip.file(`BinData/image${id}.png`,b);let found=false;xml=xml.replace(/<hp:pic\b[\s\S]*?<\/hp:pic>/g,p=>{if(!p.includes(`binaryItemIDRef="image${id}"`))return p;found=true;const w=b.readUInt32BE(16)*75,h=b.readUInt32BE(20)*75;const scale=Math.min((id===1?22227:21661)/w,(id===1?17648:17577)/h)*size/100,cw=Math.round(w*scale),ch=Math.round(h*scale);return p.replace(/<hp:orgSz[^>]*\/>/,`<hp:orgSz width="${w}" height="${h}"/>`).replace(/<hp:curSz[^>]*\/>/,`<hp:curSz width="${cw}" height="${ch}"/>`).replace(/<hp:rotationInfo[^>]*\/>/,`<hp:rotationInfo angle="0" centerX="${Math.floor(cw/2)}" centerY="${Math.floor(ch/2)}" rotateimage="1"/>`).replace(/<hc:scaMatrix[^>]*\/>/,`<hc:scaMatrix e1="${cw/w}" e2="0" e3="0" e4="0" e5="${ch/h}" e6="0"/>`).replace(/<hp:imgRect>[\s\S]*?<\/hp:imgRect>/,`<hp:imgRect><hc:pt0 x="0" y="0"/><hc:pt1 x="${w}" y="0"/><hc:pt2 x="${w}" y="${h}"/><hc:pt3 x="0" y="${h}"/></hp:imgRect>`).replace(/<hp:imgClip[^>]*\/>/,`<hp:imgClip left="0" right="${w}" top="0" bottom="${h}"/>`).replace(/<hp:imgDim[^>]*\/>/,`<hp:imgDim dimwidth="${w}" dimheight="${h}"/>`).replace(/<hp:sz width="\d+" widthRelTo="ABSOLUTE" height="\d+"/,`<hp:sz width="${cw}" widthRelTo="ABSOLUTE" height="${ch}"`).replace(/<hp:shapeComment>[\s\S]*?<\/hp:shapeComment>/,`<hp:shapeComment>${id===1?"누적강수량":"산불위험도"} 사용자 캡처</hp:shapeComment>`);});if(!found)throw Error('본문 그림 위치 없음: '+id);}
 return xml;
}
app.post('/api/report',async(req,res)=>{
  try{
    const {start,end}=req.body||{};if(parseKST(start)<earliestRainStart(parseKST(end)))throw Error('강수시작은 종료일 기준 5일 전 00시부터 설정할 수 있습니다.');
    if (typeof req.body?.narrative !== 'undefined' && typeof req.body.narrative !== 'string')
      throw Error('강수 경과 설명은 문자열이어야 합니다.');
    let narrative = (req.body?.narrative || '').trim().replace(/\s+/g, ' ');
    if (typeof req.body?.forecast !== 'undefined' && typeof req.body.forecast !== 'string') throw Error('기상개황은 문자열이어야 합니다.');
    const forecast = (req.body?.forecast || '').trim();if(!forecast)req.body.forecastRich=[{indent:0,runs:[{text:'※ 자료 미확보 — 기상전망 수작업 작성 필요',color:'#C00000',bold:true}]}];
    if(typeof req.body?.fireRisk !== 'undefined' && typeof req.body.fireRisk !== 'string') throw Error('산불위험지수는 문자열이어야 합니다.');
    const fireRisk = (req.body?.fireRisk || '').trim()||'※ 자료 미확보 — 수작업 작성 필요';if(!narrative)narrative='※ 자료 미확보 — 강수경과 수작업 작성 필요';
    if(fireRisk.length>300)throw Error('산불위험지수는 300자 이내로 입력하세요.');
    if (narrative.length > 1000) throw Error('강수 경과 설명은 1,000자 이내로 입력하세요.');
    const mainMaps=readMainMaps(req.body?.mainMaps,req.body?.mapSizes);
    const fireMapTime=req.body?.fireMapTime??"11.24. 08:30 기준";if(typeof fireMapTime!=="string"||fireMapTime.length>80)throw Error("산불위험도 기준시각은 80자 이내입니다.");
    const details=req.body?.previewId?{...getSnapshot(req.body.previewId,start,end)}:Object.fromEntries(CITIES.map(c=>[c,{value:null}]));
    const coverage=details._coverage;
    if(!coverage?.hours || coverage.acquired/coverage.hours<0.9 || CITIES.length!==20 || CITIES.some(c=>!Number.isFinite(details[c]?.value)||!(details[c]?.validHours>0)) || CITIES.reduce((n,c)=>n+(details[c]?.validHours||0),0)/(coverage.hours*CITIES.length)<0.9) throw Error('보고서 다운로드 불가: 필수 강수자료 확보율 90% 및 전체 20개 지역 산출 기준을 충족해야 합니다.');
    const missing=CITIES.filter(c=>!Number.isFinite(details[c].value));

    const values=Object.fromEntries(CITIES.map(c=>[c,details[c].value]));
    const templatePath=path.join(__dirname,'template','report.hwpx');
    let templateBytes;try{templateBytes=await fs.readFile(templatePath);}catch(e){if(e.code==='ENOENT'){const err=Error('한글 원본 양식 파일이 없습니다.');err.code='REPORT_TEMPLATE_MISSING';throw err;}throw e;}
    const zip=await JSZip.loadAsync(templateBytes);
    // 원본 제목의 charPr 14는 HY헤드라인M 20pt입니다.
    // 기존 HWPX 서식을 그대로 보존하며 제목 스타일을 검증합니다.
    const headerPart=zip.file('Contents/header.xml');
    if(!headerPart)throw Error('HWPX 서식 정보가 없습니다.');
    const headerXml=await headerPart.async('string');
    if(!/<hh:charPr\b[^>]*\bid="14"[^>]*\bheight="2000"/.test(headerXml) ||
       !headerXml.includes('face="HY헤드라인M"'))
      throw Error('원본 제목의 HY헤드라인M 20pt 서식을 확인할 수 없습니다.');
    const part=zip.file('Contents/section0.xml');if(!part)throw Error('HWPX 본문이 없습니다.');
    // Add two black non-bold styles based on original body character formats.
    // Do not alter existing styles, titles, tables, images, or forecast colors.
    const newStyles=[{from:40,id:42},{from:15,id:43},{from:15,id:44},{from:15,id:45}];
    let styledHeader=headerXml.replace(/<hh:paraPr\b[^>]*\bid="35"[^>]*>[\s\S]*?<\/hh:paraPr>/,'').replace(/(<hh:paraProperties\s+itemCnt=")36("\s*>)/,(_m,a,b)=>a+'35'+b);
    for(const st of newStyles){
      const charPattern=new RegExp('<hh:charPr\\b[^>]*\\bid="'+st.from+'"[^>]*>[\\s\\S]*?<\\/hh:charPr>');
      const match=styledHeader.match(charPattern);
      if(!match)throw Error('HWPX 글자 스타일 '+st.from+'을 찾지 못했습니다.');
      let clone=match[0].replace(/\bid="\d+"/,'id="'+st.id+'"')
        .replace(/textColor="#[0-9A-Fa-f]{6}"/,`textColor="${st.id===44?'#0000FF':'#000000'}"`)
        .replace(/<hh:bold\s*\/>/g,'');
      if(st.id===44||st.id===45)clone=clone.replace('<hh:underline','<hh:bold/><hh:underline');
      styledHeader=styledHeader.replace('</hh:charProperties>',clone+'</hh:charProperties>');
    }
    styledHeader=styledHeader.replace(/(<hh:charProperties\s+itemCnt=")42("\s*>)/,(_m,a,b)=>a+'46'+b);
    const outlookStyle=styledHeader.match(/<hh:paraPr\b[^>]*\bid="34"[^>]*>[\s\S]*?<\/hh:paraPr>/);
    if(!outlookStyle)throw Error('기상 전망 문단 서식 없음');
    for(const [id,left,hang] of [[35,2100,-1750],[36,2200,-500],[37,2600,-500]]){
      let n=0,m=0;
      const clone=outlookStyle[0].replace(/\bid="34"/,'id="'+id+'"').replace('horizontal="JUSTIFY"','horizontal="LEFT"').replace(/breakLatinWord="[^"]*"/g,'breakLatinWord="KEEP_WORD"').replace(/breakNonLatinWord="[^"]*"/g,'breakNonLatinWord="KEEP_WORD"')
        .replace(/<hc:intent value="-?\d+"/g,()=>`<hc:intent value="${hang*(++n===1?1:2)}"`)
        .replace(/<hc:left value="\d+"/g,()=>`<hc:left value="${left*(++m===1?1:2)}"`);
      styledHeader=styledHeader.replace('</hh:paraProperties>',clone+'</hh:paraProperties>');
    }
    styledHeader=styledHeader.replace(/(<hh:paraProperties\s+itemCnt=")35("\s*>)/,(_m,a,b)=>a+'38'+b);
    // Compact body-only paragraph styles; attachment styles remain unchanged.
    const estimatedLines = t => String(t||'').split(/\r?\n/).reduce((n,l)=>n+Math.max(1,Math.ceil([...l].reduce((w,c)=>w+(/[\u0000-\u007f]/.test(c)?0.55:1),0)/31)),0);
    const lineCount=estimatedLines(forecast)+estimatedLines(narrative)+estimatedLines(fireRisk);
    // The previous 160% cap left the sample forecast overflowing by three lines.
    // Count forecast paragraphs as well as wrapped lines; reserve room for rain details.
    const forecastParagraphs=String(forecast||'').split(/\r?\n/).filter(x=>x.trim()).length;
    const load=lineCount+Math.max(0,forecastParagraphs-3);
    const spacingCap=load<=7?120:load<=10?110:100;
    const marginFactor=load<=7?0.75:load<=10?0.5:0.15;
    const bodyStyles=[25,26,28,29,30,31,32,34,35,36,37];
    for(const id of bodyStyles){
      const pattern=new RegExp('<hh:paraPr\\b[^>]*\\bid="'+id+'"[^>]*>[\\s\\S]*?<\\/hh:paraPr>');
      styledHeader=styledHeader.replace(pattern,p=>p.replace(/<hh:lineSpacing type="PERCENT" value="(\d+)"/g,(_,v)=>`<hh:lineSpacing type="PERCENT" value="${Math.min(Number(v),spacingCap)}"`)
        .replace(/<hc:(prev|next) value="(\d+)"/g,(_,tag,v)=>`<hc:${tag} value="${Math.round(Number(v)*marginFactor)}"`));
    }
    console.log(`[HWPX 본문 조정] 예상 ${lineCount}줄 / 문단 ${forecastParagraphs} / 줄간격 상한 ${spacingCap}% / 문단 여백 ${marginFactor*100}%`);
    if(req.body.forecastRich!==undefined){
      const rich=req.body.forecastRich;if(!Array.isArray(rich)||rich.length>150)throw Error('기상 전망 문단 수 초과');let total=0;const styles=new Map();const base=styledHeader.match(/<hh:charPr\b[^>]*\bid="15"[^>]*>[\s\S]*?<\/hh:charPr>/)[0];
      for(const line of rich){if(!line||!Array.isArray(line.runs)||line.runs.length>500||!Number.isInteger(line.indent)||line.indent<0||line.indent>4)throw Error('기상 전망 서식 오류');for(const r of line.runs){if(!r||typeof r.text!=='string'||!/^#[0-9a-f]{6}$/i.test(r.color)|| (total+=r.text.length)>12000)throw Error('기상 전망 글자 서식 오류');const key=JSON.stringify([r.color,r.bold===true,r.italic===true,r.underline===true]);if(!styles.has(key)){if(styles.size>=128)throw Error('글자 서식 종류가 너무 많습니다.');const id=46+styles.size;let clone=base.replace(/height="1400"/,'height="1400"').replace(/\bid="15"/,'id="'+id+'"').replace(/textColor="#[0-9a-f]{6}"/i,'textColor="'+r.color+'"').replace(/<hh:(bold|italic)\s*\/>/g,'');clone=clone.replace('<hh:underline',(r.italic===true?'<hh:italic/>':'')+(r.bold===true?'<hh:bold/>':'')+'<hh:underline');if(r.underline===true)clone=clone.replace(/(<hh:underline[^>]*type=")[^"]+/, '$1BOTTOM');styledHeader=styledHeader.replace('</hh:charProperties>',clone+'</hh:charProperties>');styles.set(key,id);}r.id=styles.get(key);}}
      styledHeader=styledHeader.replace(/(<hh:charProperties\s+itemCnt=")46("\s*>)/,(_,a,b)=>a+(46+styles.size)+b);
      const para=styledHeader.match(/<hh:paraPr\b[^>]*\bid="35"[^>]*>[\s\S]*?<\/hh:paraPr>/)[0].replace(/<hc:(prev|next) value="\d+"/g,(_,tag)=>`<hc:${tag} value="0"`);
      const alignStyles=new Map();const fontHeight=1200;
      let dayWidth=0, rainSection=false;
      for(const line of rich){
        const text=line.runs.map(r=>r.text).join('').trim();
        const prefix=text.match(/^(?:[○◯●•]\s*)?\(\s*(?:오늘|내일|모레|글피)[^)]*\)\s*/);
        if(prefix){rainSection=false;dayWidth=4200;}
        if(/^[*＊※]/.test(text))rainSection=true;
        const width=rainSection?Math.round(fontHeight/2):dayWidth;
        const left=prefix?350:350+width+line.indent*1000;
        const hang=prefix?-width:0;
        const key=left+':'+hang;
        if(!alignStyles.has(key)){
          const id=38+alignStyles.size;let n=0,m=0;
          const clone=para.replace(/\bid="35"/,'id="'+id+'"').replace(/<hc:intent value="-?\d+"/g,()=>`<hc:intent value="${hang*(++n===1?1:2)}"`).replace(/<hc:left value="-?\d+"/g,()=>`<hc:left value="${left*(++m===1?1:2)}"`);
          styledHeader=styledHeader.replace('</hh:paraProperties>',clone+'</hh:paraProperties>');alignStyles.set(key,id);
        }
        line.alignStyle=alignStyles.get(key);
      }
      details._forecastRich=rich;
    }
    // Expand only the upper rainfall paragraphs; leave forecast alignment untouched.
    const upperSpacing=load<=7?130:load<=10?115:100;
    for(const id of [28,29,30,31]){
      const pattern=new RegExp('<hh:paraPr\\b[^>]*\\bid="'+id+'"[^>]*>[\\s\\S]*?<\\/hh:paraPr>');
      styledHeader=styledHeader.replace(pattern,p=>p.replace(/<hh:lineSpacing type="PERCENT" value="(\d+)"/g,(_,v)=>`<hh:lineSpacing type="PERCENT" value="${upperSpacing}"`));
    }
    console.log(`[HWPX 상단 강수량] 줄간격 ${upperSpacing}% / 예상 본문 부하 ${load}`);
    // Small local gaps, only when the estimated body load permits them.
    for(const [id,source,before,after] of [[200,27,600,100],[201,25,100,100]]){
      const pattern=new RegExp('<hh:paraPr\\b[^>]*\\bid="'+source+'"[^>]*>[\\s\\S]*?<\\/hh:paraPr>');
      const original=styledHeader.match(pattern)[0];let a=0,b=0;
      const gap=load<=10?1:0;
      const clone=original.replace(/\bid="\d+"/,'id="'+id+'"').replace(/<hc:prev value="\d+"/g,()=>`<hc:prev value="${before*gap*(++a===1?1:2)}"`).replace(/<hc:next value="\d+"/g,()=>`<hc:next value="${after*gap*(++b===1?1:2)}"`);
      styledHeader=styledHeader.replace('</hh:paraProperties>',clone+'</hh:paraProperties>');
    }
    const attachmentStyles={};
    const legendBase=styledHeader.match(/<hh:charPr\b[^>]*\bid="34"[^>]*>[\s\S]*?<\/hh:charPr>/)[0];
    for(const [id,shade] of [[300,'#C4D3FF'],[301,'#FFF3A5'],[302,'#FFDDA8'],[303,'none'],[304,'#C4D3FF'],[305,'#FFF3A5'],[306,'#FFDDA8'],[307,'none']]){
      const actualId=Math.max(...[...styledHeader.matchAll(/<hh:charPr\b[^>]*\bid="(\d+)"/g)].map(m=>Number(m[1])))+1;
      attachmentStyles[id]=actualId;
      const clone=legendBase.replace(/\bid="34"/,'id="'+actualId+'"').replace(/height="1200"/,'height="'+(id>=304?1200:900)+'"').replace(/textColor="[^"]*"/,'textColor="#000000"').replace(/shadeColor="[^"]*"/,'shadeColor="'+shade+'"').replace(/<hh:bold\s*\/>/g,id>=304?'<hh:bold/>':'');
      styledHeader=styledHeader.replace('</hh:charProperties>',clone+'</hh:charProperties>');
    }
    // Fit only slightly overflowing generated outlook paragraphs, preserving all run styles.
    const sourceXml=await part.async('string');
    let generatedXml=replaceReport(sourceXml,values,start,end,narrative,forecast,fireRisk,details);
    if(req.body.rainTableMode==='daily' && details._daily?.length){const expanded=expandDailyRainTable(generatedXml,details._daily,styledHeader);generatedXml=expanded.xml;styledHeader=expanded.header;}
    const outlookAt=sourceXml.indexOf('(오늘',sourceXml.indexOf('기상 전망'));
    const originalPara=sourceXml.slice(sourceXml.lastIndexOf('<hp:p ',outlookAt),sourceXml.indexOf('</hp:p>',outlookAt)+7);
    const lineWidth=Number(originalPara.match(/horzsize="(\d+)"/)?.[1]||47188);
    const charDefs=new Map([...styledHeader.matchAll(/<hh:charPr\b[^>]*\bid="(\d+)"[^>]*>[\s\S]*?<\/hh:charPr>/g)].map(m=>[Number(m[1]),m[0]]));
    let nextCharId=Math.max(...charDefs.keys())+1;
    const compactStyles=new Map();
    generatedXml=generatedXml.replace(/<hp:p id="2147483(?:00[0-9]|0[1-9][0-9]|1[0-4][0-9])"[^>]*>[\s\S]*?<\/hp:p>/g,p=>{
      const runs=[...p.matchAll(/<hp:run charPrIDRef="(\d+)"><hp:t>([^<]*)<\/hp:t><\/hp:run>/g)];
      if(!runs.length)return p;
      let width=0;
      for(const r of runs){const def=charDefs.get(Number(r[1]));if(!def)return p;const height=Number(def.match(/height="(\d+)"/)?.[1]||1400);const text=r[2].replace(/&(?:amp|lt|gt|quot|apos);/g,'x');width += [...text].reduce((n,c)=>n+height*(/^[\x00-\x7f]$/.test(c)?0.5:1),0);}
      // Include the paragraph's actual first-line margins and a small layout reserve.
      const paraId=p.match(/paraPrIDRef="(\d+)"/)?.[1];
      const paraDef=[...styledHeader.matchAll(/<hh:paraPr\b[^>]*\bid="(\d+)"[^>]*>[\s\S]*?<\/hh:paraPr>/g)].find(m=>m[1]===paraId)?.[0]||'';
      const left=Number(paraDef.match(/<hc:left value="(-?\d+)"/)?.[1]||0);
      const right=Number(paraDef.match(/<hc:right value="(-?\d+)"/)?.[1]||0);
      const hang=Number(paraDef.match(/<hc:intent value="(-?\d+)"/)?.[1]||0);
      const available=lineWidth-Math.max(0,left)-Math.max(0,right)-200;
      const continuation=lineWidth-Math.max(0,left-hang)-Math.max(0,right)-200;
      const plain=runs.map(r=>r[2].replace(/&(?:amp|lt|gt|quot|apos);/g,'x')).join('');
      const units=t=>[...t].reduce((n,c)=>n+(/^[\x00-\x7f]$/.test(c)?700:1400),0);
      function tailAt(percent){let cap=available,used=0,tail='';for(const word of plain.match(/\S+\s*|\s+/g)||[]){const w=units(word)*(1-percent/100);if(used&&used+w>cap){cap=continuation;used=0;tail='';}used+=w;tail+=word;}return tail.trim();}
      let fit=0;const tail=tailAt(0);if(tail!==plain.trim()&&[...tail].length<=7){for(let k=1;k<=15;k++){const t=tailAt(k);if(t===plain.trim()||[...t].length>7){fit=k;break;}}}

      // The observed one-character overflow was rejected by the old 2800-unit gate.
      // Allow a small safety margin for the font-width approximation.
      if(!fit&&(width<available-700||width>available+9800))return p;
      const percent=fit?Math.min(15,fit+1):Math.min(15,Math.max(3,Math.ceil((width-available)/width*100)+1));
      console.log(`[HWPX 기상전망 자간] -${percent}% / 예상 폭 ${Math.round(width)} / 기준 ${available}`);
      return p.replace(/<hp:run charPrIDRef="(\d+)"/g,(tag,id)=>{
        const key=id+':'+percent;if(!compactStyles.has(key)){
          const def=charDefs.get(Number(id));if(!def)return tag;
          const newId=nextCharId++;const clone=def.replace(/\bid="\d+"/,'id="'+newId+'"').replace(/<hh:spacing\b[^>]*\/>/,sp=>sp.replace(/="(-?\d+)"/g,(_,v)=>'="'+Math.max(-15,Number(v)-percent)+'"'));
          styledHeader=styledHeader.replace('</hh:charProperties>',clone+'</hh:charProperties>');compactStyles.set(key,newId);
        }return tag.replace(/charPrIDRef="\d+"/,'charPrIDRef="'+compactStyles.get(key)+'"');
      });
    });
    // Recalculate counts from actual definitions, not a template-specific assumed count.
    for(const [group,tag] of [['paraProperties','paraPr'],['charProperties','charPr']]){
      const count=(styledHeader.match(new RegExp('<hh:'+tag+'\\b','g'))||[]).length;
      styledHeader=styledHeader.replace(new RegExp('(<hh:'+group+'\\s+itemCnt=")[0-9]+(")'),(_m,a,b)=>a+count+b);
    }
    zip.file('Contents/header.xml',styledHeader);
    const attachment=reportAttachment(req.body,start);
    const attachmentMissing=attachment.maps.every(m=>m.b===missingMap);

    const edits=req.body?.attachmentEdits;
    if(edits!==undefined && (!edits || typeof edits!=='object' || ['1m','6m'].some(p=>typeof edits[p]!=='string'||edits[p].length>600)))throw Error('붙임 평년비 문구는 기간별 600자 이내로 입력하세요.');
    let reportXml=applyMainMaps(zip,applyAttachment(zip,generatedXml,attachment,edits,attachmentStyles),mainMaps,fireMapTime.trim());
    // Remove only the template's empty spacer paragraphs immediately before the attachment title.
    const attachmentAt=reportXml.indexOf('<hp:t>붙임</hp:t>');
    if(attachmentAt<0)throw Error('붙임 제목 위치 없음');
    // The title is a nested table: find its enclosing top-level paragraph via a depth scan.
    const stack=[];let titleStart=-1;
    for(const m of reportXml.slice(0,attachmentAt).matchAll(/<hp:p(?=\s|>)[^>]*>|<\/hp:p>/g)){
      if(m[0].startsWith('</'))stack.pop();else if(!m[0].endsWith('/>'))stack.push(m.index);
    }
    titleStart=stack[0];if(titleStart===undefined)throw Error('붙임 외부 문단 없음');
    let body=reportXml.slice(0,titleStart);
    const outer=[];let depth=0,begin=0;
    for(const m of body.matchAll(/<hp:p(?=\s|>)[^>]*>|<\/hp:p>/g)){
      if(m[0].startsWith('</')){if(--depth===0)outer.push([begin,m.index+m[0].length]);}
      else if(!m[0].endsWith('/>')){if(depth++===0)begin=m.index;}
    }
    for(const [a,b] of outer.reverse()){
      const p=body.slice(a,b),tag=p.match(/^<hp:p\b[^>]*>/)?.[0]||'';
      const id=tag.includes('paraPrIDRef="27"')&&p.includes('<hp:tbl')?200:tag.includes('paraPrIDRef="25"')&&p.includes('지역별 누적강수량')?201:null;
      if(id!==null)body=body.slice(0,a)+p.replace(tag,tag.replace(/paraPrIDRef="\d+"/,'paraPrIDRef="'+id+'"'))+body.slice(b);
    }
    const blank=/<hp:p\b[^>]*paraPrIDRef="33"[^>]*>\s*(?:<hp:run charPrIDRef="12"[^>]*\/>|<hp:run charPrIDRef="12"[^>]*>\s*(?:<hp:t\s*\/>|<hp:t>\s*<\/hp:t>)?\s*<\/hp:run>)\s*(?:<hp:linesegarray>(?:(?!<\/hp:linesegarray>)[\s\S])*<\/hp:linesegarray>)?\s*<\/hp:p>\s*$/;
    while(blank.test(body))body=body.replace(blank,'');
    // Remove any empty trailing body paragraph, irrespective of template style.
    const emptyBody=/<hp:p\b[^>]*>(?:\s*<hp:run\b[^>]*\/>|\s*<hp:run\b[^>]*>\s*(?:<hp:t\s*\/>|<hp:t>\s*<\/hp:t>)?\s*<\/hp:run>|\s*<hp:linesegarray>(?:(?!<\/hp:linesegarray>)[\s\S])*<\/hp:linesegarray>)*\s*<\/hp:p>\s*$/;
    while(emptyBody.test(body))body=body.replace(emptyBody,'');
    let tail=reportXml.slice(titleStart).replace(/^<hp:p\b[^>]*>/,p=>p.replace(/pageBreak="[01]"/,'pageBreak="1"'));
    // Cached layout must not override the new paragraph spacing and page break.
    reportXml=(body+tail).replace(/<hp:linesegarray>[\s\S]*?<\/hp:linesegarray>/g,'');
    // Remove trailing empty top-level paragraphs after the attachment table.
    const trailing=/<hp:p\b[^>]*>(?:\s*<hp:run\b[^>]*\/>|\s*<hp:run\b[^>]*>\s*(?:<hp:t\s*\/>|<hp:t>\s*<\/hp:t>)?\s*<\/hp:run>)*\s*<\/hp:p>\s*(?=<\/hs:sec>)/;
    while(trailing.test(reportXml))reportXml=reportXml.replace(trailing,'');
    // Mark missing text runs red without altering normal styles.
    const redId=Math.max(...[...styledHeader.matchAll(/<hh:charPr\b[^>]*\bid="(\d+)"/g)].map(m=>Number(m[1])))+1;
    const red=styledHeader.match(/<hh:charPr\b[^>]*\bid="15"[^>]*>[\s\S]*?<\/hh:charPr>/)[0].replace(/\bid="15"/,'id="'+redId+'"').replace(/textColor="#[0-9a-f]{6}"/i,'textColor="#C00000"');
    styledHeader=styledHeader.replace('</hh:charProperties>',red+'</hh:charProperties>').replace(/(<hh:charProperties\s+itemCnt=")(\d+)(")/,(_,a,n,b)=>a+(Number(n)+1)+b);zip.file('Contents/header.xml',styledHeader);
    reportXml=reportXml.replace(/<hp:run\b[^>]*>\s*<hp:t>[^<]*(?:자료 미확보|정상자료 없음)[^<]*<\/hp:t>\s*<\/hp:run>/g,r=>r.replace(/charPrIDRef="\d+"/,'charPrIDRef="'+redId+'"'));
    if(attachmentMissing)reportXml=reportXml.replace(/<hp:t>\(\d+\.\d+\. 기준\)<\/hp:t>/g,'<hp:t>(자료 미확보)</hp:t>');
    zip.file('Contents/section0.xml',reportXml);
    // 본문 지도 2개 및 붙임 지도 4개를 교체합니다.
    checkCancel();
    const buf=await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'});
    checkCancel();
    res.setHeader('Content-Type','application/octet-stream');
    const shortDate=t=>`${Number(t.slice(5,7))}.${Number(t.slice(8,10))}.`;
    const filename=`${start.slice(0,10)===end.slice(0,10)?shortDate(start):shortDate(start)+'~'+shortDate(end)} 관할권역 내 강수량 현황.hwpx`;
    res.setHeader('Content-Disposition',`attachment; filename="rainfall.hwpx"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(buf);
  }catch(e){console.error(e);const missing=e.code==='REPORT_TEMPLATE_MISSING';const remote=process.env.RENDER==='true'||!['localhost','127.0.0.1','[::1]','::1'].includes(req.hostname);res.status(missing?500:400).json({error:missing?(remote?'서버에 한글 보고서 원본 양식이 등록되어 있지 않습니다. 시스템 관리자에게 문의해 주세요.':'한글 원본 양식 파일이 없습니다. template/report.hwpx 파일을 확인해 주세요.'):e.message,code:missing?'REPORT_TEMPLATE_MISSING':undefined});}
});

// Same source and date convention as Climate Statistics V1.0.22.
const attachmentCache=new Map();
const hydroHeaders={'Referer':'https://hydro.kma.go.kr/ext/prec_map.do','User-Agent':'Mozilla/5.0'};
// Diagnostic only: independent of the report request, rate-limited per process.
let hydroDiagLast=0, hydroDiagRunning=false;
function diagnoseHydro(url){
 if(hydroDiagRunning || Date.now()-hydroDiagLast<120000)return;
 hydroDiagRunning=true;hydroDiagLast=Date.now();
 const target=new URL(url), host=target.hostname;
 const dns=require('node:dns').promises, net=require('node:net'), tls=require('node:tls'), https=require('node:https');
 const log=(stage,msg)=>console.log(`[평년비 통신 진단] [${stage}] ${msg}`);
 const err=e=>`${e.code||e.name||'ERROR'} ${e.message||''}`;
 function bounded(p,ms){let t;return Promise.race([p,new Promise((_,reject)=>{t=setTimeout(()=>reject(Error('진단 시간 초과')),ms);})]).finally(()=>clearTimeout(t));}
 function probe(address,family,secure){return new Promise(resolve=>{
  const start=Date.now(),stage=`${secure?'TLS':'TCP'} IPv${family} ${address}`;
  let socket,done=false;const finish=(message)=>{if(done)return;done=true;clearTimeout(timer);socket?.destroy();log(stage,`${message} / ${Date.now()-start}ms`);resolve();};
  const timer=setTimeout(()=>finish('TIMEOUT'),12000);
  try{socket=secure?tls.connect({host:address,port:443,servername:host,rejectUnauthorized:true}):net.connect({host:address,port:443,family});socket.once(secure?'secureConnect':'connect',()=>finish(secure?`OK ${socket.getProtocol()}`:'OK'));socket.once('error',e=>finish(err(e)));}catch(e){finish(err(e));}
 });}
 function direct(address,family){return new Promise(resolve=>{
  const start=Date.now();let req,done=false;const finish=msg=>{if(done)return;done=true;clearTimeout(timer);req?.destroy();log(`HTTPS IPv${family} ${address}`,`${msg} / ${Date.now()-start}ms`);resolve();};
  const timer=setTimeout(()=>finish('TIMEOUT'),15000);
  try{req=https.request({hostname:address,port:443,servername:host,path:target.pathname,method:'GET',headers:{...hydroHeaders,Host:host},rejectUnauthorized:true,agent:false},res=>{const status=res.statusCode;res.destroy();finish(`HTTP ${status}`);});req.once('error',e=>finish(err(e)));req.end();}catch(e){finish(err(e));}
 });}
 void (async()=>{
  log('시작',`Render=${process.env.RENDER==='true'} / ${process.platform} / Node=${process.version} / ${target.origin}${target.pathname}`);
  const results=await Promise.allSettled([bounded(dns.lookup(host,{all:true}),5000),bounded(dns.resolve4(host),5000),bounded(dns.resolve6(host),5000)]);
  for(const [i,r] of results.entries())log(['DNS lookup','DNS A','DNS AAAA'][i],r.status==='fulfilled'?JSON.stringify(r.value):err(r.reason));
  const addresses=[];for(const [i,r] of results.entries())if(r.status==='fulfilled')for(const v of r.value){const address=typeof v==='string'?v:v.address;const family=net.isIP(address);if(family&&!addresses.some(a=>a.family===family))addresses.push({address,family});}
  await Promise.all(addresses.map(async ({address,family})=>{await Promise.all([probe(address,family,false),probe(address,family,true),direct(address,family)]);}));
  if(!addresses.length)log('연결','DNS 주소 미확보로 TCP/TLS/HTTPS 생략');
 })().catch(e=>log('오류',err(e))).finally(()=>{hydroDiagRunning=false;log('종료','진단 완료');});
}
const stamp=d=>d.toISOString().slice(0,10).replace(/-/g,'');
const dayLabel=d=>`${d.getUTCMonth()+1}.${d.getUTCDate()}.`;
function periodStart(d,n){const x=new Date(d);const day=x.getUTCDate();x.setUTCDate(1);x.setUTCMonth(x.getUTCMonth()-n);const last=new Date(Date.UTC(x.getUTCFullYear(),x.getUTCMonth()+1,0)).getUTCDate();x.setUTCDate(Math.min(day,last)+1);return x;}
async function loadGithubAttachment(base,key){
 const root='https://raw.githubusercontent.com/odaeo623/rainfall-maps/main/';
 const specs=[[3,'kma_accrn_1m'],[4,'kma_accrn_6m'],[5,'kma_rnrate_1m'],[6,'kma_rnrate_6m']];
 const names=['부산','울산','창원','통영','진주','거창','합천','밀양','산청','거제','남해'];
 const deadline=Date.now()+18000;
 const signal=()=>requestSignal(Math.max(1,Math.min(5000,deadline-Date.now())));
 const dates=Array.from({length:8},(_,i)=>stamp(new Date(+base-i*86400000)));
 const valid=d=>dates.includes(d);
 console.log('[GitHub 붙임 시작]',key,'최신 날짜부터 조회');
 for(const d of dates){
  checkCancel();if(Date.now()>=deadline)break;
  const rows=await Promise.allSettled(specs.map(async ([id,n])=>{const r=await fetch(root+n+'_'+d+'.png?refresh='+Math.floor(Date.now()/60000),{signal:signal(),cache:'no-store'});if(!r.ok)throw Error('HTTP '+r.status);const b=Buffer.from(await r.arrayBuffer());if(b.length<33||b.length>5000000||b.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'||b.toString('ascii',12,16)!=='IHDR'||!b.readUInt32BE(16)||!b.readUInt32BE(20)||b.toString('ascii',b.length-8,b.length-4)!=='IEND')throw Error('PNG 오류');return {id,b};}));
  checkCancel();console.log('[GitHub 붙임]',d,rows.filter(x=>x.status==='fulfilled').length+'/4');
  if(rows.every(x=>x.status==='fulfilled')){const date=new Date(d.slice(0,4)+'-'+d.slice(4,6)+'-'+d.slice(6,8)+'T00:00:00Z');const stations=Object.fromEntries(['1m','6m'].map(p=>[p,{low:[],missing:[...names],error:'지점별 평년비 미확보'}]));try{const r=await fetch(root+'station_ratios_'+d+'.json?refresh='+Math.floor(Date.now()/60000),{signal:signal(),cache:'no-store'});if(!r.ok)throw Error('HTTP '+r.status);const j=await r.json();if(j.date!==d)throw Error('평년비 기준일 불일치');const ids=[159,152,155,162,192,284,285,288,289,294,295];for(const p of ['1m','6m']){const values=j.periods?.[p];if(!Array.isArray(values))continue;const rows=ids.map((id,i)=>{const v=values.find(x=>x.id===id)?.ratio;return {name:names[i],ratio:typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null}});stations[p]={low:rows.filter(x=>x.ratio!==null&&x.ratio<=65).sort((a,b)=>a.ratio-b.ratio),missing:rows.filter(x=>x.ratio===null).map(x=>x.name)};if(stations[p].missing.length===11)stations[p].error='지점별 평년비 미확보';}console.log('[GitHub 평년비]',d,JSON.stringify(stations));}catch(e){checkCancel();console.warn('[GitHub 평년비 실패]',d,e.message);}const data={date,maps:rows.map(x=>x.value),stations,source:'github',older:+base-+date>86400000};attachmentCache.set(key,{at:Date.now(),data});while(attachmentCache.size>16)attachmentCache.delete(attachmentCache.keys().next().value);return data;}
 }
 const old=[...attachmentCache.values()].map(x=>x.data).filter(x=>valid(stamp(x.date))).sort((a,b)=>+b.date-+a.date)[0];if(old)return {...old,fallback:true};throw Error('GitHub 붙임 지도 미확보');
}
async function loadAttachment(start){
 const today=new Date(Date.now()+9*3600000).toISOString().slice(0,10);
 const base=new Date(today+'T00:00:00Z'),key=stamp(base); let date;
 if(process.env.RENDER==='true'||process.env.ATTACHMENT_SOURCE==='github'){const saved=attachmentCache.get(key);if(saved?.data.source==='github'&&Date.now()-saved.at<(saved.data.older||Object.values(saved.data.stations).some(x=>x.missing.length)?60000:300000))return saved.data;return loadGithubAttachment(base,key);}
 const cached=attachmentCache.get(key);if(cached&&Date.now()-cached.at<900000&&Object.values(cached.data.stations).every(x=>!x.error&&!x.missing.length))return cached.data;
 const specs=[[3,'kma_accrn','1m'],[4,'kma_accrn','6m'],[5,'kma_rnrate','1m'],[6,'kma_rnrate','6m']];
 const deadline=Date.now()+90000;
 console.log(`[붙임 조회 시작] ${key} / Render=${process.env.RENDER==='true'} / 지도 제한 20초 / 전체 지도 제한 90초`);
 let maps=null,lastError='자료 미제공';
 const fallback=()=>[...attachmentCache.values()].map(v=>v.data).filter(v=>stamp(v.date)<=key&&+base-+v.date<=7*86400000).sort((a,b)=>+b.date-+a.date)[0];
 for(const delta of [0,-1,-2,-3,-4,-5,-6,-7]){
  if(Date.now()>=deadline)break;
  const d=new Date(+base+delta*86400000),s=stamp(d),folder=d.toISOString().slice(0,10).replace(/-/g,'/');
  const saved=attachmentCache.get(s);if(saved&&stamp(saved.data.date)===s){maps=saved.data.maps;date=d;break;}
  const obtained=new Map();
  let missingDate=false;
  for(let attempt=0;attempt<2 && Date.now()<deadline;attempt++){
   const pending=specs.filter(([id])=>!obtained.has(id));let errors=[];
   for(let i=0;i<pending.length&&Date.now()<deadline;i+=2){
    const batch=await Promise.allSettled(pending.slice(i,i+2).map(async ([id,type,period])=>{
     checkCancel();const started=Date.now();const url=`https://hydro.kma.go.kr/ncl_data_image/OBS/KMA_RN/${folder}/${type}_${period}_${s}.png`;
     try{const r=await fetch(url,{headers:hydroHeaders,signal:requestSignal(Math.min(20000,Math.max(1,deadline-Date.now())))});
     console.log(`[붙임 지도] ${period} ${type} ${s} HTTP ${r.status} / ${Date.now()-started}ms`);
     if(!r.ok){const e=Error(`붙임 지도 HTTP ${r.status}`);e.status=r.status;throw e;}
     const b=Buffer.from(await r.arrayBuffer());if(b.length<33||b.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'||b.toString('ascii',12,16)!=='IHDR'||!b.readUInt32BE(16)||!b.readUInt32BE(20))throw Error('붙임 지도 PNG 오류');obtained.set(id,{id,b});
     }catch(e){console.warn(`[붙임 지도 실패] ${s} ${period} ${type} / ${Date.now()-started}ms / ${e.name}: ${e.message} / ${e.cause?.code||''}`);if(!e.status && !requestContext.getStore()?.aborted)diagnoseHydro(url);throw e;}
    }));
    checkCancel();errors.push(...batch.filter(x=>x.status==='rejected').map(x=>x.reason));
    if(errors.some(e=>e.status===404)){missingDate=true;break;}
   }
   if(obtained.size===4){maps=specs.map(([id])=>obtained.get(id));date=d;break;}
   lastError=errors.map(e=>e.name==='TimeoutError'?'API 미응답':e.message).join(' / ')||'조회시간 초과';
   console.warn(`[붙임 소급 조회] ${s} ${attempt+1}차: ${lastError}`);
   if(errors.some(e=>e.status===404)){missingDate=true;break;}
   if(fallback()){const data=fallback();console.warn(`[붙임 캐시 대체] ${stamp(data.date)}`);return {...data,fallback:true};}
  }
  if(maps)break;
  if(!missingDate){console.warn(`[붙임 소급 중단] ${s}: 자료 미존재가 아닌 통신/응답 오류`);break;}
 }
 if(!maps){const data=fallback();if(data){console.warn(`[붙임 캐시 대체] ${stamp(data.date)}`);return {...data,fallback:true};}throw Error('붙임 지도 미확보: '+(Date.now()>=deadline?'조회시간 초과 · ':'')+lastError);}
 const stations={};
 const names={159:'부산',152:'울산',155:'창원',162:'통영',192:'진주',284:'거창',285:'합천',288:'밀양',289:'산청',294:'거제',295:'남해'};
 for(const period of ['1m','6m']){
 const started=Date.now();
 try{
 console.log(`[붙임 평년비 요청] ${stamp(date)} ${period} / 제한 20초`);
 const form=new URLSearchParams({MENU5:'0',PERIOD:period,AREALIST:'',DATE:stamp(date),ORDERBTN:'',START:'',END:'',SPOT:'2',AREA:'90',radio_stn2:'2',radio_stn:'2',radio_stn3:'2'});
 const r=await fetch('https://hydro.kma.go.kr/ext/prec.do',{method:'POST',headers:{...hydroHeaders,'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8','Accept':'application/json, text/javascript, */*; q=0.01','X-Requested-With':'XMLHttpRequest','Origin':'https://hydro.kma.go.kr'},body:form.toString(),signal:requestSignal(20000)});
 console.log(`[붙임 평년비 응답] ${stamp(date)} ${period} HTTP ${r.status} / ${Date.now()-started}ms`);if(!r.ok)throw Error(`붙임 지점자료 HTTP ${r.status}`);const j=await r.json();if(!Array.isArray(j.t2))throw Error('붙임 지점자료 없음');
 const valid=v=>v!==null&&v!==undefined&&String(v).trim()!==''&&Number.isFinite(Number(v))&&Number(v)>=0;
 const rows=Object.entries(names).map(([id,name])=>{const x=j.t2.find(x=>Number(x.stn_cd)===Number(id));return {name,ratio:x&&valid(x.norm_ratio)?Number(x.norm_ratio):null};});
 if(!rows.some(x=>x.ratio!==null))throw Error(`붙임 ${period} 평년비 유효자료 없음`);
 stations[period]={low:rows.filter(x=>x.ratio!==null&&x.ratio<=65).sort((a,b)=>a.ratio-b.ratio),missing:rows.filter(x=>x.ratio===null).map(x=>x.name)};
 console.log(`[붙임 평년비] ${period}: ${JSON.stringify(stations[period])}`);
 }catch(e){checkCancel();stations[period]={low:[],missing:Object.values(names),error:e.name==='TimeoutError'?'API 미응답':e.message};console.warn(`[붙임 평년비 실패] ${period}: ${stations[period].error} / ${Date.now()-started}ms / ${e.name} / ${e.cause?.code||''}`);}
 }

 const data={date,maps,stations};attachmentCache.set(stamp(date),{at:Date.now(),data});if(Object.values(stations).every(x=>!x.missing.length))attachmentCache.set(key,{at:Date.now(),data});while(attachmentCache.size>16)attachmentCache.delete(attachmentCache.keys().next().value);return data;
}
function reportAttachment(body,start){
 const raw=String(body.attachmentDate??'');
 const validDate=typeof raw==='string'&&/^\d{8}$/.test(raw);
 const date=validDate?new Date(raw.slice(0,4)+'-'+raw.slice(4,6)+'-'+raw.slice(6,8)+'T00:00:00Z'):new Date(start.slice(0,10)+'T00:00:00Z');
 if(!Number.isFinite(+date)||(validDate&&stamp(date)!==raw))throw Error('붙임 기준일 오류');
 const cached=validDate?[...attachmentCache.values()].reverse().find(v=>stamp(v.data.date)===raw)?.data:null;
 const maps=[3,4,5,6].map(id=>{
  if(!validDate)return {id,b:missingMap};
  if(body.attachmentMaps===undefined)return cached?.maps.find(m=>m.id===id)||{id,b:missingMap};
  const src=body.attachmentMaps?.[id];if(!src)return {id,b:missingMap};
  if(typeof src!=='string'||src.length>8*1024*1024||!/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(src))throw Error('붙임 지도 PNG 오류: '+id);
  const b=Buffer.from(src.split(',')[1],'base64');if(b.length<33||b.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'||b.toString('ascii',12,16)!=='IHDR'||!b.readUInt32BE(16)||!b.readUInt32BE(20))throw Error('붙임 지도 PNG 오류: '+id);
  return {id,b};
 });
 const stations=cached?.stations||Object.fromEntries(['1m','6m'].map(p=>[p,{low:[],missing:['자료 미확보 — 수작업 보완 필요']}]));
 console.log('[HWPX 붙임]',validDate?raw:'미확보',maps.map(m=>m.id+':'+(m.b===missingMap?'미확보':'정상')).join(' '));
 return {date,maps,stations};
}
function applyAttachment(zip,xml,data,manualEdits,attachmentStyles){
 const {date,maps,stations}=data;const edits=[[/<hp:t>\(\d+\.\d+\. 기준\)<\/hp:t>/,`(${dayLabel(date)} 기준)`],[/<hp:t>\(\d+\.\d+\.~\d+\.\d+\.\)<\/hp:t>/,`(${dayLabel(periodStart(date,1))}~${dayLabel(date)})`]];
 const dates=[...xml.matchAll(/<hp:t>\(\d+\.\d+\.~\d+\.\d+\.\)<\/hp:t>/g)];if(dates.length!==2)throw Error('붙임 기간 위치 없음');
 for(let i=1;i>=0;i--){const m=dates[i];const next=`<hp:t>(${dayLabel(periodStart(date,i?6:1))}~${dayLabel(date)})</hp:t>`;xml=xml.slice(0,m.index)+next+xml.slice(m.index+m[0].length);}
 if(!edits[0][0].test(xml))throw Error('붙임 기준일 위치 없음');xml=xml.replace(edits[0][0],`<hp:t>${xmlEscape(edits[0][1])}</hp:t>`);
 for(const [period,col] of [['1m',1],['6m',2]]){
  const {low,missing}=stations[period];
  const labels=low.map(x=>`${x.name}: ${x.ratio.toFixed(1)}%`);
  if(!labels.length&&!missing.length)labels.push('65% 이하 지점 없음');
  if(missing.length)labels.push('미확보: '+missing.join(', '));
  let found=0;
  // Identify the attachment table by its four map IDs, not old rainfall values.
  xml=xml.replace(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/g,table=>{
   if(![3,4,5,6].every(id=>table.includes(`binaryItemIDRef="image${id}"`)))return table;
   return table.replace(/<hp:tc\b[\s\S]*?<\/hp:tc>/g,cell=>{
   const addr=cell.match(/<hp:cellAddr\b[^>]*>/)?.[0]||'';
   if(!new RegExp(`\\bcolAddr="${col}"`).test(addr)||! /\browAddr="3"/.test(addr))return cell;
   if(!/<hp:subList\b[^>]*>[\s\S]*?<\/hp:subList>/.test(cell))throw Error('붙임 평년비 셀 구조 오류: '+period);
   found++;
   // Two entries per paragraph to limit attachment height; retain original paragraph style.
   const lines=[];for(let i=0;i<labels.length;i+=2)lines.push(labels.slice(i,i+2).join('   '));
   const finalLines=manualEdits===undefined?lines:manualEdits[period].replace(/\r\n?/g,'\n').split('\n');
   const paras=finalLines.flatMap(line=>line.split(/(?<=%)\s+(?=[가-힣]+\s*:)/u)).map(line=>{const m=line.match(/^[가-힣]+\s*:\s*(\d+(?:\.\d+)?)%$/);const v=m?Number(m[1]):Infinity;const id=v<=45?306:v<=55?305:v<=65?304:307;return `<hp:p id="0" paraPrIDRef="27" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="${attachmentStyles[id]}"><hp:t>${xmlEscape(line)}</hp:t></hp:run></hp:p>`;}).join('');
   return cell.replace(/(<hp:subList\b[^>]*>)[\s\S]*?(<\/hp:subList>)/,(_m,a,b)=>a+paras+b);
  });});if(found!==1)throw Error('붙임 평년비 표 위치 오류: '+period+' / '+found);
 }

 for(const {id,b} of maps){zip.file(`BinData/image${id}.png`,b);let found=false;xml=xml.replace(/<hp:pic\b[\s\S]*?<\/hp:pic>/g,p=>{if(!p.includes(`binaryItemIDRef="image${id}"`))return p;found=true;const w=b.readUInt32BE(16)*75,h=b.readUInt32BE(20)*75;const scale=Math.min(19099/w,24266/h),cw=Math.round(w*scale),ch=Math.round(h*scale);return p.replace(/<hp:orgSz[^>]*\/>/,`<hp:orgSz width="${w}" height="${h}"/>`).replace(/<hp:curSz[^>]*\/>/,`<hp:curSz width="${cw}" height="${ch}"/>`).replace(/<hp:rotationInfo[^>]*\/>/,`<hp:rotationInfo angle="0" centerX="${Math.floor(cw/2)}" centerY="${Math.floor(ch/2)}" rotateimage="1"/>`).replace(/<hc:scaMatrix[^>]*\/>/,`<hc:scaMatrix e1="${cw/w}" e2="0" e3="0" e4="0" e5="${ch/h}" e6="0"/>`).replace(/<hp:imgRect>[\s\S]*?<\/hp:imgRect>/,`<hp:imgRect><hc:pt0 x="0" y="0"/><hc:pt1 x="${w}" y="0"/><hc:pt2 x="${w}" y="${h}"/><hc:pt3 x="0" y="${h}"/></hp:imgRect>`).replace(/<hp:imgClip[^>]*\/>/,`<hp:imgClip left="0" right="${w}" top="0" bottom="${h}"/>`).replace(/<hp:imgDim[^>]*\/>/,`<hp:imgDim dimwidth="${w}" dimheight="${h}"/>`).replace(/<hp:sz width="\d+" widthRelTo="ABSOLUTE" height="\d+"/,`<hp:sz width="${cw}" widthRelTo="ABSOLUTE" height="${ch}"`).replace(/<hp:shapeComment>[\s\S]*?<\/hp:shapeComment>/,`<hp:shapeComment>기상청 수문기상 분포도 ${stamp(date)}</hp:shapeComment>`);});if(!found)throw Error('붙임 그림 위치 없음: '+id);}
 const mapEnd=xml.lastIndexOf('</hp:tbl>');
 const paraEnd=xml.indexOf('</hp:p>',mapEnd)+7;
 if(mapEnd<0||paraEnd<7)throw Error('붙임 범례 위치 없음');
 const legend='<hp:p id="0" paraPrIDRef="27" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0">'+[[303,'평년비(%)  '],[300,' 55% 초과~65% 이하 '],[301,' 45% 초과~55% 이하 '],[302,' 45% 이하 ']].map(([id,t])=>`<hp:run charPrIDRef="${attachmentStyles[id]}"><hp:t>${xmlEscape(t)}</hp:t></hp:run>`).join('')+'</hp:p>';
 xml=xml.slice(0,paraEnd)+legend+xml.slice(paraEnd);
 return xml;
}

// Fire risk snapshots: allow a newer current-hour snapshot only in latest mode.
const fireCacheDir=path.join(__dirname,'cache','fire-risk');
app.post('/api/fire-risk',async(req,res)=>{
 try{
 const target=String(req.body.target||'');if(!/^\d{4}-\d{2}-\d{2} \d{2}$/.test(target))throw Error('기준시각 형식 오류');
 const targetMs=parseKST(target.replace(' ','T')+':00');
 const nowHour=Math.floor(Date.now()/3600000)*3600000;
 const latest=req.body.latest===true && targetMs>=nowHour-3600000 && targetMs<=nowHour;
 const file=path.join(fireCacheDir,target.replace(/[^0-9]/g,'')+'.json');
 let rows;try{rows=JSON.parse(await fs.readFile(file,'utf8'));}catch{}
 if(latest||!Array.isArray(rows)||rows.length!==39||rows.some(r=>r.analdate!==target)){
 const key=process.env.FOREST_FIRE_API_KEY;if(!key)throw Error('.env에 FOREST_FIRE_API_KEY를 설정하세요.');
 const groups=await Promise.all([26,31,48].map(async province=>{
 const u=new URL('https://apis.data.go.kr/1400377/forestPointV2/forestPointListSigunguSearchV2');
 u.search=new URLSearchParams({serviceKey:key.includes('%')?decodeURIComponent(key):key,pageNo:'1',numOfRows:'100',_type:'json',upplocalcd:String(province),excludeForecast:'1'});
 const started=Date.now();let r;try{r=await fetch(u,{signal:requestSignal(15000)});}catch(e){throw Error('시도 '+province+' '+(e.name==='TimeoutError'?'TIMEOUT (15초)':e.name==='AbortError'?'CANCELLED':'NETWORK_ERROR '+(e.cause?.code||'')));}
 const raw=await r.text();let j;try{j=JSON.parse(raw);}catch{const code=raw.match(/<returnReasonCode>([^<]+)<\/returnReasonCode>/)?.[1]||raw.match(/<resultCode>([^<]+)<\/resultCode>/)?.[1];throw Error('시도 '+province+' HTTP '+r.status+' · '+(code?'API 코드 '+code:'JSON 응답 아님'));}
 const code=j.response?.header?.resultCode;if(!r.ok||code!=='00')throw Error('시도 '+province+' HTTP '+r.status+' · API 코드 '+(code||'UNKNOWN'));
 const items=j.response?.body?.items?.item;const list=(Array.isArray(items)?items:items?[items]:[]).filter(x=>Number(x.upplocalcd||String(x.regioncode).slice(0,2))===province);
 console.log('[FIRE API]',province,'HTTP',r.status,'건수',list.length,'기준', [...new Set(list.map(x=>x.analdate))].join(','),'ms',Date.now()-started);return list;
 }));rows=groups.flat();
 const times=[...new Set(rows.map(x=>x.analdate))];
 if(rows.length===39&&times.length===1&&/^\d{4}-\d{2}-\d{2} \d{2}$/.test(times[0])){await fs.mkdir(fireCacheDir,{recursive:true});await fs.writeFile(path.join(fireCacheDir,times[0].replace(/[^0-9]/g,'')+'.json'),JSON.stringify(rows));}
 if(times.length!==1||!/^\d{4}-\d{2}-\d{2} \d{2}$/.test(times[0])||(times[0]!==target&&!(latest&&parseKST(times[0].replace(' ','T')+':00')>=targetMs&&parseKST(times[0].replace(' ','T')+':00')<=nowHour)))throw Error('기준시각 불일치: 요청 '+target+' / API '+times.join(', ')+' — 이미지 분석을 이용하세요.');
 }
 if(rows.length!==39||new Set(rows.map(x=>String(x.regioncode))).size!==39)throw Error('39개 지역 자료 미확보');
 const result=rows.map(x=>{const a=[x.d1,x.d2,x.d3,x.d4].map(v=>v==null||v===''?NaN:Number(v));if(a.some(v=>!Number.isFinite(v)||v<0||v>100)||Math.abs(a.reduce((s,v)=>s+v,0)-100)>3)throw Error('면적비율 오류: '+x.sigun);const [,b,c,d]=a;return {province:Number(x.upplocalcd||String(x.regioncode).slice(0,2)),name:x.sigun,grade:d>=15&&c+d>=60?3:c+d>=60?2:b+c+d>=40?1:0};});
 res.json({target:rows[0].analdate,requestedTarget:target,rows:result});
 }catch(e){console.warn('[FIRE API 실패]',e.message);if(!res.headersSent)res.status(400).json({error:e.message});}
});
app.get('/api/radar-frame',async(req,res)=>{try{const tm=String(req.query.tm||'');if(!/^\d{12}$/.test(tm))throw Error('레이더 시각 오류');const ms=parseKST(`${tm.slice(0,4)}-${tm.slice(4,6)}-${tm.slice(6,8)}T${tm.slice(8,10)}:${tm.slice(10)}`);if(ms>Date.now()||ms%3600000)throw Error('정각 과거 시각만 지원');if(!process.env.KMA_API_KEY)throw Error('API 키 미설정');const u=new URL('https://apihub.kma.go.kr/api/typ04/url/rdr_cmp_file.php');u.search=new URLSearchParams({tm,data:'img',cmp:'cmb',authKey:process.env.KMA_RADAR_API_KEY||process.env.KMA_API_KEY});const r=await fetch(u,{signal:requestSignal(12000)});console.log('[RADAR]',tm,'HTTP',r.status);if(r.status===403||r.status===401)throw Error('레이더 API HTTP '+r.status+' — API허브 이미지자료 활용신청 및 인증키 권한을 확인하세요.');if(!r.ok)throw Error('레이더 API HTTP '+r.status);const b=Buffer.from(await r.arrayBuffer());const png=b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));const jpg=b[0]===255&&b[1]===216;if(!png&&!jpg)throw Error('레이더 이미지 미확보 (API 활용 권한 확인)');res.set('Cache-Control','private, max-age=86400');res.type(png?'png':'jpeg').send(b);}catch(e){res.status(502).json({error:e.message});}});
// Temporary fixed-source GitHub image connectivity diagnostic; no production data changes.
app.get('/api/diagnostic/github-maps', async (req,res)=>{
 const date=String(req.query.date||stamp(new Date(Date.now()+9*3600000-86400000))), started=Date.now();
 if(!/^\d{8}$/.test(date))return res.status(400).json({error:'날짜 형식 오류'});
 const names=['kma_accrn_1m','kma_rnrate_1m','kma_accrn_6m','kma_rnrate_6m'];
 const rows=await Promise.all(names.map(async name=>{
  const file=`${name}_${date}.png`, t=Date.now();
  try {
   const r=await fetch(`https://raw.githubusercontent.com/odaeo623/rainfall-maps/main/${file}`,{signal:AbortSignal.timeout(12000)});
   const b=Buffer.from(await r.arrayBuffer());
   const png=b.length>=33&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&b.toString('ascii',12,16)==='IHDR'&&b.readUInt32BE(16)>0&&b.readUInt32BE(20)>0;
   return {file,status:r.status,bytes:b.length,png,ok:r.ok&&png,ms:Date.now()-t};
  }catch(e){return {file,ok:false,ms:Date.now()-t,error:e.message,code:e.cause?.code||e.name};}
 }));
 const result={render:process.env.RENDER==='true',date,success:rows.filter(x=>x.ok).length,total:4,ms:Date.now()-started,rows};
 console.log('[GitHub 평년비 진단]',JSON.stringify(result));
 res.set('Cache-Control','no-store').json(result);
});
const server = app.listen(PORT,()=>{const msg=`[서버 정상 실행] V1.2.26\n부울경 강수량 현황 및 기상전망\n접속 주소: http://localhost:${PORT}\n사용 포트: ${PORT}\n● 서버 작동 중`;console.log(msg);if(process.env.RENDER !== 'true')process.stdout.write(msg+`\n로그 저장: logs/rainfall-${new Date(Date.now()+9*3600000).toISOString().slice(0,10)}.log\n`);});
server.on('error',err=>{const msg=`[서버 실행 실패] 포트 ${PORT}: ${err.message}`;console.error(msg);if(process.env.RENDER !== 'true')process.stderr.write(msg+'\n');process.exitCode=1;});
