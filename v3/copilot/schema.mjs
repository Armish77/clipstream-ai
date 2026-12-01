// Strict operation schema for Clipvoro Copilot. No eval, no shell, no dynamic code.
export const FONTS = ['Titan One','Anton','Poppins ExtraBold','Poppins Black','Luckiest Guy'];
export const FRAMING_MODES = ['auto','single','duo','split'];
export const QUALITIES = ['standard','high','ultra'];
export const ASPECTS = ['9:16','16:9','1:1'];
export const POSITIONS = ['top','middle','bottom'];
export const OP_TYPES = ['TRIM_CLIP','SET_CAPTION_STYLE','EDIT_CAPTION_TEXT','SET_FRAMING','SET_EXPORT','REMOVE_CLIP','SPLIT_CLIP','SCALE_DURATION'];
export const LIMITS = { captionSize:{min:24,max:200}, trimSeconds:{min:0.1,max:600}, splitAt:{min:0.1,max:3600}, scaleFactor:{min:0.1,max:0.95} };

export function validateProject(p){
  const errs=[];
  if(!p||typeof p!=='object') return ['project must be an object'];
  if(!Array.isArray(p.clips)||p.clips.length===0) errs.push('project.clips must be a non-empty array');
  for(const c of p.clips||[]){
    if(!c.id) errs.push('clip missing id');
    if(!(c.sourceEnd>c.sourceStart)) errs.push(`clip ${c.id}: sourceEnd must exceed sourceStart`);
    if(!FONTS.includes(c.style?.font)) errs.push(`clip ${c.id}: unknown font ${c.style?.font}`);
    if(!(c.style?.size>=LIMITS.captionSize.min&&c.style?.size<=LIMITS.captionSize.max)) errs.push(`clip ${c.id}: caption size out of range`);
    if(!FRAMING_MODES.includes(c.framing)) errs.push(`clip ${c.id}: unknown framing ${c.framing}`);
    for(const cap of c.captions||[]){
      if(!(cap.end>cap.start)) errs.push(`clip ${c.id}: caption end must exceed start ("${cap.text}")`);
      if(cap.start < c.sourceStart-0.01 || cap.end > c.sourceEnd+0.01) errs.push(`clip ${c.id}: caption outside clip bounds ("${cap.text}")`);
    }
  }
  if(p.export && !QUALITIES.includes(p.export.quality)) errs.push('unknown export quality');
  if(p.export && !ASPECTS.includes(p.export.aspect)) errs.push('unknown export aspect');
  return errs;
}

export function validateOp(op, project){
  const errs=[];
  if(!op||!OP_TYPES.includes(op.type)) return [`unknown op type: ${op?.type}`];
  const clipIds = new Set((project?.clips||[]).map(c=>c.id));
  const needClip = ['TRIM_CLIP','SET_CAPTION_STYLE','EDIT_CAPTION_TEXT','SET_FRAMING','REMOVE_CLIP','SPLIT_CLIP'].includes(op.type);
  if(needClip && op.clipId!=='*' && !clipIds.has(op.clipId)) errs.push(`clip not found: ${op.clipId}`);
  const prm = op.params||{};
  if(op.type==='TRIM_CLIP'){
    if(!(prm.trimStart>=0)) errs.push('trimStart must be >= 0');
    if(!(prm.trimEnd>=0)) errs.push('trimEnd must be >= 0');
    if(prm.trimStart===0&&prm.trimEnd===0) errs.push('nothing to trim');
    // '*' targets every clip: the trim must be survivable by ALL of them.
    const targets = op.clipId==='*' ? (project.clips||[]) : (project.clips||[]).filter(x=>x.id===op.clipId);
    for(const c of targets){
      if(prm.trimStart+prm.trimEnd >= (c.sourceEnd-c.sourceStart)) errs.push(`trim would remove the whole clip ${c.id}`);
    }
  }
  if(op.type==='SET_CAPTION_STYLE'){
    if(prm.font!==undefined&&!FONTS.includes(prm.font)) errs.push(`font not allowed: ${prm.font} (allowed: ${FONTS.join(', ')})`);
    if(prm.size!==undefined&&!(prm.size>=LIMITS.captionSize.min&&prm.size<=LIMITS.captionSize.max)) errs.push(`caption size ${prm.size} out of range ${LIMITS.captionSize.min}-${LIMITS.captionSize.max}`);
    if(prm.position!==undefined&&!POSITIONS.includes(prm.position)) errs.push(`position not allowed: ${prm.position}`);
    if(prm.color!==undefined&&!/^#[0-9A-Fa-f]{6}$/.test(prm.color)) errs.push(`color must be #RRGGBB: ${prm.color}`);
    if(!Object.keys(prm).length) errs.push('no style change specified');
  }
  if(op.type==='EDIT_CAPTION_TEXT'){ if(!prm.from||!prm.to) errs.push('EDIT_CAPTION_TEXT needs non-empty from and to'); if(prm.from&&prm.from===prm.to) errs.push('EDIT_CAPTION_TEXT is a no-op (from === to)'); }
  if(op.type==='SET_FRAMING'&&!FRAMING_MODES.includes(prm.mode)) errs.push(`framing not allowed: ${prm.mode}`);
  if(op.type==='SET_EXPORT'){ if(prm.quality!==undefined&&!QUALITIES.includes(prm.quality)) errs.push(`quality not allowed: ${prm.quality}`); if(prm.aspect!==undefined&&!ASPECTS.includes(prm.aspect)) errs.push(`aspect not allowed: ${prm.aspect}`); }
  if(op.type==='SPLIT_CLIP'){ const c=(project.clips||[]).find(x=>x.id===op.clipId); if(c&&!(prm.at>c.sourceStart&&prm.at<c.sourceEnd)) errs.push(`split point ${prm.at} outside clip ${c.sourceStart}-${c.sourceEnd}`); if(c&&prm.at>c.sourceStart&&prm.at<c.sourceEnd&&Math.min(prm.at-c.sourceStart,c.sourceEnd-prm.at)<0.5) errs.push(`split point ${prm.at} too close to a clip edge (min 0.5s per side)`); }
  if(op.type==='SCALE_DURATION'&&!(prm.factor>=LIMITS.scaleFactor.min&&prm.factor<=LIMITS.scaleFactor.max)) errs.push(`scale factor ${prm.factor} out of range ${LIMITS.scaleFactor.min}-${LIMITS.scaleFactor.max}`);
  return errs;
}
