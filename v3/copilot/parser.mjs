// Deterministic, local, rule-based NL parser. No LLM, no network, no eval.
// Optional LLM slot: see LlmParserStub at the bottom (interface only, unimplemented).
import { FONTS } from './schema.mjs';
const ORD = {first:1,second:2,third:3,fourth:4,fifth:5,1:1,2:2,3:3,4:4,5:5};
export const SUPPORTED = [
  'make the captions smaller | bigger | size <24-200>  (also: shrink/enlarge captions, increase/decrease caption size, subtitles = captions)',
  'make captions <color name|#RRGGBB>  (white/black/yellow/red/cyan/green; also: change/set caption colour to <name>)',
  'move captions to the top | middle | bottom  (also: captions at/on the top)',
  'use <font> font  (Titan One, Anton, Poppins ExtraBold, Poppins Black, Luckiest Guy; also: switch to <font> font, change font to <font>)',
  'trim the first <N> seconds [of clip <k>] | trim <N> seconds from the end [of clip <k>]  (also: cut the first <N> seconds, remove <N> seconds from the start, trim the end by <N>)',
  'keep both speakers visible | keep the (main) speaker visible / follow the speaker | use split framing | auto framing  (also: show both people/faces, follow the face, crop to the speaker)',
  'export in HD | export in standard quality | export in ultra quality | export in 16:9 | 1:1 | 9:16  (also: render/download in HD, export vertical | square | widescreen)',
  'fix this caption word: X -> Y  (also: replace caption word X with Y, correct/change caption word X to Y)',
  'remove the <first|second|third|...> clip | remove clip <k>  (also: delete clip <k>)',
  'split clip <k> at <N> seconds  (also: split the <first|second|...> clip at <N> seconds)',
  'make a shorter version | make it half as long | shorten to <fraction 0.1-0.95>  (also: shorten by <N>%, make it <N>% shorter, half the length)',
  'compound: join any two instructions with "and" (e.g. "make captions bigger and move them to the top")',
];
function targetClip(text, project){
  const m = text.match(/clip\s+(\d+|first|second|third|fourth|fifth)/) || text.match(/(first|second|third|fourth|fifth)\s+clip/);
  if(/all clips/.test(text)) return '*';
  if(m){ const idx = ORD[m[1]]; const c = project.clips[idx-1]; return c ? c.id : `__missing_${idx}`; }
  return project.clips[0].id;
}
const COLORS = {white:'#FFFFFF',black:'#000000',yellow:'#FFFF00',red:'#FF0000',cyan:'#00F0FF',green:'#80DE4A'};
export function parseInstruction(raw, project){
  const norm = String(raw||'').toLowerCase().trim()
    .replace(/\bsubtitles?\b/g, 'captions').replace(/\bcolour\b/g, 'color');
  // Compound instructions ("X and Y") are tried FIRST: the single-pattern
  // parser substring-matches, so it would otherwise silently honour only
  // the first half of a two-part request. Every part must parse; if some
  // parts parse and others do not, that is a clarification — never a
  // partial apply. If NO part parses, fall through to the single parse
  // (protects free-text payloads that merely contain "and", e.g. a
  // caption-word fix for "rock and roll").
  const parts = norm.split(/\s+and\s+/).map(s=>s.trim()).filter(Boolean);
  if(parts.length >= 2){
    const parsed = parts.map(part => parseSingle(' '+part.replace(/^move them/, 'move captions').replace(/^move it/, 'move captions')+' ', project));
    if(parsed.every(r=>r.ok)) return {ok:true, ops:parsed.flatMap(r=>r.ops)};
    if(parsed.some(r=>r.ok)){
      return {ok:false, reason:'only part of that compound instruction is supported',
              clarification:{message:'I understood only part of that compound instruction, so I changed nothing. Try one instruction at a time.', supported:SUPPORTED}};
    }
  }
  return parseSingle(' '+norm+' ', project);
}
function parseSingle(text, project){
  const fail = (reason)=>({ok:false, reason, clarification:{message:`I cannot do that yet: ${reason}`, supported:SUPPORTED}});
  if(!text.trim()) return fail('empty instruction');
  let m;
  if(m=text.match(/fix (?:this )?caption word:?\s*(.+?)\s*(?:->|→|to)\s*(.+?)\s*$/)) return {ok:true, ops:[{type:'EDIT_CAPTION_TEXT', clipId:/clip\s/.test(text)?targetClip(text,project):'*', params:{from:m[1].trim(), to:m[2].trim()}}]};
  if(m=text.match(/replace caption word\s+(.+?)\s+with\s+(.+?)\s*$/)) return {ok:true, ops:[{type:'EDIT_CAPTION_TEXT', clipId:/clip\s/.test(text)?targetClip(text,project):'*', params:{from:m[1].trim(), to:m[2].trim()}}]};
  if(m=text.match(/(?:correct|change) (?:the )?caption word:?\s*(.+?)\s+(?:to|with)\s+(.+?)\s*$/)) return {ok:true, ops:[{type:'EDIT_CAPTION_TEXT', clipId:/clip\s/.test(text)?targetClip(text,project):'*', params:{from:m[1].trim(), to:m[2].trim()}}]};
  if(m=text.match(/(?:remove|delete) (?:the )?(first|second|third|fourth|fifth|\d+)(?:st|nd|rd|th)? clip/) || (m=text.match(/(?:remove|delete) clip\s+(\d+)/))) return {ok:true, ops:[{type:'REMOVE_CLIP', clipId:targetClip(text,project), params:{}}]};
  if(m=text.match(/split clip\s+(\d+|first|second|third|fourth|fifth)\s+at\s+([\d.]+)\s*(?:s|sec|seconds)?/) || (m=text.match(/split (?:the )?(first|second|third|fourth|fifth|\d+)(?:st|nd|rd|th)? clip\s+at\s+([\d.]+)\s*(?:s|sec|seconds)?/))) { const c=project.clips[ORD[m[1]]-1]; return {ok:true, ops:[{type:'SPLIT_CLIP', clipId:c?c.id:`__missing_${ORD[m[1]]}`, params:{at:c?c.sourceStart+parseFloat(m[2]):parseFloat(m[2])}}]}; }
  if(/half as long|half the length|cut it down to half|reduce (?:the )?length by half/.test(text)) return {ok:true, ops:[{type:'SCALE_DURATION', clipId:'*', params:{factor:0.5}}]};
  if(m=text.match(/shorten (?:it |the video |the project )?by\s+([\d.]+)\s?%/) || (m=text.match(/make it\s+([\d.]+)\s?%\s+shorter/))) return {ok:true, ops:[{type:'SCALE_DURATION', clipId:'*', params:{factor:Math.round((1-parseFloat(m[1])/100)*1000)/1000}}]};
  if(m=text.match(/shorten to\s+([\d.]+)/)) return {ok:true, ops:[{type:'SCALE_DURATION', clipId:'*', params:{factor:parseFloat(m[1])}}]};
  if(/shorter version|make it shorter|shorten (?:the )?video|shorten (?:the )?project/.test(text)) return {ok:true, ops:[{type:'SCALE_DURATION', clipId:'*', params:{factor:0.7}}]};
  if(/both speakers|two speakers|both people|both faces|show both/.test(text)) return {ok:true, ops:[{type:'SET_FRAMING', clipId:targetClip(text,project), params:{mode:'duo'}}]};
  if(/split framing|split screen|split layout/.test(text)) return {ok:true, ops:[{type:'SET_FRAMING', clipId:targetClip(text,project), params:{mode:'split'}}]};
  if(/main speaker|follow the speaker|follow the face|single speaker|crop to (?:the )?speaker|zoom on (?:the )?speaker/.test(text)) return {ok:true, ops:[{type:'SET_FRAMING', clipId:targetClip(text,project), params:{mode:'single'}}]};
  if(/auto framing|automatic framing/.test(text)) return {ok:true, ops:[{type:'SET_FRAMING', clipId:targetClip(text,project), params:{mode:'auto'}}]};
  if(m=text.match(/(?:export|render|download) (?:as |in )?(hd|high)/)) return {ok:true, ops:[{type:'SET_EXPORT', clipId:'*', params:{quality:'high'}}]};
  if(/(?:export|render) in standard/.test(text)) return {ok:true, ops:[{type:'SET_EXPORT', clipId:'*', params:{quality:'standard'}}]};
  if(/export in ultra/.test(text)) return {ok:true, ops:[{type:'SET_EXPORT', clipId:'*', params:{quality:'ultra'}}]};
  if(m=text.match(/export in (16:9|1:1|9:16)/)) return {ok:true, ops:[{type:'SET_EXPORT', clipId:'*', params:{aspect:m[1]}}]};
  if(/export (?:in )?(?:vertical|portrait)/.test(text)) return {ok:true, ops:[{type:'SET_EXPORT', clipId:'*', params:{aspect:'9:16'}}]};
  if(/export (?:in )?square/.test(text)) return {ok:true, ops:[{type:'SET_EXPORT', clipId:'*', params:{aspect:'1:1'}}]};
  if(/export (?:in )?(?:widescreen|landscape|horizontal)/.test(text)) return {ok:true, ops:[{type:'SET_EXPORT', clipId:'*', params:{aspect:'16:9'}}]};
  if(m=text.match(/trim the first\s+([\d.]+)\s*(?:s|sec|seconds)/) || (m=text.match(/cut (?:off )?(?:the )?first\s+([\d.]+)\s*(?:s|sec|seconds)/)) || (m=text.match(/(?:remove|trim|cut)\s+([\d.]+)\s*(?:s|sec|seconds) from the (?:start|beginning)/))) return {ok:true, ops:[{type:'TRIM_CLIP', clipId:targetClip(text,project), params:{trimStart:parseFloat(m[1]), trimEnd:0}}]};
  if(m=text.match(/trim\s+([\d.]+)\s*(?:s|sec|seconds) from the end/) || (m=text.match(/trim the end by\s+([\d.]+)\s*(?:s|sec|seconds)?/)) || (m=text.match(/cut\s+([\d.]+)\s*(?:s|sec|seconds) off the end/))) return {ok:true, ops:[{type:'TRIM_CLIP', clipId:targetClip(text,project), params:{trimStart:0, trimEnd:parseFloat(m[1])}}]};
  for(const f of FONTS){ if(text.includes(' '+f.toLowerCase()+' ') && /font|use/.test(text)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{font:f}}]}; }
  if(m=text.match(/caption (?:size|font size)\s*(?:to\s*)?(\d+)/)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{size:parseInt(m[1])}}]};
  if(/captions smaller|smaller captions|shrink (?:the )?captions|decrease (?:the )?caption size|reduce (?:the )?caption size|lower (?:the )?caption size/.test(text)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{sizeDelta:-16}}]};
  if(/captions bigger|larger captions|bigger captions|enlarge (?:the )?captions|increase (?:the )?caption size|raise (?:the )?caption size/.test(text)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{sizeDelta:16}}]};
  if(m=text.match(/move captions to the (top|middle|bottom)/) || (m=text.match(/(?:put|place) (?:the )?captions (?:to the |on the |at the )?(top|middle|bottom)/)) || (m=text.match(/captions (?:at|on) (?:the )?(top|middle|bottom)/))) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{position:m[1]}}]};
  if(m=text.match(/make captions (#[0-9a-f]{6})/)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{color:m[1].toUpperCase()}}]};
  if(m=text.match(/(?:change|set|make)(?: the)? captions? color (?:to )?(#[0-9a-f]{6})/)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{color:m[1].toUpperCase()}}]};
  if(m=text.match(/(?:change|set|make)(?: the)? captions? color (?:to )?(\w+)/)){ const hex=COLORS[m[1]]; if(hex) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{color:hex}}]}; }
  for(const [name,hex] of Object.entries(COLORS)){ if(text.includes(`make captions ${name}`)) return {ok:true, ops:[{type:'SET_CAPTION_STYLE', clipId:targetClip(text,project), params:{color:hex}}]}; }
  return fail('no supported pattern matched');
}
// UNIMPLEMENTED optional LLM slot: a future hosted parser would implement this
// interface and return the SAME strict op schema; validateOp() would still gate it.
export class LlmParserStub { async parse(){ throw new Error('LLM parser not implemented: Copilot prototype is deterministic/local only'); } }
