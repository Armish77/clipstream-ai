// Deterministic, local, rule-based NL parser. No LLM, no network, no eval.
// Optional LLM slot: see LlmParserStub at the bottom (interface only, unimplemented).
import { FONTS } from './schema.mjs';
const ORD = {first:1,second:2,third:3,fourth:4,fifth:5,1:1,2:2,3:3,4:4,5:5};
export const SUPPORTED = [
  'make the captions smaller | bigger | size <24-200>',
  'make captions <color name|#RRGGBB>  (white/black/yellow/red/cyan/green)',
  'move captions to the top | middle | bottom',
  'use <font> font  (Titan One, Anton, Poppins ExtraBold, Poppins Black, Luckiest Guy)',
  'trim the first <N> seconds [of clip <k>] | trim <N> seconds from the end [of clip <k>]',
  'keep both speakers visible | keep the (main) speaker visible / follow the speaker | use split framing | auto framing',
  'export in HD | export in standard quality | export in ultra quality | export in 16:9 | 1:1 | 9:16',
  'fix this caption word: X -> Y  (also: replace caption word X with Y)',
  'remove the <first|second|third|...> clip | remove clip <k>',
  'split clip <k> at <N> seconds',
  'make a shorter version | make it half as long | shorten to <fraction 0.1-0.95>',
];
function targetClip(text, project){
  const m = text.match(/clip\s+(\d+|first|second|third|fourth|fifth)/) || text.match(/(first|second|third|fourth|fifth)\s+clip/);
  if(/all clips/.test(text)) return '*';
  if(m){ const idx = ORD[m[1]]; const c = project.clips[idx-1]; return c ? c.id : `__missing_${idx}`; }
  return project.clips[0].id;
}
const COLORS = {white:'#FFFFFF',black:'#000000',yellow:'#FFFF00',red:'#FF0000',cyan:'#00F0FF',green:'#80DE4A'};
export function parseInstruction(raw, project){
  const text = ' '+String(raw||'').toLowerCase().trim()+' ';
  const fail = (reason)=>({ok:false, reason, clarification:{message:`I cannot do that yet: ${reason}`, supported:SUPPORTED}});
  if(!text.trim()) return fail('empty instruction');
  let m;
  if(m=text.match(/fix (?:this )?caption word:?\s*(.+?)\s*(?:->|→|to)\s*(.+?)\s*$/)) return {ok:true, ops:[{type:'EDIT_CAPTION_TEXT', clipId:/clip\s/.test(text)?targetClip(text,project):'*', params:{from:m[1].trim(), to:m[2].trim()}}]};
  if(m=text.match(/replace caption word\s+(.+?)\s+with\s+(.+?)\s*$/)) return {ok:true, ops:[{type:'EDIT_CAPTION_TEXT', clipId:/clip\s/.test(text)?targetClip(text,project):'*', params:{from:m[1].trim(), to:m[2].trim()}}]};
  if(m=text.match(/remove (?:the )?(first|second|third|fourth|fifth|\d+)(?:st|nd|rd|th)? clip/) || (m=text.match(/remove clip\s+(\d+)/))) return {ok:true, ops:[{type:'REMOVE_CLIP', clipId:targetClip(text,project), params:{}}]};
  if(m=text.match(/split clip\s+(\d+|first|second|third|fourth|fifth)\s+at\s+([\d.]+)\s*(?:s|sec|seconds)?/)) { const c=project.clips[ORD[m[1]]-1]; return {ok:true, ops:[{type:'SPLIT_CLIP', clipId:c?c.id:`__missing_${ORD[m[1]]}`, params:{at:c?c.sourceStart+parseFloat(m[2]):parseFloat(m[2])}}]}; }
  if(/half as long/.test(text)) return {ok:true, ops:[{type:'SCALE_DURATION', clipId:'*', params:{factor:0.5}}]};
  if(m=text.match(/shorten to\s+([\d.]+)/)) return {ok:true, ops:[{type:'SCALE_DURATION', clipId:'*', params:{factor:parseFloat(m[1])}}]};
  if(/shorter version|make it shorter|shorten (?:the )?video|shorten (?:the )?project/.test(text)) return {ok:true, ops:[{type:'SCALE_DURATION', clipId:'*', params:{factor:0.7}}]};
  if(/both speakers|two speakers|both people/.test(text)) return {ok:true, ops:[{type:'SET_FRAMING', clipId:targetClip(text,project), params:{mode:'duo'}}]};
  if(/split framing|split screen|split layout/.test(text)) return {ok:true, ops:[{type:'SET_FRAMING', clipId:targetClip(text,project), params:{mode:'split'}}]};
  if(/main speaker|follow the speaker|single speaker/.test(text)) return {ok:true, ops:[{type:'SET_FRAMING', clipId:targetClip(text,project), params:{mode:'single'}}]};
  if(/auto framing|automatic framing/.test(text)) return {ok:true, ops:[{type:'SET_FRAMING', clipId:targetClip(text,project), params:{mode:'auto'}}]};
  if(m=text.match(/export in (hd|high)/)) return {ok:true, ops:[{type:'SET_EXPORT', clipId:'*', params:{quality:'high'}}]};
  if(/export in standard/.test(text)) return {ok:true, ops:[{type:'SET_EXPORT', clipId:'*', params:{quality:'standard'}}]};
  if(/export in ultra/.test(text)) return {ok:true, ops:[{type:'SET_EXPORT', clipId:'*', params:{quality:'ultra'}}]};
  if(m=text.match(/export in (16:9|1:1|9:16)/)) return {ok:true, ops:[{type:'SET_EXPORT', clipId:'*', params:{aspect:m[1]}}]};
  if(m=text.match(/trim the first\s+([\d.]+)\s*(?:s|sec|seconds)/)) return {ok:true, ops:[{type:'TRIM_CLIP', clipId:targetClip(text,project), params:{trimStart:parseFloat(m[1]), trimEnd:0}}]};
  if(m=text.match(/trim\s+([\d.]+)\s*(?:s|sec|seconds) from the end/)) return {ok:true, ops:[{type:'TRIM_CLIP', clipId:targetClip(text,project), params:{trimStart:0, trimEnd:parseFloat(m[1])}}]};
  for(const f of FONTS){ if(text.includes(' '+f.toLowerCase()+' ') && /font|use/.test(text)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{font:f}}]}; }
  if(m=text.match(/caption (?:size|font size)\s*(?:to\s*)?(\d+)/)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{size:parseInt(m[1])}}]};
  if(/captions smaller|smaller captions/.test(text)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{sizeDelta:-16}}]};
  if(/captions bigger|larger captions|bigger captions/.test(text)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{sizeDelta:16}}]};
  if(m=text.match(/move captions to the (top|middle|bottom)/)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{position:m[1]}}]};
  if(m=text.match(/make captions (#[0-9a-f]{6})/)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{color:m[1].toUpperCase()}}]};
  for(const [name,hex] of Object.entries(COLORS)){ if(text.includes(`make captions ${name}`)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{color:hex}}]}; }
  return fail('no supported pattern matched');
}
// UNIMPLEMENTED optional LLM slot: a future hosted parser would implement this
// interface and return the SAME strict op schema; validateOp() would still gate it.
export class LlmParserStub { async parse(){ throw new Error('LLM parser not implemented: Copilot prototype is deterministic/local only'); } }
