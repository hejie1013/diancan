// Orders are committed in D1. Live sockets carry wake-ups, never credentials or order contents.
const SITE = 'https://liziwei626.github.io';
const SERVICE = 'https://diancan-live.hejieyanghomei520.workers.dev';
const te = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(n=>n.toString(16).padStart(2,'0')).join('');
const sha = async str => hex(await crypto.subtle.digest('SHA-256',te.encode(str)));
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const parseHex = s => Uint8Array.from(s.match(/../g),n=>parseInt(n,16));
const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Vary':'Origin'};
function reject(status,detail){throw Object.assign(new Error(detail),{status})}
const json=(obj,status=200)=>new Response(JSON.stringify(obj),{status,headers});
const now=()=>new Date().toISOString();
function validId(id){if(!Number.isSafeInteger(id)||id<1)reject(400,'菜品编号无效');return id}
function op(body){if(!/^[a-f0-9-]{32,64}$/.test(body.request_id||''))reject(400,'缺少本次操作编号');return body.request_id}
function text(value,max){if(typeof value!=='string'||value.length>max)reject(400,`请输入不超过 ${max} 字的内容`);return value.trim()}
function order(row){if(!row)return null;const {submission,...o}=row;return {...o,items:JSON.parse(o.items)}}
function cart(row){const items=JSON.parse(row.items);return {items,version:row.version,total_quantity:items.reduce((n,i)=>n+i.quantity,0)}}
async function userFor(db,token){
  if(!/^[a-f0-9]{64}$/.test(token||''))return null;
  return db.prepare('SELECT t.username,u.role,t.expires,t.hash FROM tokens t JOIN users u ON u.username=t.username WHERE t.hash=? AND t.expires>?').bind(await sha(token),Date.now()).first();
}
async function login(db,r,body){
  const name=text(body.username||'',64).toLowerCase(), pw=body.password;
  if(!/^(?:can0[1-9]|can10|liziwei626)$/.test(name)||typeof pw!=='string'||pw.length<1||pw.length>128)reject(401,'账号或密码错误');
  const bucket=await sha((r.headers.get('CF-Connecting-IP')||'local')+'|'+name);
  const clock=Date.now();
  const limit=await db.prepare(`INSERT INTO limits(bucket,count,until_ms) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=CASE WHEN until_ms<? THEN 1 ELSE count+1 END,until_ms=CASE WHEN until_ms<? THEN ? ELSE until_ms END RETURNING count`).bind(bucket,clock+300000,clock,clock,clock+300000).first();
  if(limit.count>10)reject(429,'尝试次数较多，请稍后再试');
  const u=await db.prepare('SELECT * FROM users WHERE username=?').bind(name).first();
  if(!u)reject(401,'账号或密码错误');
  const key=await crypto.subtle.importKey('raw',te.encode(pw),'PBKDF2',false,['deriveBits']);
  const bits=await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',iterations:100000,salt:parseHex(u.salt)},key,256);
  const expected=parseHex(u.verifier),got=new Uint8Array(bits);
  let diff=0;for(let i=0;i<32;i++)diff|=expected[i]^got[i];
  if(diff!==0)reject(401,'账号或密码错误');
  const token=random(),expires=clock+30*86400000;
  const results=await db.batch([
    db.prepare('DELETE FROM limits WHERE bucket=? OR until_ms<?').bind(bucket,clock),
    db.prepare('DELETE FROM tokens WHERE expires<=?').bind(clock),
    db.prepare('DELETE FROM cart_ops WHERE created<?').bind(clock-7*86400000),
    db.prepare('INSERT INTO tokens VALUES(?,?,?)').bind(await sha(token),name,expires),
    db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events')
  ]);
  return {token,expires,username:name,role:u.role,cursor:results[4].results[0].seq};
}

