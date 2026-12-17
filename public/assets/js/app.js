/* Waya web app. All money state (balance, orders, rewards) comes from the Waya API — nothing financial is stored in the browser. */
const S={airtime:['Airtime','smartphone',['MTN','Airtel','Glo','9mobile'],'Phone number','0803 412 7781',[50,50000]],data:['Data','wifi',['MTN','Airtel','Glo','9mobile'],'Phone number','0812 655 0193',[300,1500]],power:['Electricity','zap',['IKEDC','EKEDC','AEDC','PHED'],'Meter number','4500 2211 873',[500,100000]],tv:['Cable TV','tv',['DStv','GOtv','StarTimes'],'Smartcard number','7023 118 552',[4000,4000]],exams:['Exam PINs','graduation-cap',['WAEC','NECO','JAMB'],'Candidate phone','0706 221 9087',[3500,3500]],betting:['Betting','target',['Bet9ja','SportyBet','1xBet'],'Customer ID','BX-220931',[100,10000]]};
const X={fund:['Wallet funding','plus'],tin:['Received','arrow-down-left'],tout:['Sent','arrow-up-right']};
const FIX={data:[300,1500],tv:[4000],exams:[3500]},CAT={airtime:'airtime',data:'data',power:'electricity',tv:'cable',exams:'exam',betting:'betting'},REV=Object.fromEntries(Object.entries(CAT).map(([k,v])=>[v,k]));
const STAT={SUCCESS:'Delivered',PENDING:'Pending',PROCESSING:'Pending',FAILED:'Failed',REFUNDED:'Refunded',AMOUNT_MISMATCH:'Failed',ABANDONED:'Failed',REVERSED:'Refunded'};
const $=i=>document.getElementById(i),N=n=>'₦'+Math.round(n).toLocaleString('en-NG'),D=864e5;
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let st={u:'',p:null,b:0,pend:0,o:[],ben:[],rf:null,nt:[]},cur='airtime',pv=0,rg=14,flt='All',mtp='prepaid',pf='',pk=null,sk=null,lk=null,hb=false,am='in',at='profile';
const APP=['app','buy','send','history','account','refer','alerts'],T={refer:'Rewards',app:'Overview',buy:'Pay',send:'Send',history:'Orders',account:'Account',alerts:'Notifications'};
const ago=t=>{const d=Math.floor((Date.now()-t)/D);return d?d+'d ago':'Today'};
const ok=l=>l.filter(o=>o.t==='Delivered'),sumM=l=>l.reduce((a,o)=>a+o.m,0),bills=()=>st.o.filter(o=>S[o.s]);
const days=(l,n)=>{const v=Array(n).fill(0);l.forEach(o=>{const d=Math.floor((Date.now()-o.d)/D);if(d<n)v[n-1-d]+=o.m});return v};
const spark=v=>{const mx=Math.max(...v,1);return`<svg class="sp" viewBox="0 0 100 30" preserveAspectRatio="none"><polyline fill="none" stroke="var(--tx)" stroke-width="1.5" vector-effect="non-scaling-stroke" points="${v.map((x,i)=>i*100/(v.length-1)+','+(28-x/mx*26)).join(' ')}"/></svg>`};
const bars=v=>{const mx=Math.max(...v,1),w=100/v.length;return`<svg class="bars" viewBox="0 0 100 40" preserveAspectRatio="none">${v.map((x,i)=>`<rect x="${i*w+w*.2}" y="${40-x/mx*38}" width="${w*.6}" height="${x/mx*38}" fill="${i==v.length-1?'var(--ac)':'var(--bar)'}"/>`).join('')}</svg>`};
const kpi=(l,v,d,sp,ic)=>`<div class="card"><div class="kl">${l}<i data-lucide="${ic}"></i></div><div class="kv">${v}</div><div class="kf"><span class="${d[0]=='-'?'dn':'up'}">${d}</span>${spark(sp)}</div></div>`;
const pl=(t,c='Delivered')=>`<span class="pill ${c}">${esc(t)}</span>`,rs=(l,v)=>`<div class="sr"><span class="mu">${l}</span><span>${v}</span></div>`;
const head='<tr><th>Activity</th><th>Date</th><th style="text-align:right">Amount</th><th>Status</th></tr>';
const row=o=>{const m=S[o.s]||X[o.s],title=S[o.s]?`${S[o.s][0]} · ${esc(o.p)}`:`${m[0]}${o.p?' · '+esc(o.p):''}`;return`<tr><td><div class="li"><span class="ic"><i data-lucide="${m[1]}"></i></span><div><b>${title}</b><br><span class="mu">${esc(o.a)}${o.v?' · '+esc(o.v):''}</span></div></div></td><td class="mu">${ago(o.d)}</td><td class="num">${N(o.m)}</td><td>${pl(o.t,o.t)}</td></tr>`};
const tbl=l=>l.length?head+l.map(row).join(''):'<tr><td class="mu">No activity yet.</td></tr>';
const errBox=(id,m)=>{$(id).innerHTML=`<p style="color:var(--bad);margin-top:10px">${esc(m)}</p>`};
function mapRow(r){
  if(r.type==='bill')return{s:REV[r.category],p:r.providerCode,a:r.identifier,m:r.amountKobo/100,d:r.at,t:STAT[r.status]||r.status,v:r.token?'Token '+r.token:'',id:r.id};
  if(r.type==='deposit')return{s:'fund',p:'',a:r.reference,m:r.amountKobo/100,d:r.at,t:STAT[r.status]||r.status,v:''};
  const i=r.type==='transfer_in';return{s:i?'tin':'tout',p:(i?'From @':'To @')+r.counterparty,a:r.narration||'',m:r.amountKobo/100,d:r.at,t:'Delivered',v:''};
}
/* ---------- data ---------- */
async function refresh(){const[w,tx,rf,nt,ben]=await Promise.all([Api.get('/wallet'),Api.get('/transactions'),Api.get('/referrals'),Api.get('/notifications'),Api.get('/beneficiaries')]);
  st.b=w.availableKobo/100;st.pend=w.pendingKobo/100;st.o=tx.map(mapRow);try{st.cat=await Api.get('/services')}catch(e){st.cat=st.cat||[]}st.rf=rf;st.nt=nt.slice().sort((a,b)=>b.at-a.at);st.ben=ben}
