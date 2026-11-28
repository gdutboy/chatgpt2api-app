import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const PNG_1_B64=Buffer.from([
  137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1,8,6,0,0,0,31,21,196,137,
  0,0,0,10,73,68,65,84,120,156,99,0,1,0,0,5,0,1,13,10,45,180,0,0,0,0,73,69,78,68,174,66,96,130
]).toString('base64');
const PNG_2_B64=Buffer.from([
  137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,2,0,0,0,2,8,6,0,0,0,114,182,13,2,
  0,0,0,11,73,68,65,84,120,156,99,96,0,2,0,0,10,0,3,234,207,183,246,0,0,0,0,73,69,78,68,174,66,96,130
]).toString('base64');
const CORRUPT_PNG_B64='bm90LWEtcmVhbC1wbmc=';
const DATA_1=`data:image/png;base64,${PNG_1_B64}`;
const DATA_2=`data:image/png;base64,${PNG_2_B64}`;
const DATA_CORRUPT=`data:image/png;base64,${CORRUPT_PNG_B64}`;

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
  let layoutEffects=[];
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
    useLayoutEffect(fn,deps){layoutEffects.push({fn,deps})},
  };
  let moduleExports=null;
  const source=fs.readFileSync(new URL('../lib/client.js',import.meta.url),'utf8');
  vm.runInNewContext(source,{URL,URLSearchParams,AbortController,setTimeout,clearTimeout,...globals,__ModuleLoader__:{load:({factory})=>{moduleExports=factory(id=>{if(id!=='react')throw Error('Missing '+id);return React})}}});
  const slots=[];
  moduleExports.apply({slots:{inject(_name,cb){return cb()},register(def,component){slots.push({def,component});return()=>{}}}});
  const root=slots.find(x=>x.def.name==='main').component;
  function render(){cursor=0;effects=[];layoutEffects=[];return root()}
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
  return {mount,render,flatten,text,find,findAll,effects:()=>effects,layoutEffects:()=>layoutEffects};
}

function createHarness(routeFn){
  let reqSeq=0;
  let capturedPoll=null;
  let activeTaskId='';
  let activeCleanup=null;
  const keyListeners=new Set();
  const ui=loadPanel({
    crypto:{randomUUID:()=>`req-lb-${++reqSeq}`},
    confirm:()=>true,
    setInterval:()=>1,
    clearInterval:()=>{},
    setTimeout:(fn,ms)=>{
      if(ms===2000){capturedPoll=fn;return 1}
      if(ms>=1000)return 1;
      return setTimeout(fn,ms);
    },
    clearTimeout:(id)=>{if(id!==1)clearTimeout(id)},
    window:{
      addEventListener(type,fn){if(type==='keydown')keyListeners.add(fn)},
      removeEventListener(type,fn){if(type==='keydown')keyListeners.delete(fn)}
    },
    fetch:async(_url,options)=>routeFn(JSON.parse(options.body))
  });
  async function runActivePolls(){
    ui.render();
    const effect=ui.effects().find(e=>Array.isArray(e.deps)&&e.deps.length===4&&typeof e.deps[0]==='string'&&e.deps[0]);
    if(!effect)return;
    const taskId=effect.deps[0];
    if(taskId===activeTaskId&&capturedPoll){
      const fn=capturedPoll;capturedPoll=null;await fn();
      for(let i=0;i<20;i++)await flush();
      return;
    }
    if(taskId!==activeTaskId){
      activeCleanup?.();activeCleanup=null;capturedPoll=null;activeTaskId=taskId;
      activeCleanup=effect.fn();
      for(let i=0;i<20&&!capturedPoll;i++)await flush();
      await flush();await flush();
    }
  }
  const lightbox=tree=>ui.find(tree,n=>n.type==='dialog'&&n.props.className==='c2a-lightbox');
  return {ui,runActivePolls,lightbox,keyListeners};
}

