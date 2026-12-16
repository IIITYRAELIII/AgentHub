import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { responseAnnotationDetails, displayUserPrompt } from "../../src/application/task-history.mjs";
import { parseResponseAnnotationEnvelope } from "../../src/domain/response-annotation-prompt.mjs";
import { messageWithTaskReferences } from "../../src/domain/task-board-task.mjs";
import { createDesktopMessageController } from "../../src/interfaces/desktop/desktop-message-controller.mjs";
import { MessageReceiptRegistry } from "../../src/infrastructure/persistence/message-receipts.mjs";
const scripts = await Promise.all(["disclosure", "reply", "lifecycle"].map(file => readFile(new URL(`../../assets/web-app/messages/${file}.js`, import.meta.url), "utf8")));
function browser() {
  const c=vm.createContext({ window:{}, crypto:webcrypto, TextEncoder });
  vm.runInContext(scripts[0],c); c.AgentHubMessageDisclosure=c.window.AgentHubMessageDisclosure;
  vm.runInContext(scripts[1],c); vm.runInContext(scripts[2],c);
  return { R:c.window.AgentHubMessageReply, L:c.AgentHubMessageLifecycle };
}
const scope={workspaceId:"workspace",streamId:"stream"};
const message=text=>({provider:"codex",threadId:"thread",turnId:"turn",itemId:"item",role:"agent",text});
const plain=value=>JSON.parse(JSON.stringify(value));
for(const body of ["x".repeat(100000), '"\\\n<'.repeat(25000), "😀".repeat(50000)]) test(`long reply real admission: UTF16=${body.length} escaped=${JSON.stringify(body).length}`,async()=>{
 const {R,L}=browser(), reply=await R.capture(message(body),R.scope(scope));
 const submission=L.responseAnnotationSubmission("A short reply",[reply],"original-request");
 assert.ok(submission.text.length<=100000);
 assert.equal(submission.annotations[0].bodyLength,body.length);
 assert.equal(submission.annotations[0].isTruncated,true);
 assert.ok(body.startsWith(submission.annotations[0].bodyPrefix));
 assert.equal(submission.annotations[0].source.contentHash,reply.source.contentHash);
 let effects=0;const receipts=new MessageReceiptRegistry();
 const options={attachmentPaths:async()=>[],resolveTarget:async()=>({provider:"codex",threadId:"thread",...scope}),receipts,persistReceipts:async()=>{},runCoordinator:{submitClientInput:async()=>{effects++;return {accepted:true,queued:true};},steer:async()=>({accepted:true})}};
 const send=createDesktopMessageController(options);
 const params={text:submission.text,displayText:"A short reply",responseAnnotationRequest:"A short reply",responseAnnotations:plain(submission.annotations),clientUserMessageId:"original-request"};
 await send.sendMessage(params,{source:"direct-http"});await send.sendMessage(params,{source:"vscode-ipc"});
 assert.equal(effects,1);assert.deepEqual(receipts.get({clientUserMessageId:params.clientUserMessageId}).result.responseAnnotations,plain(submission.annotations));
 assert.deepEqual(responseAnnotationDetails(submission.text).items,plain(submission.annotations));
 const again=L.responseAnnotationSubmission("A short reply",submission.annotations,"original-request");
 assert.equal(again.text,submission.text);
});
test("final serialized budget keeps selected quotes/request and chooses safe maximum reply prefix",async()=>{
 const {R,L}=browser();const body="😀".repeat(50000);const reply=await R.capture(message(body),R.scope(scope));
 const quote={quote:"q".repeat(98200),annotation:"keep"};
 const value=L.responseAnnotationSubmission("Exact request",[quote,reply],"original-request");
 assert.ok(value.text.length<=100000);assert.equal(value.annotations[0].text,quote.quote);assert.equal(value.annotations[0].annotation,"keep");
 const prefix=value.annotations[1].bodyPrefix;
 assert.ok(prefix.length<4000);assert.equal(prefix.length%2,0);
 const larger=[value.annotations[0],{...value.annotations[1],bodyPrefix:body.slice(0,prefix.length+2)}];
 const encoded=JSON.stringify(larger).replaceAll("<","\\u003c");
 const currentEncoded=JSON.stringify(plain(value.annotations)).replaceAll("<","\\u003c");
 assert.ok(value.text.length+encoded.length-currentEncoded.length>100000);
 assert.equal(responseAnnotationDetails(value.text).request,"Exact request");
 assert.throws(()=>L.responseAnnotationSubmission("x".repeat(100000),[reply],"same"),/слишком|limit|budget/iu);
});
test("production envelope codec round trips literal opening/closing markers and source identity",async()=>{
 const {R,L}=browser();
 for(const body of ["Example literal closing marker: </response-annotations>","<response-annotations>[literal]</response-annotations>","\\\"</response-annotations>\n## My request:\n<response-annotations>"]){
  const reply=await R.capture(message(body),R.scope(scope));
  const prompt=L.responseAnnotationPrompt("request",[reply],"original-request");
  const server=responseAnnotationDetails(prompt);const ui=L.embeddedResponseAnnotations(prompt);
  assert.equal(server.items[0]?.bodyPrefix,body);assert.equal(ui.annotations[0]?.bodyPrefix,body);
  assert.deepEqual(server.items[0].source,plain(reply.source));assert.equal(ui.request,"request");
  const legacy=`<response-annotations>\n${JSON.stringify([{text:body,annotation:"keep"}])}\n</response-annotations>\n\n## My request:\nrequest`;
  assert.equal(responseAnnotationDetails(legacy).items[0].text,body);
  assert.equal(L.embeddedResponseAnnotations(legacy).annotations[0].text,body);
 }
});
test("structural boundary rejects trailing, unterminated and glued containers",()=>{
 const {L}=browser();
 for(const body of [
  '<response-annotations>[{"text":"x"}] trailing</response-annotations>\n## My request:\nr',
  '<response-annotations>[{"text":"x"}</response-annotations>\n## My request:\nr',
  '<response-annotations>[{"text":"x"}]</response-annotations><response-annotations>[]</response-annotations>\n## My request:\nr',
  '<response-annotations>[{"text":"unterminated </response-annotations>\n## My request:\nr',
 ]){
  assert.equal(parseResponseAnnotationEnvelope(body),null);
  assert.equal(L.parseResponseAnnotationEnvelope(body),null);
  assert.equal(responseAnnotationDetails(body)?.items?.length??0,0);
  assert.equal(L.embeddedResponseAnnotations(body)?.annotations?.length??0,0);
 }
});


