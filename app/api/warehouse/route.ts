import { getPool } from '../../../lib/db.mjs';
import { requireUser, verifyWriteRequest } from '../../../lib/server-auth';
import { readJsonBody } from '../../../lib/http.mjs';
import { WarehouseError, getSnapshot, upsertProducts, upsertLocation, setActive, postDocument, getHistory, exportData, seedDemo } from '../../../lib/warehouse.mjs';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
const headers = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
const json = (data: unknown,status=200) => Response.json(data,{status,headers});

async function context(mode:unknown,write=false){
  const user=await requireUser(write?{roles:['admin','operator']}:{});
  if(mode!=='live'&&mode!=='demo')throw new WarehouseError('请选择正式仓库或演示仓库。');
  return {db:getPool(),scope:user.warehouseId+':'+mode,user};
}
function errorResponse(error:unknown){
  if(error instanceof Error && 'status' in error && typeof error.status==='number' && error.status>=400 && error.status<500){
    return json({error:error.message,code:'code' in error?error.code:undefined},error.status);
  }
  console.error('warehouse-api-failed', {code:error instanceof Error && 'code' in error?error.code:'unknown'});
  return json({error:'操作未完成，请稍后刷新重试。'},500);
}
function csvCell(value:unknown){
  let text=String(value??'');
  if(typeof value==='string'&&/^[=+@\-\t\r]/.test(text))text="'"+text;
  return '"'+text.replaceAll('"','""')+'"';
}
const csvColumns:Record<string,[string,string][]>= {
  products:[['商家编码','sku'],['商品名称','name'],['款号','style'],['颜色','color'],['尺码','size'],['预警数量','minStock'],['条码','barcode'],['启用状态','active']],
  stock:[['商家编码','sku'],['商品名称','name'],['款号','style'],['颜色','color'],['尺码','size'],['库位','locationCode'],['库位名称','locationName'],['库位类型','kind'],['现存数量','quantity']],
  ledger:[['单据号','documentNumber'],['业务类型','type'],['商家编码','sku'],['商品名称','name'],['颜色','color'],['尺码','size'],['库位','locationCode'],['变动数量','delta'],['结存数量','balanceAfter'],['业务原因','reason'],['操作人','actor'],['时间','createdAt']],
};
export async function GET(request:Request){
  try {
    const params=new URL(request.url).searchParams,mode=params.get('mode')??'live';
    const {db,scope,user}=await context(mode),exportType=params.get('export');
    if(exportType){
      if(exportType==='backup'&&user.role!=='admin')throw new WarehouseError('只有管理员可以导出完整仓库数据。',403);
      const data=await exportData(db,scope,exportType);
      const date=new Date().toISOString().slice(0,10);
      if(exportType==='backup')return new Response(JSON.stringify(data,null,2),{headers:{...headers,'Content-Type':'application/json; charset=utf-8','Content-Disposition':`attachment; filename="cangxu-${mode}-backup-${date}.json"`}});
      const columns=csvColumns[exportType];
      if(!columns||!Array.isArray(data))throw new WarehouseError('导出类型无效。');
      const text='\uFEFF'+[columns.map(([label])=>csvCell(label)).join(','),...data.map((r:Record<string,unknown>)=>columns.map(([,key])=>csvCell(r[key])).join(','))].join('\r\n');
      return new Response(text,{headers:{...headers,'Content-Type':'text/csv; charset=utf-8','Content-Disposition':`attachment; filename="cangxu-${mode}-${exportType}-${date}.csv"`}});
    }
    const view=params.get('view');
    if(view==='ledger'||view==='documents')return json(await getHistory(db,scope,{view,q:params.get('q')??'',type:params.get('type')??'',offset:Number(params.get('offset')??0),limit:Number(params.get('limit')??50)}));
    return json(await getSnapshot(db,scope,mode));
  }catch(error){return errorResponse(error);}
}
export async function POST(request:Request){
  try {
    verifyWriteRequest(request);
    const user=await requireUser({roles:['admin','operator']});
    const body=await readJsonBody(request,2000000);
    const mode=body.mode;
    if(mode!=='live'&&mode!=='demo')throw new WarehouseError('请选择正式仓库或演示仓库。');
    const db=getPool(),scope=user.warehouseId+':'+mode;
    const actor={id:user.id,displayName:user.displayName};
    switch(body.action){
      case 'saveProduct':return json(await upsertProducts(db,scope,[body.product],{single:true}));
      case 'importProducts':return json(await upsertProducts(db,scope,body.products));
      case 'saveLocation':return json(await upsertLocation(db,scope,body.location));
      case 'setProductActive':return json(await setActive(db,scope,'product',body.id,body.active));
      case 'setLocationActive':return json(await setActive(db,scope,'location',body.id,body.active));
      case 'postDocument':return json(await postDocument(db,scope,actor,body));
      case 'seedDemo':return json(await seedDemo(db,scope,actor));
      default:throw new WarehouseError('操作类型无效。');
    }
  }catch(error){return errorResponse(error);}
}
