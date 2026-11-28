import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createAdminHandler} from '../lib/admin-route.js';
import {TaskHistory} from '../lib/task-history.js';

const SECRET='host-private-secret-which-client-never-sees';
const PNG_1X1=Buffer.from([
  137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1,8,6,0,0,0,31,21,196,137,
  0,0,0,10,73,68,65,84,120,156,99,0,1,0,0,5,0,1,13,10,45,180,0,0,0,0,73,69,78,68,174,66,96,130
]);
const GIF_1X1=Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;','binary');
const TINY_PNG_B64=PNG_1X1.toString('base64');

function deferred(){
  let resolve,reject;
  const promise=new Promise((res,rej)=>{resolve=res;reject=rej});
  return {promise,resolve,reject};
}

const flush=()=>new Promise(resolve=>setTimeout(resolve,0));

function loadPanel(globals={}){
  let cells=[];
  let refs=[];
  let cursor=0;
  let effects=[];
  const React={
    Fragment:'fragment',
    createElement:(type,props,...children)=>({type,props:props||{},children}),
    useState(initial){
      const i=cursor++;
      if(!(i in cells))cells[i]=typeof initial==='function'?initial():initial;
      return [cells[i],v=>{cells[i]=typeof v==='function'?v(cells[i]):v}];
    },
    useRef(value){
      const i=cursor++;
      if(!(i in refs))refs[i]={current:value};
      return refs[i];
    },
    useCallback(fn){return fn},
    useMemo(fn){return fn()},
    useEffect(fn,deps){effects.push({fn,deps})},
    useLayoutEffect(){},
  };
  let moduleExports=null;
  const source=fs.readFileSync(new URL('../lib/client.js',import.meta.url),'utf8');
  vm.runInNewContext(source,{URL,URLSearchParams,AbortController,setTimeout,clearTimeout,...globals,__ModuleLoader__:{load:({factory})=>{moduleExports=factory(id=>{if(id!=='react')throw Error('Missing '+id);return React})}}});
  const slots=[];
  moduleExports.apply({slots:{inject(_name,cb){return cb()},register(def,component){slots.push({def,component});return()=>{}}}});
  const root=slots.find(x=>x.def.name==='main').component;
  function render(){cursor=0;effects=[];return root()}
  function mount(){cells=[];refs=[];return render()}
  function flatten(node){
    if(node==null||node===false)return [];
    if(Array.isArray(node))return node.flatMap(flatten);
    if(typeof node==='string'||typeof node==='number')return [node];
    if(typeof node.type==='function')return flatten(node.type({...node.props,children:node.children}));
    return [node,...node.children.flatMap(flatten)];
  }
  function text(tree){return flatten(tree).map(x=>typeof x==='object'?'':x).join('')}
  function find(tree,predicate){return flatten(tree).find(x=>x&&typeof x==='object'&&predicate(x))}
  function findAll(tree,predicate){return flatten(tree).filter(x=>x&&typeof x==='object'&&predicate(x))}
  return {mount,render,flatten,text,find,findAll,effects:()=>effects};
}

function bridgeUiToHandler(handler){
  let reqSeq=0;
  let capturedPoll=null;
  let activeTaskId='';
  let activeCleanup=null;
  const ui=loadPanel({
    crypto:{randomUUID:()=>`ui-req-${++reqSeq}`},
    setInterval:()=>1,
    clearInterval:()=>{},
    setTimeout:(fn,ms)=>{
      if(ms===2000){capturedPoll=fn;return 1}
      return setTimeout(fn,ms);
    },
    clearTimeout:(id)=>{if(id!==1)clearTimeout(id)},
    fetch:async(_url,options)=>{
      return handler.route(new Request('http://localhost/api/chatgpt2api-native/manage',{method:'POST',headers:{'Content-Type':'application/json'},body:options.body}));
    }
  });
  async function runActivePolls(){
    ui.render();
    const effect=ui.effects().find(e=>Array.isArray(e.deps)&&e.deps.length===4&&typeof e.deps[0]==='string'&&e.deps[0]);
    if(!effect)return;
    const taskId=effect.deps[0];
    if(taskId===activeTaskId&&capturedPoll){
      const fn=capturedPoll;
      capturedPoll=null;
      await fn();
      for(let i=0;i<20;i++)await flush();
      return;
    }
    if(taskId!==activeTaskId){
      activeCleanup?.();
      activeCleanup=null;
      capturedPoll=null;
      activeTaskId=taskId;
      activeCleanup=effect.fn();
      for(let i=0;i<20&&!capturedPoll;i++)await flush();
      await flush();await flush();
    }
  }
  return {ui,runActivePolls};
}

