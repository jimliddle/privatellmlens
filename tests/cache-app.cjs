// Load the actual production cache/transport code without DOM dependencies.
// The full inline script is also compiled, so syntax errors elsewhere fail.
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const source = html.slice(html.lastIndexOf('<script>\n', html.indexOf('function isLlamaCppModel')) + 8, html.lastIndexOf('</script>'));
new vm.Script(source);
function section(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error('Production code moved: ' + start);
  return source.slice(a,b);
}
function cacheApp(fetchImpl = fetch) {
  const data = new Map();
  const ctx = vm.createContext({
    fetch: fetchImpl, Response, Request, URL, AbortController, AbortSignal, DOMException, TextDecoder, TextEncoder,
    Uint8Array, ReadableStream, setTimeout, clearTimeout, setInterval, clearInterval,
    document: { getElementById: () => null },
    localStorage: { getItem: k => data.get(k) ?? null, setItem: (k,v) => data.set(k,String(v)) },
    console
  });
  const run = code => vm.runInContext(code, ctx);
  run(`let currentThreadId = 1; const DEFAULT_PARAMS = {temperature:0.7, topP:0.9, repeatPenalty:1.1};
    let currentThreadParams = {...DEFAULT_PARAMS};
    function isWebGPUModel() { return false; }
    function updateMobileActiveChips() {}`);
  for(const [a,b] of [
    ['    let OLLAMA_ENDPOINT', '    let deferredInstallPrompt'],
    ['    function assertRequestActive', '    async function awaitForRequest'],
    ['    function isLlamaCppModel', '    function showForegroundCancel'],
    ['    function openAIChunkToOllama', '    // Strip residual'],
    ['    const ollamaRunning =', '    // Prompts are laid out'],
    ['    function roundTokens', '    // Asks in the reply bubble'],
    ['    function estimateTokens', '    let contextTokenCache'],
    ['    function normaliseModelContext', '    async function loadThreadParams']
  ]) run(section(a,b));
  return { ctx, run, call: (name,...args) => {ctx.args=args; return run(name+'(...args)');}, storage:data };
}
module.exports = {cacheApp};