async function readMenu(ids,env){
  if(!Array.isArray(ids)||ids.length<1||ids.length>60)reject(400,'请选择 1 到 60 道菜');
  ids.forEach(validId);
  const byId=new Map();
  // Keep authoritative recipe names on the server; never store user-provided HTML/URLs.
  const chunks=await env.DB.prepare(`SELECT j.value AS id, json_extract(CAST(a.content AS TEXT),'$."'||j.value||'"') AS entry FROM json_each(?) j JOIN artifacts a ON a.name='menu-'||(j.value%16)`).bind(JSON.stringify(ids)).all();
  const menus=new Map(chunks.results.map(x=>[x.id,JSON.parse(x.entry)]));
  for(const id of ids){
    const record=menus.get(id);
    if(!record)reject(404,'该菜品暂未同步，刷新后重试');
    byId.set(id,{recipe_id:id,title:record[0],image_url:record[1]||null});
  }
  return [...byId.values()];
}
async function getCart(db,u){return db.prepare('SELECT items,version FROM carts WHERE username=?').bind(u).first()}
async function modifyCart(env,name,method,id,b){
  const db=env.DB,operation=op(b);
  const add=method==='POST'?await readMenu(b.recipe_ids||[b.recipe_id],env):null;
  const quantity=method==='DELETE'?0:b.quantity??1;
  if(!Number.isInteger(quantity)||quantity<(add?1:0)||quantity>99)reject(400,'数量无效');
  for(let i=0;i<4;i++){
    const state=await getCart(db,name);
    if(await db.prepare('SELECT 1 FROM cart_ops WHERE username=? AND operation=?').bind(name,operation).first())return cart(await getCart(db,name));
    const map=new Map(JSON.parse(state.items).map(item=>[item.recipe_id,item]));
    if(add){
      for(const entry of add){const n=(map.get(entry.recipe_id)?.quantity||0)+quantity;if(n>99)reject(400,'单道菜最多 99 份');map.set(entry.recipe_id,{...entry,quantity:n})}
    }else{
      if(!map.has(id))reject(409,'购物车已变化，请刷新');
      if(b.version!==state.version)reject(409,'购物车已在另一端更新，请刷新');
      if(quantity===0)map.delete(id);else map.get(id).quantity=quantity;
    }
    if(map.size>60)reject(400,'购物车最多 60 道菜');
    const values=JSON.stringify([...map.values()]);
    const tx=await db.batch([
      db.prepare('UPDATE carts SET version=version+1, items=? WHERE username=? AND version=? AND NOT EXISTS(SELECT 1 FROM cart_ops WHERE username=? AND operation=?) RETURNING version,items').bind(values,name,state.version,name,operation),
      db.prepare('INSERT INTO cart_ops(username,operation,created) SELECT ?,?,? WHERE changes()=1').bind(name,operation,Date.now())
    ]);
    if(tx[0].results.length)return cart(tx[0].results[0]);
  }
  reject(409,'多台设备同时操作，请刷新后再试');
}
async function checkout(db,u,b){
  const key=op(b),note=text(b.note||'',120),stamp=now();
  // Atomic insert-and-clear: the D1 trigger runs only if the insertion actually happens.
  const sql=`INSERT INTO orders(username,submission,status,version,created_at,updated_at,note,items)
      SELECT username,?,'pending',1,?,?,?,items FROM carts WHERE username=? AND version=? AND json_array_length(items)>0
      ON CONFLICT(username,submission) DO NOTHING`;
  if(!Number.isSafeInteger(b.version)||b.version<0)reject(400,'请刷新购物车');
  const result=await db.batch([db.prepare(sql).bind(key,stamp,stamp,note,u,b.version),
    db.prepare('SELECT * FROM orders WHERE username=? AND submission=?').bind(u,key)]);
  const row=result[1].results[0];if(!row)reject(409,'购物车已变化或已结算，请先刷新');
  return order(row);
}
async function route(r,env,ctx){
  const url=new URL(r.url),p=url.pathname,m=r.method,db=env.DB;
  if(p==='/health'&&m==='GET')return json({ok:true,api:2});
  if(p==='/ws'&&m==='GET'&&r.headers.get('Upgrade')?.toLowerCase()==='websocket')return hub(env).fetch(r);
  if(m==='GET'&&p.startsWith('/app/'))return serveArtifact(env,p);
  if(!p.startsWith('/api/'))reject(404,'请求不存在');
  let b={};
  if(m!=='GET'){
    if(!r.headers.get('Content-Type')?.startsWith('application/json'))reject(415,'请求格式不正确');
    if(Number(r.headers.get('content-length'))>16384)reject(413,'内容过长');
    const raw=await r.text();if(raw.length>16384)reject(413,'内容过长');
    try{b=JSON.parse(raw||'{}')}catch{reject(400,'内容格式错误')}
    if(!b||typeof b!=='object'||Array.isArray(b))reject(400,'内容格式错误');
  }
  if(p==='/api/auth/login'&&m==='POST')return json(await login(db,r,b));
  if(p==='/api/auth/register')reject(403,'请使用管理员分配的账号');
  const auth=await userFor(db,(r.headers.get('Authorization')||'').replace(/^Bearer /,''));
  if(!auth)reject(401,'登录已过期，请重新登录');
  const {username:u,role}=auth,admin=role==='admin';
  const wake=(username,kind)=>ctx.waitUntil(hub(env).fetch('https://hub.internal/signal',{method:'POST',body:JSON.stringify({username,kind})}).catch(()=>{}));
  if(p==='/api/auth/me'&&m==='GET')return json({username:u,role,expires:auth.expires});
  if(p==='/api/auth/logout'&&m==='POST'){
    await db.prepare('DELETE FROM tokens WHERE hash=?').bind(auth.hash).run();
    ctx.waitUntil(hub(env).fetch('https://hub.internal/logout',{method:'POST',body:auth.hash}).catch(()=>{}));return json({ok:true});
  }
  if(p==='/api/events'&&m==='GET'){
    const after=Math.max(0,parseInt(url.searchParams.get('after'),10)||0);
    const {results}=await db.prepare(`SELECT seq,kind,oid,status,username FROM events WHERE seq>? AND (username=? OR (?=1 AND kind IN ('new','status'))) ORDER BY seq LIMIT 100`).bind(after,u,admin?1:0).all();
    return json({items:results,cursor:results.at(-1)?.seq??after});
  }
  if(p==='/api/cart'&&m==='GET')return json(cart(await getCart(db,u)));
  let match=p.match(/^\/api\/cart\/(\d+)$/);
  if((p==='/api/cart'&&m==='POST')||(match&&['PATCH','DELETE'].includes(m))){
    const changed=await modifyCart(env,u,m,match?validId(+match[1]):null,b);wake(u,'cart');return json(changed);
  }
  if(p==='/api/orders'&&m==='POST'){
    const o=await checkout(db,u,b);wake(u,'orders');return json(o,201);
  }
  if(p.startsWith('/api/admin/')&&!admin)reject(403,'需要管理员权限');
  if(['/api/admin/orders','/api/orders'].includes(p)&&m==='GET'){
    const where=[],values=[];
    if(p==='/api/orders'){where.push('username=?');values.push(u)}
    const s=url.searchParams.get('status');if(s){where.push('status=?');values.push(s)}
    const before=+url.searchParams.get('before');if(before>0){where.push('id<?');values.push(before)}
    const sql='SELECT * FROM orders '+(where.length?'WHERE '+where.join(' AND '):'')+' ORDER BY id DESC LIMIT 200';
    const stmt=db.prepare(sql);const res=await (values.length?stmt.bind(...values):stmt).all();return json(res.results.map(order));
  }
  match=p.match(/^\/api\/admin\/orders\/(\d+)\/status$/);
  if(match&&m==='PATCH'){
    if(!['confirmed','cancelled','pending'].includes(b.status)||!Number.isSafeInteger(b.version))reject(400,'状态或版本错误');
    const changed=await db.prepare('UPDATE orders SET status=?,updated_at=?,version=version+1 WHERE id=? AND version=? AND status<>? RETURNING *').bind(b.status,now(),+match[1],b.version,b.status).first();
    if(!changed)reject(409,'该单已变更，请刷新后再处理');wake(changed.username,'orders');return json(order(changed));
  }
  if(p==='/api/combos'&&m==='GET')return json((await db.prepare('SELECT * FROM combos WHERE username=? ORDER BY id DESC LIMIT 200').bind(u).all()).results.map(order));
  if(p==='/api/combos'&&m==='POST'){
    const title=text(b.title||'我的搭配',40)||'我的搭配',items=await readMenu(b.recipe_ids,env),key=op(b);
    const t=await db.batch([db.prepare('INSERT INTO combos(username,title,items,created_at,submission) VALUES(?,?,?,?,?) ON CONFLICT(username,submission) DO NOTHING').bind(u,title,JSON.stringify(items),now(),key),db.prepare('SELECT * FROM combos WHERE username=? AND submission=?').bind(u,key)]);
    wake(u,'combos');return json(order(t[1].results[0]),201);
  }
  match=p.match(/^\/api\/combos\/(\d+)$/);
  if(match&&m==='DELETE'){await db.prepare('DELETE FROM combos WHERE username=? AND id=?').bind(u,+match[1]).run();wake(u,'combos');return json({ok:true})}
  reject(404,'请求不存在');
}

