#!/usr/bin/env node
// Development-only. Writes the SHA-384 hashes of the Transformers.js and ONNX
// Runtime files that the in-browser model workers download from jsDelivr.
//
//   node tools/transformers-integrity.cjs          rewrite TRANSFORMERS_INTEGRITY in index.html
//   node tools/transformers-integrity.cjs --check  exit 1 if the table is out of date
//
// The versions are read from TRANSFORMERS_VERSION and ONNX_RUNTIME_WEB_VERSION
// in index.html. jsDelivr serves the files of the npm package unchanged, so the
// packages are fetched from the npm registry with `npm pack` and hashed here.
// The packages are large and pull in native modules, so they are not
// devDependencies; this script needs network access to the npm registry.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sri } = require('./vendor.cjs');

const root = path.resolve(__dirname, '..');
const indexPath = path.join(root, 'index.html');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const RUNTIME_FILES = [
  'ort-wasm-simd-threaded.asyncify.mjs',
  'ort-wasm-simd-threaded.asyncify.wasm',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm'
];

function constant(html, name) {
  const match = html.match(new RegExp(`const ${name} = "([^"]+)";`));
  if (!match) throw new Error(`index.html has no ${name}`);
  return match[1];
}

function unpack(spec, directory) {
  const output = execFileSync(npm, ['pack', spec, '--json', '--pack-destination', directory], { cwd: directory, encoding: 'utf8' });
  const [{ filename }] = JSON.parse(output);
  const target = path.join(directory, spec.replace(/[^a-z0-9.-]+/gi, '_'));
  fs.mkdirSync(target);
  execFileSync('tar', ['-xzf', path.join(directory, filename), '-C', target]);
  return path.join(target, 'package');
}

function integrity(html) {
  const transformersVersion = constant(html, 'TRANSFORMERS_VERSION');
  const runtimeVersion = constant(html, 'ONNX_RUNTIME_WEB_VERSION');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'transformers-integrity-'));
  try {
    const transformers = unpack(`@huggingface/transformers@${transformersVersion}`, directory);
    const declared = JSON.parse(fs.readFileSync(path.join(transformers, 'package.json'), 'utf8')).dependencies['onnxruntime-web'];
    if (declared !== runtimeVersion) throw new Error(`Transformers.js ${transformersVersion} uses onnxruntime-web ${declared}, but index.html names ${runtimeVersion}`);
    const runtime = unpack(`onnxruntime-web@${runtimeVersion}`, directory);
    const table = { 'transformers.min.js': sri(fs.readFileSync(path.join(transformers, 'dist', 'transformers.min.js'))) };
    for (const file of RUNTIME_FILES) table[file] = sri(fs.readFileSync(path.join(runtime, 'dist', file)));
    return table;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function render(html, table) {
  const pattern = /const TRANSFORMERS_INTEGRITY = \{[^}]*\};/;
  if (!pattern.test(html)) throw new Error('index.html has no TRANSFORMERS_INTEGRITY table');
  return html.replace(pattern, () => `const TRANSFORMERS_INTEGRITY = {\n${Object.entries(table).map(([file, hash]) => `      "${file}": "${hash}"`).join(',\n')}\n    };`);
}

module.exports = { RUNTIME_FILES, render };

if (require.main === module) {
  const current = fs.readFileSync(indexPath, 'utf8');
  const next = render(current, integrity(current));
  if (process.argv.includes('--check')) {
    if (next !== current) { console.error('TRANSFORMERS_INTEGRITY is out of date. Run: node tools/transformers-integrity.cjs'); process.exit(1); }
    console.log('Transformers.js and ONNX Runtime hashes are up to date.');
  } else {
    fs.writeFileSync(indexPath, next);
    console.log('TRANSFORMERS_INTEGRITY written.');
  }
}
