import test, {after} from 'node:test';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {launchBrowser as launchNativeBrowser,openFixture,snapshot} from './composer-production.fixture.mjs';
async function launchBrowser(){
 const browser=await launchNativeBrowser();
 const close=browser.close.bind(browser);
 const newPage=browser.newPage.bind(browser);
 const pages=[];
 browser.newPage=async options=>{const page=await newPage(options);pages.push(page);return page;};
 browser.close=async()=>{
  for(const page of pages) if(!page.isClosed()) await drainFixtureReads(page);
  await close();
 };
 return browser;
}
async function drainFixtureReads(page){
 await page.evaluate(()=>{
  const p=window.__scrollCase??window.__anchorControl;
  if(!p) return;
  p.hold=false;
  for(const m of p.held.splice(0)) p.respond(m,p.histories[m.params.streamId]);
 });
 await page.unrouteAll({behavior:'wait'});
}
const A=process.env.AGENT_HUB_UI_EVIDENCE_DIR || await mkdtemp(path.join(os.tmpdir(),'hub-retained-anchor-'));
after(async()=>{if(!process.env.AGENT_HUB_UI_EVIDENCE_DIR) await rm(A,{recursive:true,force:true});});
const assetOverrides=process.env.AGENT_HUB_TEST_OVERRIDE_WEB_APP_ROOT ? Object.fromEntries(await Promise.all(['app.js','hub-client.js'].map(async n=>[n,await readFile(path.join(process.env.AGENT_HUB_TEST_OVERRIDE_WEB_APP_ROOT,n))]))) : {};

test('return from another stream restores the latest position inside a long live turn', async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1060, height: 850 } });
    await openFixture(page, { surface: 'web', fixtureSnapshot: snapshot(), fixtureHistory: history('a'), assetOverrides });
    await page.getByText('Answer a/3', { exact: false }).first().waitFor();
    const results = await page.evaluate(async () => {
      const app = window.AgentHub;
      const scroll = document.querySelector('[data-chat-scroll]');
      const live = document.querySelector('[data-chat-live]');
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const move = top => {
        scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: top - scroll.scrollTop, bubbles: true }));
        scroll.scrollTop = top;
      };
      app.setMessages('stream-b', [{ id: 'b', role: 'user', text: 'Short stream' }]);
      app.setLive('stream-a', { provider: 'codex', threadId: 'thread-a', turnId: 'live-a',
        text: Array.from({ length: 90 }, (_, i) => 'Live paragraph ' + i).join('\n\n') });
      await settle();
      move(400);
      app.selectTask('stream-b');
      app.selectTask('stream-a');
      await settle();
      const result = [];
      for (const distance of [0, 330, 0]) {
        move(scroll.scrollHeight - scroll.clientHeight - distance);
        const offset = live.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        if (offset >= 0) throw new Error('test must leave the entire history above the viewport');
        app.selectTask('stream-b');
        app.selectTask('stream-a');
        const measure = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight;
        const immediate = measure();
        await settle();
        result.push({ distance, immediate, settled: measure() });
      }
      return result;
    });
    for (const { distance, immediate, settled } of results) {
      assert.ok(Math.abs(immediate - distance) <= 2 && Math.abs(settled - distance) <= 2,
        JSON.stringify({ distance, immediate, settled }));
    }
  } finally { await browser.close(); }
});
const history=(suffix,count=4)=>({streamId:'stream-'+suffix,provider:'codex',threadId:'thread-'+suffix,start:0,end:count,total:count,messageTotal:count*2,nextBefore:null,version:suffix+'-'+count,items:Array.from({length:count},(_,i)=>({id:'turn-'+suffix+'-'+i,completed:true,terminalRevision:1,messages:[{role:'user',itemId:'u-'+suffix+'-'+i,text:'Question '+suffix+'/'+i},{role:'agent',itemId:'f-'+suffix+'-'+i,phase:'final',text:'Answer '+suffix+'/'+i+'\n\n'+'Retained existing visible paragraph. '.repeat(120)}]}))});
for (const arrival of ['before return', 'after return', 'after scrolling', 'after exact navigation']) {
  test('a live reading position after eviction with final delivery ' + arrival, () => checkFinalArrival(arrival));
}