test('1. parameter validation rejects invalid image counts and gif count > 1 with HTTP 400',async()=>{
  let calls=0;
  const handler=createAdminHandler({
    baseUrl:'http://127.0.0.1:38650',
    secret:SECRET,
    fetcher:async()=>{calls++;return Response.json({data:[{b64_json:TINY_PNG_B64}]})}
  });
  let idSeq=0;
  const post=(type,params)=>handler.execute({
    path:'/local/tasks',
    method:'POST',
    body:{type,params:{model:'gpt-image-2',prompt:'一只橘猫',...(params||{})},requestId:`req-val-${++idSeq}`}
  });

  for(const bad of [0,-1,11,1.5,'abc','',true,false,null]){
    await assert.rejects(()=>post('image',{count:bad}),err=>err.status===400&&/1–10/.test(err.message));
  }
  for(const badGif of [0,2,true,'2','']){
    await assert.rejects(()=>post('gif',{model:'gpt-image-2.6',output_format:'gif',count:badGif}),err=>err.status===400&&/GIF 动图每次仅支持生成 1 个/.test(err.message));
  }
  assert.equal(calls,0,'rejected counts never trigger upstream calls');
});

test('2. multi-image edit sends complete reference images on every lane with n=1 and enforces integrity gate',async()=>{
  const seen=[];
  const history=new TaskHistory();
  const handler=createAdminHandler({
    baseUrl:'http://127.0.0.1:38650',
    secret:SECRET,
    taskHistory:history,
    fetcher:async(url,opts)=>{
      seen.push({path:new URL(url).pathname,body:JSON.parse(opts.body)});
      return Response.json({data:[{b64_json:TINY_PNG_B64}]});
    }
  });
  const refImg1={b64_json:TINY_PNG_B64,mime_type:'image/png'};
  const refImg2={b64_json:TINY_PNG_B64,mime_type:'image/png'};
  const submitted=await handler.execute({
    path:'/local/tasks',
    method:'POST',
    body:{type:'image',params:{model:'gpt-image-2',prompt:'合并两张参考图',count:2,images:[refImg1,refImg2]},requestId:'req-edit-two'}
  });
  await history.waitForIdle();
  const task=history.get(submitted.task.id);
  assert.equal(task.status,'succeeded');
  assert.equal(seen.length,2);
  for(const call of seen){
    assert.equal(call.path,'/v1/images/edits');
    assert.equal(call.body.n,1);
    assert.equal('count' in call.body,false);
    assert.equal(call.body.images.length,2);
    assert.equal(call.body.images[0].b64_json,TINY_PNG_B64);
    assert.equal(call.body.images[1].b64_json,TINY_PNG_B64);
  }

  // Integrity gate: simulate referenceFiles missing when referenceCount > 0 before runner executes
  let upstreamCount=0;
  const firstEntered=deferred(),releaseBlocker=deferred();
  const blockerHistory=new TaskHistory({concurrency:1});
  const gatedHandler=createAdminHandler({
    baseUrl:'http://127.0.0.1:38650',
    secret:SECRET,
    taskHistory:blockerHistory,
    fetcher:async(url)=>{
      if(new URL(url).pathname.startsWith('/v1/'))upstreamCount++;
      firstEntered.resolve();
      await releaseBlocker.promise;
      return Response.json({data:[{b64_json:TINY_PNG_B64}]});
    }
  });
  const first=await gatedHandler.execute({
    path:'/local/tasks',
    method:'POST',
    body:{type:'image',params:{model:'gpt-image-2',prompt:'占位排队',count:1},requestId:'req-hold-queue'}
  });
  const queued=await gatedHandler.execute({
    path:'/local/tasks',
    method:'POST',
    body:{type:'image',params:{model:'gpt-image-2',prompt:'缺失参考图测试',count:2,images:[refImg1,refImg2]},requestId:'req-corrupt-ref'}
  });
  await firstEntered.promise;
  // Drop referenceFiles while task is still queued (referenceCount stays 2)
  const qParams=blockerHistory.get(queued.task.id).params;
  blockerHistory.updateParams(queued.task.id,{...qParams,referenceFiles:[]});
  releaseBlocker.resolve();
  await blockerHistory.waitForIdle();
  const gatedResult=blockerHistory.get(queued.task.id);
  assert.equal(gatedResult.status,'failed');
  assert.match(gatedResult.error,/参考图片未完整保存/);
  assert.equal(upstreamCount,1,'only the placeholder job called upstream; corrupt edit made 0 calls');
  assert.ok(first.task.id);
});