test('1 & 3 & 4. gallery click opens lightbox at clicked image, cycles prev/next, toggles zoom, and closes via button/onCancel',async()=>{
  const tid='10000000-0000-4000-8000-000000000101';
  const f1='20000000-0000-4000-8000-000000000101';
  const f2='20000000-0000-4000-8000-000000000102';
  const {ui,runActivePolls,lightbox}=createHarness(async req=>{
    if(req.path==='/local/tasks'&&req.method==='POST')return Response.json({task:{id:tid,type:'image',status:'running',params:{count:2}}});
    if(req.path==='/local/tasks/'+tid)return Response.json({task:{id:tid,type:'image',status:'succeeded',params:{count:2},progress:{total:2,completed:2,succeeded:2,failed:0},result:{files:[{id:f1,mimeType:'image/png',role:'result'},{id:f2,mimeType:'image/png',role:'result'}]}}});
    if(req.path==='/local/task-files/'+f1)return Response.json({id:f1,mimeType:'image/png',b64_json:PNG_1_B64});
    if(req.path==='/local/task-files/'+f2)return Response.json({id:f2,mimeType:'image/png',b64_json:PNG_2_B64});
    return Response.json({});
  });
  ui.mount();
  ui.find(ui.render(),n=>n.type==='button'&&ui.text(n).includes('图片生成')).props.onClick();
  let tree=ui.render();
  ui.find(tree,n=>n.type==='select'&&n.props['aria-label']==='生成数量').props.onChange({target:{value:'2'}});
  tree=ui.render();
  await ui.find(tree,n=>n.type==='button'&&ui.text(n)==='并发生成 2 张图片').props.onClick();
  await flush();await runActivePolls();
  tree=ui.render();

  const thumbs=ui.findAll(tree,n=>n.type==='button'&&n.props.className==='c2a-thumb-btn');
  assert.equal(thumbs.length,2);
  thumbs[1].props.onClick();
  tree=ui.render();
  let lb=lightbox(tree);
  assert.ok(lb,'lightbox opens on click');
  assert.match(ui.text(lb),/生成结果 2（2 \/ 2）/);
  assert.equal(ui.find(lb,n=>n.type==='img').props.src,DATA_2);

  // Zoom on & step to prev resets zoom
  ui.find(lb,n=>n.type==='button'&&ui.text(n)==='1:1 原图').props.onClick();
  tree=ui.render();lb=lightbox(tree);
  assert.match(ui.find(lb,n=>n.type==='img').props.className,/\bzoomed\b/);
  assert.ok(ui.find(lb,n=>n.type==='button'&&ui.text(n)==='适应窗口'));

  ui.find(lb,n=>n.type==='button'&&n.props['aria-label']==='上一张').props.onClick();
  tree=ui.render();lb=lightbox(tree);
  assert.match(ui.text(lb),/生成结果 1（1 \/ 2）/);
  assert.equal(ui.find(lb,n=>n.type==='img').props.src,DATA_1);
  assert.doesNotMatch(ui.find(lb,n=>n.type==='img').props.className,/\bzoomed\b/);

  // Close via button, reopen and close via onCancel
  ui.find(lb,n=>n.type==='button'&&n.props['aria-label']==='关闭大图预览').props.onClick();
  tree=ui.render();
  assert.equal(lightbox(tree),undefined);

  ui.findAll(tree,n=>n.type==='button'&&n.props.className==='c2a-thumb-btn')[0].props.onClick();
  tree=ui.render();lb=lightbox(tree);assert.ok(lb);
  let prevented=false,stopped=false;
  lb.props.onCancel({preventDefault:()=>{prevented=true},stopPropagation:()=>{stopped=true}});
  assert.equal(prevented&&stopped,true);
  tree=ui.render();
  assert.equal(lightbox(tree),undefined);
});

test('2. progressive generation updates an already-open lightbox live from 1 to 1/2',async()=>{
  const tid='10000000-0000-4000-8000-000000000102';
  const f1='20000000-0000-4000-8000-000000000103';
  const f2='20000000-0000-4000-8000-000000000104';
  let secondReady=false;
  const {ui,runActivePolls,lightbox}=createHarness(async req=>{
    if(req.path==='/local/tasks'&&req.method==='POST')return Response.json({task:{id:tid,type:'image',status:'running',params:{count:2}}});
    if(req.path==='/local/tasks/'+tid){
      if(!secondReady)return Response.json({task:{id:tid,type:'image',status:'running',params:{count:2},progress:{total:2,completed:1,succeeded:1,failed:0},files:[{id:f1,mimeType:'image/png',role:'result'}]}});
      return Response.json({task:{id:tid,type:'image',status:'succeeded',params:{count:2},progress:{total:2,completed:2,succeeded:2,failed:0},result:{files:[{id:f1,mimeType:'image/png',role:'result'},{id:f2,mimeType:'image/png',role:'result'}]}}});
    }
    if(req.path==='/local/task-files/'+f1)return Response.json({id:f1,mimeType:'image/png',b64_json:PNG_1_B64});
    if(req.path==='/local/task-files/'+f2)return Response.json({id:f2,mimeType:'image/png',b64_json:PNG_2_B64});
    return Response.json({});
  });
  ui.mount();
  ui.find(ui.render(),n=>n.type==='button'&&ui.text(n).includes('图片生成')).props.onClick();
  let tree=ui.render();
  ui.find(tree,n=>n.type==='select'&&n.props['aria-label']==='生成数量').props.onChange({target:{value:'2'}});
  tree=ui.render();
  await ui.find(tree,n=>n.type==='button'&&ui.text(n)==='并发生成 2 张图片').props.onClick();
  await flush();await runActivePolls();
  tree=ui.render();

  // Open lightbox while only image 1 is ready
  ui.find(tree,n=>n.type==='button'&&n.props.className==='c2a-thumb-btn').props.onClick();
  tree=ui.render();
  let lb=lightbox(tree);
  assert.ok(lb);
  assert.equal(ui.find(lb,n=>n.type==='button'&&n.props['aria-label']==='下一张'),undefined);

  // Image 2 finishes -> next poll updates already-open lightbox without closing it
  secondReady=true;
  await runActivePolls();
  tree=ui.render();
  lb=lightbox(tree);
  assert.ok(lb,'lightbox remains open across progressive update');
  assert.match(ui.text(lb),/生成结果 1（1 \/ 2）/);
  ui.find(lb,n=>n.type==='button'&&n.props['aria-label']==='下一张').props.onClick();
  tree=ui.render();lb=lightbox(tree);
  assert.match(ui.text(lb),/生成结果 2（2 \/ 2）/);
  assert.equal(ui.find(lb,n=>n.type==='img').props.src,DATA_2);
});

