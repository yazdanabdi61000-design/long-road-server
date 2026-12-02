/* LONG ROAD 3D — rooms server (Cloudflare Worker + Durable Object)
   v8: rooms, password, room list, kick, voice (rtc relay), per-player save,
   shared world (vehicles / dropped items / HOUSE DOORS), owner transfer.
   Binding: ROOMS -> Durable Object class "Room" (see wrangler.toml) */

const ALPHABET='ABCDEFGHJKLMNPQRSTUVWXYZ23456789',MAX_PLAYERS=5,ROOM_TTL=30*24*3600*1000;
const CORS={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type','Access-Control-Max-Age':'86400'};
const json=(o,s=200)=>new Response(JSON.stringify(o),{status:s,headers:{...CORS,'Content-Type':'application/json; charset=utf-8'}});
const fail=(m,s=400)=>json({error:m},s);
function makeCode(){const a=new Uint8Array(6);crypto.getRandomValues(a);return [...a].map(b=>ALPHABET[b%ALPHABET.length]).join('')}
function randomHex(n){const a=new Uint8Array(n);crypto.getRandomValues(a);return [...a].map(b=>b.toString(16).padStart(2,'0')).join('')}
function cleanText(v,n){return String(v==null?'':v).replace(/[\u0000-\u001f<>]/g,'').trim().slice(0,n)}
async function sha256(t){const b=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(t));return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('')}
async function readBody(r){try{return await r.json()}catch(e){return {}}}
const num=v=>Number.isFinite(Number(v));

/* world: vehicles {key:{phys,state}}, items {netId:item} (only 'd:' items: dropped items AND doors 'd:door:<key>'), removed [netId] */
function normalizeWorld(w){
 w=w||{};
 const out={vehicles:{},items:{},removed:Array.isArray(w.removed)?w.removed.slice(-2000):[]};
 if(Array.isArray(w.vehicles)){for(const v of w.vehicles)if(v&&v.key)out.vehicles[v.key]={phys:v.phys||null,state:v.state||{}}}
 else if(w.vehicles&&typeof w.vehicles==='object')out.vehicles=w.vehicles;
 if(Array.isArray(w.items)){for(const it of w.items)if(it&&typeof it.netId==='string'&&it.netId.startsWith('d:'))out.items[it.netId]=it}
 else if(w.items&&typeof w.items==='object')out.items=w.items;
 return out;
}
const registry=env=>env.ROOMS.get(env.ROOMS.idFromName('__registry__'));
const roomStub=(env,code)=>env.ROOMS.get(env.ROOMS.idFromName(code));
const post=(stub,path,body)=>stub.fetch('https://room'+path,{method:'POST',body:JSON.stringify(body||{})});

export default {async fetch(request,env){
 const url=new URL(request.url);
 if(request.method==='OPTIONS')return new Response(null,{status:204,headers:CORS});
 if(url.pathname==='/'||url.pathname==='/health')return json({ok:true,service:'long-road-rooms',version:8});

 /* WebSocket: /ws/<CODE>?t=<ticket> */
 if(url.pathname.startsWith('/ws/')){
  if((request.headers.get('Upgrade')||'').toLowerCase()!=='websocket')return fail('WebSocket لازم است.',426);
  const code=url.pathname.slice(4).toUpperCase();
  if(!/^[A-Z0-9]{4,12}$/.test(code))return fail('کد اتاق نامعتبر است.',404);
  return roomStub(env,code).fetch(request);
 }

 if(request.method!=='POST')return fail('Not found',404);

 if(url.pathname==='/api/create'){
  const b=await readBody(request),name=cleanText(b.name,18)||'بازیکن',roomName=cleanText(b.roomName,24)||'اتاق دوستان',passwordEnabled=!!b.passwordEnabled,password=String(b.password||'').slice(0,24),listed=b.listed!==false,roomId=randomHex(6),cid=cleanText(b.cid,64)||randomHex(8);
  if(passwordEnabled&&password.length<4)return fail('رمز باید حداقل ۴ نویسه باشد.');
  for(let i=0;i<6;i++){
   const code=makeCode(),stub=roomStub(env,code);
   const res=await post(stub,'/init',{code,roomName,passwordEnabled,password,name,cid,roomId,listed});
   if(res.status===409)continue;
   if(!res.ok)return fail('ساخت اتاق انجام نشد.',500);
   const jr=await post(stub,'/join',{cid,name,password});
   const jd=await jr.json().catch(()=>({}));
   if(!jr.ok)return fail(jd.error||'ورود به اتاق انجام نشد.',jr.status);
   return json({ok:true,code,roomId,roomName,hasPassword:passwordEnabled,wsUrl:'wss://'+url.host+'/ws/'+code+'?t='+jd.ticket});
  }
  return fail('کد آزاد پیدا نشد؛ دوباره تلاش کن.',503);
 }

 if(url.pathname==='/api/join'){
  const b=await readBody(request),name=cleanText(b.name,18)||'بازیکن',cid=cleanText(b.cid,64)||randomHex(8),password=String(b.password||'').slice(0,24);
  let code=cleanText(b.code,12).toUpperCase(),viaId=false;
  if(!code&&b.roomId){
   const rr=await post(registry(env),'/reg/code',{roomId:cleanText(b.roomId,32)});
   const rd=await rr.json().catch(()=>({}));
   if(!rd.code)return fail('این اتاق دیگر وجود ندارد.',404);
   code=rd.code;viaId=true;
  }
  if(!/^[A-Z0-9]{4,12}$/.test(code))return fail('کد اتاق نامعتبر است.',404);
  const jr=await post(roomStub(env,code),'/join',{cid,name,password});
  const jd=await jr.json().catch(()=>({}));
  if(!jr.ok)return fail(jd.error||'ورود انجام نشد.',jr.status);
  return json({ok:true,code:(viaId&&jd.hasPassword)?'':code,roomId:jd.roomId,roomName:jd.roomName,hasPassword:!!jd.hasPassword,wsUrl:'wss://'+url.host+'/ws/'+code+'?t='+jd.ticket});
 }

 if(url.pathname==='/api/list'){
  const r=await post(registry(env),'/reg/list',{});
  return json(await r.json().catch(()=>({rooms:[]})));
 }
 return fail('Not found',404);
}};