test('3. controlled barrier verifies real concurrent lanes and live progressive gallery preview',async()=>{
  const lane1=deferred(),lane2=deferred();
  const arrivals=[];
  const history=new TaskHistory();
  const handler=createAdminHandler({
    baseUrl:'http://127.0.0.1:38650',
    secret:SECRET,
    taskHistory:history,
    fetcher:async(url)=>{
      const p=new URL(url).pathname;
      if(p==='/v1/images/generations'){
        const idx=arrivals.length;
        arrivals.push(idx);
        if(idx===0)await lane1.promise;
        else await lane2.promise;
        return Response.json({data:[{b64_json:TINY_PNG_B64}]});
      }
      if(p==='/v1/models')return Response.json({data:[{id:'gpt-image-2'}]});
      return Response.json({healthy:true,accounts:{total:10,active:10}});
    }
  });
  const {ui,runActivePolls}=bridgeUiToHandler(handler);
  ui.mount();
  const imgTab=ui.find(ui.render(),n=>n.type==='button'&&ui.text(n).includes('图片生成'));
  assert.ok(imgTab);imgTab.props.onClick();
  let tree=ui.render();
  const countSelect=ui.find(tree,n=>n.type==='select'&&n.props['aria-label']==='生成数量');
  assert.ok(countSelect,'生成数量 select exists');
  assert.equal(countSelect.children.length,10,'1 to 10 options');
  countSelect.props.onChange({target:{value:'2'}});
  tree=ui.render();
  const submitBtn=ui.find(tree,n=>n.type==='button'&&ui.text(n)==='并发生成 2 张图片');
  assert.ok(submitBtn);
  const genPromise=submitBtn.props.onClick();
  await flush();await flush();
  await genPromise;
  // Both lanes must arrive concurrently BEFORE either resolves!
  for(let i=0;i<20&&arrivals.length<2;i++)await flush();
  assert.equal(arrivals.length,2,'both lanes executed concurrently');

  // Unblock lane 1 while lane 2 remains blocked
  lane1.resolve();
  for(let i=0;i<20;i++)await flush();
  await runActivePolls();
  tree=ui.render();
  const imgsWhileRunning=ui.findAll(tree,n=>n.type==='img');
  assert.equal(imgsWhileRunning.length,1,'first image rendered progressively while lane 2 still blocked');
  const dl1=ui.find(tree,n=>n.type==='a'&&n.props.className==='c2a-download');
  assert.ok(dl1&&dl1.props.href.startsWith('data:image/png;base64,'));
  const runningSubmit=ui.find(tree,n=>n.type==='button'&&n.props.className.includes('primary')&&ui.text(n).includes('正在生成'));
  assert.ok(runningSubmit);
  assert.equal(runningSubmit.props.disabled,true,'submit button remains disabled while lane 2 runs');

  // Unblock lane 2
  lane2.resolve();
  await history.waitForIdle();
  await runActivePolls();
  tree=ui.render();
  assert.equal(ui.findAll(tree,n=>n.type==='img').length,2,'both images visible after completion');
  assert.equal(ui.findAll(tree,n=>n.type==='a'&&n.props.className==='c2a-download').length,2);
  const doneSubmit=ui.find(tree,n=>n.type==='button'&&ui.text(n)==='并发生成 2 张图片');
  assert.ok(doneSubmit);
  assert.equal(doneSubmit.props.disabled,false,'submit button unlocks after completion');
});

