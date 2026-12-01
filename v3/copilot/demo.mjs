import { buildMallProject } from './fixture.mjs';
import { parseInstruction } from './parser.mjs';
import { History } from './engine.mjs';
const h = new History(buildMallProject());
console.log('=== Clipvoro Copilot demo — mall fixture (real captions) ===');
console.log('Project:', JSON.stringify(h.present.clips.map(c=>({id:c.id,range:`${c.sourceStart}-${c.sourceEnd}`,captions:c.captions.length}))));
console.log('First caption:', JSON.stringify(h.present.clips[0].captions[0]));
const instructions = [
  'make the captions smaller',
  'use Titan One font',
  'trim the first 2 seconds',
  'keep both speakers visible',
  'export in HD',
  'fix this caption word: sleep -> sleeves',
  'remove the third clip',
  'add a disco dance party and upload it to the moon', // invalid on purpose
];
for(const ins of instructions){
  console.log(`\n> ${ins}`);
  const p = parseInstruction(ins, h.present);
  if(!p.ok){ console.log('  REJECTED:', p.reason); console.log('  Clarification supported list (first 4):', p.clarification.supported.slice(0,4).join(' | ')); continue; }
  console.log('  Ops:', JSON.stringify(p.ops));
  const r = h.apply(p.ops);
  if(!r.ok){ console.log('  VALIDATION FAILED:', r.errors.join('; ')); continue; }
  for(const d of r.diff) console.log('  diff:', d);
}
console.log('\n--- Undo / redo ---');
console.log('undo (removal reversed):', h.undo().ok, '| clips now:', h.present.clips.length);
console.log('redo (removal re-applied):', h.redo().ok, '| clips now:', h.present.clips.length);
console.log('undo x2:', h.undo().ok, h.undo().ok, '| clips now:', h.present.clips.length, '| caption fix reverted:', !JSON.stringify(h.present).includes('sleeves'));
console.log('Final project version:', h.present.version, '| clips:', h.present.clips.map(c=>c.id).join(','));
