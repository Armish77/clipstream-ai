// Feed format adapted from PeakCut (MIT). See THIRD_PARTY_NOTICES.md.
const SOURCE_URL = 'https://contentrewards.com/c/discover/clipping';
const money = v => Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) < 1e9 ? Number(v) : 0;
const text = (v, max = 500) => String(v || '').replace(/[\x00-\x1f\x7f]/g, ' ').replaceAll('$$', '$').trim().slice(0, max);
const image = v => {
  try { const u = new URL(v); return u.protocol === 'https:' && (u.hostname === 'crusercontent.com' || u.hostname.endsWith('.crusercontent.com')) ? u.href : ''; } catch { return ''; }
};
export function parseCampaigns(html) {
  const payload = [...html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)].map(m => {
    try { return JSON.parse('"' + m[1] + '"'); } catch { return ''; }
  }).join('');
  const rows = new Map();
  for (const match of payload.matchAll(/"campaigns":\[/g)) {
    const start = match.index + match[0].length - 1;
    let depth = 0, quoted = false, escaped = false, end = start;
    for (; end < payload.length; end++) {
      const ch = payload[end];
      if (quoted) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quoted = false; }
      else if (ch === '"') quoted = true;
      else if (ch === '[') depth++;
      else if (ch === ']' && --depth === 0) break;
    }
    let list; try { list = JSON.parse(payload.slice(start, end + 1)); } catch { continue; }
    for (const c of list) {
      if (!c || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(c.id) || !c.title) continue;
      rows.set(c.id, { id: c.id, title: text(c.title, 120), brand: text(c.brand, 60), about: text(c.description), category: text(c.category, 40),
        rate: money(c.payoutSortRaw), budget: money(c.budgetTotalRaw), left: money(c.availableBudgetRaw), spent: money(c.budgetSpentRaw),
        pool: c.type !== 'cpm', verified: c.isVerified === true, apply: c.requiresApplication === true,
        launched: Number.isFinite(Number(c.launchedAtMs)) ? Math.max(0, Number(c.launchedAtMs) / 1000) : 0, platforms: (Array.isArray(c.platforms) ? c.platforms : []).filter(p => ['youtube','instagram','tiktok','x','facebook','snapchat'].includes(p)),
        thumb: image(c.thumbnail), logo: image(c.avatar), url: 'https://contentrewards.com/c/campaigns/' + c.id });
    }
  }
  return [...rows.values()];
}
export function createCampaignFeed(fetcher = fetch, now = Date.now) {
  let cached = null, at = 0, pending = null, retryAt = 0;
  return async function getCampaigns() {
    const result = stale => ({ campaigns: cached, source: 'Content Rewards', sourceUrl: SOURCE_URL, updatedAt: at, stale });
    if (cached && now() - at < 1800000) return result(false);
    if (now() < retryAt) { if (cached) return result(true); throw new Error('Campaign listings are temporarily unavailable. Please retry shortly.'); }
    if (!pending) pending = (async () => {
      try {
        const response = await fetcher(SOURCE_URL, { signal: AbortSignal.timeout(15000), headers: { Accept: 'text/html' }, redirect: 'error' });
        if (!response.ok) throw new Error('Feed unavailable');
        let size = 0; const chunks = [];
        for await (const chunk of response.body) { size += chunk.length; if (size > 5000000) throw new Error('Feed too large'); chunks.push(Buffer.from(chunk)); }
        const rows = parseCampaigns(Buffer.concat(chunks).toString('utf8'));
        if (!rows.length) throw new Error('Feed format changed');
        cached = rows; at = now(); return result(false);
      } catch {
        retryAt = now() + 60000;
        if (cached) return result(true);
        throw new Error('Campaign listings are temporarily unavailable. Please retry shortly.');
      } finally { pending = null; }
    })();
    return pending;
  };
}