test('5. single image lightbox omits prev/next navigation buttons',async()=>{
  const tid='10000000-0000-4000-8000-000000000105';
  const f1='20000000-0000-4000-8000-000000000105';
  const {ui,runActivePolls,lightbox}=createHarness(async req=>{
    if(req.path==='/local/tasks'&&req.method==='POST')return Response.json({task:{id:tid,type:'image',status:'running',params:{count:1}}});
    if(req.path==='/local/tasks/'+tid)return Response.json({task:{id:tid,type:'image',status:'succeeded',params:{count:1},result:{files:[{id:f1,mimeType:'image/png',role:'result'}]}}});
    if(req.path==='/local/task-files/'+f1)return Response.json({id:f1,mimeType:'image/png',b64_json:PNG_1_B64});
    return Response.json({});
  });
  ui.mount();
  ui.find(ui.render(),n=>n.type==='button'&&ui.text(n).includes('图片生成')).props.onClick();
  let tree=ui.render();
  await ui.find(tree,n=>n.type==='button'&&ui.text(n)==='生成一张图片').props.onClick();
  await flush();await runActivePolls();
  tree=ui.render();
  ui.find(tree,n=>n.type==='button'&&n.props.className==='c2a-thumb-btn').props.onClick();
  tree=ui.render();
  const lb=lightbox(tree);
  assert.ok(lb);
  assert.equal(ui.find(lb,n=>n.type==='button'&&n.props['aria-label']==='上一张'),undefined);
  assert.equal(ui.find(lb,n=>n.type==='button'&&n.props['aria-label']==='下一张'),undefined);
  assert.equal(ui.find(lb,n=>n.type==='img').props.src,DATA_1);
});