async function boot(){try{const me=await Api.get('/users/me');st.p=me;st.u=me.fullName;await refresh();return true}catch(e){if(e.status===401||e.code==='UNAUTHENTICATED')endSession();else toast(e.message);return false}}
function endSession(){Api.setToken('');st={u:'',p:null,b:0,pend:0,o:[],ben:[],rf:null,nt:[]}}
async function go(){let v=location.hash.slice(1)||'home';
  if(!['home','login',...APP].includes(v)){const el=document.getElementById(v);showV('home');if(el)el.scrollIntoView();return}
  if(APP.includes(v)){if(!Api.hasToken()){v='login'}else if(!st.p&&!(await boot()))v='login'}
  showV(v);scrollTo(0,0)}
function seg(id,opts,val,fn){$(id).innerHTML=opts.map(x=>`<button class="${x[0]==val?'on':''}" onclick="${fn}(${JSON.stringify(x[0]).replace(/"/g,"'")})">${x[1]}</button>`).join('')}
function showV(v){const inApp=APP.includes(v),L=!!st.p;$('shell').style.display=inApp?'':'none';document.querySelector('header').style.display=inApp?'none':'';
  $('cta').textContent=L?'Open app':'Get started';$('cta').href=L?'#app':'#login';
  document.querySelectorAll('[data-v]').forEach(e=>e.classList.toggle('on',e.dataset.v===v));
  document.querySelectorAll('.sb a,.bn a').forEach(a=>a.classList.toggle('on',a.hash==='#'+v));
  if(inApp&&L){$('pt').textContent=T[v];document.querySelectorAll('.un').forEach(e=>e.textContent=st.u);document.querySelectorAll('.av1').forEach(e=>e.textContent=st.u.split(' ').map(w=>w[0]).join('').slice(0,2).toUpperCase())}
  const mine=bills(),m30=mine.filter(o=>Date.now()-o.d<30*D),okm=ok(m30),a15=sumM(ok(m30.filter(o=>Date.now()-o.d<15*D))),b15=sumM(okm)-a15;
  if(v==='app'&&L){const h=new Date().getHours();$('hi').textContent=(h<12?'Good morning':h<17?'Good afternoon':'Good evening')+', '+st.u.split(' ')[0];
    const dv=days(okm,30),pc=b15?Math.round((a15-b15)/b15*100):0;
    $('kpis').innerHTML=kpi('Spent · 30d',N(sumM(okm)),(pc<0?'':'+')+pc+'% vs prior',dv,'wallet')+kpi('Orders',m30.length,'+'+mine.filter(o=>Date.now()-o.d<7*D).length+' this week',dv.map(x=>x?1:0),'receipt')+kpi('Success rate',(m30.length?Math.round(okm.length/m30.length*1000)/10:100)+'%','Failed orders returned',dv,'shield-check')+kpi('Avg. order',N(okm.length?sumM(okm)/okm.length:0),'Last 30 days',dv,'activity');
    drawChart();
    $('qp').innerHTML=Object.entries(S).map(([k,s])=>`<button onclick="cur='${k}';pv=0;pk=null;location.hash='buy'"><span class="ic"><i data-lucide="${s[1]}"></i></span>${s[0]}</button>`).join('');
    $('recent').innerHTML=tbl(st.o.slice(0,5));
    $('billers').innerHTML=st.ben.slice(0,5).map((b,i)=>`<div class="bl"><span class="ic"><i data-lucide="${S[REV[b.category]][1]}"></i></span><div style="flex:1"><b>${esc(b.name||b.providerCode)}</b><br><span class="mu">${esc(b.providerCode)} · ${esc(b.identifier)}</span></div><button class="chip" onclick="payBen(${i})">Pay</button><button class="chip" onclick="delBen('${esc(b.id)}')" aria-label="Remove">✕</button></div>`).join('')||'<p class="mu">Billers you pay appear here.</p>';drawBal()}
  if(v==='buy'&&L)drawBuy();
  if(v==='history'&&L){seg('ft',[['All','All'],['Delivered','Delivered'],['Pending','Pending'],['Refunded','Refunded']],flt,'setF');$('all').innerHTML=tbl(flt=='All'?st.o:st.o.filter(o=>o.t==flt))}
  if(v==='send'&&L)drawSend();if(v==='alerts'&&L)drawAlerts();if(v==='account'&&L)drawAcct();if(v==='refer'&&L)drawRef();if(v==='login')authM(am);
  window.lucide&&lucide.createIcons()}