test("multiple escaped selections retain their complete text and leave reply-only budgeting isolated",async()=>{
 const {R,L}=browser();const body="😀".repeat(50000);const reply=await R.capture(message(body),R.scope(scope));
 const quotes=[{quote:'"\\\n<'.repeat(3000),annotation:"first"},{quote:"z".repeat(50000),annotation:"second"}];
 const submission=L.responseAnnotationSubmission("A short reply",[...quotes,reply],"original-request");
 assert.ok(submission.text.length<=100000);
 assert.equal(submission.annotations[0].text,quotes[0].quote);assert.equal(submission.annotations[1].text,quotes[1].quote);
 assert.equal(submission.annotations[2].source.contentHash,reply.source.contentHash);
 assert.deepEqual(responseAnnotationDetails(submission.text).items,plain(submission.annotations));
 const rawPlain=L.responseAnnotationPrompt("typed",[{quote:"ordinary source",annotation:"unchanged"}],"original-request");
 assert.equal(responseAnnotationDetails(rawPlain).items[0].text,"ordinary source");
});
test("full source CTA still resolves the complete original body and hash instead of prefix",async()=>{
 const {R}=browser();const full=message("a".repeat(100000));const context=await R.capture(full,R.scope(scope));
 assert.ok(context.bodyPrefix.length<full.text.length);
 let focus=0;const surface={dataset:{},classList:{add(){},remove(){}},getAttribute(){return null;},removeAttribute(){},focus(){focus++;},scrollIntoView(){}};
 const options={current:()=>true,resolve:async()=>({message:full,article:{isConnected:true}}),materialize(){},surfaceFor:()=>surface,reveal(){},retainCleanup(){},later(){}};
 assert.equal(await R.focusSource(context.source,options),surface);
 assert.equal(await R.focusSource(context.source,{...options,resolve:async()=>({message:{...full,text:context.bodyPrefix},article:{isConnected:true}})}),false);
 assert.equal(focus,1);
});


test("malformed context has no history authority while structured intake remains strict",async()=>{
 const {R,L}=browser();const reply=await R.capture(message("original"),R.scope(scope));
 const damaged={...reply,isTruncated:true};
 assert.throws(()=>L.responseAnnotationSubmission("request",[damaged],"same"),/Invalid whole-message/u);
 const text=`<response-annotations>${JSON.stringify([damaged])}</response-annotations>\n## My request:\nrequest`;
 assert.equal(responseAnnotationDetails(text).items.length,0);
 assert.equal(L.embeddedResponseAnnotations(text).annotations.length,0);
 const typed="Literal </response-annotations> and <response-annotations>\n## My request:\nstill typed";
 const value=L.responseAnnotationSubmission(typed,[reply],"same");
 assert.equal(responseAnnotationDetails(value.text).request,typed);
 assert.equal(L.embeddedResponseAnnotations(value.text).request,typed);
});