async function checkFinalArrival(arrival) {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1060, height: 850 } });
    await openFixture(page, { surface: 'web', fixtureSnapshot: snapshot(), fixtureHistory: history('a'), assetOverrides });
    await page.getByText('Answer a/3', { exact: false }).first().waitFor();
    const offsets = await page.evaluate(async arrival => {
      const app = window.AgentHub;
      const scroll = document.querySelector('[data-chat-scroll]');
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rows = Array.from({ length: 155 }, (_, i) => 'Reading line ' + i);
      const answer = { provider: 'codex', threadId: 'thread-a', turnId: 'reading-turn', text: rows.join('\n\n') };
      const offset = surface => [...surface.querySelectorAll('p')].find(row => row.textContent === rows[80])
        .getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      app.selectTask('stream-b');
      if (!app.releaseTaskHistory('stream-a')) throw new Error('test must evict the inactive history');
      app.setLive('stream-a', answer);
      app.selectTask('stream-a');
      await settle();
      const live = document.querySelector('[data-chat-live]');
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -440, bubbles: true }));
      scroll.scrollTop += offset(live) - 100;
      await settle();
      const before = offset(live);
      app.selectTask('stream-b');
      app.setLive('stream-a', null);
      const previous = { ...answer, role: 'agent', id: 'previous', itemId: 'earlier-final',
        turnId: 'earlier', terminalRevision: 1 };
      const finalHistory = [previous,
        { ...answer, role: 'agent', id: 'durable', phase: 'final', terminalRevision: 1 },
        { ...answer, role: 'agent', id: 'foreign', threadId: 'other-thread', terminalRevision: 1 },
      ];
      app.setMessages('stream-a', arrival === 'before return' ? finalHistory : [previous]);
      app.selectTask('stream-a');
      let expected = before;
      let target = 'durable';
      if (arrival !== 'before return') {
        await settle();
        if (arrival === 'after scrolling' || arrival === 'after exact navigation') {
          target = 'previous';
          if (arrival === 'after scrolling') {
            scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -440, bubbles: true }));
            scroll.scrollTop = 500;
          } else if (!app.focusLoadedAnswer(previous, previous.itemId)) {
            throw new Error('test must focus the explicitly addressed earlier answer');
          }
          await settle();
          expected = offset(document.querySelector('[data-message-id="previous"]'));
        }
        app.setMessagesPreservingScroll('stream-a', finalHistory);
      }
      const article = document.querySelector('[data-message-id="' + target + '"]');
      const immediate = offset(article);
      await settle();
      return { before, expected, immediate, settled: offset(article) };
    }, arrival);
    assert.ok(Math.abs(offsets.before - 100) <= 2);
    assert.ok([offsets.immediate, offsets.settled].every(value => Math.abs(value - offsets.expected) <= 2),
      JSON.stringify(offsets));
  } finally { await browser.close(); }
}

test('return preserves the same visible text when a retained inactive page receives a new final', {timeout:30000},async()=>{
 const browser=await launchBrowser();
 try{
  const page=await browser.newPage({viewport:{width:1280,height:900}});page.setDefaultTimeout(5000);
  const errors=await openFixture(page,{surface:'web',fixtureSnapshot:snapshot(),fixtureHistory:history('a'),assetOverrides});
  await page.evaluate(histories=>{
   const bridge=window.__fixtureBridge,old=bridge.postMessage.bind(bridge);
   const p=window.__scrollCase={histories,hold:false,held:[]};
   p.respond=(m,result)=>window.dispatchEvent(new MessageEvent('message',{data:{type:'agenthub:control-result',id:m.id,ok:true,result}}));
   bridge.postMessage=m=>{
    if(['open-task','task-history','select-task'].includes(m.action)){
     if(p.hold&&m.params.streamId==='stream-b'&&m.action==='task-history'){p.held.push(m);return;}
     if(m.action==='select-task'){queueMicrotask(()=>p.respond(m,window.__agentHubFixture.snapshot));return;}
     window.__agentHubFixture.history=p.histories[m.params.streamId];
    }
    return old(m);
   };
  },{'stream-a':history('a'),'stream-b':history('b')});
  const click=s=>page.locator('.stream-tabs-track [data-stream-tab-id="stream-'+s+'"]').click();
  await click('b');await page.getByText('Answer b/3',{exact:false}).first().waitFor();
  await page.locator('[data-chat-scroll]').evaluate(n=>{n.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,bubbles:true}));n.scrollTop=650;});
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const before=await page.locator('[data-chat-scroll]').evaluate(n=>({top:n.scrollTop,height:n.scrollHeight,viewport:n.clientHeight}));
  await click('a');await page.getByText('Answer a/3',{exact:false}).first().waitFor();
  await page.evaluate(()=>{window.__scrollCase.hold=true;});
  await click('b');await page.waitForFunction(()=>window.__scrollCase.held.length>0);
  await click('a');await page.getByText('Answer a/3',{exact:false}).first().waitFor();
  await page.evaluate(h=>{const p=window.__scrollCase;p.histories['stream-b']=h;p.respond(p.held[0],h);},history('b',5));
  await page.waitForFunction(()=>window.AgentHubCommandTrace.diagnostics().pending>0);
  // The existing app setter is an observation port only; no private cache or
  // render implementation is replaced. Wait for the inactive page projection.
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  await click('b');await page.getByText('Answer b/4',{exact:false}).first().waitFor();
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const after=await page.locator('[data-chat-scroll]').evaluate(n=>({top:n.scrollTop,height:n.scrollHeight,viewport:n.clientHeight}));
  const result={before,after,errors,url:page.url(),title:await page.title()};
  await writeFile(A+'/background-scroll.json',JSON.stringify(result,null,2));
  await page.screenshot({path:A+'/background-scroll.png'});
  assert.deepEqual(errors,[]);
  assert.ok(Math.abs(after.top-before.top)<=2,'appending an inactive final must not move the returning reader away from the same existing text: '+JSON.stringify(result));
 }finally{await browser.close();}
});

