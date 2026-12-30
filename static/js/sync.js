/* Shared order transport. Public catalogue lookups stay in github-store.js. */
(() => {
  'use strict';
  const endpoint='https://diancan-live.hejieyanghomei520.workers.dev';
  const fetchData=window.fetch.bind(window), store='diancan.v2.account';
  const native=window.DiancanNative||null;
  const id=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
  const response=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
  const event=kind=>window.dispatchEvent(new CustomEvent('diancan:change',{detail:{kind}}));
  let label='', ws=null, timer, attempts=0, cartVersion=null, serial=Promise.resolve(), nextCheck=0, lastPong=0;
  function status(s){label=s;window.dispatchEvent(new CustomEvent('diancan:status'))}
  window.syncStatus=()=>label;
  function load(){
    try{const s=JSON.parse(localStorage.getItem(store)||'null');return s?.token&&s.expires>Date.now()?s:null}catch{return null}
  }
  let me=load();
  function user(s){return s?{username:s.username,role:s.role}:null}
  function stop(){clearTimeout(timer);if(ws){const x=ws;ws=null;x.close()}}
  function notifyApp(forceLogout=false){
    if(!native)return;
    try{
      if(me)native.account(JSON.stringify(me));
      else if(forceLogout&&typeof native.logout==='function')native.logout();
    }catch(e){}
  }
  if(native){
    window.DiancanApp={
      account(raw){
        try{
          const s=raw&&raw!=='null'?JSON.parse(raw):null;
          const same=s&&s.token&&me&&s.token===me.token;
          if(!s||!s.token){if(me){stop();me=null;localStorage.removeItem(store);status('');event('session');}return}
          if(same){me.role=s.role||me.role;me.username=s.username||me.username;return}
          try{localStorage.setItem(store,JSON.stringify(s))}catch(e){}
          stop();me=s;cartVersion=null;connect();event('session');
        }catch(e){}
      },
      refresh(){if(me)event('refresh')}
    };
  }
  function clear(account,expired=false){
    if(account!==me)return;
    stop();cartVersion=null;me=null;
    if(load()?.token===account?.token||!load())localStorage.removeItem(store);
    notifyApp(true);status('');if(expired)event('session');
  }
  function reconnect(){
    if(!me||document.hidden)return;
    clearTimeout(timer);status(navigator.onLine?'重连中':'离线');
    timer=setTimeout(connect,Math.min(25000,800*2**Math.min(++attempts,5))+Math.random()*600);
  }
  function connect(){
    stop();if(!me||document.hidden)return;
    status('连接中');let socket;
    try{socket=ws=new WebSocket(endpoint.replace(/^https/,'wss')+'/ws')}catch{reconnect();return}
    const account=me;lastPong=Date.now();
    socket.onopen=()=>{if(socket===ws&&account===me)socket.send(account.token)};
    socket.onmessage=({data})=>{
      if(socket!==ws)return;lastPong=Date.now();
      if(data==='ready'){status('已同步');attempts=0;event('refresh')}
      if(data==='change')event('refresh');
    };
    socket.onclose=e=>{
      if(socket!==ws)return;ws=null;
      if(e.code===4001){checkSession(account).catch(()=>{});}
      reconnect();
    };
    socket.onerror=()=>{if(ws===socket)status('同步重连中')};
  }
  setInterval(()=>{
    if(!me||document.hidden)return;
    if(Date.now()>me.expires){clear(me,true);return}
    if(!ws||ws.readyState!==1){event('refresh');if(ws&&Date.now()-lastPong>15000)ws.close();return}
    if(Date.now()-lastPong>65000){ws.close();return}
    if(Date.now()-lastPong>22000)ws.send('ping');
    if(Date.now()>nextCheck){nextCheck=Date.now()+90000;event('refresh')}
  },8000);
  window.addEventListener('storage',e=>{if(e.key===store){stop();me=load();cartVersion=null;event('session')}});
  window.addEventListener('online',connect);
  window.addEventListener('offline',()=>{stop();if(me)status('离线')});
  window.addEventListener('pagehide',stop);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();else if(me){connect();event('refresh')}});
  async function remote(path,method,body,account){
    const ctrl=new AbortController(),timeout=setTimeout(()=>ctrl.abort(),16000);
    const h={};if(account)h.Authorization='Bearer '+account.token;
    if(method!=='GET')h['Content-Type']='application/json';
    try{
      const r=await fetchData(endpoint+path,{method,headers:h,body:method==='GET'?undefined:JSON.stringify(body),credentials:'omit',redirect:'error',cache:'no-store',signal:ctrl.signal});
      if(r.status===401&&account===me&&account)clear(account,true);
      if(!(r.headers.get('content-type')||'').includes('application/json'))return response({detail:'服务连接异常，请稍后重试'},503);
      return response(await r.json(),r.status);
    }catch{return response({detail:method==='GET'?'网络异常，请重试':'未收到服务器回执，请先刷新核对再重试'},503)}
    finally{clearTimeout(timeout)}
  }
  const checkSession=account=>remote('/api/auth/me','GET',null,account);
  async function call(path,method,body,account){
    const route=path.split('?')[0];
    if(route==='/api/auth/me')return response(user(me));
    if(route==='/api/auth/register')return response({detail:'仅限固定账号登录'},403);
    if(route==='/api/auth/login'){
      const r=await remote(route,'POST',{username:body.username,password:body.password},null);
      if(!r.ok)return r;
      const session=await r.json();
      if(!session.token||!session.username)return response({detail:'未收到登录回执'},502);
      try{localStorage.setItem(store,JSON.stringify(session))}catch{return response({detail:'设备存储不可用，无法保留登录'},507)}
      me=session;cartVersion=null;notifyApp();connect();return response(user(me));
    }
    if(!account||account!==me)return response({detail:'请先登录'},401);
    if(route==='/api/auth/logout'){
      const out=remote(route,'POST',{},account);clear(account);await out;return response({ok:true});
    }
    const cart=route.startsWith('/api/cart'),checkout=route==='/api/orders'&&method==='POST';
    if(method!=='GET'){
      body.request_id=id();
      if(checkout||(cart&&method!=='POST')){
        body.version=body.version??cartVersion;
        if(body.version==null)return response({detail:'请先刷新购物车'},409);
        if(checkout)body.request_id=String(body.version).padStart(32,'0');
      }
    }
    const r=await remote(path,method,body,account);
    if(!r.ok){if(r.status===409)event('refresh');return r}
    if(me!==account)return response({detail:'登录账号已变化，请重新进入'},409);
    if(cart){
      const value=await r.json();
      if(!Number.isSafeInteger(value.version)||!Array.isArray(value.items))return response({detail:'未收到购物车回执'},503);
      if(cartVersion===null||value.version>=cartVersion)cartVersion=value.version;
      if(method!=='GET')event('cart');return response(value);
    }
    if(method!=='GET'){
      if(checkout){cartVersion=null;event('cart')}
      event(route.startsWith('/api/combos')?'combos':'orders');
    }
    return r;
  }
  window.fetch=(input,init={})=>{
    if(typeof input!=='string'||!/^\/api\/(?:auth|cart|orders|admin|combos)(?:[/?]|$)/.test(input))return fetchData(input,init);
    const method=(init.method||'GET').toUpperCase(),account=me;
    const go=()=>call(input,method,init.body?JSON.parse(init.body):{},account);
    if(method==='GET'&&!input.startsWith('/api/cart'))return go();
    const result=serial.then(go,go);serial=result.catch(()=>{});return result;
  };
  if(native){
    // Native pages share the same account and server as this WebView.
    document.addEventListener('click',e=>{
      const a=e.target&&e.target.closest?e.target.closest('a[href]'):null;
      if(!a||!me)return;
      try{
        const u=new URL(a.href,location.href);
        if(u.origin!==location.origin)return;
        const name=u.pathname.split('/').pop();
        if(name==='cart.html'||name==='orders.html'||name==='admin.html'){
          if(a.classList.contains('brand')&&!a.hasAttribute('data-native-back'))return;
          e.preventDefault();
          if(a.hasAttribute('data-native-back')&&typeof native.openNativeBack==='function')native.openNativeBack(name.replace('.html',''));
          else native.openNative(name.replace('.html',''));
        }
      }catch(err){}
    },true);
    if(me)notifyApp();
  }
  if(me)connect();
})();