function hub(env){return env.LIVE.get(env.LIVE.idFromName('family'))}
export class Kitchen {
  constructor(state,env){this.state=state;this.env=env}
  async fetch(r){
    if(r.headers.get('Upgrade')?.toLowerCase()==='websocket'){
      if(this.state.getWebSockets().length>100)return new Response('busy',{status:503});
      const [client,server]=Object.values(new WebSocketPair());
      this.state.acceptWebSocket(server);
      server.serializeAttachment({pending:Date.now()+15000});
      if(!await this.state.storage.getAlarm())await this.state.storage.setAlarm(Date.now()+17000);
      return new Response(null,{status:101,webSocket:client});
    }
    const logout=new URL(r.url).pathname==='/logout';
    const msg=logout?await r.text():await r.json();
    for(const ws of this.state.getWebSockets()){
      try{
        const a=ws.deserializeAttachment();if(!a?.username)continue;
        if(a.expires<=Date.now()||(logout&&a.hash===msg)){ws.close(4001,'signed out');continue}
        if(!logout&&(a.username===msg.username||(a.role==='admin'&&msg.kind==='orders')))ws.send('change');
      }catch{}
    }
    return new Response('ok');
  }
  async alarm(){
    let next=false;
    for(const ws of this.state.getWebSockets()){
      const a=ws.deserializeAttachment();if(a?.pending){if(a.pending<=Date.now())ws.close(4001,'expired');else next=true}
    }
    if(next)await this.state.storage.setAlarm(Date.now()+16000);
  }
  async webSocketMessage(ws,msg){
    const a=ws.deserializeAttachment();
    if(a?.pending>Date.now()&&typeof msg==='string'&&msg.length===64){
      const u=await userFor(this.env.DB,msg);
      if(u){ws.serializeAttachment(u);ws.send('ready');return}
    }
    if(msg==='ping'&&a?.expires>Date.now()){ws.send('pong');return}
    ws.close(4001,'expired');
  }
  webSocketClose(ws,code){try{ws.close(code)}catch{}}
  webSocketError(ws){try{ws.close(1011,'connection lost')}catch{}}
}