function drawChart(){const v=days(ok(bills()),rg);$('tot').textContent=N(v.reduce((a,b)=>a+b,0));seg('rg',[[7,'7D'],[14,'14D'],[30,'30D']],rg,'setR');$('chart').innerHTML=bars(v)+`<div class="ax"><span>${rg} days ago</span><span>Today</span></div>`}
function setR(x){rg=x;drawChart()}function setF(x){flt=x;showV('history')}
function drawBal(){$('bamt').textContent=hb?'₦ • • • • • •':N(st.b)+'.00';$('bacc').textContent='@'+st.p.username+' · Waya wallet';$('btier').textContent=st.pend>0?N(st.pend)+' pending':'For spending inside Waya'}
async function delBen(id){try{await Api.del('/beneficiaries/'+id);await refresh();showV('app')}catch(e){toast(e.message)}}
function payBen(i){const b=st.ben[i];cur=REV[b.category];pv=Math.max(0,S[cur][2].indexOf(b.providerCode));pf=b.identifier;mtp=b.meterType||'prepaid';pk=null;location.hash==='#buy'?drawBuy():location.hash='buy'}
/* ---------- bill payments ---------- */
function drawBuy(){const s=S[cur];pk=null;
  $('svc').innerHTML=Object.entries(S).map(([k,x])=>`<button class="chip ${k===cur?'on':''}" onclick="cur='${k}';pv=0;drawBuy()">${x[0]}</button>`).join('');
  $('prov').innerHTML=s[2].map((p,i)=>`<button class="chip ${i===pv?'on':''}" onclick="pv=${i};drawBuy()">${p}</button>`).join('');
  $('mt').innerHTML=cur=='power'?['prepaid','postpaid'].map(m=>`<button class="chip ${m===mtp?'on':''}" onclick="mtp='${m}';drawBuy()">${m[0].toUpperCase()+m.slice(1)} meter</button>`).join(''):'';
  $('fl').textContent=s[3];$('acct').placeholder=s[4];if(pf){$('acct').value=pf;pf=''}
  const q=s[5],pre=fx()||[q[0],Math.round((q[0]+q[1])/2/50)*50,q[1]];$('pre').innerHTML=pre.map(x=>`<button class="chip" onclick="$('amt').value=${x};sum()">${N(x)}</button>`).join('');
  if(fx()&&!fx().includes(+$('amt').value))$('amt').value=fx()[0];$('amt').min=q[0];$('res').innerHTML='';sum();window.lucide&&lucide.createIcons()}
