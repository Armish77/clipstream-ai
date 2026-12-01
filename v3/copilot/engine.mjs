import { validateOp } from './schema.mjs';
const clone = (x)=>structuredClone(x);
export function applyOps(project, ops){
  // Validate ALL ops first: an op-set is atomic — nothing applies if any op is invalid.
  for(const op of ops){ const errs = validateOp(op, project); if(errs.length) return {ok:false, errors:errs, project}; }
  const next = clone(project); next.version = (project.version||1)+1; const diff=[];
  const targets = (op)=> op.clipId==='*' ? next.clips : next.clips.filter(c=>c.id===op.clipId);
  for(const op of ops){
    if(op.type==='TRIM_CLIP') for(const c of targets(op)){ const o=`${c.sourceStart}-${c.sourceEnd}`; c.sourceStart+=op.params.trimStart||0; c.sourceEnd-=op.params.trimEnd||0; for(const cap of c.captions){ cap.start-= (op.params.trimStart||0); cap.end-=(op.params.trimStart||0);} c.captions=c.captions.filter(cap=>cap.end>0); diff.push(`TRIM_CLIP ${c.id}: source ${o} -> ${c.sourceStart}-${c.sourceEnd}`); }
    if(op.type==='SET_CAPTION_STYLE') for(const c of targets(op)){ const p={...op.params}; if(p.sizeDelta!==undefined){ p.size=c.style.size+p.sizeDelta; delete p.sizeDelta; const errs=validateOp({type:'SET_CAPTION_STYLE',clipId:c.id,params:p},next); if(errs.length) return {ok:false,errors:errs,project}; } for(const [k,v] of Object.entries(p)){ diff.push(`SET_CAPTION_STYLE ${c.id}: style.${k} ${c.style[k]} -> ${v}`); c.style[k]=v; } }
    if(op.type==='EDIT_CAPTION_TEXT') for(const c of targets(op)){ let n=0; for(const cap of c.captions){ if(cap.text.includes(op.params.from)){ cap.text=cap.text.split(op.params.from).join(op.params.to); n++; } } diff.push(`EDIT_CAPTION_TEXT ${c.id}: "${op.params.from}" -> "${op.params.to}" in ${n} caption(s)`); }
    if(op.type==='SET_FRAMING') for(const c of targets(op)){ diff.push(`SET_FRAMING ${c.id}: framing ${c.framing} -> ${op.params.mode}`); c.framing=op.params.mode; }
    if(op.type==='SET_EXPORT'){ for(const [k,v] of Object.entries(op.params)){ diff.push(`SET_EXPORT: export.${k} ${next.export[k]} -> ${v}`); next.export[k]=v; } }
    if(op.type==='REMOVE_CLIP'){ const before=next.clips.length; next.clips=next.clips.filter(c=>c.id!==op.clipId); diff.push(`REMOVE_CLIP ${op.clipId}: clips ${before} -> ${next.clips.length}`); }
    if(op.type==='SPLIT_CLIP'){ const i=next.clips.findIndex(c=>c.id===op.clipId); const c=next.clips[i]; const a=clone(c), b=clone(c); b.id=`${c.id}b`; a.sourceEnd=op.params.at; b.sourceStart=op.params.at; a.captions=c.captions.filter(x=>x.start<op.params.at); b.captions=c.captions.filter(x=>x.start>=op.params.at); next.clips.splice(i,1,a,b); diff.push(`SPLIT_CLIP ${c.id} at ${op.params.at}s -> ${a.id} + ${b.id} (clips now ${next.clips.length})`); }
    if(op.type==='SCALE_DURATION') for(const c of targets(op)){ const dur=c.sourceEnd-c.sourceStart, nd=Math.round(dur*op.params.factor*100)/100; diff.push(`SCALE_DURATION ${c.id}: duration ${dur.toFixed(2)}s -> ${nd}s (x${op.params.factor})`); c.sourceEnd=c.sourceStart+nd; c.captions=c.captions.filter(cap=>cap.start<c.sourceEnd); for(const cap of c.captions) cap.end=Math.min(cap.end,c.sourceEnd); }
  }
  return {ok:true, project:next, diff};
}
export class History {
  constructor(initial){ this.past=[]; this.present=initial; this.future=[]; }
  apply(ops){ const r=applyOps(this.present, ops); if(!r.ok) return r; this.past.push(this.present); this.present=r.project; this.future=[]; return r; }
  // Dry-run preview: same validation + diff as apply(), but state and both
  // history stacks are guaranteed untouched (applyOps never mutates input).
  preview(ops){ const r=applyOps(this.present, ops); return r.ok ? {ok:true, diff:r.diff} : {ok:false, errors:r.errors}; }
  undo(){ if(!this.past.length) return {ok:false, reason:'nothing to undo'}; this.future.push(this.present); this.present=this.past.pop(); return {ok:true, project:this.present}; }
  redo(){ if(!this.future.length) return {ok:false, reason:'nothing to redo'}; this.past.push(this.present); this.present=this.future.pop(); return {ok:true, project:this.present}; }
}
