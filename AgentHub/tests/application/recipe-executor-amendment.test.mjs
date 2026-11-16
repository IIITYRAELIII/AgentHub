import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,mkdir,readFile,writeFile,copyFile,rm} from 'node:fs/promises';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {WorkspaceCatalogStore} from '../../src/infrastructure/persistence/workspace-catalog-store.mjs';
import {TaskBoardStore} from '../../src/infrastructure/persistence/task-board-store.mjs';
import {TaskBoardService} from '../../src/application/task-board-service.mjs';
import {TaskReleasePlanService} from '../../src/application/task-release-plan-service.mjs';
import {WorkspaceReleasePreflightService} from '../../src/application/workspace-release-preflight-service.mjs';
import {WorkspaceReleaseOperationAdapter} from '../../src/application/workspace-release-operation-adapter.mjs';
import {ReleaseOperationService} from '../../src/application/release-operation-service.mjs';
import {ReleaseOperationStore} from '../../src/infrastructure/persistence/release-operation-store.mjs';
import {ReleaseGitWorkspaceService} from '../../src/infrastructure/filesystem/release-git-workspace.mjs';
import {HubMcpService} from '../../src/application/hub-mcp-service.mjs';
import {HubMcpServer} from '../../src/interfaces/mcp/hub-mcp-server.mjs';
import {ReleaseOperationPublication} from '../../src/infrastructure/process/release-operation-publication.mjs';
import {readReleaseToolPackage} from '../../src/infrastructure/process/release-tool-package.mjs';
import {verifyCompatibleRecipeExecutor} from '../../src/infrastructure/process/release-recipe.mjs';
import {effectiveRecipeExecutor} from '../../src/domain/release-recipe-authorization.mjs';
import {failedValidationAmendmentBoundary} from '../../src/domain/release-operation.mjs';
import {releasePublicationPlatform} from '../../src/composition/release-tooling-composition.mjs';

