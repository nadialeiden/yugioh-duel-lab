import {createHash, randomUUID} from 'node:crypto';
import {copyFile, mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';

export const checkpointName = 'ygo-agent-v01.tflite';
const checkpointUrl = 'https://github.com/sbl1996/ygo-agent/releases/download/v0.1/0546_26550M.tflite';
const sha256 = 'd4ad2a78b6a2a2c1a4560f8f12da6f4b3abb24735657115969e96d71a2364b10';
const verified = bytes => createHash('sha256').update(bytes).digest('hex') === sha256;
let checkpointJob;

export async function prepareRuntime(dist) {
  const project = path.dirname(dist), destination = path.join(dist, 'vendor/litert');
  const core = path.join(project, 'node_modules/@litertjs/core');
  const utils = path.join(project, 'node_modules/@litertjs/wasm-utils');
  await mkdir(destination, {recursive:true});
  const entry = await readFile(path.join(core,'dist/index.js'),'utf8');
  await Promise.all([
    writeFile(path.join(destination,'index.js'), entry.replaceAll('"@litertjs/wasm-utils"', '"./wasm-utils.js"')),
    copyFile(path.join(utils,'dist/index.js'), path.join(destination,'wasm-utils.js')),
    ...['js','wasm'].map(extension => {
      const name = 'litert_wasm_compat_internal.' + extension;
      return copyFile(path.join(core,'wasm',name), path.join(destination,name));
    }),
  ]);
}

async function cacheCheckpoint(dist) {
  const file = path.join(dist, 'data', checkpointName);
  const existing = await readFile(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (existing && verified(existing)) return file;
  const response = await fetch(checkpointUrl, {signal:AbortSignal.timeout(110000)});
  if (!response.ok) throw new Error('YGO Agent checkpoint download returned HTTP ' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!verified(bytes)) throw new Error('The YGO Agent checkpoint failed SHA-256 verification.');
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, bytes);
    await rename(temporary, file);
  } finally {
    await rm(temporary, {force:true});
  }
  return file;
}

export function prepareCheckpoint(dist) {
  checkpointJob ??= cacheCheckpoint(dist).catch(error => {
    checkpointJob = null;
    throw error;
  });
  return checkpointJob;
}
