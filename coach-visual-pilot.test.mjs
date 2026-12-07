import { test } from "node:test";
import assert from "node:assert/strict";
import { visualPilotAllowed, colorFromCoachTurn, emitVisualPilotColor } from "./coach-visual-pilot.mjs";
const enabled = {enabled:"true",requested:true,topic:"colors",authorized:true};
test("requires server and device opt-in and authorized color topic", () => {
  assert.equal(visualPilotAllowed(enabled),true);
  for(const change of [{enabled:undefined},{enabled:"1"},{requested:false},{requested:"true"},{topic:"food"},{authorized:false}]) assert.equal(visualPilotAllowed({...enabled,...change}),false);
});
test("recognizes all exact official colors after the cue", () => {
  for(const color of ["red","blue","yellow","green","orange","purple","pink","black","white","brown"]) assert.equal(colorFromCoachTurn(`Muy bien. Repeat after me: ${color.toUpperCase()}!`),color);
  assert.equal(colorFromCoachTurn('Repeat   after me: "Red."'),'red');
});
test("rejects ambiguous and unsupported transcription", () => {
  for(const value of [null,{},"red","Correcto red","Repeat after me: red or blue","Repeat after me: red. Ahora green","Repeat after me: grey","Repeat after me: re d","Repeat after me: red. Repeat after me: blue","Repeat after me: redder","x".repeat(5000)]) assert.equal(colorFromCoachTurn(value),null);
});
test("disabled does not access socket or transmit", () => {
  const ws={get readyState(){throw Error("must not access")}};
  emitVisualPilotColor(ws,false,"Repeat after me: red");
});
test("only sends allowlisted color, never transcript", () => {
  const sent=[];const ws={OPEN:1,readyState:1,bufferedAmount:0,send(v,cb){sent.push(JSON.parse(v));cb()}};
  emitVisualPilotColor(ws,true,"Student name private. Repeat after me: Red.");
  emitVisualPilotColor(ws,true,"Other private feedback");
  assert.deepEqual(sent,[{type:"visualPilotColor",color:"red"},{type:"visualPilotColor",color:null}]);
});
test("closed or congested socket skipped, errors swallowed", () => {
  let calls=0;const ws={OPEN:1,readyState:0,bufferedAmount:0,send(){calls++;throw Error("network")}};
  emitVisualPilotColor(ws,true,"Repeat after me: red");assert.equal(calls,0);
  ws.readyState=1;ws.bufferedAmount=65537;emitVisualPilotColor(ws,true,"Repeat after me: red");assert.equal(calls,0);
  ws.bufferedAmount=0;assert.doesNotThrow(()=>emitVisualPilotColor(ws,true,"Repeat after me: red"));assert.equal(calls,1);
});
