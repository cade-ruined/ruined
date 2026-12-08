import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseFragment } from "parse5";
import ts from "typescript";

const require=createRequire(import.meta.url),cache=new Map();
const fullComponents=new Set(["OperatorMemberRecord","OperatorMemberWorkspace","OperatorMemberCalendarInvitations"]);
function load(path) {
  if(cache.has(path))return cache.get(path);
  const js=ts.transpileModule(readFileSync(new URL('../'+path,import.meta.url),'utf8'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true},
  }).outputText;
  const mod={exports:{}};cache.set(path,mod.exports);
  new Function('require','module','exports',js)(name=>{
    if(name==='react'||name==='react/jsx-runtime')return require(name);
    if(name==='next/link')return {__esModule:true,default:({children,...props})=>React.createElement('a',props,children)};
    if(name==='@/components/platform/OperatorPageFrame')return {__esModule:true,default:({children})=>React.createElement('main',null,children)};
    if(name==='@/components/platform/OperatorMemberActions')return {OperatorNoteAction:()=>null,OperatorTaskCreateAction:()=>null,OperatorOverrideAction:()=>null};
    if(name==='@/components/platform/operatorStyles')return load('src/components/platform/operatorStyles.ts');
    if(name.startsWith('@/components/platform/')) {
      const component=name.split('/').at(-1);
      return fullComponents.has(component)?load('src/components/platform/'+component+'.tsx'):{__esModule:true,default:()=>null};
    }
    if(name.startsWith('@/lib/'))return load(name.replace('@/','src/')+'.ts');
    throw new Error('Unexpected dependency '+name);
  },mod,mod.exports);
  cache.set(path,mod.exports);return mod.exports;
}
const Record=load('src/components/platform/OperatorMemberRecord.tsx').default;
const preview=load('src/lib/platform/ops-preview.ts');
const walk=node=>[node,...(node.childNodes??[]).flatMap(walk)];
const attr=(node,name)=>node.attrs?.find(a=>a.name===name)?.value;
const text=node=>node.nodeName==='#text'?node.value:(node.childNodes??[]).map(text).join('');
function render(roles,isPreview) {
  const record=structuredClone(preview.getPreviewOpsMemberRecord('preview-01'));
  record.access.roles=roles;
  return parseFragment(renderToStaticMarkup(React.createElement(Record,{record,preview:isPreview})));
}

test('the actual member Workspace retains Calendar history inside the Journey panel for administrators',()=>{
  for(const isPreview of [false,true]) {
    const tree=render(['ops_admin'],isPreview),nodes=walk(tree);
    const journey=nodes.find(node=>attr(node,'data-member-view')==='journey');
    assert.ok(journey,'Journey must be a recognized Workspace panel');
    const disclosure=walk(journey).find(node=>node.tagName==='details'&&attr(node,'id')==='calendar-invitations');
    assert.ok(disclosure,'Calendar history must survive the actual Workspace child filtering');
    assert.equal(nodes.filter(node=>attr(node,'id')==='calendar-invitations').length,1);
    assert.equal(text(disclosure.childNodes.find(node=>node.tagName==='summary')),'Calendar invitations');
    assert.match(text(disclosure),/not inbox delivery or a live guest-list check/);
    assert.ok(nodes.some(node=>node.tagName==='button'&&attr(node,'aria-controls')==='member-view-journey'));
    if(isPreview)assert.match(text(disclosure),/invitation history will appear here/);
  }
});

test('the actual member Workspace does not render Calendar history for non-administrators',()=>{
  for(const roles of [[],['guide'],['circle_leader'],['ops_support']]) {
    const nodes=walk(render(roles,true));
    assert.ok(nodes.some(node=>attr(node,'data-member-view')==='journey'));
    assert.equal(nodes.some(node=>attr(node,'id')==='calendar-invitations'),false);
    assert.equal(nodes.some(node=>node.tagName==='summary'&&text(node)==='Calendar invitations'),false);
  }
});