/* ---------------- Durable Object ---------------- */
export class Room{
 constructor(state,env){
  this.state=state;this.env=env;
  this.meta=null;this.saves={};this.world=normalizeWorld({});this.rooms={};
  this.players=new Map();this.tickets=new Map();this.drivers=new Map();
  this.ownerId='';this.timer=0;this.busyAt=0;
  state.blockConcurrencyWhile(async()=>{
   this.meta=(await state.storage.get('meta'))||null;
   this.saves=(await state.storage.get('saves'))||{};
   const w=await state.storage.get('world');if(w)this.world=normalizeWorld(w);
   this.rooms=(await state.storage.get('rooms'))||{};
  });
 }

 async fetch(request){
  const url=new URL(request.url);
  if(url.pathname.startsWith('/reg/'))return this.regFetch(url,request);
  if(url.pathname==='/init'&&request.method==='POST')return this.init(await readBody(request));
  if(url.pathname==='/join'&&request.method==='POST')return this.join(await readBody(request));
  if(url.pathname.startsWith('/ws/'))return this.upgrade(url,request);
  return new Response('Not found',{status:404});
 }

 /* ---- registry (room list) ---- */
 async regFetch(url,request){
  const b=await readBody(request),now=Date.now();
  if(url.pathname==='/reg/put'&&b.roomId){this.rooms[b.roomId]={...b,updated:now};await this.state.storage.put('rooms',this.rooms);return json({ok:true})}
  if(url.pathname==='/reg/del'){delete this.rooms[b.roomId];await this.state.storage.put('rooms',this.rooms);return json({ok:true})}
  if(url.pathname==='/reg/code'){const r=this.rooms[b.roomId];return json({code:r?r.code:''})}
  if(url.pathname==='/reg/list'){
   let changed=false;const list=[];
   for(const [id,r] of Object.entries(this.rooms)){
    if(now-r.updated>2*24*3600*1000){delete this.rooms[id];changed=true;continue}
    if(r.listed&&(r.count>0||now-r.updated<10*60*1000))list.push({id,name:r.name,hasPassword:!!r.hasPassword,ownerName:r.ownerName||'',count:r.count|0,max:MAX_PLAYERS});
   }
   if(changed)await this.state.storage.put('rooms',this.rooms);
   list.sort((a,b)=>b.count-a.count);
   return json({rooms:list.slice(0,50)});
  }
  return json({error:'bad'},404);
 }
 report(){
  if(!this.meta)return;
  const o=this.players.get(this.ownerId);
  try{post(registry(this.env),'/reg/put',{roomId:this.meta.roomId,code:this.meta.code,name:this.meta.roomName,hasPassword:this.meta.hasPassword,listed:this.meta.listed,ownerName:o?o.name:this.meta.ownerName,count:this.players.size}).catch(()=>{})}catch(e){}
 }