function sum(){pk=null;const m=+$('amt').value||0;$('sm').innerHTML=`<div class="sr"><span class="mu">Service</span><span>${S[cur][0]} · ${S[cur][2][pv]}</span></div><div class="sr"><span class="mu">Amount</span><span>${N(m)}</span></div><div class="sr"><span class="mu">Pay from</span><span>Wallet · ${N(st.b)}</span></div><div class="sr"><span class="mu">Fee</span><span>₦0</span></div><div class="sr t"><span>Total</span><span>${N(m)}</span></div>`}
/* Live catalogue (admin-approved products). Falls back to the built-in codes only if the catalogue is empty. */
const fx=()=>{const l=(st.cat||[]).filter(x=>x.category===CAT[cur]&&x.providerCode===S[cur][2][pv]&&x.amountKobo);return l.length?[...new Set(l.map(x=>x.amountKobo/100))].sort((a,b)=>a-b):FIX[cur]};
const pc=()=>{const p=S[cur][2][pv],m=+$('amt').value,l=(st.cat||[]).filter(x=>x.category===CAT[cur]&&x.providerCode===p);if(l.length)return(l.find(x=>x.amountKobo&&x.amountKobo===Math.round(m*100))||l.find(x=>!x.amountKobo)||l[0]).code;return{airtime:p+'-AIRTIME',data:p+'-DATA-'+(m==300?'1GB':'5GB'),power:p+'-POWER',tv:p+'-BASIC',exams:p+'-PIN',betting:p+'-FUND'}[cur]};
async function vfy(){pk=null;const a=$('acct').value.trim();if(!a||!['power','tv','betting'].includes(cur)){$('res').innerHTML='';return}
  try{const r=await Api.post('/services/validate',{productCode:pc(),identifier:a,meterType:cur=='power'?mtp:undefined});$('res').innerHTML=r.valid?`<p class="mu" style="margin-top:10px">Customer: <b>${esc(r.customerName||'verified')}</b></p>`:'<p style="color:var(--bad);margin-top:10px">We couldn’t verify these details. Check and try again.</p>'}catch(e){errBox('res',e.message)}}
async function pay(){const a=$('acct').value.trim(),m=+$('amt').value,q=S[cur][5];
  if(!a||!(m>=q[0])){errBox('res','Enter the details and at least '+N(q[0])+'.');return}
  if(fx()&&!fx().includes(m)){errBox('res','Choose one of the listed prices.');return}
  if(m>st.b){$('res').innerHTML='<p style="color:var(--bad);margin-top:10px">Insufficient balance. <a href="#app" style="text-decoration:underline">Fund your wallet</a></p>';return}
  pk=pk||Api.newKey();$('pay').textContent='Processing…';$('pay').disabled=true;
  try{const r=await Api.post('/bill-payments',{productCode:pc(),amountKobo:Math.round(m*100),beneficiary:{identifier:a,meterType:cur=='power'?mtp:undefined},saveBeneficiary:true},pk);pk=null;
    const t=STAT[r.status]||r.status,msg=r.status==='SUCCESS'?'Payment successful':r.status==='FAILED'?'Failed — refunded':'Processing — awaiting confirmation';
    $('res').innerHTML=`<div class="card" style="margin-top:12px;background:var(--bg)"><span class="pill ${t}">${msg}</span><div class="big" style="margin-top:8px">${N(m)}</div><p class="mu">${S[cur][2][pv]} · ${esc(a)}</p>${r.token?`<p style="margin-top:8px;font-weight:800;letter-spacing:.04em">${esc(r.token)}</p>`:''}${r.status==='PENDING'?'<p class="mu" style="margin-top:8px">Your money is held safely. It will be delivered, or returned to your wallet, once the provider confirms.</p>':''}${r.environment==='SANDBOX'?'<p class="mu" style="font-size:11px;margin-top:8px">Sandbox test transaction — no real purchase was made.</p>':''}</div>`;
    try{await refresh()}catch(e){}drawBal&&$('bamt')&&drawBal()
  }catch(e){if(e.code==='NETWORK')errBox('res','We couldn’t confirm this payment. Check Orders before trying again — retrying is safe and won’t double-charge.');else{pk=null;errBox('res',e.message)}}
  $('pay').textContent='Pay securely';$('pay').disabled=false}
