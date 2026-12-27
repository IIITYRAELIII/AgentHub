import assert from 'node:assert/strict';
import test from 'node:test';
import {codexAssistantResponseProjection as project} from '../../src/domain/codex-response-annotation.mjs';

function references(result) {
  const text=result.text.replace(/\r\n?/gu,'\n').trim();
  for(const ref of result.responseAnnotationReferences) {
    assert.ok(ref.position);
    assert.equal(text.slice(ref.position.start,ref.position.end),`Цитата ${ref.index}`);
  }
  return result.responseAnnotationReferences.map(({index})=>({index}));
}

test('generic annotation aliases share indices and streamed boundaries with legacy markers',()=>{
  for(const alias of ['agent','codex']) {
    const marker=`:${alias}-annotation{index="2"}`;
    for(const prefix of [':'+alias, ':'+alias+'-annotation{', ':'+alias+'-annotation{index="2']) {
      assert.deepEqual(project('Answer '+prefix),{text:'Answer ',responseAnnotationReferences:[]});
    }
    for(const text of ['`'+marker+'`','```text\n'+marker+'\n```','\\'+marker,'``multi\n'+marker+'\nline``']) {
      assert.deepEqual(project(text),{text,responseAnnotationReferences:[]});
    }
    for(const index of ['0','21','-1','1.5','9007199254740993','abc']) {
      assert.deepEqual(project(`:${alias}-annotation{index="${index}"}`),{text:'Цитата',responseAnnotationReferences:[]});
    }
  }
  const result=project(':agent-annotation{index="1"} First :codex-annotation{index="1"} same\n:codex-annotation{index="2"} Second :agent-annotation{index="2"} same');
  assert.deepEqual(references(result),[{index:1},{index:2}]);
  assert.equal((result.text.match(/Цитата /gu)??[]).length,2);
  assert.doesNotMatch(result.text,/:agent|:codex/u);
  assert.match(result.text,/First.*same/u);
});

test('inline provider annotation becomes a reference without losing surrounding prose',()=>{
  const result=project('Зафиксировал: **историю перенести**. :codex-annotation{index="1"}\nСледующий абзац.');
  assert.deepEqual(references(result),[{index:1}]);
  assert.equal(result.text,'Зафиксировал: **историю перенести**. \nЦитата 1\nСледующий абзац.');
});

test('square-bracket markers use the same positions and targets as brace markers',()=>{
  const braces=':agent-annotation{index="1"} Первый.\r\nДальше :codex-annotation{index="2"} конец.';
  const brackets=':agent-annotation[index="1"] Первый.\r\nДальше :codex-annotation[index="2"] конец.';
  const expected=project(braces);
  assert.deepEqual(references(expected),[{index:1},{index:2}]);
  const supplied=expected.responseAnnotationReferences.map(ref=>({
    ...ref,target:{itemId:'user-'+ref.index,origin:'native-item'},
  }));
  const addressed=project(brackets,supplied);
  assert.deepEqual(addressed,project(braces,supplied));
  assert.deepEqual(addressed.responseAnnotationReferences.map(ref=>ref.target.itemId),['user-1','user-2']);

  const mixed=project(':agent-annotation[index="1"] Первый :codex-annotation{index="1"} повтор');
  assert.deepEqual(references(mixed),[{index:1}]);
  assert.match(mixed.text,/Первый.*повтор/u);
});

test('square-bracket fragments, invalid indices and literals follow the existing rules',()=>{
  for(const alias of ['agent','codex']) {
    const head=':'+alias+'-annotation';
    const marker=head+'[index="2"]';
    for(let i=alias.length+1;i<marker.length;i++) {
      assert.deepEqual(project('Ответ '+marker.slice(0,i)),{text:'Ответ ',responseAnnotationReferences:[]});
    }
    for(const text of ['`'+marker+'`','```text\n'+marker+'\n```','\\'+marker,
      head+'[index="2"}',head+'{index="2"]']) {
      assert.deepEqual(project(text),{text,responseAnnotationReferences:[]});
    }
    assert.deepEqual(project(head+'[index="21"]'),{text:'Цитата',responseAnnotationReferences:[]});
  }
});