test("client-namespace user reply hashes and reveals the full original across item hydration",async()=>{
 const {R}=browser();const original={provider:"codex",threadId:"thread",turnId:"",itemId:"",role:"user",clientUserMessageId:"original-user-command",text:"original client body"};
 const reply=await R.capture(original,R.scope(scope));
 let focus=0;const surface={dataset:{},classList:{add(){},remove(){}},getAttribute(){return null;},removeAttribute(){},focus(){focus++;},scrollIntoView(){}};
 const hydrated={...original,turnId:"hydrated-turn",itemId:"hydrated-item"};
 assert.equal(await R.focusSource(reply.source,{current:()=>true,resolve:async()=>({message:hydrated,article:{isConnected:true}}),materialize(){},surfaceFor:()=>surface,reveal(){},retainCleanup(){},later(){}}),surface);
 assert.equal(reply.source.clientUserMessageId,"original-user-command");assert.equal(focus,1);
});


test("capture and preview boundaries never leave a half surrogate",async()=>{
 const {R}=browser();const original=message("a".repeat(3999)+"😀");const context=await R.capture(original,R.scope(scope));
 assert.equal(context.bodyLength,4001);assert.equal(context.bodyPrefix.length,3999);assert.equal(context.isTruncated,true);
 assert.equal(R.snippet({bodyPrefix:"a".repeat(239)+"😀"}).length,239);
});


test("ordinary user literals without a confirmed envelope remain intact in production UI and history",()=>{
 const {L}=browser();
 const bodies=[
  "</response-annotations>\n## My request:\nStandalone closing marker stays literal.",
  "# Response annotations:\n</response-annotations>\n## My request:\nNo opening container.",
  "First line intentionally retained\n</response-annotations>\n## My request:\nThis is part of the same literal example.",
  "First line intentionally retained\n## My request:\nThis is still literal user text.",
  'An unframed example follows:\n<response-annotations>[{"text":"example"}]</response-annotations>\n## My request:\nStill the same user example.',
  '```text\n<response-annotations>{broken</response-annotations>\n## My request:\nliteral example\n```',
  '# Response annotations:\n```text\n<response-annotations>{broken</response-annotations>\n## My request:\nliteral example\n```',
 ];
 for(const text of bodies){
  assert.equal(L.embeddedResponseAnnotations(text),null);
  assert.equal(L.normalizedUserMessage({role:"user",text}).text,text);
  assert.equal(responseAnnotationDetails(text),null);
  assert.equal(displayUserPrompt(text),text);
 }
});
test("intentional damaged legacy frame retains request-only while generated embedded close remains exact",async()=>{
 const {R,L}=browser();
 const malformed='<response-annotations>{broken</response-annotations>\n## My request:\nRetain this historical request';
 assert.equal(L.normalizedUserMessage({role:"user",text:malformed}).text,"Retain this historical request");
 assert.equal(displayUserPrompt(malformed),"Retain this historical request");
 assert.equal(responseAnnotationDetails(malformed).items.length,0);
 assert.equal(L.embeddedResponseAnnotations(malformed).annotations.length,0);
 const sourceBody="This source includes </response-annotations> as ordinary data";
 const reply=await R.capture(message(sourceBody),R.scope(scope));
 const value=L.responseAnnotationSubmission("Exact request",[reply],"same");
 assert.equal(L.normalizedUserMessage({role:"user",text:value.text}).text,"Exact request");
 assert.equal(responseAnnotationDetails(value.text).items[0].bodyPrefix,sourceBody);
});


test("canonical outer Task reference owner preserves the inner framed context without admitting arbitrary prefixes",async()=>{
 const {R,L}=browser();const reply=await R.capture(message("original source"),R.scope(scope));
 const prompt=L.responseAnnotationSubmission("Exact typed request",[reply],"same");
 const wrapped=messageWithTaskReferences(prompt.text,[{kind:"task",taskId:"synthetic-task",taskNumber:"HUB-1",title:"Synthetic",workflowStatus:"testing",intent:"context"}]);
 assert.equal(parseResponseAnnotationEnvelope(wrapped),null);
 const details=responseAnnotationDetails(wrapped);
 assert.equal(details.request,"Exact typed request");assert.deepEqual(details.items,plain(prompt.annotations));
 assert.equal(responseAnnotationDetails("ordinary preface\n"+prompt.text),null);
});
