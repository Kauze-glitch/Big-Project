const {test}=require('node:test'); const assert=require('node:assert/strict'); const vm=require('node:vm'); const fs=require('node:fs');
const authSource=fs.readFileSync('portal-auth.js','utf8'), uiSource=fs.readFileSync('portal.js','utf8');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function setup(userId, opts={}) {
 const events=new EventTarget(); let callback, resolveRows; const rows=opts.defer?new Promise(resolve=>resolveRows=resolve):null;
 const currentUser=()=>userId;
 const client={auth:{getUser:async()=>({data:{user:userId?{id:userId}:null},error:opts.authError}),onAuthStateChange:fn=>callback=fn},from:table=>{
  assert.equal(table,'sections');let owner,slugs;
  const q={select:()=>q,in:(key,values)=>{slugs=values;return q;},eq:(key,value)=>{owner=value;return q;},abortSignal:async()=>{
   if(rows)return rows; if(opts.failure)throw Error('offline');
   return {data:['one','two','three'].map((id,i)=>({owner_id:id,slug:'phan'+(i+1)})).filter(r=>r.owner_id===owner&&slugs.includes(r.slug)),error:null};
  }};return q;
 },rpc:async name=>{assert.equal(name,'cd_is_member');if(opts.failure)return {data:null,error:Error('offline')};return {data:(opts.roster||[]).includes(currentUser()),error:null};}};
 const window={supabase:opts.noSDK?undefined:{createClient:()=>client},addEventListener:events.addEventListener.bind(events),dispatchEvent:events.dispatchEvent.bind(events)};
 const document={addEventListener(){},hidden:false};
 vm.runInNewContext(authSource,{window,document,Event,AbortController,setTimeout,clearTimeout});
 return {window,signal:(event,id)=>callback(event,id?{user:{id}}:null),resolveRows,setUser:id=>userId=id,setFailure:value=>opts.failure=value};
}
for(const id of ['one','two','three'])test('Allows project owner '+id,async()=>{const x=setup(id);assert.equal(x.window.PortalAuth.isMember(),false);await settle();assert.equal(x.window.PortalAuth.isMember(),true);});
for(const [name,id,opts] of [['guest',null,{}],['unrelated authenticated user','outsider',{}],['Auth rejects cached user','one',{authError:Error('expired')}],['membership lookup fails','one',{failure:true}],['SDK fails to load','one',{noSDK:true}]])test('Denies '+name,async()=>{const x=setup(id,opts);await settle();assert.equal(x.window.PortalAuth.isMember(),false);});
test('Signout revokes access immediately',async()=>{const x=setup('one');await settle();x.signal('SIGNED_OUT');assert.equal(x.window.PortalAuth.isMember(),false);});
test('Late membership response cannot restore signed-out access',async()=>{const x=setup('one',{defer:true});await settle();x.signal('SIGNED_OUT');x.resolveRows({data:[{owner_id:'one'}]});await settle();assert.equal(x.window.PortalAuth.isMember(),false);});
function ui(member,route='#/login') {
 const elements=new Map(); const el=id=>{if(!elements.has(id))elements.set(id,{innerHTML:'',close(){this.closed=true;},classList:{add(){},remove(){}},focus(){},querySelectorAll:()=>[],querySelector:()=>el(id+'-child'),elements:{password:{}}});return elements.get(id);};
 const events=new EventTarget(); const window={PortalTransfer:{fold:s=>s},PortalRequests:{},PortalAPI:{memberId:()=>member?'one':null},CitizenRepository:{pendingLogin:()=>null,list(){throw Error('Unauthorized records read');}},PortalAuth:{isMember:()=>member,status:()=> 'ready'},addEventListener:events.addEventListener.bind(events),scrollTo(){}};
 const document={getElementById:el,querySelector:el};
 vm.runInNewContext(uiSource,{window,document,location:{hash:route},sessionStorage:{getItem:()=> 'citizen-demo-id'},setTimeout,clearTimeout,setInterval,clearInterval});
 return {root:el('portal-app'),panel:el('login-panel'),el,logout(){member=false;events.dispatchEvent(new Event('portalauthchange'));}};
}
test('Citizen session offers member sign-in but no member sign-out or manager links',()=>{const x=ui(false);assert.match(x.root.innerHTML,/id="tab-member"/);assert.doesNotMatch(x.root.innerHTML,/data-member-logout/);assert.doesNotMatch(x.panel.innerHTML,/href="#\/admin"/);});
test('Authorized member sees member sign-out; signout removes it',()=>{const x=ui(true);assert.match(x.root.innerHTML,/data-member-logout/);x.logout();assert.doesNotMatch(x.root.innerHTML,/data-member-logout/);assert.equal(x.el('record-dialog').closed,true);});
test('Direct manager URL is blocked before any record listing',()=>{const x=ui(false,'#/admin');assert.match(x.root.innerHTML,/Khu vực dành cho thành viên dự án/);assert.doesNotMatch(x.root.innerHTML,/citizen-results/);});

test('Same-account token refresh and sign-in keep forms mounted while checking permission again',async()=>{
 const x=setup('one');await settle();let changes=0;x.window.addEventListener('portalauthchange',()=>changes++);
 for(const event of ['TOKEN_REFRESHED','SIGNED_IN']){x.signal(event,'one');assert.equal(x.window.PortalAuth.isMember(),true);await new Promise(r=>setTimeout(r,10));assert.equal(x.window.PortalAuth.isMember(),true);}
 assert.equal(changes,0);
});
test('Changing accounts revokes immediately and cannot retain previous membership',async()=>{
 const x=setup('one');await settle();x.setUser('outsider');x.signal('SIGNED_IN','outsider');assert.equal(x.window.PortalAuth.isMember(),false);await new Promise(r=>setTimeout(r,10));assert.equal(x.window.PortalAuth.isMember(),false);
});
test('Refreshing the same token still revokes access when server validation fails',async()=>{
 const x=setup('one');await settle();x.setFailure(true);x.signal('TOKEN_REFRESHED','one');await new Promise(r=>setTimeout(r,10));assert.equal(x.window.PortalAuth.isMember(),false);assert.equal(x.window.PortalAuth.status(),'unavailable');
});
test('Explicit sign-in check survives the concurrent Auth event check (member is not signed out)',async()=>{const x=setup(null);await settle();x.setUser('one');x.signal('SIGNED_IN','one');assert.equal(await x.window.PortalAuth.verify(),true);assert.equal(x.window.PortalAuth.isMember(),true);});
test('Explicit sign-in check still rejects a non-member during the Auth event check',async()=>{const x=setup(null);await settle();x.setUser('outsider');x.signal('SIGNED_IN','outsider');assert.equal(await x.window.PortalAuth.verify(),false);assert.equal(x.window.PortalAuth.status(),'ready');});

test('A roster member without a report section (lecturer) is accepted through the server check',async()=>{const x=setup(null,{roster:['lecturer']});await settle();x.setUser('lecturer');x.signal('SIGNED_IN','lecturer');assert.equal(await x.window.PortalAuth.verify(),true);});
