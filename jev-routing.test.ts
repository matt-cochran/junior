// Project gateway regression tests: all calls are mocked or refuse before spend.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createProjectJevClassifier, readProjectJevProvider} from './worker-gates.ts';
import {GatewayError} from './gateway.ts';

function project(t:any, config:any={jev:{provider:'typesafe'}}) {
 const root=mkdtempSync(join(tmpdir(),'junior-jev-routing-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 writeFileSync(join(root,'delivery.config.json'),JSON.stringify(config));
 return root;
}
const noAuth={env:{OPENROUTER_API_KEY:'test-or'},readAuthFile:()=> '{}'};

test('project Typesafe pin refuses an OpenRouter-only credential before creating Pi',async t=>{
 const root=project(t);
 let piCalls=0;
 await assert.rejects(createProjectJevClassifier(root,{gateway:noAuth,pi:async()=>{piCalls++;throw Error('Pi must not load');}}),
  (err:any)=>err instanceof GatewayError && err.code==='jev_provider_key_missing');
 assert.equal(piCalls,0);
});

test('project Typesafe alias sends the request directly with no Pi dependency',async t=>{
 const root=project(t);
 const requests:any[]=[];
 const resolved=await createProjectJevClassifier(root,{
  gateway:{env:{TYPESAFE_API_KEY:'alias-key',OPENROUTER_API_KEY:'test-or'},readAuthFile:()=> '{}'},
  pi:async()=>{throw Error('Pi must not load');},
  fetch:async(url,init)=>{requests.push({url,init});return new Response(JSON.stringify({answers:{ready:{type:'noul',noul:0.95}}}),{status:200});},
 });
 const result=await resolved.classify({state:{task:'bounded'},questions:{ready:{type:'bool',instructions:'Ready?'}}});
 assert.equal(resolved.gateway,'typesafe');
 assert.equal(requests[0].url,'https://api.typesafe.ai/v1/systemone');
 assert.equal(requests[0].init.headers.authorization,'Bearer alias-key');
 assert.equal(JSON.parse(requests[0].init.body).model,'jev-latest');
 assert.equal(result.answers?.ready.probability,0.95);
});

test('project explicit OpenRouter pin overrides auto preference for a Typesafe key',async t=>{
 const root=project(t,{jev:{provider:'openrouter'}});
 let model:any;
 const resolved=await createProjectJevClassifier(root,{
  gateway:{env:{TYPESAFE_API_KEY:'test-ts',OPENROUTER_API_KEY:'test-or'},readAuthFile:()=> '{}'},
  pi:async def=>{model=def;return async()=>({answers:{}});},
 });
 assert.equal(resolved.gateway,'openrouter');
 assert.deepEqual(model,{provider:'openrouter',id:'typesafe/jev-1.13'});
});

test('project factory enforces direct-path data policy before loading any transport',async t=>{
 const root=project(t,{jev:{provider:'typesafe'},models:{dataPolicy:{zdr:true}}});
 await assert.rejects(createProjectJevClassifier(root,{gateway:{env:{TYPESAFE_API_KEY:'test-ts'},readAuthFile:()=> '{}'}}),/data_policy_unsatisfied/);
});

test('project factory accepts explicitly permitted direct Typesafe under a data policy',async t=>{
 const root=project(t,{jev:{provider:'typesafe'},models:{dataPolicy:{zdr:true,allowUncovered:['typesafe']}}});
 const resolved=await createProjectJevClassifier(root,{gateway:{env:{TYPESAFE_API_KEY:'test-ts'},readAuthFile:()=> '{}'}});
 assert.equal(resolved.gateway,'typesafe');
});

test('invalid project provider fails rather than reverting to auto',async t=>{
 const root=project(t,{jev:{provider:'typo'}});
 await assert.rejects(createProjectJevClassifier(root,{gateway:noAuth}),/Invalid jev.provider/);
});

test('malformed project configuration cannot authorize an auto fallback',t=>{
 const root=project(t);
 writeFileSync(join(root,'delivery.config.json'),'{broken');
 assert.throws(()=>readProjectJevProvider(root),/delivery.config.json is not valid JSON/);
});

for (const command of ['plan','analyze','spec-edges','matrix-adr','adr','adr-scope','adr-tickets']) {
 test(`${command} CLI honors the project Typesafe pin before any OpenRouter classifier call`,t=>{
  const root=project(t,{jev:{provider:'typesafe'},adr:{dir:'docs/adr',format:'junior',gate:'enforce'},tickets:{provider:'github',repo:'test/junior'}});
  const input=join(root,'input.json');
  writeFileSync(input,JSON.stringify({deliverables:[],ready:true,requirements:[]}));
  mkdirSync(join(root,'docs/adr'),{recursive:true});
  writeFileSync(join(root,'docs/adr/0001-test.md'),[
   '---','id: ADR-0001','title: Test rule','status: accepted','date: 2026-01-01','supersedes: []',
   "applies_to: ['**']",'rules:','  - id: R1','    text: Keep data private.','---','## Decision','Keep data private.',
  ].join('\n'));
  const args=command==='plan'?['plan','check',input,'--jev']
   :command==='analyze'?['matrix','analyze','--input',input]
   :command==='spec-edges'?['matrix','plan-from-spec','--spec',input,'--suggest-edges','--dir',root]
   :command==='matrix-adr'?['matrix','adr','check','--stage','design','--input',input]
   :command==='adr-scope'?['adr','scope']
   :command==='adr-tickets'?['adr','check-tickets']
   :['adr','check','--stage','design','--input',input];
  const env={...process.env,HOME:root,PI_CODING_AGENT_DIR:join(root,'empty-agent'),TYPESAFE_JEV_API_KEY:'',TYPESAFE_API_KEY:'',OPENROUTER_API_KEY:'fake-or',JUNIOR_NO_UPDATE_CHECK:'1'};
  const result=spawnSync(process.execPath,[join(import.meta.dirname,'junior.ts'),...args],{cwd:root,env,encoding:'utf8',timeout:30_000});
  assert.equal(result.error,undefined,JSON.stringify(result.error));
  assert.notEqual(result.status,0,result.stdout);
  assert.match(result.stderr+result.stdout,/Jev provider typesafe requires TYPESAFE_JEV_API_KEY/);
 });
}


test('direct HTTP failure never triggers an OpenRouter retry',async t=>{
 const root=project(t);
 let piCalls=0;
 const resolved=await createProjectJevClassifier(root,{
  gateway:{env:{TYPESAFE_API_KEY:'ts-secret',OPENROUTER_API_KEY:'or-key'},readAuthFile:()=> '{}'},
  pi:async()=>{piCalls++;return async()=>({answers:{}});},
  fetch:async()=>new Response('service unavailable',{status:503}),
 });
 const result=await resolved.classify({state:{},questions:{}});
 assert.equal(result.provider,'typesafe');
 assert.match(result.errorMessage!,/TypeSafe Jev HTTP 503/);
 assert.equal(piCalls,0);
});
