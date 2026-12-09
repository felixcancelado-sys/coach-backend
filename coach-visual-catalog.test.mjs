import test from "node:test";
import assert from "node:assert/strict";
import {topics} from "./coach-visual-catalog-data.mjs";
import {catalogVisualAllowed,conceptFromCoachTurn,emitCatalogVisual} from "./coach-visual-catalog.mjs";
test("all active mappings resolve exactly in their own topic",()=>{
  let count=0;
  for(const [topic,map] of Object.entries(topics))for(const [item,id] of Object.entries(map)){
    assert.equal(conceptFromCoachTurn(topic,[item],`Muy bien. Repeat after me: \"${item}\".`),id,topic+" / "+item);count++;
  }
  assert.ok(count>250);
});
test("orange color and fruit, exact phrases, no guessing",()=>{
  assert.equal(conceptFromCoachTurn("colors",["Orange"],"Repeat after me: Orange."),"colors/orange");
  assert.equal(conceptFromCoachTurn("food",["Orange"],"Repeat after me: Orange."),"food/orange");
  assert.equal(conceptFromCoachTurn("Frases de marzo",["Wash your hands"],"Repeat after me: Wash your hands."),"phrases/wash-your-hands");
  for(const text of ["orange","Repeat after me: orange or apple","Repeat after me: orange. Repeat after me: apple","Repeat after me: oranges",null])assert.equal(conceptFromCoachTurn("food",["Orange"],text),null);
  assert.equal(conceptFromCoachTurn("food",["Apple"],"Repeat after me: Orange"),null);
  assert.equal(conceptFromCoachTurn("__proto__",["Orange"],"Repeat after me: Orange"),null);
});
test("server switch, permission and mode required",()=>{
 const yes={enabled:"true",requested:true,authorized:true,topic:"food"};assert.equal(catalogVisualAllowed(yes),true);
 for(const patch of [{enabled:"false"},{requested:false},{authorized:false},{topic:"unknown"}])assert.equal(catalogVisualAllowed({...yes,...patch}),false);
});
test("wire compatibility, no transcript leaks, congested and broken sockets safe",()=>{
 const sent=[];const ws={OPEN:1,readyState:1,bufferedAmount:0,send(v,cb){sent.push(JSON.parse(v));cb();}};
 emitCatalogVisual(ws,true,"colors",["Red"],"Repeat after me: Red");
 emitCatalogVisual(ws,true,"food",["Orange"],"Private text. Repeat after me: Orange");
 emitCatalogVisual(ws,true,"food",["Orange"],"Private text only");
 assert.deepEqual(sent,[{type:"visualPilotColor",color:"red"},{type:"visualConcept",conceptId:"food/orange"},{type:"visualConcept",conceptId:null}]);
 ws.bufferedAmount=65537;emitCatalogVisual(ws,true,"food",["Orange"],"Repeat after me: Orange");assert.equal(sent.length,3);
 ws.bufferedAmount=0;ws.send=()=>{throw Error("network")};assert.doesNotThrow(()=>emitCatalogVisual(ws,true,"food",["Orange"],"Repeat after me: Orange"));
 emitCatalogVisual({get readyState(){throw Error("no access")}},false,"food",[],"");
});
