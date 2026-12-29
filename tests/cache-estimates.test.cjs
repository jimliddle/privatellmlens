const {test} = require('node:test');
const assert = require('node:assert/strict');
const {cacheApp} = require('./cache-app.cjs');
const MODEL = 'test';
const LLAMA = '__llamacpp__:test';
const first = [{role:'system',content:'Stable document. '.repeat(1000)}, {role:'user',content:'First?'}];
const next = [...first,{role:'assistant',content:'Answer.'},{role:'user',content:'Next?'}];
const stream = lines => new Response(lines.map(x => JSON.stringify(x)+'\n').join(''));
const success = () => stream([{message:{role:'assistant',content:'OK'}},{done:true,prompt_eval_count:4000,prompt_eval_duration:800e9}]);
const sse = () => new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"timings":{"prompt_n":10,"prompt_ms":100,"cache_n":4000}}\n\ndata: {"choices":[],"usage":{"prompt_tokens":4010}}\n\ndata: [DONE]\n\n');
function setup() {
  let chat = async () => success(), models = [{name:MODEL,context_length:16384}], props = {default_generation_settings:{n_ctx:8192},total_slots:1,model_path:'test'};
  const app = cacheApp(async (url,opts) => {
    if(String(url).endsWith('/api/ps')) return Response.json({models});
    if(String(url).endsWith('/props')) return props ? Response.json(props) : new Response('',{status:404});
    return chat(url,opts);
  });
  const call = app.call;
  const request = (messages=first, model=MODEL, extra={}, signal) => call('fetchOllamaChat',{requestContext:null,signal,body:JSON.stringify({model,messages,stream:true,options:{num_ctx:16384},...extra})});
  const read = (r, cb=()=>{}) => call('readOllamaStream',r,cb,null);
  const complete = async (...args) => read(await request(...args));
  const cost = (messages=next,model=MODEL,context=16384) => call('estimatePromptCost',model,messages,{num_ctx:context});
  const ps = () => call('refreshOllamaRunning');
  return {app,call,request,read,complete,cost,ps,chat:f=>chat=f,models:m=>models=m,props:p=>props=p};
}
test('successful terminal response alone establishes bounded possible reuse; warning stays cold', async()=>{
  const t=setup(); await t.ps(); t.call('rememberModelSpeed',MODEL,{promptTokens:4000,promptSeconds:800,cachedTokens:0},4000);
  const r=await t.request(); assert.equal(t.cost().reusedTokens,0);
  await t.read(r); const c=t.cost(); assert(c.reusedTokens>3500); assert(c.warmSeconds<c.seconds/4); assert.equal(c.seconds,c.totalTokens/5);
});
test('HTTP rejection and network failure clear an existing hint', async()=>{
  for(const f of [async()=>new Response('',{status:503}),async()=>{throw new TypeError('network')}]) {
    const t=setup();await t.ps();await t.complete();assert(t.cost().reusedTokens>0);t.chat(f);
    try{await t.request();}catch(e){assert.equal(e.message,'network');} assert.equal(t.cost().reusedTokens,0);
  }
});
test('truncated, malformed, explicit-error and terminal-only NDJSON never establish a hint',async()=>{
  for(const r of [stream([{message:{content:'partial'}}]),new Response('{bad\n'),stream([{error:'failed'}]),stream([{done:true}])]){
    const t=setup();await t.ps();t.chat(async()=>r);await assert.rejects(t.complete());assert.equal(t.cost().reusedTokens,0);
  }
});
test('cancellation before headers, after headers, and after first chunk cannot establish a hint',async()=>{
  for(const mode of ['before','headers','chunk']){
    const t=setup(); await t.ps(); const ac=new AbortController();
    if(mode==='before'){t.chat(async()=>{ac.abort();throw new DOMException('Aborted','AbortError')});await assert.rejects(t.request(first,MODEL,{},ac.signal));}
    else { const r=await t.request(first,MODEL,{},ac.signal); if(mode==='headers')ac.abort(); await assert.rejects(t.read(r,()=>{if(mode==='chunk') ac.abort();}),{name:'AbortError'}); }
    assert.equal(t.cost().reusedTokens,0);
  }
});
test('overlap in either completion order cannot publish a hint',async()=>{
  for(const reverse of [false,true]){const t=setup();await t.ps();const one=await t.request(),two=await t.request(next);for(const r of reverse?[two,one]:[one,two])await t.read(r);assert.equal(t.cost().reusedTokens,0);}
});
test('context and endpoint changes partition timing and invalidate hints',async()=>{
  const t=setup();await t.ps();await t.complete();const k=t.call('modelSpeedKey',MODEL,16384);assert.notEqual(k,t.call('modelSpeedKey',MODEL,8192));assert.equal(t.cost(next,MODEL,8192).reusedTokens,0);
  t.call('setModelContext','8192');assert.equal(t.cost().reusedTokens,0);t.app.run('OLLAMA_ENDPOINT="http://localhost:11999/api/chat"');assert.notEqual(k,t.call('modelSpeedKey',MODEL,16384));
});
test('unloaded, wrong-context, missing and stale status, expiry and disconnect suppress hints',async()=>{
  for(const mods of [[],[{name:MODEL,context_length:8192}],[{name:MODEL}],null]){
    const t=setup();await t.ps();await t.complete();t.models(mods);await t.ps();assert.equal(t.cost().reusedTokens,0);
  }
  const t=setup();await t.ps();await t.complete();t.app.run('ollamaRunningAt -= 11000');assert.equal(t.cost().reusedTokens,0);await t.ps();t.app.run('promptCacheStates.get(OLLAMA_ENDPOINT).last.at -= 61000');assert.equal(t.cost().reusedTokens,0);
});
test('utility fallback, tools, images and overflow cannot publish cache hints',async()=>{
  for(const extra of [{tools:[{}]},{messages:[{role:'user',content:'image',images:['abc']}]},{messages:[{role:'system',content:'x'.repeat(70000)}]},{stream:false,options:{num_ctx:16384,num_predict:5}}]){
    const t=setup();await t.ps();await t.complete();
    if(extra.stream===false){let calls=0;t.chat(async()=>++calls===1?new Response('',{status:400}):Response.json({message:{content:'utility'},done:true}));await t.request(first,MODEL,extra);assert.equal(calls,2);}
    else await t.complete(first,MODEL,extra);
    assert.equal(t.cost().reusedTokens,0);
  }
});
test('llama.cpp uses observed server context and proper SSE termination; usage does not replace evaluated tokens',async()=>{
  const t=setup();t.chat(async()=>sse());await t.call('refreshLlamaContext',LLAMA);
  const k=t.call('modelSpeedKey',LLAMA,16384);assert.equal(k,t.call('modelSpeedKey',LLAMA,32768));assert.equal(JSON.parse(k)[3],8192);
  let stats={};await t.read(await t.request(first,LLAMA),x=>Object.assign(stats,t.call('readGenerationStats',x)));assert.equal(stats.promptTokens,10);assert.equal(stats.totalPromptTokens,4010);assert.equal(stats.cachedTokens,4000);assert(t.cost(next,LLAMA).reusedTokens>0);
  t.props({default_generation_settings:{n_ctx:16384},total_slots:1});await t.call('refreshLlamaContext',LLAMA);assert.notEqual(k,t.call('modelSpeedKey',LLAMA,16384));assert.equal(t.cost(next,LLAMA).reusedTokens,0);
});
test('llama.cpp unknown or multiple slots suppress hints; incomplete SSE is rejected',async()=>{
  for(const props of [null,{default_generation_settings:{n_ctx:8192},total_slots:2}]){const t=setup();t.props(props);await t.call('refreshLlamaContext',LLAMA);t.chat(async()=>sse());await t.complete(first,LLAMA);assert.equal(t.cost(next,LLAMA).reusedTokens,0);}
  for(const body of ['data: [DONE]\n\n','data: {"choices":[{"delta":{"content":"ok"}}]}\n\n','data: {"error":"bad"}\n\n']){const t=setup();await t.call('refreshLlamaContext',LLAMA);t.chat(async()=>new Response(body));await assert.rejects(t.complete(first,LLAMA));assert.equal(t.cost(next,LLAMA).reusedTokens,0);}
});
test('only cold evidence raises rates; cache telemetry overrides assumptions and old keys are ignored',()=>{
  const t=setup(), get=()=>t.call('getModelSpeed',MODEL);
  t.app.storage.set('modelSpeeds',JSON.stringify({'test':{read:9999}}));
  t.call('rememberModelSpeed',MODEL,{promptTokens:4000,promptSeconds:1},4000);assert.equal(get(),null);
  t.call('rememberModelSpeed',MODEL,{promptTokens:4000,promptSeconds:800,cachedTokens:0},4000);assert.equal(get().read,5);
  t.call('rememberModelSpeed',MODEL,{promptTokens:4000,promptSeconds:1,cachedTokens:3000},4000,false,undefined,true);assert.equal(get().read,5);
  t.call('rememberModelSpeed',MODEL,{promptTokens:4000,promptSeconds:1000},4000);assert.equal(get().read,4);
  assert.equal(t.call('describePromptReuse',{totalTokens:4000,reusedTokens:3800,readSpeed:5},{promptSeconds:2,cachedTokens:0}),null);
});
