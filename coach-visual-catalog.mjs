import {topics} from "./coach-visual-catalog-data.mjs";
import {emitVisualPilotColor} from "./coach-visual-pilot.mjs";
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
const norm=s=>s.normalize("NFKC").toLowerCase().replace(/[‘’]/g,"'").replace(/[.!?]+$/g,"").trim().replace(/\s+/g," ");
export function catalogVisualAllowed({enabled,requested,topic,authorized}){
  try {return enabled==="true"&&requested===true&&authorized===true&&typeof topic==="string"&&own(topics,topic);}
  catch{return false;}
}
export function conceptFromCoachTurn(topic,items,transcript){
  try {
    if(typeof topic!=="string"||!own(topics,topic)||!Array.isArray(items)||typeof transcript!=="string"||transcript.length>4096)return null;
    const text=transcript.normalize("NFKC").toLowerCase();
    const markers=[...text.matchAll(/\brepeat\s+after\s+me\b/g)];
    if(markers.length!==1)return null;
    const suffix=norm(text.slice(markers[0].index+markers[0][0].length).replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu,""));
    const map=topics[topic];
    if(!own(map,suffix)||!items.some(item=>typeof item==="string"&&norm(item)===suffix))return null;
    return map[suffix];
  }catch{return null;}
}
export function emitCatalogVisual(ws,enabled,topic,items,transcript){
  if(!enabled)return;
  try {
    if(topic==="colors"){emitVisualPilotColor(ws,enabled,transcript);return;}
    if(ws.readyState!==ws.OPEN||ws.bufferedAmount>65536)return;
    ws.send(JSON.stringify({type:"visualConcept",conceptId:conceptFromCoachTurn(topic,items,transcript)}),()=>{});
  }catch{/* Visual cues never participate in the training. */}
}