 /* ---- create / join ---- */
 async init(b){
  if(this.meta)return json({error:'exists'},409);
  const salt=randomHex(8);
  this.meta={code:b.code,roomId:b.roomId,roomName:b.roomName,hasPassword:!!b.passwordEnabled,salt,passHash:b.passwordEnabled?await sha256(salt+b.password):'',listed:b.listed!==false,ownerCid:b.cid,ownerName:b.name,created:Date.now(),last:Date.now(),started:false};
  await this.state.storage.put('meta',this.meta);
  try{await this.state.storage.setAlarm(Date.now()+12*3600*1000)}catch(e){}
  this.report();
  return json({ok:true});
 }
 async join(b){
  if(!this.meta)return json({error:'این اتاق وجود ندارد.'},404);
  if(this.meta.hasPassword&&(await sha256(this.meta.salt+String(b.password||'')))!==this.meta.passHash)return json({error:'رمز اتاق اشتباه است.'},403);
  const cid=String(b.cid||'');
  let others=0;for(const p of this.players.values())if(p.cid!==cid)others++;
  if(others>=MAX_PLAYERS)return json({error:'اتاق پر است.'},403);
  const now=Date.now();for(const [t,v] of this.tickets)if(v.exp<now)this.tickets.delete(t);
  const ticket=randomHex(12);this.tickets.set(ticket,{cid,name:cleanText(b.name,18)||'بازیکن',exp:now+90000});
  return json({ticket,roomName:this.meta.roomName,roomId:this.meta.roomId,hasPassword:this.meta.hasPassword,code:this.meta.code});
 }

 upgrade(url,request){
  if((request.headers.get('Upgrade')||'').toLowerCase()!=='websocket')return new Response('expected websocket',{status:426});
  const t=url.searchParams.get('t')||'',tk=this.tickets.get(t);
  if(!this.meta||!tk||tk.exp<Date.now())return new Response('bad ticket',{status:403});
  this.tickets.delete(t);
  const pair=new WebSocketPair(),[client,server]=Object.values(pair);
  server.accept();
  this.addPlayer(server,tk);
  return new Response(null,{status:101,webSocket:client});
 }

 /* ---- helpers ---- */
 send(ws,o){try{ws.send(typeof o==='string'?o:JSON.stringify(o))}catch(e){}}
 pub(p){return {id:p.id,name:p.name,...p.state}}
 broadcast(o,exceptId){const s=JSON.stringify(o);for(const p of this.players.values())if(p.id!==exceptId)this.send(p.ws,s)}
 persistSoon(){if(this.timer)return;this.timer=setTimeout(()=>{this.timer=0;this.persist()},4000)}
 async persist(){try{await this.state.storage.put({world:this.world,saves:this.saves,meta:this.meta})}catch(e){}}

 addPlayer(ws,tk){
  for(const old of [...this.players.values()])if(old.cid===tk.cid){this.dropPlayer(old.id,true);try{old.ws.close(4000,'replaced')}catch(e){}}
  const id=randomHex(4),p={id,cid:tk.cid,name:tk.name,ws,state:{},last:Date.now()};
  const ownerHere=this.players.has(this.ownerId);
  if(!ownerHere&&(this.players.size===0||tk.cid===this.meta.ownerCid)){this.ownerId=id;this.meta.ownerCid=tk.cid;this.meta.ownerName=tk.name}
  this.players.set(id,p);this.meta.last=Date.now();
  this.send(ws,{type:'welcome',id,isOwner:this.ownerId===id,ownerId:this.ownerId,roomName:this.meta.roomName,started:!!this.meta.started,count:this.players.size,players:[...this.players.values()].map(q=>this.pub(q)),saved:this.saves[tk.cid]||null,code:this.meta.code});
  const w=this.world;
  this.send(ws,{type:'world',vehicles:Object.entries(w.vehicles).map(([key,v])=>({key,state:v.state||{},phys:v.phys||null})),items:Object.values(w.items),removed:w.removed});
  this.broadcast({type:'joined',player:this.pub(p),count:this.players.size},id);
  ws.addEventListener('message',e=>{try{this.onMessage(p,e.data)}catch(err){}});
  ws.addEventListener('close',()=>this.dropPlayer(id));
  ws.addEventListener('error',()=>this.dropPlayer(id));
  this.report();
 }

 dropPlayer(id,silentReplace){
  const p=this.players.get(id);if(!p)return;
  this.players.delete(id);
  for(const [k,v] of this.drivers)if(v===id)this.drivers.delete(k);
  this.meta.last=Date.now();
  if(this.ownerId===id){
   this.ownerId='';
   const nx=this.players.values().next().value;
   if(nx&&!silentReplace){this.ownerId=nx.id;this.meta.ownerCid=nx.cid;this.meta.ownerName=nx.name}
   else if(nx){this.ownerId=nx.id;this.meta.ownerCid=nx.cid;this.meta.ownerName=nx.name}
   if(this.ownerId)this.broadcast({type:'owner',id:this.ownerId});
  }
  this.broadcast({type:'left',id,count:this.players.size});
  this.persist();this.report();
 }