/* ---------- wallet funding & transfers ---------- */
async function fund(x){try{const d=await Api.post('/wallet/fund',{amountKobo:x*100},Api.newKey());location.href=d.authorizationUrl}catch(e){toast(e.message)}}
async function checkReturn(){const q=new URLSearchParams(location.search),r=q.get('reference')||q.get('trxref');if(!r||!Api.hasToken())return;
  history.replaceState(null,'',location.pathname+location.hash);if(!location.hash)location.hash='app';try{const d=await Api.get('/wallet/fund/verify?reference='+encodeURIComponent(r));await refresh();{const v=location.hash.slice(1);if(APP.includes(v))showV(v)}toast(d.status==='SUCCESS'?'Wallet funded':d.status==='PENDING'?'Payment still pending — we’ll update your balance when it’s confirmed':'Payment not completed')}catch(e){toast(e.message)}}
function drawSend(){lk=null;sk=null;$('sb').disabled=true;$('sb').textContent='Send';$('sr').textContent='';$('sres').innerHTML='';
  ['su','sa','sn'].forEach(i=>$(i).oninput=()=>{sk=null;if(i==='su'){lk=null;$('sr').textContent=''}updSb()})}
function updSb(){const m=+$('sa').value;$('sb').disabled=!(lk&&m>0);$('sb').textContent=lk&&m>0?`Send ${N(m)} to ${lk.displayName}`:'Send'}
async function lookup(){const u=$('su').value.trim().replace(/^@/,'');lk=null;updSb();if(!u)return;
  try{lk=await Api.get('/users/username/'+encodeURIComponent(u));$('sr').innerHTML=`Sending to <b>${esc(lk.displayName)}</b> (@${esc(lk.username)})`;updSb()}catch(e){$('sr').innerHTML=`<span style="color:var(--bad)">${esc(e.message)}</span>`}}
async function sendMoney(){const m=+$('sa').value;if(!lk||!(m>0))return;if(m>st.b){errBox('sres','Insufficient balance.');return}
  sk=sk||Api.newKey();$('sb').disabled=true;
  try{await Api.post('/transfers',{toUsername:lk.username,amountKobo:Math.round(m*100),narration:$('sn').value.trim()},sk);sk=null;await refresh();toast('Sent '+N(m));drawSend();$('su').value='';$('sa').value='';$('sn').value='';$('sres').innerHTML=`<p class="mu" style="margin-top:10px">Sent ✓ Your new balance is ${N(st.b)}.</p>`}
  catch(e){if(e.code==='NETWORK')errBox('sres','We couldn’t confirm this transfer. Check Orders before trying again — retrying is safe.');else{sk=null;errBox('sres',e.message)}$('sb').disabled=false}}