test('6 & 8. history detail thumbnails open lightbox and pending retry transitions safely close old history lightbox',async()=>{
  const tOld='10000000-0000-4000-8000-000000000106';
  const tNew='10000000-0000-4000-8000-000000000107';
  const f1='20000000-0000-4000-8000-000000000106';
  const f2='20000000-0000-4000-8000-000000000107';
  const retryGate=deferred();
  const oldTask={id:tOld,type:'image',status:'partial',summary:'retry test',params:{model:'gpt-image-2',prompt:'cat',count:2},result:{files:[{id:f1,mimeType:'image/png',role:'result'},{id:f2,mimeType:'image/png',role:'result'}]},error:'partial error'};
  const nextTask={id:tNew,type:'image',status:'queued',summary:'retry test',params:{model:'gpt-image-2',prompt:'cat',count:2},result:null,error:''};
  const {ui,lightbox}=createHarness(async req=>{
    if(req.path.startsWith('/local/tasks?'))return Response.json({items:[oldTask],total:1,page:1,pageSize:10,pageCount:1});
    if(req.path===`/local/tasks/${tOld}/retry`&&req.method==='POST'){await retryGate.promise;return Response.json({task:nextTask})}
    if(req.path===`/local/tasks/${tOld}`)return Response.json({task:oldTask});
    if(req.path===`/local/tasks/${tNew}`)return Response.json({task:nextTask});
    if(req.path===`/local/task-files/${f1}`)return Response.json({id:f1,mimeType:'image/png',b64_json:PNG_1_B64});
    if(req.path===`/local/task-files/${f2}`)return Response.json({id:f2,mimeType:'image/png',b64_json:PNG_2_B64});
    return Response.json({});
  });
  ui.mount();
  ui.find(ui.render(),n=>n.type==='button'&&ui.text(n).includes('历史任务')).props.onClick();
  let tree=ui.render();
  const pollEff=ui.effects().find(e=>Array.isArray(e.deps)&&e.deps.length>2&&e.deps[0]==='history');
  assert.ok(pollEff);const stopHistoryPoll=pollEff.fn();
  try{
    for(let i=0;i<20;i++)await flush();
  tree=ui.render();
  ui.find(tree,n=>n.type==='button'&&ui.text(n)==='详情').props.onClick();
  for(let i=0;i<20;i++)await flush();
  tree=ui.render();

  const detailThumbs=ui.findAll(tree,n=>n.type==='button'&&n.props.className==='c2a-thumb-btn');
  assert.equal(detailThumbs.length,2);
  detailThumbs[0].props.onClick();
  tree=ui.render();
  assert.match(ui.text(lightbox(tree)),/生成结果 1（1 \/ 2）/);
  lightbox(tree).props.onCancel({preventDefault(){},stopPropagation(){}});
  tree=ui.render();
  assert.equal(lightbox(tree),undefined);

  // Start retry (blocked on retryGate), open lightbox on old task while waiting, then resolve retry
  const modal=ui.find(tree,n=>n.type==='dialog'&&n.props.className.includes('c2a-modal'));
  const retryPromise=ui.find(modal,n=>n.type==='button'&&ui.text(n)==='创建重试任务').props.onClick();
  await flush();
  tree=ui.render();
  ui.findAll(tree,n=>n.type==='button'&&n.props.className==='c2a-thumb-btn')[0].props.onClick();
  tree=ui.render();
  assert.ok(lightbox(tree),'user opened old history lightbox while retry pending');

  retryGate.resolve();
  await retryPromise;
  for(let i=0;i<20;i++)await flush();
  tree=ui.render();
  assert.equal(lightbox(tree),undefined,'stale history lightbox closed cleanly when openHistoryDetail switched to retried task');
  const nextModal=ui.find(tree,n=>n.type==='dialog'&&n.props.className.includes('c2a-modal'));
  assert.ok(nextModal&&ui.text(nextModal).includes(tNew),'new retried task detail opened without crashing');
  }finally{stopHistoryPoll?.()}
});

test('7. corrupted/non-decodable data URL handles onError in lightbox while missing URLs stay excluded',async()=>{
  const tid='10000000-0000-4000-8000-000000000108';
  const fBadUrl='20000000-0000-4000-8000-000000000108';
  const fCorrupt='20000000-0000-4000-8000-000000000109';
  const fGood='20000000-0000-4000-8000-000000000110';
  const {ui,runActivePolls,lightbox}=createHarness(async req=>{
    if(req.path==='/local/tasks'&&req.method==='POST')return Response.json({task:{id:tid,type:'image',status:'running',params:{count:3}}});
    if(req.path==='/local/tasks/'+tid)return Response.json({task:{id:tid,type:'image',status:'succeeded',params:{count:3},result:{files:[{id:fBadUrl,mimeType:'image/png',role:'result'},{id:fCorrupt,mimeType:'image/png',role:'result'},{id:fGood,mimeType:'image/png',role:'result'}]}}});
    if(req.path==='/local/task-files/'+fBadUrl)return Response.json({error:'missing'},{status:404});
    if(req.path==='/local/task-files/'+fCorrupt)return Response.json({id:fCorrupt,mimeType:'image/png',b64_json:CORRUPT_PNG_B64});
    if(req.path==='/local/task-files/'+fGood)return Response.json({id:fGood,mimeType:'image/png',b64_json:PNG_1_B64});
    return Response.json({});
  });
  ui.mount();
  ui.find(ui.render(),n=>n.type==='button'&&ui.text(n).includes('图片生成')).props.onClick();
  let tree=ui.render();
  ui.find(tree,n=>n.type==='select'&&n.props['aria-label']==='生成数量').props.onChange({target:{value:'3'}});
  tree=ui.render();
  await ui.find(tree,n=>n.type==='button'&&ui.text(n)==='并发生成 3 张图片').props.onClick();
  await flush();await runActivePolls();
  tree=ui.render();

  const thumbs=ui.findAll(tree,n=>n.type==='button'&&n.props.className==='c2a-thumb-btn');
  assert.equal(thumbs.length,2,'404 missing URL card renders no thumbnail button');

  // Open the non-empty-but-corrupt item and fire onError
  thumbs[0].props.onClick();
  tree=ui.render();
  let lb=lightbox(tree);
  assert.equal(ui.find(lb,n=>n.type==='img').props.src,DATA_CORRUPT);
  ui.find(lb,n=>n.type==='img').props.onError();
  tree=ui.render();lb=lightbox(tree);
  assert.equal(ui.find(lb,n=>n.type==='img'),undefined,'broken image replaced with alert');
  assert.ok(ui.find(lb,n=>n.type==='div'&&n.props.role==='alert'&&ui.text(n).includes('无法解码')));
  assert.equal(ui.find(lb,n=>n.type==='button'&&ui.text(n)==='1:1 原图').props.disabled,true);

  // Switch to the healthy image
  ui.find(lb,n=>n.type==='button'&&n.props['aria-label']==='下一张').props.onClick();
  tree=ui.render();lb=lightbox(tree);
  assert.equal(ui.find(lb,n=>n.type==='img').props.src,DATA_1);
  assert.equal(ui.find(lb,n=>n.type==='button'&&ui.text(n)==='1:1 原图').props.disabled,false);
});

