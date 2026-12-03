import { randomBytes } from 'node:crypto';
import { readFile, writeFile, rename, chmod } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';

const originalArgs=process.argv.slice(2);
const args=[];
let requestedPort;
for(let index=0;index<originalArgs.length;index++){
  if(originalArgs[index]==='--port'){
    if(requestedPort!==undefined || index+1>=originalArgs.length)throw new Error('--port 需要一个端口号，且只能填写一次。');
    requestedPort=originalArgs[++index];
  }else args.push(originalArgs[index]);
}
const existing=await readFile('.env','utf8').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
const values=Object.fromEntries(existing.split(/\r?\n/).filter(line=>/^[A-Z_]+=/.test(line)).map(line=>{const at=line.indexOf('=');return [line.slice(0,at),line.slice(at+1)];}));
if(existing && !originalArgs.length){ console.log('已有配置已保留。改为域名访问可运行：./wms configure --https wms.example.com'); process.exit(0); }
const portText=requestedPort??values.APP_PORT??'3000';
if(!/^[1-9][0-9]{3,4}$/.test(portText)||Number(portText)<1024||Number(portText)>65535)throw new Error('应用本机端口须为 1024–65535 的整数，例如 --port 3100。');
const appPort=Number(portText);

let mode,domain='';
if(args[0]==='--https' && args.length===2){mode='https';domain=args[1];}
else if(args[0]==='--proxy' && args.length===2){mode='proxy';domain=args[1];}
else if(args[0]==='--local' && args.length===1){mode='local';}
else if(args.length){throw new Error('参数：--local，或 --https wms.example.com，或 --proxy wms.example.com；可追加 --port 3100。');}
else if(requestedPort!==undefined){mode=values.DEPLOY_MODE||'local';domain=values.DOMAIN||'';}
else {
  if(!process.stdin.isTTY)throw new Error('请使用交互终端，或明确传入 --local / --https 域名。');
  const input=createInterface({input:process.stdin,output:process.stdout});
  console.log('1. 先在本机/SSH 隧道预演（可稍后填写域名）\n2. 使用域名，由本系统提供 HTTPS\n3. 使用服务器上已有的 HTTPS 反向代理');
  const answer=(await input.question('请选择 [1]：')).trim()||'1';
  mode=({1:'local',2:'https',3:'proxy'})[answer];
  if(!mode){input.close();throw new Error('请选择 1、2 或 3。');}
  if(mode!=='local')domain=(await input.question('仓库系统域名（例如 wms.example.com，不含 https://）：')).trim();
  input.close();
}
if(!['local','https','proxy'].includes(mode))throw new Error('现有部署模式无效，请明确指定 --local、--https 域名或 --proxy 域名。');
domain=domain.trim().toLowerCase();
if(mode!=='local' && (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)))throw new Error('请填写有效的域名，不含端口、路径、IP 地址或 https://。');
if(existing && (!/^[a-f0-9]{64}$/.test(values.DB_ADMIN_PASSWORD||'') || !/^[a-f0-9]{64}$/.test(values.DB_APP_PASSWORD||'')))throw new Error('现有数据库密码不是本配置工具生成的格式。请保留 .env 并由维护人员检查，工具不会覆盖密码。');
const adminPassword=values.DB_ADMIN_PASSWORD||randomBytes(32).toString('hex');
const appPassword=values.DB_APP_PASSWORD||randomBytes(32).toString('hex');
const origin=mode==='local'?`http://localhost:${appPort}`:`https://${domain}`;
const output=`# 仓序服务器配置。包含数据库密码，请妥善保管，勿公开。\nDEPLOY_MODE=${mode}\nDOMAIN=${domain}\nAPP_PORT=${appPort}\nAPP_ORIGIN=${origin}\nALLOW_LOCAL_HTTP=${mode==='local'?'true':'false'}\nDB_ADMIN_PASSWORD=${adminPassword}\nDB_APP_PASSWORD=${appPassword}\n`;
const temporary=`.env.tmp-${process.pid}`;
await writeFile(temporary,output,{mode:0o600,flag:'wx'});
await rename(temporary,'.env');
await chmod('.env',0o600);
console.log(`配置已保存。访问地址：${origin}`);
console.log(existing?'数据库密码已保留；运行 ./wms up 应用新配置。':'随机数据库密码已生成；下一步运行 ./wms up。');
if(mode==='local')console.log(`本机预演通过 localhost:${appPort} 访问；远程服务器请使用 README 中的 SSH 隧道。`);
if(mode==='https')console.log('启动前请确认域名指向本机，80/443 端口可用；已有网站占用端口时请改用 --proxy。');
if(mode==='proxy')console.log(`请让现有 HTTPS 反向代理转发到 127.0.0.1:${appPort}。`);