test('4. partial success (2/3) and progress persistence failure isolation (ENOSPC)',async()=>{
  let callIndex=0;
  const hPartial=new TaskHistory();
  const partialHandler=createAdminHandler({
    baseUrl:'http://127.0.0.1:38650',
    secret:SECRET,
    taskHistory:hPartial,
    fetcher:async()=>{
      const current=callIndex++;
      if(current===1)return new Response(JSON.stringify({detail:'server error'}),{status:500,headers:{'Content-Type':'application/json'}});
      return Response.json({data:[{b64_json:TINY_PNG_B64}]});
    }
  });
  const pSub=await partialHandler.execute({
    path:'/local/tasks',
    method:'POST',
    body:{type:'image',params:{model:'gpt-image-2',prompt:'三图测试',count:3},requestId:'req-partial-3'}
  });
  await hPartial.waitForIdle();
  const pTask=hPartial.get(pSub.task.id);
  assert.equal(pTask.status,'partial');
  assert.equal(pTask.result.files.length,2);
  assert.equal(pTask.result.count,2);
  assert.equal(pTask.result.requested,3);
  assert.equal(pTask.result.failed,1);
  assert.match(pTask.error,/已成功 2\/3 张，另有 1 张失败/);

  // 4b: updateProgress throws ENOSPC -> files remain intact and status is succeeded
  class EnospcProgressHistory extends TaskHistory{
    updateProgress(){
      const err=new Error('ENOSPC: no space left on device');
      err.code='ENOSPC';
      throw err;
    }
  }
  const hEnospc=new EnospcProgressHistory();
  const enospcHandler=createAdminHandler({
    baseUrl:'http://127.0.0.1:38650',
    secret:SECRET,
    taskHistory:hEnospc,
    fetcher:async()=>Response.json({data:[{b64_json:TINY_PNG_B64}]})
  });
  const eSub=await enospcHandler.execute({
    path:'/local/tasks',
    method:'POST',
    body:{type:'image',params:{model:'gpt-image-2',prompt:'进度磁盘满测试',count:2},requestId:'req-enospc-2'}
  });
  await hEnospc.waitForIdle();
  const eTask=hEnospc.get(eSub.task.id);
  assert.equal(eTask.status,'succeeded');
  assert.equal(eTask.result.files.length,2);
  assert.equal(eTask.result.failed,0);
  for(const f of eTask.result.files){
    const stored=hEnospc.file(f.id);
    assert.ok(stored.data.equals(PNG_1X1));
  }
});

test('5. single image and GIF render normally when task.progress is undefined or {}',async()=>{
  const h1='10000000-0000-4000-8000-0000000000a1';
  const f1='20000000-0000-4000-8000-0000000000b1';
  const h2='10000000-0000-4000-8000-0000000000a2';
  const f2='20000000-0000-4000-8000-0000000000b2';
  let currentMode='single-undef';
  const mockHandler={
    async route(req){
      const {path:p,method='GET'}=await req.json();
      if(p==='/local/tasks'&&method==='POST'){
        return Response.json({task:currentMode==='single-undef'
          ?{id:h1,type:'image',status:'running',params:{count:1}}
          :{id:h2,type:'gif',status:'running',params:{},progress:{}}});
      }
      if(p==='/local/tasks/'+h1){
        return Response.json({task:{id:h1,type:'image',status:'succeeded',params:{count:1},result:{files:[{id:f1,mimeType:'image/png',role:'result'}]}}});
      }
      if(p==='/local/tasks/'+h2){
        return Response.json({task:{id:h2,type:'gif',status:'succeeded',progress:{},result:{files:[{id:f2,mimeType:'image/gif',role:'result'}]}}});
      }
      if(p==='/local/task-files/'+f1)return Response.json({id:f1,mimeType:'image/png',b64_json:TINY_PNG_B64});
      if(p==='/local/task-files/'+f2)return Response.json({id:f2,mimeType:'image/gif',b64_json:GIF_1X1.toString('base64')});
      return Response.json({});
    }
  };
  const {ui,runActivePolls}=bridgeUiToHandler(mockHandler);
  ui.mount();
  ui.find(ui.render(),n=>n.type==='button'&&ui.text(n).includes('图片生成')).props.onClick();
  let tree=ui.render();
  await ui.find(tree,n=>n.type==='button'&&ui.text(n)==='生成一张图片').props.onClick();
  await flush();await runActivePolls();
  tree=ui.render();
  assert.ok(ui.find(tree,n=>n.type==='div'&&n.props.className==='c2a-result'));
  assert.equal(ui.find(tree,n=>n.type==='img').props.src,`data:image/png;base64,${TINY_PNG_B64}`);
  assert.equal(ui.find(tree,n=>n.type==='a'&&n.props.className==='c2a-download').props.download,'chatgpt2api-image.png');

  currentMode='gif-empty';
  const gifBox=ui.find(tree,n=>n.type==='input'&&n.props['aria-label']==='动图 GIF');
  gifBox.props.onChange({target:{checked:true}});
  tree=ui.render();
  await ui.find(tree,n=>n.type==='button'&&ui.text(n)==='生成 GIF 动画').props.onClick();
  await flush();await runActivePolls();
  tree=ui.render();
  assert.ok(ui.find(tree,n=>n.type==='div'&&n.props.className==='c2a-result'));
  assert.equal(ui.find(tree,n=>n.type==='a'&&n.props.className==='c2a-download').props.download,'chatgpt2api-image.gif');
});