const execute=promisify(execFile),sha=b=>createHash('sha256').update(b).digest('hex');
async function git(root,...args){return (await execute('git',['-c','core.hooksPath=',...args],{cwd:root,windowsHide:true})).stdout.trim();}
async function commit(root){await git(root,'add','-A');await git(root,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','Synthetic accepted input');return git(root,'rev-parse','HEAD');}
async function toolStand(base,directory,{legacy=false}={}){
 const manifest=JSON.parse(await readFile(path.join(base.root,'export-manifest.json'),'utf8'));await mkdir(directory);
 for(const name of manifest.repositoryFiles){const to=path.join(directory,name);await mkdir(path.dirname(to),{recursive:true});await copyFile(path.join(base.root,name),to);}
 if(legacy){
  // Exact historical 022 child runner is data of this controlled old executor.
  // This temporary package is not claimed to equal the historical560d export.
  await copyFile(new URL('../fixtures/recipe-checks-022.fixture.mjs',import.meta.url),path.join(directory,'src/recipe-checks.mjs'));
  const pkg=JSON.parse(await readFile(path.join(directory,'package.json'),'utf8'));pkg.version='0.2.2';await writeFile(path.join(directory,'package.json'),JSON.stringify(pkg,null,2)+'\n');
 }
 const members=[];for(const name of [...manifest.files].sort()){const b=await readFile(path.join(directory,name));members.push({path:name,bytes:b.length,sha256:sha(b)});}
 return readReleaseToolPackage({root:directory,expectedSha256:sha(JSON.stringify(members))});
}

// Real native Git capture/freeze, HTTP, SQLite and pinned recipe entrypoint.
// Prior Task acceptance and external effects/validation are controlled ports;
// the final stop is before build/GitHub/install, never a published fixture.
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'recipe-executor-amendment-'));
 const close=[];t.after(async()=>{for(const action of close.reverse())await action();const target=path.resolve(root);assert.ok(path.basename(target).startsWith('recipe-executor-amendment-'));await rm(target,{recursive:true,force:true});});
 const active=await readReleaseToolPackage();const replacement=await toolStand(active,path.join(root,'new-tool'));
 const old=await toolStand(active,path.join(root,'old-tool'),{legacy:true});
 const primary=path.join(root,'primary'),origin=path.join(root,'origin.git'),dataDir=path.join(root,'data');await mkdir(primary);
 await git(primary,'init','--initial-branch=main');await mkdir(path.join(primary,'AgentHub'));
 const pkg={name:'agent-hub',version:'2.1.6',type:'module'};
 await writeFile(path.join(primary,'.gitattributes'),'* text eol=lf\n');await writeFile(path.join(primary,'CHANGELOG.md'),'# historical\n');
 await writeFile(path.join(primary,'AgentHub/package.json'),JSON.stringify(pkg));await writeFile(path.join(primary,'AgentHub/package-lock.json'),JSON.stringify({...pkg,lockfileVersion:3,packages:{'':pkg}}));
 await writeFile(path.join(primary,'AgentHub/test-suite.mjs'),'console.log(JSON.stringify([]));\n');
 const base=await commit(primary);await git(root,'init','--bare','--initial-branch=main',origin);await git(primary,'remote','add','origin',origin);await git(primary,'push','origin','main');
 const databaseFile=path.join(root,'catalog.sqlite');const catalog=new WorkspaceCatalogStore({databaseFile});close.push(()=>catalog.close());await catalog.load();
 const workspace=catalog.createWorkspace({name:'Recipe update',settings:{workingDirectory:primary,releaseWorkflowEnabled:true}});
 const manager=catalog.createStream({workspaceId:workspace.id,name:'RM',settings:{releaseManager:true,workingDirectory:primary}});
 const foreign=catalog.createStream({workspaceId:workspace.id,name:'foreign',settings:{releaseManager:false}});
 catalog.bindThread({provider:'codex',threadId:'recipe-original-rm',streamId:manager.id});catalog.bindThread({provider:'codex',threadId:'recipe-foreign',streamId:foreign.id});
 const tasks=new TaskBoardStore({databaseFile});close.push(()=>tasks.close());const board=new TaskBoardService({store:tasks,workspaceCatalog:catalog});const results=new Map();
 for(const name of ['A','B']){
  const row=tasks.create({text:name,bucket:'workspace',workspaceId:workspace.id});const branch='agenthub/task/'+row.id+'/fixture',folder=path.join(root,name);
  await git(primary,'worktree','add','-b',branch,folder,base);await writeFile(path.join(folder,name+'.txt'),name);const result=await commit(folder);
  tasks.recordTaskGitReference({taskId:row.id,projectRoot:primary,branch,resultSnapshot:{repoRoot:primary,tree:result}});tasks.setWorkflowStatus(row.id,'awaiting_implementation');results.set(row.id,name+'.txt');
 }
 const taskGit={releaseEvidence:async({taskId})=>({changedFiles:[{projectRoot:primary,path:results.get(taskId),operation:'added'}]}),
  releaseBaseEvidence:async()=>({baseCommit:base,publishedBaseCommit:base}),releaseIntegrationEvidence:async({tasks})=>({tasks:tasks.map(x=>({...x,baseCommit:base}))}),
  assertExplicitUpstreamAdoption:async()=>assert.fail('No adoption')};
 const planner=new TaskReleasePlanService({taskBoard:board,taskGitWorkspaces:taskGit});
 const releaseGit=new ReleaseGitWorkspaceService({dataDir,environment:{...process.env,LOCALAPPDATA:path.join(root,'state')}});
 const preflight=new WorkspaceReleasePreflightService({releasePlanner:planner,taskGitWorkspaces:taskGit,releaseGitWorkspaces:releaseGit,
  readPublicationState:async()=>({generation:'synthetic',repositories:[{root:primary,revision:base}]}),
  resolveReleaseValidationSource:()=>({kind:'workspace-release-pipeline',projectRoot:primary}),validateProductionCandidate:()=>assert.fail('No full application validation')});
 const plan=await planner.plan(workspace.id);await releaseGit.prepareCandidate({workspaceId:workspace.id,projectRoot:primary,approvedBaseCommit:base,
  planRevision:plan.revision,frozenTasks:plan.ready.map(x=>({...x,baseCommit:base})),baseProvenance:{schemaVersion:1,kind:'agreed-main-native-git-v1',publishedBaseCommit:base,agreedMainCommit:base}});
 const publication=new ReleaseOperationPublication({dataDir,runtimeRoot:root,platform:releasePublicationPlatform(),environment:{AGENT_HUB_RELEASE_TOOLS_ROOT:old.root,AGENT_HUB_RELEASE_TOOLS_SHA256:old.sha256}});
 const adapter=new WorkspaceReleaseOperationAdapter({releasePreflight:preflight,publication:{publish:()=>assert.fail('No publisher'),readback:async()=>({status:'not_applied',controlled:true})},finalization:{finalize:()=>assert.fail('No finalize')}});
 const store=new ReleaseOperationStore({dataDir});close.push(()=>store.close?.());const scheduled=[],children=[];const control={readback:'not_applied',late:null};let started;
 const lock=await replacement.module('src/agent-hub/src/infrastructure/process/publication-lock.mjs');
 const publishTarget=async({operation,generation})=>{
  const selected=effectiveRecipeExecutor(operation,generation.generation);const tool=await readReleaseToolPackage({root:selected.root,expectedSha256:selected.sha256,expectedLocation:selected});
  const env=lock.clearInheritedPublicationOwnership({...process.env});delete env.NODE_TEST_CONTEXT;
  env.LOCALAPPDATA=path.join(root,'synthetic-parent');env.AGENT_HUB_RECIPE_TEST_SOURCE=path.join(primary,'AgentHub');
  await lock.withPublicationLock(async()=>{
   const child=spawn(process.execPath,[path.join(tool.root,'src/recipe-checks.mjs'),JSON.stringify(['recipe:publish-all.test.mjs'])],{cwd:tool.root,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
   const out=[],err=[];child.stdout.on('data',b=>out.push(b));child.stderr.on('data',b=>err.push(b));let exit;
   child.once('exit',(code,signal)=>{exit={code,signal};});const closed=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});assert.deepEqual(closed,exit);
   const row={generation:generation.generation,executor:tool.location,pid:child.pid,...closed,stdout:Buffer.concat(out).toString(),stderr:Buffer.concat(err).toString()};children.push(row);
   if(row.code!==0)throw Object.assign(Error('recipe child validation: '+row.stderr.trimEnd()),{code:'RELEASE_VALIDATION_FAILED'});
   assert.match(row.stdout,/(?:#|ℹ) fail 0/u);
  },{environment:env});
  throw Object.assign(Error('controlled stop after actual recipe validation before effects'),{code:'RELEASE_VALIDATION_FAILED'});
 };
 const service=new ReleaseOperationService({store,schedule:fn=>scheduled.push(fn),processAlive:pid=>pid===process.pid,
  compose:input=>adapter.compose(input),validate:async()=>({pipelineValidationRequired:true}),publishTarget,
  readTarget:async()=>({status:control.readback,controlled:true}),finalize:()=>assert.fail('No finalization'),reservePublication:input=>adapter.reservePublication(input),
  withTaskSelection:input=>adapter.withTaskSelection(input),loadAuthorizationPolicy:()=>publication.loadAuthorizationPolicy(),
  resolveTestPlans:(candidates,selection,operation,generation)=>publication.resolveTestPlans(candidates,selection,operation,generation),
  verifyRecipeExecutor:async input=>{const verified=await verifyCompatibleRecipeExecutor(input);return {...verified,validate:async()=>{await control.late?.();await verified.validate();}};}});
 close.push(async()=>{while(scheduled.length)scheduled.shift()();if(started)await service.drain(started.operationId);});
 const hub=new HubMcpService({workspaceCatalog:catalog,taskBoard:board,taskLifecycle:{},releaseOperations:service,releasePreflight:preflight,
  workLog:{threadTurns:()=>[]},attachmentDirectory:path.join(root,'attachments'),secret:'synthetic-recipe-update',reconcilePendingOnStartup:false,
  releaseCompleter:{completeRelease:()=>assert.fail('No completion')}});
 const token=hub.contextToken({provider:'codex',threadId:'recipe-original-rm'});const server=new HubMcpServer({service:hub,secret:'synthetic-http',logger:{log(){},error(){}}});close.push(()=>server.close());await server.start();
 const {HubClient,executeRelease}=await replacement.module('src/hub-client.mjs');const client=new HubClient({url:server.url,contextToken:token});
 const notes=Buffer.from('# one sticky release entry\n');const notesPath=path.join(root,'notes.md');await writeFile(notesPath,notes);
 const metadata={sourcePath:notesPath,byteLength:notes.length,rawSha256:sha(notes),canonicalSha256:sha(notes)};
 started=await client.call('run',{request_id:'original-release',task_scope:'all_await',task_ids:[...results.keys()].sort(),validation_mode:'full',test_selection:{mode:'include',ids:['recipe:publish-all.test.mjs']},release_metadata:metadata,
  approved_targets:[{targetId:'agent-hub-github-release',kind:'agent-hub-publication',environment:'github-release',repositoryRoot:primary,approvedLocalMainCommit:base,approvedOriginMainCommit:base}]});
 scheduled.shift()();const before=await service.drain(started.operationId);assert.ok(failedValidationAmendmentBoundary(before),JSON.stringify(before));
 assert.equal(before.operation.currentGeneration,1);assert.equal(children[0].code,1);assert.match(children[0].stdout,/different publication lock/u);
 assert.match(children[0].stdout,/(?:#|ℹ) fail 14/u);
 const args={request_id:'explicit-compatible-executor',operation_id:started.operationId,expected_revision:before.operation.revision,expected_generation:1,
  task_scope:'all_await',task_ids:[...results.keys()].sort(),test_selection:{mode:'include',ids:['recipe:publish-all.test.mjs']},release_metadata:metadata,recipe_executor:replacement.location};
 return {root,store,service,hub,client,executeRelease,before,args,old,replacement,scheduled,children,control,foreign,catalog,server};
}

test('public HTTP SQLite executor amendment captures a new real Git generation and fixes actual inherited recipe failure',async t=>{
 const f=await fixture(t);const frozen=structuredClone(f.before.generations[0]),receipts=structuredClone(f.before.receipts),authorization=structuredClone(f.before.operation.authorization);
 const calls=[];const lossy=new (f.client.constructor)({url:f.server.url,contextToken:f.client.contextToken},{fetchImpl:async(url,options)=>{
  const name=JSON.parse(options.body).params.name;calls.push(name);const response=await fetch(url,options);
  if(name==='hub_release_continue'){await response.json();throw new Error('controlled lost ACK after real durable HTTP admission');}
  return response;
 }});
 const answer=await f.executeRelease(lossy,'continue',f.args,{wait:false});assert.equal(answer.originalCommand.status,'succeeded',JSON.stringify(answer));
 assert.deepEqual(calls,['hub_release_continue','hub_release_get']);
 const admitted=f.store.get(f.args.operation_id);assert.deepEqual(admitted.authorization,authorization);assert.deepEqual(admitted.publicationEffects,f.before.operation.publicationEffects);
 assert.deepEqual(effectiveRecipeExecutor(admitted,1),f.old.location);assert.deepEqual(effectiveRecipeExecutor(admitted,2),f.replacement.location);
 assert.equal(admitted.testSelectionAmendments[0].recipeExecutorUpdate.releaseVersion,'2.1.7');
 assert.equal((await f.client.readReleaseOriginal(f.args)).originalCommand.status,'succeeded');
 const otherToken=f.hub.contextToken({provider:'codex',threadId:'recipe-foreign'});const other=new (f.client.constructor)({url:f.server.url,contextToken:otherToken});
 await assert.rejects(other.call('continue',f.args));await assert.rejects(f.client.call('continue',{...f.args,recipe_executor:{...f.args.recipe_executor,version:'changed'}}));
 f.scheduled.shift()();const after=await f.service.drain(f.args.operation_id);
 assert.equal(after.operation.currentGeneration,2,JSON.stringify(after.operation.lastError));assert.equal(f.children[1].code,0);assert.match(f.children[1].stdout,/(?:#|ℹ) fail 0/u);
 assert.deepEqual(after.generations[0],frozen);assert.deepEqual(after.receipts.filter(x=>x.generation===1),receipts);
 assert.deepEqual(after.operation.authorization,authorization);assert.equal(after.generations[1].candidates[0].manifest.publication.releaseVersion,'2.1.7');
 assert.deepEqual(after.generations[1].candidates[0].manifest.publication.recipeExecutor,f.replacement.location);
 assert.deepEqual(after.generations[0].candidates[0].manifest.publication.recipeExecutor,f.old.location);
 assert.match(after.operation.lastError.message,/controlled stop after actual recipe validation/u);
});

test('executor update refuses stale, missing explicit inputs, active and partial effects before canonical amendment',async t=>{
 const f=await fixture(t);const opts={requestId:'negative',expectedRevision:f.args.expected_revision,expectedGeneration:1,taskScope:'all_await',taskIds:f.args.task_ids,testSelection:f.args.test_selection,releaseMetadata:f.args.release_metadata,recipeExecutor:f.replacement.location};
 for(const patch of [{expectedRevision:1},{expectedGeneration:0},{taskScope:undefined},{taskIds:undefined},{testSelection:undefined},{releaseMetadata:undefined}]){
  const result=await f.service.continue(f.args.operation_id,{...opts,...patch});assert.equal(result.accepted,false);assert.deepEqual(f.store.snapshot(f.args.operation_id),f.before);
 }
 f.control.readback='partial';await assert.rejects(f.service.continue(f.args.operation_id,opts),/publication effect is partial/u);f.control.readback='not_applied';
 f.control.readback='unknown';await assert.rejects(f.service.continue(f.args.operation_id,opts),/publication effect is unknown/u);f.control.readback='not_applied';
 assert.deepEqual(f.store.snapshot(f.args.operation_id),f.before);
 const bad={...f.replacement.location,directory:{...f.replacement.location.directory,ino:'0'}};
 await assert.rejects(f.service.continue(f.args.operation_id,{...opts,recipeExecutor:bad}));assert.deepEqual(f.store.snapshot(f.args.operation_id),f.before);
 const acquired=f.store.acquire(f.args.operation_id,'controlled-active-owner',{processId:process.pid});assert.equal(acquired.acquired,true);
 assert.equal((await f.service.continue(f.args.operation_id,{...opts,expectedRevision:acquired.operation.revision})).accepted,false);
 f.store.release(f.args.operation_id,acquired.operation.owner);
 const idle=f.store.snapshot(f.args.operation_id);opts.expectedRevision=idle.operation.revision;
 f.control.late=async()=>{const db=new DatabaseSync(path.join(f.root,'data/runtime.sqlite'));try{const receipt=structuredClone(idle.receipts.find(x=>x.stepId.startsWith('publish:')));receipt.status='unknown';db.prepare('UPDATE release_step_receipts SET status=?,receipt_json=? WHERE operation_id=? AND generation=1 AND step_id=?').run('unknown',JSON.stringify(receipt),f.args.operation_id,receipt.stepId);}finally{db.close();}};
 await assert.rejects(f.service.continue(f.args.operation_id,opts),/failed-generation authority changed/u);
 assert.equal(f.store.get(f.args.operation_id).testSelectionAmendments,undefined);assert.deepEqual(f.store.get(f.args.operation_id),idle.operation);
});