test('inactive prepend preserves the visible message; a pinned reader still follows appended finals', {timeout:30000},async()=>{
 const browser=await launchBrowser();
 try{
  for(const pinned of [false,true]){
   const page=await browser.newPage({viewport:{width:1280,height:900}});page.setDefaultTimeout(5000);
   const errors=await openFixture(page,{surface:'web',fixtureSnapshot:snapshot(),fixtureHistory:history('a'),assetOverrides});
   await page.evaluate(histories=>{
    const bridge=window.__fixtureBridge,old=bridge.postMessage.bind(bridge);
    const p=window.__anchorControl={histories,hold:false,held:[]};
    p.respond=(m,result)=>window.dispatchEvent(new MessageEvent('message',{data:{type:'agenthub:control-result',id:m.id,ok:true,result}}));
    bridge.postMessage=m=>{
     if(['open-task','task-history','select-task'].includes(m.action)){
      if(p.hold&&m.params.streamId==='stream-b'&&m.action==='task-history'){p.held.push(m);return;}
      if(m.action==='select-task'){queueMicrotask(()=>p.respond(m,window.__agentHubFixture.snapshot));return;}
      window.__agentHubFixture.history=p.histories[m.params.streamId];
     }
     return old(m);
    };
   },{'stream-a':history('a'),'stream-b':history('b')});
   const click=s=>page.locator('.stream-tabs-track [data-stream-tab-id="stream-'+s+'"]').click();
   await click('b');await page.getByText('Answer b/3',{exact:false}).first().waitFor();
   await page.locator('[data-chat-scroll]').evaluate((n,pinned)=>{
    n.dispatchEvent(new WheelEvent('wheel',{deltaY:pinned?100:-100,bubbles:true}));
    n.scrollTop=pinned?n.scrollHeight:650;
   },pinned);
   await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
   const before=await page.locator('[data-chat-scroll]').evaluate(n=>{
    const viewport=n.getBoundingClientRect().top;
    const message=[...document.querySelectorAll('[data-chat-log] [data-message-id]')].find(m=>m.getBoundingClientRect().bottom>=viewport);
    return {top:n.scrollTop,id:message.dataset.messageId,offset:message.getBoundingClientRect().top-viewport};
   });
   await click('a');await page.getByText('Answer a/3',{exact:false}).first().waitFor();
   await page.evaluate(()=>{window.__anchorControl.hold=true;});
   await click('b');await page.waitForFunction(()=>window.__anchorControl.held.length>0);
   await click('a');await page.getByText('Answer a/3',{exact:false}).first().waitFor();
   const next=history('b',5);
   if(!pinned){next.items=[next.items[4],...next.items.slice(0,4)];next.version='b-prepend';}
   await page.evaluate(h=>{const p=window.__anchorControl;p.histories['stream-b']=h;p.respond(p.held[0],h);},next);
   await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
   await click('b');await page.getByText('Answer b/4',{exact:false}).first().waitFor();
   await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
   const after=await page.locator('[data-chat-scroll]').evaluate((n,id)=>{
    const message=[...document.querySelectorAll('[data-chat-log] [data-message-id]')].find(m=>m.dataset.messageId===id);
    return {top:n.scrollTop,distance:n.scrollHeight-n.clientHeight-n.scrollTop,offset:message.getBoundingClientRect().top-n.getBoundingClientRect().top};
   },before.id);
   if(pinned) assert.ok(after.distance<=2,'a previously pinned reader follows the new bottom');
   else assert.ok(Math.abs(after.offset-before.offset)<=2,'prepend preserves the original visible message offset: '+JSON.stringify({before,after}));
   if(!pinned){
    await click('a');
    await page.getByText('Answer a/3',{exact:false}).first().waitFor();
    await page.evaluate(()=>{
     document.querySelector('.stream-tabs-track [data-stream-tab-id="stream-b"]').click();
     const n=document.querySelector('[data-chat-scroll]');
     n.dispatchEvent(new WheelEvent('wheel',{deltaY:100,bubbles:true}));
     n.scrollTop=900;
    });
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    assert.equal(await page.locator('[data-chat-scroll]').evaluate(n=>n.scrollTop),900,'queued restoration cannot override newer user scroll intent');
   }
   assert.deepEqual(errors,[]);
   await drainFixtureReads(page);
   await page.close();
  }
 }finally{await browser.close();}
});

