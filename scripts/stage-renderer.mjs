import {cp,readFile,stat} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

export async function stageRenderer(dist, destination, symbols) {
  const entry = await readFile(path.join(dist, 'index.html'));
  const build = createHash('sha256').update(entry).digest('hex').slice(0,16);
  const archive = path.join(symbols, build);
  await cp(dist, destination, {recursive:true,filter:file=>!file.endsWith('.map')});
  await cp(dist, archive, {recursive:true,filter:async file=>file.endsWith('.map')||(await stat(file)).isDirectory()});
  return archive;
}