 onMessage(p,raw){
  if(typeof raw!=='string'||raw.length>300000)return;
  const m=JSON.parse(raw),t=m&&m.type;
  p.last=Date.now();
  if(t==='ping'){this.send(p.ws,'{"type":"pong"}');return}
  if(t==='bye'){try{p.ws.close(1000,'bye')}catch(e){}return}
  if(t==='name'){const n=cleanText(m.name,18);if(n){p.name=n;this.broadcast({type:'state',player:this.pub(p)},p.id);this.report()}return}
  if(t==='state'){
   if(raw.length>16000||!num(m.x)||!num(m.z))return;
   const s={...m};delete s.type;delete s.id;delete s.name;
   p.state=s;
   const key=String(s.vehKey||'');
   for(const [k,v] of this.drivers)if(v===p.id&&!(s.mode==='car'&&(s.seat|0)===0&&k===key))this.drivers.delete(k);
   if(s.mode==='car'&&(s.seat|0)===0&&key&&!this.drivers.has(key))this.drivers.set(key,p.id);
   this.broadcast({type:'state',player:this.pub(p)},p.id);
   return;
  }
  if(t==='world'){this.onWorld(p,m);return}
  if(t==='save'){
   if(!m.data||typeof m.data!=='object')return;
   const s=JSON.stringify(m.data);if(s.length>12000)return;
   this.saves[p.cid]=m.data;this.persistSoon();return;
  }
  if(t==='rtc'){
   const to=this.players.get(String(m.to||''));if(!to||to.id===p.id)return;
   if(m.kind==='kick'&&p.id!==this.ownerId)return;
   this.send(to.ws,{type:'rtc',from:p.id,kind:m.kind,data:m.data===undefined?null:m.data,side:m.side});
   return;
  }
  if(t==='start'){
   if(p.id!==this.ownerId||this.meta.started)return;
   this.meta.started=true;this.persist();this.broadcast({type:'start'});return;
  }
  if(t==='kick'){
   if(p.id!==this.ownerId)return;
   const v=this.players.get(String(m.id||''));if(!v||v.id===p.id)return;
   this.send(v.ws,{type:'kicked'});
   const ws=v.ws;this.dropPlayer(v.id);setTimeout(()=>{try{ws.close(4001,'kicked')}catch(e){}},300);
   return;
  }
 }

 onWorld(p,m){
  const w=this.world,outV=[],outI=[],outR=[];
  for(const d of (Array.isArray(m.vehicles)?m.vehicles.slice(0,40):[])){
   if(!d||typeof d.key!=='string'||d.key.length>64)continue;
   const e=w.vehicles[d.key]||(w.vehicles[d.key]={phys:null,state:{}});
   const o={key:d.key};
   if(d.state&&typeof d.state==='object'){Object.assign(e.state,d.state);o.state=d.state}
   if(d.phys&&typeof d.phys==='object'){
    const drv=this.drivers.get(d.key);
    if(drv&&drv!==p.id&&this.players.has(drv)){
     const now=Date.now();if(now-this.busyAt>1000){this.busyAt=now;this.send(p.ws,{type:'vehicle_busy',key:d.key})}
    }else{e.phys=d.phys;o.phys=d.phys}
   }
   if(o.state||o.phys)outV.push(o);
  }
  for(const id of (Array.isArray(m.removed)?m.removed.slice(0,300):[])){
   if(typeof id!=='string'||id.length>80)continue;
   delete w.items[id];
   if(!w.removed.includes(id)){w.removed.push(id);if(w.removed.length>2000)w.removed.splice(0,w.removed.length-2000)}
   outR.push(id);
  }
  const removedSet=new Set(w.removed);
  for(const it of (Array.isArray(m.items)?m.items.slice(0,80):[])){
   if(!it||typeof it.netId!=='string'||!it.netId.startsWith('d:')||it.netId.length>80)continue;
   const isDoor=it.netId.startsWith('d:door:');
   if(!isDoor&&removedSet.has(it.netId))continue;
   if(!isDoor&&!w.items[it.netId]&&Object.keys(w.items).length>=800)continue;
   w.items[it.netId]=it;outI.push(it);
  }
  if(outV.length||outI.length||outR.length){
   this.broadcast({type:'world',vehicles:outV,items:outI,removed:outR},p.id);
   this.persistSoon();
  }
 }

 async alarm(){
  if(this.meta&&this.players.size===0&&Date.now()-this.meta.last>ROOM_TTL){
   try{await post(registry(this.env),'/reg/del',{roomId:this.meta.roomId})}catch(e){}
   await this.state.storage.deleteAll();this.meta=null;this.saves={};this.world=normalizeWorld({});return;
  }
  try{await this.state.storage.setAlarm(Date.now()+12*3600*1000)}catch(e){}
 }
}