test('append, prepend and delivery changes leave other retained cards untouched', async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1060, height: 850 } });
    const errors = await openFixture(page, { surface: 'web', fixtureSnapshot: snapshot(),
      fixtureHistory: history('a'), assetOverrides });
    await page.getByText('Answer a/3', { exact: false }).first().waitFor();
    const observed = await page.evaluate(async () => {
      const app = window.AgentHub;
      const scroll = document.querySelector('[data-chat-scroll]');
      const log = document.querySelector('[data-chat-log]');
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const card = index => ({
        id: 'preserved-card-' + index,
        itemId: 'item-' + index,
        turnId: 'turn-' + index,
        provider: 'codex',
        threadId: 'thread-a',
        role: index === 8 ? 'user' : 'agent',
        phase: index === 8 ? undefined : 'final',
        terminalRevision: index === 8 ? undefined : 1,
        time: '2026-12-26T14:00:00.000Z',
        text: ('Paragraph ' + index + '\n\n').repeat(12),
        ...(index === 8 ? { delivery: 'Waiting for provider', deliveryState: 'sending', projectionState: 'optimistic' } : {}),
      });
      let messages = Array.from({ length: 24 }, (_, index) => card(index));
      const update = next => app.setMessagesPreservingScroll('stream-a', next);
      app.setMessages('stream-a', messages);
      await frame();
      await frame();
      const reading = log.querySelector('[data-message-id="preserved-card-12"]');
      const delivery = log.querySelector('[data-message-id="preserved-card-8"]');
      scroll.scrollTop += reading.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      await frame();
      const offset = () => reading.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      const expectedOffset = offset();
      const records = [];
      const observing = new MutationObserver(batch => records.push(...batch));
      observing.observe(log, { subtree: true, childList: true, attributes: true, characterData: true });

      async function apply(next, changedId) {
        const previous = Array.from(log.querySelectorAll('[data-message-id]'));
        records.length = 0;
        update(next);
        await frame();
        await frame();
        records.push(...observing.takeRecords());
        const unchanged = previous.filter(article => article.dataset.messageId !== changedId);
        const retainedIds = new Set(unchanged.map(article => article.dataset.messageId));
        const affected = new Set();
        for (const { target, addedNodes, removedNodes } of records) {
          const article = (target.nodeType === 1 ? target : target.parentElement)?.closest('[data-message-id]');
          if (retainedIds.has(article?.dataset.messageId)) affected.add(article.dataset.messageId);
          for (const child of [...addedNodes, ...removedNodes]) {
            if (!(child instanceof Element)) continue;
            const contained = child.matches('[data-message-id]')
              ? [child] : child.querySelectorAll('[data-message-id]');
            for (const item of contained) {
              if (retainedIds.has(item.dataset.messageId)) affected.add(item.dataset.messageId);
            }
          }
        }
        return {
          affected: [...affected],
          retained: unchanged.every(article => log.contains(article)),
          offset: offset(),
        };
      }

      try {
        messages = [...messages, card(24)];
        const appended = await apply(messages);
        messages = [card(-2), card(-1), ...messages];
        const prepended = await apply(messages);
        messages = messages.map(message => message.id === 'preserved-card-8'
          ? { ...message, delivery: 'Provider accepted', deliveryState: 'accepted', projectionState: 'active' } : message);
        const delivered = await apply(messages, 'preserved-card-8');
        return { appended, prepended, delivered, expectedOffset,
          delivery: delivery.querySelector('.msg-delivery').textContent,
          deliveryState: delivery.dataset.deliveryState,
          deliveryRetained: log.contains(delivery),
          olderVisible: Boolean(log.querySelector('[data-message-id="preserved-card--2"]')),
          newVisible: Boolean(log.querySelector('[data-message-id="preserved-card-24"]')),
        };
      } finally {
        observing.disconnect();
      }
    });
    for (const result of [observed.appended, observed.prepended, observed.delivered]) {
      assert.deepEqual(result.affected, []);
      assert.equal(result.retained, true);
      assert.ok(Math.abs(result.offset - observed.expectedOffset) <= 2);
    }
    assert.equal(observed.olderVisible, true);
    assert.equal(observed.newVisible, true);
    assert.equal(observed.delivery, 'Provider accepted');
    assert.equal(observed.deliveryState, 'accepted');
    assert.equal(observed.deliveryRetained, true);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