async function serveArtifact(env,path){
  let type,name;
  if(path==='/app/latest.apk'){name='latest.apk';type='application/vnd.android.package-archive'}
  else if(path==='/app/version.json'){name='version.json';type='application/json'}
  else if(/^\/app\/web-[a-f0-9]{16}\.zip$/.test(path)){name=path.slice(5);type='application/zip'}
  else reject(404,'文件不存在');
  const row=await env.DB.prepare('SELECT content FROM artifacts WHERE name=?').bind(name).first();
  if(!row)reject(404,'暂未发布');
  const payload=new Uint8Array(row.content);
  const h={...headers,'Content-Type':type,'Content-Length':String(payload.byteLength)};
  if(name==='latest.apk')h['Content-Disposition']='attachment; filename="diancan.apk"';
  return new Response(payload,{headers:h});
}

export default {
  async fetch(r,env,ctx){
    const origin=r.headers.get('Origin');
    if(origin&&origin!==SITE&&origin!==SERVICE)return json({detail:'来源不受支持'},403);
    let resp;
    try{resp=r.method==='OPTIONS'?new Response(null,{status:204}):await route(r,env,ctx)}
    catch(e){resp=json({detail:e.status?e.message:'服务暂时不可用，请重试'},e.status||503)}
    if(origin&&resp.status!==101){
      resp.headers.set('Access-Control-Allow-Origin',origin);
      resp.headers.set('Access-Control-Allow-Headers','Authorization,Content-Type');
      resp.headers.set('Access-Control-Allow-Methods','GET,POST,PATCH,DELETE,OPTIONS');
      resp.headers.set('Access-Control-Max-Age','7200');
    }
    return resp;
  }
};
