import test from 'node:test';import assert from 'node:assert/strict';import{readFile,access}from'node:fs/promises';
test('normal bridge package explicitly ships runtime protection and the complete maintenance CLI dependency chain',async()=>{
 const root=new URL('../plugins/suna-dsh/',import.meta.url),pkg=JSON.parse(await readFile(new URL('package.json',root),'utf8'));
 for(const file of ['legacy-auto-maintenance.mjs','legacy-auto-cli.mjs','tools/legacy-auto.mjs']){assert(pkg.files.includes(file),'missing packed dependency '+file);await access(new URL(file,root));}
});
