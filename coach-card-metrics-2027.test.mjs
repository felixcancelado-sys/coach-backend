import test from "node:test";
import assert from "node:assert/strict";
import {cards} from "./coach-card-catalog-2027.mjs";
import {cardForMode,metricIdentity,readCardMetrics,recordCardPractice} from "./coach-card-metrics-2027.mjs";
const student={kind:"student",id:"s1",role:"student",year:2027};
const staff={kind:"staff",id:"t1",role:"teacher",year:2027};
const card=cardForMode("Frases de febrero",student);
test("catalog unique, real topics and staff access",()=>{
 assert.equal(cards.length,35);assert.equal(new Set(cards.map(c=>c.id)).size,cards.length);assert.equal(new Set(cards.map(c=>c.mode)).size,cards.length);
 assert.ok(card);assert.equal(cardForMode("unknown",student),undefined);
 assert.equal(cardForMode("Y1 Instrucciones jardín Primer semestre - Entrada",student),undefined);
 assert.ok(cardForMode("Y1 Instrucciones jardín Primer semestre - Entrada",staff));
});
test("identity contract, year and scope (mock signature verifier)",()=>{
 const verify=(payload,audience)=>({verify(_token,_key,opts){if(opts.audience!==audience)throw Error();return payload;}});
 const p={purpose:"student-practice",academicYear:2027,role:"student",tizappStudentId:"s1",sub:"s1",exp:12345};
 assert.deepEqual(metricIdentity(verify(p,"tizapp-student-practice"),"token","key"),student);
 for(const patch of [{academicYear:2026},{sub:"s2"},{exp:undefined},{role:"teacher"},{purpose:"module-launch"}])assert.equal(metricIdentity(verify({...p,...patch},"tizapp-student-practice"),"token","key"),null);
 assert.equal(metricIdentity({verify(){throw Error()}},"token","key"),null);
 const sp={purpose:"staff-practice",academicYear:2027,role:"teacher",staffAccountId:"t1",sub:"t1",exp:12345};
 assert.deepEqual(metricIdentity(verify(sp,"tizapp-staff-practice"),"token","key"),staff);
});
test("no practice without audio, one increment per session, fourth practice remains valid (mock DB)",async()=>{
 const seen=new Set(); let count=0;
 const pool={connect:async()=>({release(){},async query(sql,args){if(sql.startsWith("INSERT")){if(seen.has(args[0]))return{rowCount:0};seen.add(args[0]);count++;return{rowCount:1};}if(sql.startsWith("SELECT COUNT"))return{rows:[{count}]};return{};}})};
 const make=(id,receivedAudio=true)=>({id,cardIdentity:student,card,receivedAudio,startedAt:new Date()});
 assert.equal(await recordCardPractice(pool,make("silent",false)),null);
 const first=make("one");assert.deepEqual(await recordCardPractice(pool,first),{cardId:card.id,count:1,earned:true});
 assert.equal(await recordCardPractice(pool,first),null);
 assert.deepEqual(await recordCardPractice(pool,make("one")),{cardId:card.id,count:1,earned:false});
 for(let i=2;i<=4;i++){assert.equal((await recordCardPractice(pool,make(String(i)))).count,i);}
});
test("student read excludes staff categories",async()=>{
 const pool={query:async(_sql,args)=>{assert.deepEqual(args,["student","s1",2027]);return{rows:[{card_id:card.id,count:3},{card_id:"instructions-01",count:1},{card_id:"unknown",count:7}]};}};
 assert.deepEqual(await readCardMetrics(pool,student),{[card.id]:3});
});