function drawAlerts(){$('nl').innerHTML=st.nt.length?st.nt.map(n=>`<div class="bl"><span class="ic"><i data-lucide="bell"></i></span><div><b>${esc(n.title)}</b><br><span class="mu">${esc(n.body)} · ${ago(n.at)}</span></div></div>`).join(''):'<p class="mu">Nothing yet.</p>'}
/* ---------- auth ---------- */
const REF=(new URLSearchParams(location.search).get('ref')||'').toUpperCase().replace(/[^A-Z0-9_]/g,'').slice(0,15);if(REF&&!location.hash)history.replaceState(null,'','#login'),am='up';
function authM(m){am=m;seg('am',[['up','Create account'],['in','Sign in']],m,'authM');const B=(t,f)=>`<button class="btn p full" style="margin-top:14px;border-radius:8px" onclick="${f}()">${t}</button>`;
  $('af').innerHTML=m=='up'?`<label>Full name</label><input id="fn" placeholder="Ada Obi" autocomplete="name"><label>Username</label><input id="un" placeholder="adaobi" autocapitalize="none"><label>Phone number</label><input id="ph" inputmode="tel" placeholder="0803 000 0000"><label>Email</label><input id="em" type="email" placeholder="ada@example.com"><label>Password</label><input id="pw" type="password" autocomplete="new-password" placeholder="At least 8 characters"><label>Referral code (optional)</label><input id="rc" placeholder="e.g. ADAOBI7K2" value="${esc(REF)}">${B('Create account','signup')}`:`<label>Username, phone or email</label><input id="li" autocapitalize="none" autocomplete="username"><label>Password</label><input id="lp" type="password" autocomplete="current-password">${B('Sign in','signin')}<p style="margin-top:10px"><a href="#login" style="text-decoration:underline;font-size:12px" onclick="forgot();return false">Forgot password?</a></p>`;$('ae').textContent=''}
async function signup(){const g=i=>$(i).value.trim(),n=g('fn'),u=g('un').replace('@',''),ph=g('ph').replace(/\D/g,''),e=g('em'),pw=$('pw').value;
  const er=n.split(/\s+/).length<2?'Enter your first and last name.':!/^\w{3,15}$/.test(u)?'Username: 3–15 letters, numbers or _.':!/^0\d{10}$/.test(ph)?'Enter an 11-digit Nigerian phone number.':!/^\S+@\S+\.\S+$/.test(e)?'Enter a valid email address.':pw.length<8?'Password must be at least 8 characters.':'';
  if(er){$('ae').textContent=er;return}
  try{await Api.post('/auth/register',{fullName:n,username:u,email:e,phone:ph,password:pw,referralCode:g('rc')||undefined});await signinWith(u,pw)}catch(x){$('ae').textContent=x.message}}
async function signinWith(id,pw){const r=await Api.post('/auth/login',{identifier:id,password:pw});Api.setSession(r);st.p=null;location.hash==='#app'?go():location.hash='app';checkReturn()}
async function signin(){try{await signinWith($('li').value.trim(),$('lp').value)}catch(x){$('ae').textContent=x.message}}
async function forgot(){const e=prompt('Enter your account email');if(!e)return;try{await Api.post('/auth/forgot-password',{email:e});toast('If that email is registered, a reset link is on its way')}catch(x){toast(x.message)}}
async function logout(){try{await Api.post('/auth/logout')}catch(e){}endSession();location.hash='home'}
/* ---------- account & rewards ---------- */
function setA(x){at=x;drawAcct()}
function drawAcct(){const p=st.p,ini=st.u.split(' ').map(w=>w[0]).join('').slice(0,2).toUpperCase();seg('at',[['profile','Profile'],['security','Security'],['kyc','Verification']],at,'setA');let h='';
  if(at=='profile')h=`<div class="card"><div class="ph"><div class="av" style="width:46px;height:46px;font-size:15px">${esc(ini)}</div><div><b style="font-size:15px">${esc(p.fullName)}</b><br><span class="mu">@${esc(p.username)}</span></div></div>${rs('Username','@'+esc(p.username))}${rs('Phone',esc(p.phone))}${rs('Email',esc(p.email)+' '+(p.emailVerified?pl('Verified'):pl('Not verified','Pending')))}</div>`;
  if(at=='security')h=`<div class="card">${rs('Password','<button class="chip" onclick="resetPw()">Send reset link</button>')}<div class="row"><button class="btn" onclick="logout()">Sign out</button></div></div>`;
  if(at=='kyc')h=`<div class="card"><div class="ch"><h4>Identity verification</h4>${pl('Not yet available','Pending')}</div><p class="mu">BVN / NIN verification will be switched on together with our licensed partner. Nothing is collected here today.</p></div>`;
  $('ab').innerHTML=h;window.lucide&&lucide.createIcons()}
