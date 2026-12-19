import fs from 'fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'path';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

export const CREDIT_PACKS = [
  { id: 'starter', name: 'Starter Pack', credits: 25, amountPaise: 9900, priceInr: 99, badge: null, desc: '25 HD vertical clip exports · Live Studio 30 min/mo' },
  { id: 'creator', name: 'Creator Pack', credits: 100, amountPaise: 29900, priceInr: 299, badge: 'Most Popular', desc: '100 HD exports · ₹2.99/clip · Live Studio 30 min/mo' },
  { id: 'pro', name: 'Studio Pro', credits: 300, amountPaise: 69900, priceInr: 699, badge: 'Best Value', desc: '300 HD exports · ₹2.33/clip · Live Studio 120 min/mo' },
];

const FREE_STARTER_CREDITS = Math.max(1, Number(process.env.FREE_STARTER_CREDITS) || 3);
const GATEWAY_UNAVAILABLE = 'Payments are not available right now — please check back soon.';

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const ownRecords = value => Object.assign(Object.create(null), value);
const mapFields = ['wallets', 'usedPayments', 'adminTx', 'burnedRecoveryNonces', 'webhookEvents', 'refundTx'];
const listFields = ['adminLedger', 'refunds'];

export function validateWalletSnapshot(parsed) {
  if (!isRecord(parsed) || !isRecord(parsed.wallets) ||
          mapFields.some(key => Object.hasOwn(parsed, key) && !isRecord(parsed[key])) ||
          listFields.some(key => Object.hasOwn(parsed, key) && !Array.isArray(parsed[key])) ||
          Object.values(parsed.wallets).some(wallet => !isRecord(wallet) ||
            !Number.isSafeInteger(wallet.credits) || wallet.credits < 0)) throw new Error("Invalid wallet snapshot.");
  return parsed;
}

