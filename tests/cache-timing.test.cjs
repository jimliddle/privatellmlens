// The CLI is exercised through real HTTP on a simulated loopback backend.
// These are not real model benchmarks.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createServer}=require('node:http');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const exec=promisify(execFile);
for(const backend of ['ollama','llama'])test('timing CLI over simulated '+backend+' HTTP',async t=>{
  let count=0,context=8192;
  const server=createServer(async(req,res)=>{
    if(req.url==='/api/ps'){res.end(JSON.stringify({models:[{name:'test',context_length:context}]}));return;}
    if(req.url==='/props'){res.end(JSON.stringify({default_generation_settings:{n_ctx:8192},total_slots:1}));return;}
    if(req.method==='GET'){res.end('{}');return;}
    let raw='';for await(const part of req)raw+=part;
    const body=JSON.parse(raw);count++;
    if(body.model.startsWith('missing-')||!body.messages.length){res.writeHead(400);res.end('{}');return;}
    if(body.options?.num_ctx)context=body.options.num_ctx;
    // The fifth request is explicitly cancelled by the CLI.
    if(count===5)await new Promise(r=>setTimeout(r,250));
    if(res.destroyed)return;
    if(backend==='ollama'){
      res.end(JSON.stringify({message:{role:'assistant',content:'OK'}})+'\n'+JSON.stringify({done:true,prompt_eval_count:1000,prompt_eval_duration:1e9})+'\n');
    }else{
      res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"timings":{"prompt_n":1000,"prompt_ms":20,"cache_n":0}}\n\ndata: [DONE]\n\n');
    }
  });
  await new Promise((r,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',r);});
  t.after(()=>{server.closeAllConnections();server.close();});
  const {stdout}=await exec(process.execPath,['tools/cache-timing.cjs','--backend',backend,'--model','test','--url','http://127.0.0.1:'+server.address().port,'--rows','100','--timeout-ms','5000']);
  const results=stdout.trim().split('\n').map(JSON.parse), pick=label=>results.find(x=>x.label===label);
  assert(pick('unique-prefix-baseline').complete);assert(pick('matching-prefix-follow-up').possibleReuseTokens>0);
  assert.equal(pick('after-failure').possibleReuseTokens,0);assert.equal(pick('after-cancellation').possibleReuseTokens,0);
  if(backend==='ollama')assert.equal(pick('changed-num_ctx').possibleReuseTokens,0);
  assert(results.at(-1).summary.cancellationActuallyObserved);
});