test('6. per-file preview failure isolation for both multi-image gallery and single/GIF sole file',async()=>{
  const tid='10000000-0000-4000-8000-0000000000c1';
  const okId='20000000-0000-4000-8000-0000000000d1';
  const badId='20000000-0000-4000-8000-0000000000d2';
  let scenario='multi';
  const mockHandler={
    async route(req){
      const {path:p,method='GET'}=await req.json();
      if(p==='/local/tasks'&&method==='POST'){
        return Response.json({task:{id:tid,type:scenario==='gif'?'gif':'image',status:'running',params:{count:scenario==='multi'?2:1}}});
      }
      if(p==='/local/tasks/'+tid){
        if(scenario==='multi'){
          return Response.json({task:{id:tid,type:'image',status:'succeeded',params:{count:2},progress:{total:2,completed:2,succeeded:2,failed:0},result:{files:[{id:okId,mimeType:'image/png',role:'result'},{id:badId,mimeType:'image/png',role:'result'}]}}});
        }
        return Response.json({task:{id:tid,type:scenario==='gif'?'gif':'image',status:'succeeded',params:{count:1},result:{files:[{id:badId,mimeType:scenario==='gif'?'image/gif':'image/png',role:'result'}]}}});
      }
      if(p==='/local/task-files/'+okId)return Response.json({id:okId,mimeType:'image/png',b64_json:TINY_PNG_B64});
      if(p==='/local/task-files/'+badId)return Response.json({error:'预览文件已损坏'},{status:404});
      return Response.json({});
    }
  };
  const {ui,runActivePolls}=bridgeUiToHandler(mockHandler);
  ui.mount();
  ui.find(ui.render(),n=>n.type==='button'&&ui.text(n).includes('图片生成')).props.onClick();

  // 6a: Multi-image: 1 ok, 1 bad
  let tree=ui.render();
  ui.find(tree,n=>n.type==='select'&&n.props['aria-label']==='生成数量').props.onChange({target:{value:'2'}});
  tree=ui.render();
  await ui.find(tree,n=>n.type==='button'&&ui.text(n)==='并发生成 2 张图片').props.onClick();
  await flush();await runActivePolls();
  tree=ui.render();
  assert.equal(ui.findAll(tree,n=>n.type==='img').length,1);
  assert.equal(ui.findAll(tree,n=>n.type==='a'&&n.props.className==='c2a-download').length,1);
  assert.ok(ui.find(tree,n=>n.type==='div'&&n.props.className==='c2a-result-card-error'&&ui.text(n).includes('预览文件已损坏')));

  // 6b: Single image sole file fails
  scenario='single';
  ui.find(tree,n=>n.type==='select'&&n.props['aria-label']==='生成数量').props.onChange({target:{value:'1'}});
  tree=ui.render();
  await ui.find(tree,n=>n.type==='button'&&ui.text(n)==='生成一张图片').props.onClick();
  await flush();await runActivePolls();
  tree=ui.render();
  assert.equal(ui.findAll(tree,n=>n.type==='img').length,0,'broken single image must not render <img>');
  assert.equal(ui.findAll(tree,n=>n.type==='a'&&n.props.className==='c2a-download').length,0,'broken single image must not render download link');
  assert.ok(ui.find(tree,n=>n.type==='div'&&n.props.className==='c2a-result-card-error'&&n.props.role==='alert'&&ui.text(n).includes('预览文件已损坏')));
  assert.equal(ui.find(tree,n=>n.type==='button'&&ui.text(n)==='生成一张图片').props.disabled,false,'submit button unlocked after file load failure');

  // 6c: GIF sole file fails
  scenario='gif';
  ui.find(tree,n=>n.type==='input'&&n.props['aria-label']==='动图 GIF').props.onChange({target:{checked:true}});
  tree=ui.render();
  await ui.find(tree,n=>n.type==='button'&&ui.text(n)==='生成 GIF 动画').props.onClick();
  await flush();await runActivePolls();
  tree=ui.render();
  assert.equal(ui.findAll(tree,n=>n.type==='img').length,0);
  assert.equal(ui.findAll(tree,n=>n.type==='a'&&n.props.className==='c2a-download').length,0);
  assert.ok(ui.find(tree,n=>n.type==='div'&&n.props.className==='c2a-result-card-error'&&n.props.role==='alert'));
  assert.equal(ui.find(tree,n=>n.type==='button'&&ui.text(n)==='生成 GIF 动画').props.disabled,false);
});
