// Uses a disposable PostgreSQL database and the real compiled Node server.
// It deliberately refuses ordinary production DATABASE_URL values.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, cp } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createInitialAdmin } from '../lib/auth.mjs';
import { getPool, closePool } from '../lib/db.mjs';

if (!process.env.TEST_DATABASE_URL || process.env.DATABASE_URL !== process.env.TEST_DATABASE_URL) throw new Error('请用独立测试数据库，并让 DATABASE_URL 与 TEST_DATABASE_URL 相同。');
const host=new URL(process.env.DATABASE_URL).hostname;
if (!['127.0.0.1','localhost'].includes(host)) throw new Error('此验收脚本仅在本机临时 PostgreSQL 上运行。');
const check=getPool();
const {rows:[state]}=await check.query("SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema='public'");
if(state.count!==0)throw new Error('测试数据库必须为空；脚本不会清空现有数据库。');

await access('.next/standalone/server.js');
await cp('.next/static','.next/standalone/.next/static',{recursive:true});
await cp('public','.next/standalone/public',{recursive:true});
function runNode(args){return new Promise((resolve,reject)=>{const child=spawn(process.execPath,args,{env:process.env,stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',x=>output+=x);child.stderr.on('data',x=>output+=x);child.on('exit',code=>code===0?resolve(output):reject(new Error(`命令失败 ${args[0]}：${output}`)));child.on('error',reject);});}
// Even without a migration ledger, pre-existing data must survive a mistaken
// first-install attempt. This table belongs only to the verified-empty test DB.
await check.query('CREATE TABLE public.legacy_inventory_probe(quantity integer NOT NULL)');
await check.query('INSERT INTO public.legacy_inventory_probe VALUES (7)');
await assert.rejects(runNode(['scripts/migrate.mjs', '--initial-only']), /数据库已有内容/);
assert.deepEqual((await check.query('SELECT quantity FROM public.legacy_inventory_probe')).rows, [{quantity:7}]);
assert.equal((await check.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows[0].ledger,null);
await check.query('DROP TABLE public.legacy_inventory_probe');
await runNode(['scripts/migrate.mjs', '--initial-only']);
await assert.rejects(runNode(['scripts/migrate.mjs', '--initial-only']), /数据库已有内容/);
await runNode(['scripts/migrate.mjs']); // A restart must not recreate or reset data.
const adminPassword=`Initial-${randomBytes(16).toString('hex')}`;
const tempPassword=`Temporary-${randomBytes(16).toString('hex')}`;
const staffPassword=`Staff-${randomBytes(16).toString('hex')}`;
const admin=await createInitialAdmin({username:'http_admin',displayName:'验收管理员',password:adminPassword});
const origin='http://localhost:3000';
const base='http://127.0.0.1:3000';
let serverOutput='';
const server=spawn(process.execPath,['.next/standalone/server.js'],{
  env:{...process.env,NODE_ENV:'production',APP_ORIGIN:origin,ALLOW_LOCAL_HTTP:'true',HOSTNAME:'127.0.0.1',PORT:'3000',NEXT_TELEMETRY_DISABLED:'1'},
  stdio:['ignore','pipe','pipe'],
});
server.stdout.on('data',x=>serverOutput+=x);
server.stderr.on('data',x=>serverOutput+=x);
let checks=0;
function passed(label){checks++;console.log(`PASS ${label}`);}
async function call(path,{body,cookie,method,requestOrigin=origin,headers={}}={}){
  const response=await fetch(base+path,{method:method||(body===undefined?'GET':'POST'),redirect:'manual',headers:{...(body!==undefined?{'Content-Type':'application/json',Origin:requestOrigin}:{}),...(cookie?{Cookie:cookie}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
  const text=await response.text();let data;try{data=JSON.parse(text);}catch{data=text;}
  return {status:response.status,data,headers:response.headers,cookie:response.headers.getSetCookie().map(x=>x.split(';')[0]).join('; ')};
}
async function login(username,password){const r=await call('/api/auth/login',{body:{username,password}});assert.equal(r.status,200);assert.match(r.headers.get('set-cookie'),/HttpOnly/i);assert.match(r.headers.get('set-cookie'),/SameSite=Lax/i);return r;}
try {
  let ready=false;
  for(let i=0;i<100;i++){try{const response=await fetch(base+'/api/health');if(response.ok){ready=true;break;}}catch{}await delay(100);}
  assert.ok(ready,`生产服务未就绪：${serverOutput}`);
  passed('Node production startup, migration replay and database readiness');
  const release=await call('/api/version');
  assert.equal(release.status,200);
  assert.equal(release.data.releaseId,process.env.RELEASE_ID||'development');
  assert.equal(release.data.apiCompatibility,1);
  assert.match(release.headers.get('cache-control'),/no-store/);
  const loginPage=await call('/login');
  assert.equal(loginPage.status,200);
  const assetPaths=[...new Set([...loginPage.data.matchAll(/(?:src|href)="([^"\s]*\/_next\/static\/[^"\s]+)"/g)].map(match=>match[1].replaceAll('&amp;','&')))];
  assert.ok(assetPaths.some(path=>path.includes('.js')),'Built page must reference a JavaScript bundle');
  assert.ok(assetPaths.some(path=>path.includes('.css')),'Built page must reference a stylesheet');
  for(const path of assetPaths.slice(0,6)){
    if(process.env.RELEASE_ID && process.env.RELEASE_ID!=='development')assert.ok(path.startsWith(`/releases/${process.env.RELEASE_ID}/`),'Assets must belong to the HTML release');
    const asset=await fetch(new URL(path,base));
    assert.equal(asset.status,200,`Static release asset failed: ${path}`);
    assert.doesNotMatch(asset.headers.get('content-type')||'',/text\/html/);
    await asset.body?.cancel();
  }
  passed('Public no-cache release metadata and versioned JavaScript/CSS delivery');
  const anonymous=await call('/api/warehouse?mode=live',{headers:{'oai-authenticated-user-id':'forged','oai-authenticated-user-name':'forged'}});
  assert.equal(anonymous.status,401);
  const home=await call('/');assert.equal(home.status,307);assert.match(home.headers.get('location'),/\/login$/);
  passed('Anonymous access and platform-header impersonation are rejected');
  let result=await login('http_admin',adminPassword);
  const adminCookie=result.cookie;
  result=await call('/',{cookie:adminCookie});assert.equal(result.status,200);assert.match(result.data,/员工管理/);
  result=await call('/api/users',{cookie:adminCookie,body:{username:'http_operator',displayName:'验收操作员',password:tempPassword,role:'operator'}});assert.equal(result.status,201);
  const operatorId=result.data.user.id;
  result=await login('http_operator',tempPassword);let operatorCookie=result.cookie;
  assert.equal(result.data.redirect,'/change-password');
  result=await call('/',{cookie:operatorCookie});assert.equal(result.status,307);assert.match(result.headers.get('location'),/\/change-password$/);
  result=await call('/api/warehouse?mode=live',{cookie:operatorCookie});assert.equal(result.status,403);
  result=await call('/api/auth/change-password',{cookie:operatorCookie,body:{currentPassword:tempPassword,newPassword:staffPassword}});assert.equal(result.status,200);
  assert.equal((await call('/api/auth/me',{cookie:operatorCookie})).status,401);
  operatorCookie=(await login('http_operator',staffPassword)).cookie;
  passed('Employee provisioning, required password change and old-session revocation');
  result=await call('/api/users',{cookie:adminCookie,body:{username:'http_viewer',displayName:'验收只读员',password:tempPassword,role:'viewer'}});assert.equal(result.status,201);
  const viewerId=result.data.user.id;
  let viewerCookie=(await login('http_viewer',tempPassword)).cookie;
  result=await call('/api/auth/change-password',{cookie:viewerCookie,body:{currentPassword:tempPassword,newPassword:staffPassword}});assert.equal(result.status,200);
  viewerCookie=(await login('http_viewer',staffPassword)).cookie;
  result=await call('/',{cookie:viewerCookie});assert.equal(result.status,200);assert.doesNotMatch(result.data,/>员工管理</);
  assert.equal((await call('/admin',{cookie:viewerCookie})).status,307);
  assert.equal((await call('/api/users',{cookie:viewerCookie})).status,403);
  assert.equal((await call('/api/warehouse',{cookie:viewerCookie,body:{mode:'live',action:'seedDemo'}})).status,403);
  assert.equal((await call('/api/warehouse?mode=live&export=backup',{cookie:viewerCookie})).status,403);
  passed('Viewer page, warehouse mutation, employee list and complete-data export permissions');
  result=await call('/api/warehouse',{cookie:adminCookie,requestOrigin:'https://other.example',body:{mode:'live',action:'saveProduct',product:{sku:'wrong-origin',name:'不应写入'}}});assert.equal(result.status,403);
  passed('Cross-origin writes are rejected before data changes');
  result=await call('/api/warehouse',{cookie:operatorCookie,body:{mode:'live',action:'saveProduct',product:{sku:'HTTP-SHIRT-BLACK-M',name:'验收黑色短袖',color:'黑色',size:'M',minStock:3}}});assert.equal(result.status,200);
  result=await call('/api/warehouse',{cookie:operatorCookie,body:{mode:'live',action:'saveLocation',location:{code:'HTTP-A-01',name:'验收库位',kind:'storage'}}});assert.equal(result.status,200);
  let snapshot=(await call('/api/warehouse?mode=live',{cookie:adminCookie})).data;
  const productId=snapshot.products[0].id,locationId=snapshot.locations[0].id;
  const receipt={mode:'live',action:'postDocument',type:'receipt',reason:'验收入库',reference:'HTTP-001',requestId:randomUUID(),lines:[{productId,locationId,quantity:10}]};
  result=await call('/api/warehouse',{cookie:operatorCookie,body:receipt});assert.equal(result.status,200);
  const repeat=await call('/api/warehouse',{cookie:operatorCookie,body:receipt});assert.equal(repeat.status,200);
  snapshot=(await call('/api/warehouse?mode=live',{cookie:viewerCookie})).data;
  assert.equal(snapshot.stats.totalUnits,10);assert.equal(snapshot.stats.documentCount,1);
  assert.equal(snapshot.documents[0].actor,'验收操作员');assert.equal(snapshot.documents[0].actorId,operatorId);
  const mine=(await call('/api/warehouse?mode=live',{cookie:adminCookie})).data;
  assert.deepEqual(mine.stock,snapshot.stock);
  passed('Admin/operator/viewer share stock, stable actor attribution and duplicate-click idempotency');
  result=await call('/api/warehouse?mode=live&export=stock',{cookie:viewerCookie});assert.equal(result.status,200);assert.match(result.headers.get('content-disposition'),/attachment/);assert.match(result.data,/HTTP-SHIRT-BLACK-M/);
  result=await call('/api/warehouse?mode=live&export=backup',{cookie:adminCookie});assert.equal(result.status,200);assert.ok(!('users' in result.data));assert.ok(!('sessions' in result.data));
  passed('CSV downloads and inventory-only JSON export');
  result=await call('/api/users/'+viewerId,{method:'PATCH',cookie:adminCookie,body:{active:false}});assert.equal(result.status,200);
  assert.equal((await call('/api/warehouse?mode=live',{cookie:viewerCookie})).status,401);
  result=await call('/api/users/'+admin.id,{method:'PATCH',cookie:adminCookie,body:{role:'viewer'}});assert.equal(result.status,409);
  passed('Disabled accounts lose access; the last administrator cannot be removed');
  result=await call('/api/auth/logout',{cookie:operatorCookie,body:{}});assert.equal(result.status,200);
  assert.equal((await call('/api/warehouse?mode=live',{cookie:operatorCookie})).status,401);
  passed('Logout revokes the server session');
  console.log(`Production HTTP acceptance: ${checks} groups passed.`);
} finally {
  server.kill('SIGTERM');
  await new Promise(resolve=>{server.once('exit',resolve);setTimeout(resolve,5000).unref();});
  await closePool();
}