export function createBillingManager(dataDir, persister = null) {
  const walletsFile = path.join(dataDir, 'wallets.json');
  const secretSeedFile = path.join(dataDir, 'billing-secret.key');
  const usableSigningSecret = value => typeof value === 'string' &&
    Buffer.byteLength(value) >= 16 && value.trim().length > 0 && value.trim() !== 'viracut-ephemeral-secret';

  function getSigningSecret() {
    const configured = process.env.BILLING_SECRET || process.env.RAZORPAY_KEY_SECRET;
    if (configured) return usableSigningSecret(configured) ? configured : null;
    try {
      const stored = fs.readFileSync(secretSeedFile, 'utf8').trim();
      return usableSigningSecret(stored) ? stored : null;
    } catch (error) {
      if (error.code !== 'ENOENT' || process.env.RENDER || process.env.DATABASE_URL || fs.existsSync(walletsFile)) return null;
    }
    const generated = randomBytes(32).toString('hex');
    const temporary = `${secretSeedFile}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(temporary, generated, { mode: 0o600, flag: 'wx' });
      fs.linkSync(temporary, secretSeedFile);
      return generated;
    } catch (error) {
      if (error.code === 'EEXIST') {
        try {
          const stored = fs.readFileSync(secretSeedFile, 'utf8').trim();
          return usableSigningSecret(stored) ? stored : null;
        } catch {}
      }
      return null;
    } finally {
      try { fs.rmSync(temporary, { force: true }); } catch {}
    }
  }

  const walletContext = new AsyncLocalStorage();
  const normalizeStore = parsed => ({
    ...Object.fromEntries(mapFields.map(key => [key, ownRecords(parsed[key])])),
    ...Object.fromEntries(listFields.map(key => [key, parsed[key] || []])),
  });
  let storeSeen = false;
  const storeUnavailable = () => Object.assign(new Error('Wallet storage is temporarily unavailable.'), { code: 'BILLING_STORE_UNAVAILABLE', status: 503 });
  function requireWalletWrites() {
    if (process.env.CLIPVORO_WALLET_READ_ONLY === '1') throw storeUnavailable();
  }


  function loadStore({ allowLocalRestore = false } = {}) {
    const transaction = walletContext.getStore();
    if (transaction) return normalizeStore(structuredClone(transaction.snapshot));
    // V-2: when the database is authoritative, a read outside a transaction is
    // a defect, not a reason to serve the local file. Refuse instead of
    // silently reading state that may be stale or ephemeral.
    if (persister?.walletMode?.mode === 'transactional') throw storeUnavailable();
    if (persister?.fileAvailable?.('wallets.json') === false) throw storeUnavailable();
    let raw;
    try {
      raw = fs.readFileSync(walletsFile, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT' || persister?.hasSnapshot?.('wallets.json') ||
          (storeSeen && (!allowLocalRestore || persister?.isConfigured?.() || process.env.RENDER))) throw storeUnavailable();
      return Object.fromEntries([...mapFields.map(key => [key, ownRecords()]), ...listFields.map(key => [key, []])]);
    }
    storeSeen = true;
    try {
      const parsed = validateWalletSnapshot(JSON.parse(raw));
      return normalizeStore(parsed);
    } catch { throw storeUnavailable(); }
  }

  function saveStore(store) {
    requireWalletWrites();
    const transaction = walletContext.getStore();
    if (transaction) {
      transaction.snapshot = store;
      transaction.dirty = true;
      return;
    }
    if (persister?.fileAvailable?.('wallets.json') === false) throw storeUnavailable();
    const tmp = walletsFile + '.' + randomBytes(8).toString('hex') + '.tmp';
    let walletVersion;
    try {
      walletVersion = persister?.beginWalletWrite?.();
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true });
      for (let attempt = 0; ; attempt++) {
        try { fs.renameSync(tmp, walletsFile); break; }
        catch (error) {
          if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === 3) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
        }
      }
      storeSeen = true;
    } catch { throw storeUnavailable(); }
    finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
    persister?.sync('wallets.json', store, walletVersion);
  }

  function sanitizeWalletId(raw) {
    const clean = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    return clean || `w_${randomBytes(8).toString('hex')}`;
  }

  function signRecoveryCode(walletId, credits, nonce) {
    const secret = getSigningSecret();
    if (!secret) return null;
    const payload = Buffer.from(JSON.stringify({ w: walletId, c: credits, n: nonce })).toString('base64url');
    const sig = createHmac('sha256', secret).update(payload).digest('base64url').slice(0, 24);
    return `VC1.${payload}.${sig}`;
  }

  function verifyRecoveryCode(code) {
    const parts = String(code || '').trim().split('.');
    if (parts.length !== 3 || parts[0] !== 'VC1') throw new Error('Invalid recovery code format.');
    const [, payload, sig] = parts;
    const secret = getSigningSecret();
    if (!secret) throw new Error('Wallet recovery is temporarily unavailable.');
    const expected = createHmac('sha256', secret).update(payload).digest('base64url').slice(0, 24);
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error('Recovery code signature is invalid.');
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data?.w || !Number.isFinite(Number(data.c)) || Number(data.c) < 0) throw new Error('Corrupted recovery code.');
    return { walletId: sanitizeWalletId(data.w), credits: Math.floor(Number(data.c)), nonce: String(data.n || '') };
  }

  // ── Wallet summary / recovery-code handling (Defect 14) ────────────────
  // The recovery code is a signed BEARER credential: whoever holds it can
  // restore (and therefore control) the wallet. It must never ride along
  // with routine wallet summaries. Summaries carry only a masked form plus
  // a hasRecoveryCode flag; the raw code is issued solely through the
  // dedicated reveal path (revealRecoveryCode), which the HTTP layer gates
  // with exactly the same authorization as wallet access itself.
  function maskRecoveryCode(code) {
    const raw = String(code || '');
    if (!raw) return null;
    return `VC1 •••••••• ${raw.slice(-4)}`;
  }

  function getWalletSummary(rawId) {
    const { recoveryCode, ...rest } = getOrCreateWallet(rawId);
    return {
      ...rest,
      hasRecoveryCode: Boolean(recoveryCode),
      recoveryCodeMasked: maskRecoveryCode(recoveryCode),
    };
  }

  // Explicit-action only: returns the CURRENT raw recovery code for a
  // wallet. Callers (HTTP layer) must apply the wallet-access guard first.
  function revealRecoveryCode(rawId) {
    const w = getOrCreateWallet(rawId);
    if (!w.recoveryCode) throw new Error('Wallet recovery is temporarily unavailable.');
    return { walletId: w.walletId, recoveryCode: w.recoveryCode };
  }

  // Server-minted guest wallet ids: 96 bits of CSPRNG entropy, no
  // timestamp, no client-side Math.random. Legacy client-minted ids
  // (vc_<base36><timestamp>) keep working — sanitizeWalletId accepts them
  // and existing wallets are keyed by whatever id they already hold.
  function mintGuestWalletId() {
    return `vc_${randomBytes(12).toString('hex')}`;
  }

  function isPaidWallet(rawId) {
    const walletId = sanitizeWalletId(rawId);
    const w = loadStore().wallets[walletId];
    return Boolean(w?.isPaid || (w?.history || []).some(h => h.type === 'purchase'));
  }

  function getOrCreateWallet(rawId) {
    const walletId = sanitizeWalletId(rawId);
    const store = loadStore();
    if (!store.wallets[walletId]) {
      if (!fs.existsSync(walletsFile)) getSigningSecret();
      store.wallets[walletId] = {
        credits: FREE_STARTER_CREDITS,
        nonce: randomBytes(4).toString('hex'),
        updatedAt: new Date().toISOString(),
        history: [{ type: 'bonus', credits: FREE_STARTER_CREDITS, note: 'Free starter credits', at: new Date().toISOString() }],
      };
      saveStore(store);
    }
    const w = store.wallets[walletId];
    const today = new Date().toISOString().slice(0, 10);
    const adCreditsToday = w.adCreditsDate === today ? (Number(w.adCreditsToday) || 0) : 0;
    const isPaid = Boolean(w.isPaid || (w.history || []).some(h => h.type === 'purchase'));
    const planName = w.planName || (w.history || []).find(h => h.type === 'purchase')?.note || null;
    return {
      walletId,
      credits: w.credits,
      isPaid,
      planName,
      adCreditsToday,
      adCreditsRemainingToday: Math.max(0, 3 - adCreditsToday),
      history: (w.history || []).slice(0, 10),
      recoveryCode: signRecoveryCode(walletId, w.credits, w.nonce),
    };
  }

  // ── Recovery-code replay resistance (nonce burning) ─────────────────────
  // Every balance change already rotates a wallet's nonce, so the only
  // code carrying the CURRENT nonce is the live recovery code. Older
  // codes were previously accepted forever: if a wallet record was ever
  // lost after credits were spent, replaying a pre-spend code recreated
  // the wallet at the old, higher balance. Nonces are now burned
  // server-side (in the same store, so the record survives wallet loss):
  //   - a code whose nonce was already burned is rejected outright;
  //   - a STALE code (nonce != the live wallet's nonce) presented while
  //     the wallet exists is accepted exactly once — the legacy behaviour
  //     legitimate holders rely on — and then burned;
  //   - a code that recreates a lost wallet is burned as part of the
  //     restore, so it can never recreate the wallet a second time;
  //   - the LIVE code (nonce == current nonce) is never burned by a
  //     restore against an existing wallet: it stays the holder's one
  //     recovery path until the next balance change rotates it, at which
  //     point the fresh code issued with that change takes over.
  // No existing code is invalidated up front: every legitimate code still
  // works at least once.
  const BURNED_NONCE_KEEP = 5000;
  function burnKey(walletId, nonce) { return `${walletId}:${nonce || 'legacy'}`; }
  function burnNonce(store, walletId, nonce) {
    store.burnedRecoveryNonces = store.burnedRecoveryNonces || {};
    store.burnedRecoveryNonces[burnKey(walletId, nonce)] = new Date().toISOString();
    const keys = Object.keys(store.burnedRecoveryNonces);
    if (keys.length > BURNED_NONCE_KEEP) {
      const pruned = {};
      for (const k of keys.slice(keys.length - BURNED_NONCE_KEEP)) pruned[k] = store.burnedRecoveryNonces[k];
      store.burnedRecoveryNonces = pruned;
    }
  }
  function isNonceBurned(store, walletId, nonce) {
    return Boolean(store.burnedRecoveryNonces?.[burnKey(walletId, nonce)]);
  }

  function restoreWallet(code) {
    const parsed = verifyRecoveryCode(code);
    const store = loadStore({ allowLocalRestore: true });
    if (isNonceBurned(store, parsed.walletId, parsed.nonce)) {
      throw new Error('This recovery code has already been used and can no longer be replayed. Use the latest recovery code for this wallet.');
    }
    const existing = store.wallets[parsed.walletId];
    if (existing) {
      // Recovery is for a LOST wallet record only. If the wallet exists on
      // the server, its stored state is authoritative — a code must never
      // raise (or otherwise rewrite) the balance of an existing wallet,
      // otherwise any old code could be replayed after every spend to
      // refund the credits forever. A stale (pre-rotation) code is
      // accepted this once and then burned, so it cannot be replayed
      // later against a lost-wallet recreation either.
      if (String(parsed.nonce || '') !== String(existing.nonce || '')) {
        burnNonce(store, parsed.walletId, parsed.nonce);
        saveStore(store);
      }
      return {
        walletId: parsed.walletId,
        credits: existing.credits,
        history: (existing.history || []).slice(0, 10),
        recoveryCode: signRecoveryCode(parsed.walletId, existing.credits, existing.nonce),
      };
    }
    const newNonce = randomBytes(4).toString('hex');
    store.wallets[parsed.walletId] = {
      credits: parsed.credits,
      nonce: newNonce,
      updatedAt: new Date().toISOString(),
      history: [{ type: 'restore', credits: parsed.credits, note: 'Restored via backup key', at: new Date().toISOString() }],
    };
    burnNonce(store, parsed.walletId, parsed.nonce);
    saveStore(store);
    return {
      walletId: parsed.walletId,
      credits: parsed.credits,
      history: store.wallets[parsed.walletId].history,
      recoveryCode: signRecoveryCode(parsed.walletId, parsed.credits, newNonce),
    };
  }

  function isGatewayConfigured() {
    return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
  }

  // Purchases are an explicit opt-in (Codex P0-2). Credentials alone must never
  // put the product back on sale: pasting Razorpay keys into a deployment used
  // to enable checkout as a side effect. New orders need BOTH the switch and the
  // credentials. Settlement of payments already accepted by the gateway (verify
  // and webhook) stays available with credentials alone, so a legitimate charge
  // is never stranded by switching sales off.
  function isPurchasesEnabled() {
    return process.env.CLIPVORO_PURCHASES_ENABLED === '1' && isGatewayConfigured();
  }

  // Account wallets are minted by the auth layer as `u_<user id>` where the
  // user id is sha256(email)[:16] — i.e. the wallet id is DERIVABLE from
  // the account's email address alone. Guest wallets are `vc_<random>` /
  // `w_<random>` and are unguessable, so for guests the id itself is the
  // credential. Any route that reads or spends a wallet keyed by a
  // client-supplied id must therefore refuse ACCOUNT wallet ids unless the
  // request carries that account's session (P8 billing-integrity fix:
  // without this, anyone who knows a user's email could read their wallet
  // — balance, history and a fresh recovery code — and spend its credits
  // by naming the id in an anonymous export request).
  function isAccountWalletId(rawId) {
    return /^u_[0-9a-f]{16}$/.test(sanitizeWalletId(rawId));
  }

  // Resolve the wallet a recovery code belongs to WITHOUT restoring it, so
  // routes can apply the account-wallet session guard before any wallet
  // state is returned. Throws on malformed/forged codes, exactly like
  // restoreWallet does. (Ported from production ff0677f — the branch was
  // missing this helper and the two route guards that use the same rule;
  // without them a V2 deploy would regress below the production patch.)
  function walletIdFromRecoveryCode(code) {
    return verifyRecoveryCode(code).walletId;
  }

  function isEnforced() {
    if (process.env.CREDIT_ENFORCEMENT === '0') return false;
    if (process.env.CREDIT_ENFORCEMENT === '1') return true;
    return isGatewayConfigured();
  }

  // `preparedWallet` is supplied by the transactional wrapper, which resolves
  // the wallet inside the wallet transaction and then makes the gateway call
  // OUTSIDE it (see the wrapper at the bottom of this module).
  async function createOrder(packId, rawWalletId, preparedWallet = null) {
    requireWalletWrites();
    if (!isPurchasesEnabled()) {
      // Generic buyer-facing copy ONLY (Defect 13): env-var names and
      // hosting setup detail belong in the founder-gated config channel,
      // never in an error any buyer can trigger.
      throw new Error('Payments are not available right now — please check back soon.');
    }
    const pack = CREDIT_PACKS.find(p => p.id === packId);
    if (!pack) throw new Error('Invalid credit pack selected.');
    const wallet = preparedWallet || getOrCreateWallet(rawWalletId);
    const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
    const res = await fetch('https://api.razorpay.com/v1/orders', {
      signal: AbortSignal.timeout(8000),
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: pack.amountPaise,
        currency: 'INR',
        receipt: `vc_${wallet.walletId.slice(0, 12)}_${Date.now()}`,
        notes: { walletId: wallet.walletId, packId: pack.id, credits: String(pack.credits) },
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.description || 'Failed to create Razorpay order.');
    return {
      orderId: data.id,
      amount: data.amount,
      currency: data.currency || 'INR',
      keyId: process.env.RAZORPAY_KEY_ID,
      pack,
      walletId: wallet.walletId,
    };
  }

  // ── Shared exactly-once crediting core ─────────────────────────────────
  // Both the browser verify path and the Razorpay webhook credit through
  // this ONE function. The pack, amount and currency are taken from the
  // ORDER's server-side notes (never from the caller), and the payment id
  // is recorded in usedPayments in the same atomic store write as the
  // credit itself — so any number of deliveries/retries of the same
  // payment credit exactly once.
  function applyOrderCredit({ order, paymentId, source }) {
    const notes = order?.notes || {};
    const pack = CREDIT_PACKS.find(p => p.id === notes.packId);
    if (!pack) throw new Error('This order does not record a valid credit pack.');
    if (Number(order.amount) !== pack.amountPaise) throw new Error('Order amount does not match the credit pack.');
    if (order.currency != null && String(order.currency).toUpperCase() !== 'INR') {
      throw new Error('Order currency does not match the credit pack.');
    }
    const walletId = sanitizeWalletId(notes.walletId);
    if (!notes.walletId) throw new Error('This order does not record a wallet.');
    const store = loadStore();
    if (store.usedPayments[paymentId]) {
      return { ...getOrCreateWallet(walletId), duplicate: true };
    }
    if (!store.wallets[walletId]) {
      store.wallets[walletId] = { credits: FREE_STARTER_CREDITS, nonce: randomBytes(4).toString('hex'), history: [] };
    }
    const w = store.wallets[walletId];
    w.credits += pack.credits;
    w.isPaid = true;
    w.planName = pack.name;
    w.nonce = randomBytes(4).toString('hex');
    w.updatedAt = new Date().toISOString();
    w.history = [
      { type: 'purchase', credits: pack.credits, amountInr: pack.priceInr, paymentId, note: pack.name, via: source, at: new Date().toISOString() },
      ...(w.history || []).slice(0, 19),
    ];
    store.usedPayments[paymentId] = { walletId, packId: pack.id, at: new Date().toISOString(), via: source };
    saveStore(store);
    return {
      walletId, credits: w.credits, isPaid: true, planName: w.planName,
      history: w.history.slice(0, 10),
      recoveryCode: signRecoveryCode(walletId, w.credits, w.nonce),
      duplicate: false,
    };
  }

  async function fetchGatewayOrder(orderId) {
    const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
    try {
      const res = await fetch(`https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}`, {
        signal: AbortSignal.timeout(8000),
        headers: { Authorization: `Basic ${auth}` },
      });
      const order = await res.json();
      if (!res.ok) throw new Error('order lookup failed');
      return order;
    } catch {
      throw new Error('Could not verify this order with Razorpay. Please try again.');
    }
  }

  // ── Razorpay webhook (P2/MM-1002) ───────────────────────────────────────
  // A payment whose browser dies before /api/billing/verify still credits:
  // Razorpay delivers payment.captured to /api/billing/webhook, signed with
  // the webhook secret (HMAC-SHA256 over the RAW body). Crediting goes
  // through applyOrderCredit, so a webhook that arrives after a successful
  // browser verify (or a duplicate webhook delivery) is a no-op. Deliveries
  // are also deduplicated by their x-razorpay-event-id when present.
  function getWebhookSecret() {
    return process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET || '';
  }

  function verifyWebhookSignature(rawBody, signature) {
    const secret = getWebhookSecret();
    if (!secret) throw new Error('Razorpay webhook secret is not configured.');
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    const a = Buffer.from(String(signature || ''));
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async function handleWebhook({ rawBody, signature, eventId = null }, runTx = fn => fn()) {
    requireWalletWrites();
    if (!verifyWebhookSignature(rawBody, signature)) {
      throw new Error('Webhook signature verification failed.');
    }
    let payload;
    try { payload = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody)); }
    catch { throw new Error('Webhook payload is not valid JSON.'); }
    const dedupeKey = eventId ? String(eventId).slice(0, 128) : null;
    // `writeEvent` runs INSIDE an already-open wallet transaction; `record`
    // performs the same write from outside one. Keeping them apart is what
    // lets the order lookup below happen without the wallet row lock held.
    const writeEvent = (entry) => {
      if (!dedupeKey) return;
      const fresh = loadStore();
      fresh.webhookEvents[dedupeKey] = { at: new Date().toISOString(), ...entry };
      const keys = Object.keys(fresh.webhookEvents);
      if (keys.length > 2000) {
        const pruned = {};
        for (const k of keys.slice(keys.length - 2000)) pruned[k] = fresh.webhookEvents[k];
        fresh.webhookEvents = pruned;
      }
      saveStore(fresh);
    };
    const record = entry => (dedupeKey ? runTx(() => writeEvent(entry)) : Promise.resolve());
    if (dedupeKey) {
      const seen = await runTx(() => Boolean(loadStore().webhookEvents[dedupeKey]));
      if (seen) return { ok: true, duplicate: true, credited: false };
    }
    const event = String(payload?.event || '');
    if (event !== 'payment.captured') {
      await record({ event, result: 'ignored' });
      return { ok: true, ignored: true, credited: false, event };
    }
    const entity = payload?.payload?.payment?.entity || {};
    const paymentId = String(entity.id || '');
    const orderId = String(entity.order_id || '');
    if (!paymentId || !orderId || entity.status !== 'captured') {
      await record({ event, paymentId: paymentId || null, result: 'unresolved' });
      return { ok: true, unresolved: true, credited: false };
    }
    let order;
    try { order = await fetchGatewayOrder(orderId); }
    catch {
      // Unknown/unfetchable order: never credit, never throw at the
      // webhook — record it so the founder can reconcile manually.
      await record({ event, paymentId, result: 'unresolved' });
      return { ok: true, unresolved: true, credited: false };
    }
    // The credit and its event record commit in ONE transaction, opened only
    // now that the gateway lookup is done.
    let rejection = null;
    const outcome = await runTx((tx) => {
      try {
        const result = applyOrderCredit({ order, paymentId, source: 'webhook' });
        writeEvent({ event, paymentId, result: result.duplicate ? 'duplicate' : 'credited' });
        return { ok: true, credited: !result.duplicate, duplicate: Boolean(result.duplicate), walletId: result.walletId, credits: result.credits };
      } catch (err) {
        // A rejected order must not commit a partially mutated snapshot: the
        // dirty flag is the only thing that decides whether an UPDATE is sent.
        if (tx) tx.dirty = false;
        rejection = err;
        return null;
      }
    });
    if (rejection) {
      await record({ event, paymentId, result: 'rejected', error: rejection.message });
      return { ok: true, unresolved: true, credited: false, error: rejection.message };
    }
    return outcome;
  }

  // ── Refund records (P2/MM-1002) ─────────────────────────────────────────
  // Record-keeping ONLY: creating a refund record never moves credits and
  // never calls Razorpay — the founder executes the actual refund in the
  // Razorpay dashboard (manual initiation) and records it here. Every
  // record and every status change lands in the append-only refunds audit
  // trail, keyed by an idempotency tx id like founder credit operations.
  const REFUND_STATUSES = ['recorded', 'processed', 'rejected'];
  function recordRefund({ txId, paymentId, amountInr, reason = '', adminEmail = '' } = {}) {
    const cleanTxId = String(txId || '').trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(cleanTxId)) throw new Error('A valid transaction id is required.');
    const store = loadStore();
    const prior = store.refundTx[cleanTxId];
    if (prior) {
      if (prior.paymentId !== String(paymentId || '') || prior.amountInr !== Number(amountInr)) {
        throw new Error('This transaction id was already used for a different refund record.');
      }
      return { ...prior, duplicate: true };
    }
    const used = store.usedPayments[String(paymentId || '')];
    if (!used) throw new Error('Unknown payment id: refunds can only be recorded against a credited Razorpay payment.');
    const pack = CREDIT_PACKS.find(p => p.id === used.packId);
    const amount = Number(amountInr);
    if (!Number.isFinite(amount) || amount <= 0 || (pack && amount > pack.priceInr)) {
      throw new Error(`Refund amount must be between ₹1 and the pack price (₹${pack ? pack.priceInr : '?'}).`);
    }
    const at = new Date().toISOString();
    const entry = {
      txId: cleanTxId, at, adminEmail: String(adminEmail || ''),
      paymentId: String(paymentId), walletId: used.walletId, packId: used.packId,
      amountInr: amount, reason: String(reason || '').trim().slice(0, 200),
      status: 'recorded', history: [{ status: 'recorded', at, adminEmail: String(adminEmail || '') }],
    };
    store.refunds = [...(store.refunds || []), entry];
    store.refundTx = { ...(store.refundTx || {}), [cleanTxId]: entry };
    saveStore(store);
    return { ...entry, duplicate: false };
  }

  function updateRefundStatus({ txId, status, adminEmail = '' } = {}) {
    if (!REFUND_STATUSES.includes(status)) throw new Error(`Refund status must be one of: ${REFUND_STATUSES.join(', ')}.`);
    const store = loadStore();
    const entry = (store.refunds || []).find(r => r.txId === String(txId || ''));
    if (!entry) throw new Error('Refund record not found.');
    const at = new Date().toISOString();
    entry.status = status;
    entry.history = [...(entry.history || []), { status, at, adminEmail: String(adminEmail || '') }];
    if (store.refundTx[entry.txId]) store.refundTx[entry.txId] = entry;
    saveStore(store);
    return { ...entry };
  }

  function listRefunds({ limit = 50, offset = 0 } = {}) {
    const store = loadStore();
    const all = [...(store.refunds || [])].reverse();
    const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    return { total: all.length, entries: all.slice(safeOffset, safeOffset + safeLimit) };
  }

  // `runCredit` wraps ONLY the crediting write. The signature check and the
  // order lookup happen before it, so the wallet row lock is never held across
  // the gateway round trip.
  async function verifyAndCredit({ packId, razorpay_order_id, razorpay_payment_id, razorpay_signature }, runCredit = fn => fn()) {
    requireWalletWrites();
    if (!isGatewayConfigured()) throw new Error('Payments are not available right now — please check back soon.');
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      throw new Error('Missing Razorpay payment confirmation fields.');
    }
    const expected = createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');
    const sigBuf = Buffer.from(String(razorpay_signature));
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      throw new Error('Payment signature verification failed.');
    }

    // The signature proves the payment happened; it does NOT prove which
    // pack was paid for. Fetch the order and credit the pack recorded in
    // its notes at creation time — never a packId chosen by the client.
    // Crediting itself is the shared exactly-once core (applyOrderCredit),
    // also used by the Razorpay webhook.
    const order = await fetchGatewayOrder(razorpay_order_id);
    const notes = order?.notes || {};
    const pack = CREDIT_PACKS.find(p => p.id === notes.packId);
    if (!pack) throw new Error('This order does not record a valid credit pack.');
    if (packId && packId !== pack.id) throw new Error('Credit pack does not match the paid order.');
    return runCredit(() => applyOrderCredit({ order, paymentId: razorpay_payment_id, source: 'verify' }));
  }

  // Holds exist only while this server process is rendering. A restart drops
  // the unfinished work and its holds without changing the persisted balance.
  const holds = new Map();
  function reserveExport(rawId, reason) {
    if (!isEnforced()) return { release() {}, commit: () => ({ credits: null }) };
    requireWalletWrites();
    const { walletId, credits } = getOrCreateWallet(rawId);
    const count = holds.get(walletId) || 0;
    if (credits <= count) return null;
    holds.set(walletId, count + 1);
    let active = true;
    function release() {
      if (!active) return;
      active = false;
      const left = holds.get(walletId) - 1;
      if (left) holds.set(walletId, left);
      else holds.delete(walletId);
    }
    return { release, commit() {
      if (!active) throw new Error('Export credit reservation already closed.');
      try {
        const result = consumeCredit(walletId, reason);
        if (!result.allowed) throw new Error('Could not settle export credit.');
        return result;
      } finally { release(); }
    } };
  }

  function consumeCredit(rawWalletId, reason = 'Clip export') {
    if (!isEnforced()) return { allowed: true, credits: null, enforced: false };
    const wallet = getOrCreateWallet(rawWalletId);
    const store = loadStore();
    const w = store.wallets[wallet.walletId];
    if (!w || w.credits < 1) {
      return { allowed: false, credits: 0, enforced: true };
    }
    w.credits -= 1;
    w.nonce = randomBytes(4).toString('hex');
    w.updatedAt = new Date().toISOString();
    w.history = [{ type: 'spend', credits: -1, note: reason, at: new Date().toISOString() }, ...(w.history || []).slice(0, 19)];
    saveStore(store);
    return {
      allowed: true,
      credits: w.credits,
      enforced: true,
      recoveryCode: signRecoveryCode(wallet.walletId, w.credits, w.nonce),
    };
  }

  // Internal credit primitive. NOT exposed over HTTP: the legacy admin
  // route that called it was removed in the V2 quality pass because it
  // bypassed the idempotency key, amount cap and permanent admin ledger.
  // Founder credit movements over HTTP go exclusively through
  // applyAdminCredits below; this helper remains for internal/test use.
  function grantCredits(rawWalletId, amount, note = 'Admin grant') {
    const delta = Math.floor(Number(amount));
    if (!Number.isFinite(delta) || delta === 0) throw new Error('Invalid credit amount.');
    const wallet = getOrCreateWallet(rawWalletId);
    const store = loadStore();
    const w = store.wallets[wallet.walletId];
    w.credits = Math.max(0, (w.credits || 0) + delta);
    w.nonce = randomBytes(4).toString('hex');
    w.updatedAt = new Date().toISOString();
    w.history = [{ type: 'admin', credits: delta, note, at: new Date().toISOString() }, ...(w.history || []).slice(0, 19)];
    saveStore(store);
    return { walletId: wallet.walletId, credits: w.credits, history: w.history.slice(0, 10), recoveryCode: signRecoveryCode(wallet.walletId, w.credits, w.nonce) };
  }

  // ── Founder-only custom credit management ────────────────────────────────
  // Every grant/deduction is one atomic store write: balance change, wallet
  // history entry, permanent admin ledger entry and the idempotency record
  // commit together, so a retry or double-submit can never move credits
  // twice. The ledger is append-only and NOT subject to the 20-entry wallet
  // history cap. Grants never set isPaid/planName, so complimentary credits
  // cannot unlock paid live-clipping tiers (those derive from purchases).
  const ADMIN_CREDIT_MAX = 1000000;
  function applyAdminCredits({ walletId: rawWalletId, delta: rawDelta, reason = '', txId, adminEmail = '' } = {}) {
    const cleanTxId = String(txId || '').trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(cleanTxId)) throw new Error('A valid transaction id is required.');
    const delta = Number(rawDelta);
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > ADMIN_CREDIT_MAX) {
      throw new Error(`Amount must be a whole number between 1 and ${ADMIN_CREDIT_MAX}.`);
    }
    const cleanReason = String(reason || '').trim().slice(0, 200);
    const wallet = getOrCreateWallet(rawWalletId);
    const store = loadStore();
    const prior = store.adminTx[cleanTxId];
    if (prior) {
      // A reused key must describe the SAME operation; a key replayed with
      // different parameters is an error, not a silent success (review S-3).
      if (prior.walletId !== wallet.walletId || prior.delta !== delta) {
        throw new Error('This transaction id was already used for a different credit operation.');
      }
      return { ...prior, duplicate: true };
    }
    const fresh = loadStore();
    const w = fresh.wallets[wallet.walletId];
    const balanceBefore = Number(w.credits || 0);
    const balanceAfter = balanceBefore + delta;
    if (balanceAfter < 0) {
      throw new Error(`Insufficient balance: this user has ${balanceBefore} credits, so ${-delta} cannot be deducted.`);
    }
    const at = new Date().toISOString();
    w.credits = balanceAfter;
    w.nonce = randomBytes(4).toString('hex');
    w.updatedAt = at;
    const action = delta > 0 ? 'grant' : 'deduction';
    w.history = [{ type: 'admin', credits: delta, note: cleanReason ? `Founder ${action}: ${cleanReason}` : `Founder ${action}`, at }, ...(w.history || []).slice(0, 19)];
    const entry = { txId: cleanTxId, at, adminEmail: String(adminEmail || ''), walletId: wallet.walletId, delta, balanceBefore, balanceAfter, reason: cleanReason };
    fresh.adminLedger = [...(fresh.adminLedger || []), entry];
    fresh.adminTx = { ...(fresh.adminTx || {}), [cleanTxId]: entry };
    // The idempotency index must not grow without bound inside wallets.json;
    // the append-only adminLedger above remains the complete record, so the
    // index keeps only the most recent operations.
    const ADMIN_TX_KEEP = 2000;
    const txKeys = Object.keys(fresh.adminTx);
    if (txKeys.length > ADMIN_TX_KEEP) {
      const pruned = {};
      for (const k of txKeys.slice(txKeys.length - ADMIN_TX_KEEP)) pruned[k] = fresh.adminTx[k];
      fresh.adminTx = pruned;
    }
    saveStore(fresh);
    return { ...entry, credits: balanceAfter, duplicate: false };
  }

  // ── Founder console aggregates (genuine, store-derived) ────────────────
  // Revenue comes from usedPayments — the permanent exactly-once payment
  // ledger — valued at the pack price recorded for each payment's packId,
  // so the figure is exact, not sampled. Credit consumption and the recent
  // transaction list come from per-wallet history, which is capped at 20
  // entries per wallet; they are labelled "recorded" for that reason.
  function adminPaymentSummary() {
    const store = loadStore();
    let revenueInr = 0;
    let creditsSold = 0;
    const payments = Object.values(store.usedPayments || {});
    for (const p of payments) {
      const pack = CREDIT_PACKS.find(pk => pk.id === p.packId);
      if (pack) { revenueInr += pack.priceInr; creditsSold += pack.credits; }
    }
    let creditsOutstanding = 0;
    let creditsConsumedRecorded = 0;
    for (const w of Object.values(store.wallets || {})) {
      creditsOutstanding += Number(w.credits || 0);
      for (const h of (w.history || [])) {
        if (h.type === 'spend') creditsConsumedRecorded += Math.abs(Number(h.credits || 0));
      }
    }
    return {
      paymentsCount: payments.length,
      revenueInr,
      creditsSold,
      walletsCount: Object.keys(store.wallets || {}).length,
      creditsOutstanding,
      creditsConsumedRecorded,
    };
  }

  function recentTransactions({ limit = 25 } = {}) {
    const store = loadStore();
    const out = [];
    for (const [walletId, w] of Object.entries(store.wallets || {})) {
      for (const h of (w.history || [])) out.push({ walletId, ...h });
    }
    out.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    return out.slice(0, Math.min(100, Math.max(1, Math.floor(Number(limit) || 25))));
  }

  function listAdminCreditLedger({ limit = 50, offset = 0 } = {}) {
    const store = loadStore();
    const all = [...(store.adminLedger || [])].reverse();
    const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    return { total: all.length, entries: all.slice(safeOffset, safeOffset + safeLimit) };
  }

  function grantAdCredit(rawWalletId) {
    const wallet = getOrCreateWallet(rawWalletId);
    const store = loadStore();
    const w = store.wallets[wallet.walletId];
    const today = new Date().toISOString().slice(0, 10);
    if (w.adCreditsDate !== today) {
      w.adCreditsDate = today;
      w.adCreditsToday = 0;
    }
    if ((Number(w.adCreditsToday) || 0) >= 3) {
      throw new Error('Daily limit reached (3/3 ad credits today). Come back tomorrow or buy a Credit Pack.');
    }
    w.credits = (w.credits || 0) + 1;
    w.adCreditsToday = (Number(w.adCreditsToday) || 0) + 1;
    w.nonce = randomBytes(4).toString('hex');
    w.updatedAt = new Date().toISOString();
    w.history = [
      { type: 'ad_reward', credits: 1, note: 'Watched 15s ad (+1 credit)', at: new Date().toISOString() },
      ...(w.history || []).slice(0, 19),
    ];
    saveStore(store);
    return {
      walletId: wallet.walletId,
      credits: w.credits,
      isPaid: Boolean(w.isPaid || (w.history || []).some(h => h.type === 'purchase')),
      adCreditsToday: w.adCreditsToday,
      adCreditsRemainingToday: Math.max(0, 3 - w.adCreditsToday),
      history: w.history.slice(0, 10),
      recoveryCode: signRecoveryCode(wallet.walletId, w.credits, w.nonce),
    };
  }

  function claimReferral(rawNewWalletId, rawReferrerId) {
    const newId = sanitizeWalletId(rawNewWalletId);
    const refId = sanitizeWalletId(rawReferrerId);
    if (!rawReferrerId || newId === refId) {
      return { claimed: false, reason: 'Invalid referral.' };
    }
    const store = loadStore();
    if (!store.wallets[refId]) {
      return { claimed: false, reason: 'Referrer not found.' };
    }
    if (!store.wallets[newId]) {
      store.wallets[newId] = {
        credits: FREE_STARTER_CREDITS,
        nonce: randomBytes(4).toString('hex'),
        updatedAt: new Date().toISOString(),
        history: [{ type: 'bonus', credits: FREE_STARTER_CREDITS, note: 'Free starter credits', at: new Date().toISOString() }],
      };
    }
    const nw = store.wallets[newId];
    if (nw.referredBy) {
      return { claimed: false, reason: 'Referral already claimed.' };
    }
    const rw = store.wallets[refId];
    if ((rw.referralsCount || 0) >= 10) {
      return { claimed: false, reason: 'This inviter has reached the referral reward limit.' };
    }
    const now = new Date().toISOString();
    nw.referredBy = refId;
    nw.credits = (nw.credits || 0) + 5;
    nw.nonce = randomBytes(4).toString('hex');
    nw.updatedAt = now;
    nw.history = [{ type: 'referral', credits: 5, note: 'Joined via creator invite (+5 credits)', at: now }, ...(nw.history || []).slice(0, 19)];

    rw.credits = (rw.credits || 0) + 5;
    rw.referralsCount = (rw.referralsCount || 0) + 1;
    rw.nonce = randomBytes(4).toString('hex');
    rw.updatedAt = now;
    rw.history = [{ type: 'referral', credits: 5, note: 'Friend joined via your invite (+5 credits)', at: now }, ...(rw.history || []).slice(0, 19)];

    saveStore(store);
    return {
      claimed: true,
      bonus: 5,
      walletId: newId,
      credits: nw.credits,
      recoveryCode: signRecoveryCode(newId, nw.credits, nw.nonce),
    };
  }

  const manager = {
    packs: CREDIT_PACKS,
    isGatewayConfigured,
    isPurchasesEnabled,
    isEnforced,
    isAccountWalletId,
    walletIdFromRecoveryCode,
    getOrCreateWallet,
    getWalletSummary,
    revealRecoveryCode,
    mintGuestWalletId,
    maskRecoveryCode,
    adminPaymentSummary,
    recentTransactions,
    isPaidWallet,
    restoreWallet,
    createOrder,
    verifyAndCredit,
    reserveExport,
    grantCredits,
    applyAdminCredits,
    listAdminCreditLedger,
    handleWebhook,
    verifyWebhookSignature,
    recordRefund,
    updateRefundStatus,
    listRefunds,
    grantAdCredit,
    claimReferral,
  };
  if (!persister?.walletTransaction) return manager;
  const transact = operation => persister.walletTransaction(tx => walletContext.run(tx, operation));
  // Payment entry points are NOT wrapped here: each of them calls the payment
  // gateway, and holding the wallet row lock across that call serialised every
  // wallet operation in the deployment behind Razorpay's latency (past
  // lock_timeout it turned concurrent checkouts into 503s). They are wired
  // explicitly below so only the write is transactional.
  for (const name of [
    'getOrCreateWallet', 'getWalletSummary', 'revealRecoveryCode', 'adminPaymentSummary',
    'recentTransactions', 'isPaidWallet', 'restoreWallet',
    'grantCredits', 'applyAdminCredits', 'listAdminCreditLedger',
    'recordRefund', 'updateRefundStatus', 'listRefunds', 'grantAdCredit', 'claimReferral',
  ]) {
    const method = manager[name];
    manager[name] = (...args) => transact(() => method(...args));
  }
  manager.createOrder = async (packId, rawWalletId) => {
    if (!isPurchasesEnabled()) throw new Error(GATEWAY_UNAVAILABLE);
    const wallet = await transact(() => getOrCreateWallet(rawWalletId));
    return createOrder(packId, rawWalletId, wallet);
  };
  manager.verifyAndCredit = confirmation => verifyAndCredit(confirmation, fn => transact(fn));
  manager.handleWebhook = webhook => handleWebhook(webhook, fn => transact(fn));
  manager.reserveExport = async (...args) => {
    let hold;
    try { await transact(() => { hold = reserveExport(...args); }); }
    catch (error) { hold?.release(); throw error; }
    if (!hold) return null;
    let settlement;
    return { release: hold.release, commit: (ticket) => {
      settlement ??= transact(async () => {
        const credit = hold.commit();
        if (!ticket) return credit;
        const receipt = await persister.exportArchive.settle(ticket, walletContext.getStore().query);
        return { ...credit, receipt };
      }).finally(hold.release);
      return settlement;
    } };
  };
  return manager;
}
