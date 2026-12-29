#!/usr/bin/env node
// Real, opt-in local inference timings using the same transport and estimation
// functions as index.html. No models are downloaded, unloaded or reconfigured.
const {parseArgs} = require('node:util');
const {randomUUID} = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {cacheApp} = require('../tests/cache-app.cjs');
const {values:v} = parseArgs({options:{
  backend:{type:'string'}, model:{type:'string'}, url:{type:'string'}, context:{type:'string',default:'8192'},
  'next-context':{type:'string',default:'16384'}, rows:{type:'string',default:'200'},
  'timeout-ms':{type:'string',default:'1200000'}, help:{type:'boolean'}
}});
if(v.help || !v.backend || !v.model){
  console.log('Usage: node tools/cache-timing.cjs --backend ollama|llama --model MODEL [--url http://127.0.0.1:PORT] [--context 8192] [--next-context 16384] [--rows 200] [--timeout-ms 1200000]');
  process.exit(v.help?0:2);
}
if(!['ollama','llama'].includes(v.backend))throw new Error('Invalid backend');
const llama=v.backend==='llama', base=new URL(v.url|| (llama?'http://127.0.0.1:8080':'http://127.0.0.1:11434'));
if(!['localhost','127.0.0.1','[::1]'].includes(base.hostname)||!['http:','https:'].includes(base.protocol)||base.username||base.password||base.pathname!=='/'||base.search||base.hash)throw new Error('Use a loopback HTTP(S) origin only');
const numeric=(name,min,max)=>{const n=Number(v[name]);if(!Number.isSafeInteger(n)||n<min||n>max)throw new Error('Invalid '+name);return n;};
const context=numeric('context',1024,262144), nextContext=numeric('next-context',1024,262144), rows=numeric('rows',1,5000), timeout=numeric('timeout-ms',100,3600000);
const model=llama?'__llamacpp__:'+v.model:v.model;
const app=cacheApp((url,options)=>fetch(url,{...options,redirect:'error'}));
app.ctx.base=base.origin;
app.run('OLLAMA_ENDPOINT=base+"/api/chat"; OLLAMA_TAGS=base+"/api/tags";');
// The production llama.cpp endpoint is const. Route it only in the injected
// transport, keeping app state and estimates on the same logical endpoint.
app.ctx.fetch=(url,options)=>{
  const u=new URL(url);return fetch(new URL(u.pathname+u.search,base),{...options,redirect:'error'});
};
const call=app.call;
const refresh=()=>llama?call('refreshLlamaContext',model):call('refreshOllamaRunning');
const nonce=randomUUID();
const doc='Validation run '+nonce+'\n'+Array.from({length:rows},(_,i)=>'Record '+i+': Sample policy describes delivery windows, inventory, and review dates.').join('\n');
const prompt=q=>[{role:'system',content:'Answer briefly based on these synthetic records.\n'+doc},{role:'user',content:q}];
const rounded=n=>n==null?null:Math.round(n);
async function trial(label,messages,ctx,{abort=false,invalid=false}={}){
  await refresh();
  const cost=call('estimatePromptCost',model,messages,{num_ctx:ctx});
  const start=performance.now(), ac=new AbortController();
  const timer=setTimeout(()=>ac.abort(),abort?50:timeout);
  let headers=null, first=null, answer=null, stats={}, status=null, error=null, complete=false;
  try {
    const req=await call('fetchOllamaChat',{requestContext:null,signal:ac.signal,method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({model:invalid&&!llama?'missing-validation-model-'+nonce:model,stream:true,
        messages:invalid&&llama?[]:messages,options:{num_ctx:ctx,num_predict:32,temperature:0}})});
    status=req.status; headers=performance.now()-start;
    if(!req.ok){await req.body?.cancel();throw new Error('HTTP '+status);}
    await call('readOllamaStream',req,msg=>{
      Object.assign(stats,call('readGenerationStats',msg)||{});
      if(first===null&&(msg.message?.content||msg.message?.thinking))first=performance.now()-start;
      if(answer===null&&msg.message?.content)answer=performance.now()-start;
    },null);
    complete=!ac.signal.aborted;
    if(complete)call('rememberModelSpeed',model,stats,cost.estimatedTokens,cost.reusedTokens>=200,cost.key,cost.coldKnown);
  }catch(e){error=ac.signal.aborted?'cancelled/timeout':e.name+': '+(status?'HTTP '+status:'request/stream failed');}
  finally{clearTimeout(timer);}
  const result={label,status,complete,error,contextKey:cost.key,estimatedTokens:rounded(cost.totalTokens),
    possibleReuseTokens:rounded(cost.reusedTokens),fullEstimateSeconds:cost.seconds,warmEstimateSeconds:cost.warmSeconds,
    headersMs:rounded(headers),firstContentOrThinkingMs:rounded(first),firstAnswerMs:rounded(answer),elapsedMs:rounded(performance.now()-start),stats};
  console.log(JSON.stringify(result));return result;
}
(async()=>{
  // Fail fast with a read-only connectivity probe; never claim an absent
  // inference server was tested. /props may legitimately be unavailable.
  const ping=await fetch(new URL(llama?'/v1/models':'/api/tags',base),{signal:AbortSignal.timeout(3000),redirect:'error'});
  if(!ping.ok)throw new Error('Connectivity probe returned HTTP '+ping.status);
  const a=await trial('unique-prefix-baseline',prompt('What is record 1 about?'),context);
  if(!a.complete){process.exitCode=1;return;}
  const b=await trial('matching-prefix-follow-up',prompt('What is record 2 about?'),context);
  const failure=await trial('intentionally-invalid-request',prompt('Invalid request'),context,{invalid:true});
  const c=await trial('after-failure',prompt('What is record 3 about?'),context);
  const d=await trial('early-cancellation',prompt('What is record 4 about?'),context,{abort:true});
  const e=await trial('after-cancellation',prompt('What is record 5 about?'),context);
  let f=null;
  if(!llama&&context!==nextContext)f=await trial('changed-num_ctx',prompt('What is record 6 about?'),nextContext);
  else if(llama)console.error('llama.cpp context is set at server startup: rerun with another --ctx-size (and one slot). The app reads /props when available.');
  console.log(JSON.stringify({summary:{baselineFirstMs:a.firstContentOrThinkingMs,warmFirstMs:b.firstContentOrThinkingMs,
    failureActuallyRejected:!failure.complete,cancellationActuallyObserved:!d.complete,
    note:'Times are observations, not proof of KV reuse; compare promptSeconds and explicit cachedTokens when supplied.'}}));
  if(!b.complete||!c.complete||!e.complete||(f&&!f.complete)||failure.complete||d.complete||c.possibleReuseTokens!==0||e.possibleReuseTokens!==0||(f&&f.possibleReuseTokens!==0))process.exitCode=1;
})().catch(e=>{console.error('Validation not completed: '+e.message);process.exitCode=2;});