test('batch-addressed annotation remains hidden while streaming and keeps both exact targets', () => {
  const first = ':agent-annotation{index="1" batch="client-a"}';
  const second = ':codex-annotation{index="1" batch="client-b"}';
  for (let end = ':agent'.length; end < first.length; end++) {
    assert.deepEqual(project('Answer ' + first.slice(0, end)), { text: 'Answer ', responseAnnotationReferences: [] });
  }
  const result = project(first + ' Alpha ' + second + ' Beta ' + first);
  assert.deepEqual(references(result), [{ index: 1 }, { index: 1 }]);
  assert.deepEqual(result.responseAnnotationReferences.map(ref => ref.target.clientUserMessageId), ['client-a', 'client-b']);
  const invalid = project(':agent-annotation{index="1" batch="invalid id"}');
  assert.deepEqual(invalid.responseAnnotationReferences[0].target, { unresolved: true, explicitBatch: true });
});
test('explicit batch addresses agree across delimiter forms and aliases', () => {
  const first = ':agent-annotation{index="1" batch="client-a"}';
  const firstSquare = ':agent-annotation[index="1" batch="client-a"]';
  const second = ':codex-annotation[index="1" batch="client-b"]';
  for (const [curly, square] of [[first, firstSquare],
    [':codex-annotation{index="1" batch="client-b"}', second]]) {
    for (let end = curly.indexOf('index='); end < curly.length; end++) {
      const expected = { text: 'Answer ', responseAnnotationReferences: [] };
      assert.deepEqual(project('Answer ' + curly.slice(0, end)), expected);
      assert.deepEqual(project('Answer ' + square.slice(0, end)), expected);
    }
    assert.deepEqual(project(square + ' First.'), project(curly + ' First.'));
    assert.deepEqual(project('Inline ' + square), project('Inline ' + curly));
    const literal = '`' + square + '`';
    assert.deepEqual(project(literal), { text: literal, responseAnnotationReferences: [] });
    const mismatched = square.slice(0, -1) + '}';
    assert.deepEqual(project(mismatched), { text: mismatched, responseAnnotationReferences: [] });
  }
  const mixed = project(first + ' Alpha ' + second + ' Beta ' + firstSquare);
  assert.deepEqual(references(mixed), [{ index: 1 }, { index: 1 }]);
  assert.deepEqual(mixed.responseAnnotationReferences.map(ref => ref.target.clientUserMessageId), ['client-a', 'client-b']);
  const invalid = project(':agent-annotation[index="1" batch="invalid id"]');
  assert.deepEqual(invalid.responseAnnotationReferences[0].target, { unresolved: true, explicitBatch: true });
});

test('a compact batch uses its one canonical UUID encoding and rejects damaged tokens', () => {
  const id = "e23438cc-d783-46ab-becf-3cdc9a42d957";
  const batch = Buffer.from(id.replaceAll("-", ""), "hex").toString("base64url");
  const marker = address => `:agent-annotation{index="1" batch="${address}"}`;
  const literal = project(marker(id));
  const compact = project(marker("~" + batch));
  assert.equal(literal.text, compact.text);
  assert.deepEqual(literal.responseAnnotationReferences[0].target,
    { clientUserMessageId: id, batchScoped: true, explicitBatch: true, literalBatch: true });
  assert.deepEqual(compact.responseAnnotationReferences[0].target,
    { clientUserMessageId: id, batchScoped: true, explicitBatch: true, compactBatch: "~" + batch });
  for (const damaged of [batch.slice(1), batch + "=", batch.slice(0, -1) + "R"]) {
    assert.deepEqual(project(marker("~" + damaged)).responseAnnotationReferences[0].target,
      { unresolved: true, explicitBatch: true });
  }
});

test('split inline marker stays hidden until complete and duplicate references collapse',()=>{
  assert.equal(project('Ответ. :codex-annotation{index="').text,'Ответ. ');
  const result=project('Ответ. :codex-annotation{index="2"} Дальше :codex-annotation{index="2"} конец');
  assert.deepEqual(references(result),[{index:2}]);
  assert.doesNotMatch(result.text,/:codex-annotation/);
  assert.match(result.text,/Дальше .*конец/);
});
test('inline code, fenced code and multiline code spans retain literal markers',()=>{
  for(const text of ['Пример `:codex-annotation{index="1"}`.', '``text\n:codex-annotation{index="1"}\ntext``', '```text\n:codex-annotation{index="1"}\n```']) assert.deepEqual(project(text),{text,responseAnnotationReferences:[]});
});
test('invalid inline indices are readable but never gain an interactive identity',()=>{
  const result=project('До :codex-annotation{index="abc"} после');
  assert.deepEqual(references(result),[]);
  assert.equal(result.text,'До \nЦитата\nпосле');
});

test('line-start marker tails retain additional references and code boundaries',()=>{
  const marker = ':codex-annotation{index="1"}';
  const second = ':codex-annotation{index="2"}';
  assert.deepEqual(references(project(`${marker} Later ${second}`)),[{index:1},{index:2}]);
  assert.doesNotMatch(project(`${marker} Later :codex-annotation{index="`).text,/:codex/);
  for(const prefix of ['',`${marker}\n`]) {
    const result=project(`${prefix}${marker} \`literal\n${second}\nend\``);
    assert.deepEqual(references(result),[{index:1}]);
    assert.ok(result.text.includes(second));
  }
});

test('escaped and unmatched backticks do not hide ordinary annotation markers',()=>{
  const marker = ':codex-annotation{index="1"}';
  for(const text of [`Example \\\`outside ${marker}`, `A \`unclosed\n\n${marker}`, `A \`unclosed ${marker}`]) {
    assert.deepEqual(references(project(text)),[{index:1}]);
  }
  const literal = `A \`inside \\\` ${marker}`;
  assert.deepEqual(references(project(literal)),[{index:1}]);
  const escapedFirstTick = '\\``' + marker + '`';
  assert.deepEqual(project(escapedFirstTick),{text:escapedFirstTick,responseAnnotationReferences:[]});
  for(const text of ['\\'+marker,'\\:codex-annotation{index="']) {
    assert.deepEqual(project(text),{text,responseAnnotationReferences:[]});
  }
});