async function resetPw(){try{await Api.post('/auth/forgot-password',{email:st.p.email});toast('Reset link sent if email delivery is configured')}catch(e){toast(e.message)}}
function share(){const c=st.rf.code,t='Pay bills in seconds on Waya. Sign up with my code '+c+': https://usewaya.com/r/'+c;navigator.share?navigator.share({text:t}).catch(()=>{}):cp(t)}
async function redeem(){try{const r=await Api.post('/referrals/redeem',{});await refresh();toast('Redeemed '+N(r.redeemedKobo/100));drawRef()}catch(e){toast(e.code==='BELOW_MINIMUM'?'Minimum redemption is ₦1,000':e.message)}}
function drawRef(){const r=st.rf,c=esc(r.code),l='usewaya.com/r/'+c;
  $('rb').innerHTML=`<div class="balc"><div><span style="color:#9AA0AE">Your referral code</span><div class="bamt" style="letter-spacing:.04em">${c}</div><div class="bsub">${l}<button class="ib0" onclick="cp('https://${l}')"><i data-lucide="copy"></i></button></div></div><div class="bacts"><button class="btn p" onclick="share()"><i data-lucide="share-2"></i>Share invite</button><button class="btn" onclick="redeem()">Redeem</button></div></div>
<div class="kpis k3">${[['Invited',r.referrals,'users'],['Rewards earned',r.rewards.length,'badge-check'],['Available',N(r.availableKobo/100),'coins']].map(k=>`<div class="card"><div class="kl">${k[0]}<i data-lucide="${k[2]}"></i></div><div class="kv">${k[1]}</div></div>`).join('')}</div>
<div class="g2"><div class="card"><div class="ch"><h4>Your rewards</h4></div><div class="tw"><table><tr><th>Earned</th><th>Expires</th><th>Status</th><th style="text-align:right">Reward</th></tr>${r.rewards.map(w=>`<tr><td class="mu">${ago(w.createdAt)}</td><td class="mu">${new Date(w.expiresAt).toLocaleDateString('en-NG')}</td><td>${pl(w.status==='AVAILABLE'?'Available':w.status==='REDEEMED'?'Redeemed':'Expired',w.status==='AVAILABLE'?'Delivered':w.status==='REDEEMED'?'Delivered':'Refunded')}</td><td class="num">${N(w.amountKobo/100)}</td></tr>`).join('')||'<tr><td class="mu">No rewards yet.</td></tr>'}</table></div></div>
<div class="card"><div class="ch"><h4>How it works</h4></div>${[['share-2','Share your code or link'],['user-plus','Friend signs up and spends ₦2,000'],['coins','You earn ₦100 (max 10 a month)'],['clock','Rewards expire after 30 days; redeem from ₦1,000']].map(x=>`<div class="bl"><span class="ic"><i data-lucide="${x[0]}"></i></span><span>${x[1]}</span></div>`).join('')}<p class="mu" style="font-size:11px;margin-top:8px">Betting payments don’t count. Rewards must be switched on by Waya before they start accruing.</p></div></div>`;window.lucide&&lucide.createIcons()}
function toast(t){const e=$('tst');e.textContent=t;e.classList.add('on');setTimeout(()=>e.classList.remove('on'),2600)}
function cp(t){try{navigator.clipboard.writeText(t)}catch(e){}toast('Copied')}
function theme(){const r=document.documentElement,d=matchMedia('(prefers-color-scheme:dark)').matches;r.dataset.theme=(r.dataset.theme||(d?'dark':'light'))==='dark'?'light':'dark'}
/* Email links: #verify/<token> and #reset/<token> */
async function handleLink(){const m=/^#(verify|reset)\/([\w-]+)$/.exec(location.hash);if(!m)return;history.replaceState(null,'',location.pathname);location.hash=Api.hasToken()?'app':'login';
  try{if(m[1]==='verify'){await Api.post('/auth/verify-email',{token:m[2]});toast('Email verified')}else{const p=prompt('Choose a new password (at least 8 characters)');if(!p)return;await Api.post('/auth/reset-password',{token:m[2],password:p});toast('Password updated — please sign in')}}catch(e){toast(e.message)}}
handleLink().finally(()=>{addEventListener('hashchange',go);go().then(checkReturn)});