test('9. missing id fallback stays consistent between thumbnails and resolver (single without id & leading missing url)',async()=>{
  // 9a: single image item missing id
  {
    const tid='10000000-0000-4000-8000-000000000109';
    const {ui,runActivePolls,lightbox}=createHarness(async req=>{
      if(req.path==='/local/tasks'&&req.method==='POST')return Response.json({task:{id:tid,type:'image',status:'running',params:{count:1}}});
      if(req.path==='/local/tasks/'+tid)return Response.json({task:{id:tid,type:'image',status:'succeeded',params:{count:1},result:{files:[{mimeType:'image/png',role:'result'}]}}});
      if(req.path==='/local/task-files/undefined')return Response.json({id:'',mimeType:'image/png',b64_json:PNG_1_B64});
      return Response.json({});
    });
    ui.mount();
    ui.find(ui.render(),n=>n.type==='button'&&ui.text(n).includes('图片生成')).props.onClick();
    let tree=ui.render();
    await ui.find(tree,n=>n.type==='button'&&ui.text(n)==='生成一张图片').props.onClick();
    await flush();await runActivePolls();
    tree=ui.render();
    const thumb=ui.find(tree,n=>n.type==='button'&&n.props.className==='c2a-thumb-btn');
    assert.ok(thumb,'single item without id renders thumbnail button');
    thumb.props.onClick();
    tree=ui.render();
    const lb=lightbox(tree);
    assert.ok(lb,'single item without id opens lightbox');
    assert.equal(ui.find(lb,n=>n.type==='img').props.src,DATA_1);
  }

  // 9b: gallery index 0 has no url, index 1 has no id but valid url
  {
    const tid='10000000-0000-4000-8000-000000000110';
    const {ui,runActivePolls,lightbox}=createHarness(async req=>{
      if(req.path==='/local/tasks'&&req.method==='POST')return Response.json({task:{id:tid,type:'image',status:'running',params:{count:2}}});
      if(req.path==='/local/tasks/'+tid)return Response.json({task:{id:tid,type:'image',status:'succeeded',params:{count:2},progress:{total:2,completed:2,succeeded:2,failed:0},result:{files:[{id:'missing-0',mimeType:'image/png',role:'result'},{mimeType:'image/png',role:'result'}]}}});
      if(req.path==='/local/task-files/missing-0')return Response.json({error:'missing'},{status:404});
      if(req.path==='/local/task-files/undefined')return Response.json({id:'',mimeType:'image/png',b64_json:PNG_2_B64});
      return Response.json({});
    });
    ui.mount();
    ui.find(ui.render(),n=>n.type==='button'&&ui.text(n).includes('图片生成')).props.onClick();
    let tree=ui.render();
    ui.find(tree,n=>n.type==='select'&&n.props['aria-label']==='生成数量').props.onChange({target:{value:'2'}});
    tree=ui.render();
    await ui.find(tree,n=>n.type==='button'&&ui.text(n)==='并发生成 2 张图片').props.onClick();
    await flush();await runActivePolls();
    tree=ui.render();
    const thumbs=ui.findAll(tree,n=>n.type==='button'&&n.props.className==='c2a-thumb-btn');
    assert.equal(thumbs.length,1);
    thumbs[0].props.onClick();
    tree=ui.render();
    const lb=lightbox(tree);
    assert.ok(lb,'gallery index-1 item without id opens lightbox despite leading missing-url item');
    assert.equal(ui.find(lb,n=>n.type==='img').props.src,DATA_2);
    assert.match(ui.text(lb),/生成结果 2/);
  }
});
