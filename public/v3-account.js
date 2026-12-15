/* Account and sharing actions reuse the signed-in identity and wallet supplied
   by the main application. The only saved preferences are local UI choices. */
(() => {
  const byId = id => document.getElementById(id);
  const dialog = document.createElement('dialog');
  dialog.id = 'studio-preferences';
  dialog.setAttribute('aria-labelledby', 'preference-title');
  document.body.append(dialog);
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    // The same dialog is reused for settings and invites. A transition can
    // reopen it before the previous panel's close event arrives.
    if (!dialog.open) dialog.replaceChildren();
  });

  function showPanel(title, content) {
    dialog.innerHTML = `
      <div class="preference-content">
        <header>
          <h2 id="preference-title"></h2>
          <button type="button" aria-label="Close" class="preference-close" autofocus>×</button>
        </header>
        ${content}
      </div>`;
    byId('preference-title').textContent = title;
    dialog.querySelector('.preference-close').onclick = () => dialog.close();
    dialog.showModal();
  }

  const defaults = [
    ['vod-quick-lang', 'Caption language'],
    ['vod-quick-layout', 'Frame layout'],
  ];
  function applyDefault(control, value) {
    if (![...control.options].some(option => option.value === value)) return;
    control.value = value;
    control.dispatchEvent(new Event('change', { bubbles: true }));
  }
  for (const [id] of defaults) {
    const control = byId(id);
    if (!control) continue;
    try {
      const value = localStorage.getItem('cv3-default-' + id);
      if (value) applyDefault(control, value);
    } catch { /* Browsers may restrict local preferences. */ }
  }

  function updateProfile() {
    byId('preference-name').textContent = currentUser?.name || (currentUser ? 'My account' : 'Guest workspace');
    byId('preference-email').textContent = currentUser?.email || 'Sign in to access your clips and credits.';
    byId('preference-auth').textContent = currentUser ? 'Sign out' : 'Sign in';
  }

  window.studioAccount = function studioAccount() {
    showPanel('Account settings', `
      <div class="preference-profile">
        <div><strong id="preference-name"></strong><p id="preference-email"></p></div>
        <button id="preference-auth" type="button"></button>
      </div>
      <label class="preference-row">Appearance
        <select id="preference-theme">
          <option value="dark">Dark</option>
          <option value="light">Light</option>
        </select>
      </label>
      <section id="preference-defaults">
        <h3>New clip defaults</h3>
        <p role="status" id="preference-note">Changes apply immediately in this browser.</p>
      </section>
      <footer>
        <button id="preference-wallet" type="button">Credits and pricing</button>
        <button id="preference-share" type="button">Invite a creator</button>
      </footer>`);
    updateProfile();
    byId('preference-auth').onclick = () => {
      dialog.close();
      if (currentUser) logoutUser();
      else openAuthModal(window.studioAccount);
    };
    const theme = byId('preference-theme');
    theme.value = document.documentElement.dataset.theme;
    theme.onchange = () => cv2ApplyTheme(theme.value);
    for (const [id, label] of defaults) {
      const source = byId(id);
      if (!source) continue;
      const row = document.createElement('label');
      row.className = 'preference-row';
      row.textContent = label;
      const select = document.createElement('select');
      select.id = 'preference-' + id;
      for (const option of source.options) select.add(new Option(option.text, option.value));
      select.value = source.value;
      select.onchange = () => {
        applyDefault(source, select.value);
        try { localStorage.setItem('cv3-default-' + id, select.value); }
        catch { byId('preference-note').textContent = 'Storage unavailable. Changes apply until you reload.'; }
      };
      row.append(select);
      byId('preference-defaults').append(row);
    }
    byId('preference-wallet').onclick = () => { dialog.close(); openCreditsModal(); };
    byId('preference-share').onclick = () => { dialog.close(); window.studioInvite(); };
  };

  // Authentication can finish before this script is loaded. Check
  // at startup as well as on session restoration and interactive sign-in.
  const referralKey = 'viracut_pending_ref';
  let claiming;
  window.claimPendingReferral = async function claimPendingReferral() {
    const walletId = currentUser?.walletId;
    if (!walletId) return;
    const generation = walletGeneration;
    let attempt;
    try {
      const referrerId = localStorage.getItem(referralKey);
      if (!referrerId) return;
      if (referrerId === walletId || !/^[a-zA-Z0-9_-]{1,64}$/.test(referrerId)) {
        localStorage.removeItem(referralKey);
        return;
      }
      if (claiming?.generation === generation && claiming.referrerId === referrerId) return;
      attempt = claiming = { generation, referrerId };
      const response = await fetch('/api/referral/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ walletId, referrerId })
      });
      if (!response.ok) return;
      const result = await response.json();
      if (walletGeneration !== generation || currentUser?.walletId !== walletId) return;
      if (result.claimed === true && result.walletId !== walletId) return;
      if (typeof result.claimed === 'boolean' && localStorage.getItem(referralKey) === referrerId) {
        localStorage.removeItem(referralKey);
      }
      if (result.claimed === true) {
        applyWalletUpdate(result);
        await refreshBilling(); // Reload the activity entry and the rotated key mask.
      }
    } catch { /* Keep the pending referral on storage, network or server failure. */ }
    finally { if (attempt === claiming) claiming = undefined; }
  };
  void window.claimPendingReferral();

  window.studioInvite = function studioInvite() {
    const signedIn = Boolean(currentUser?.walletId);
    showPanel('Invite a creator', `
      <p class="preference-reward">Earn <strong>5 credits</strong> each</p>
      <p>Share your personal link. When a friend signs in through it and qualifies, you both earn five export credits. You can earn rewards for up to ten referrals.</p>
      ${signedIn ? `
        <label class="preference-link">Your invite link
          <input id="preference-url" readonly type="text">
        </label>
        <div role="status" id="preference-status"></div>
        <button type="button" class="preference-primary" id="preference-copy">Copy invite link</button>
      ` : '<button type="button" class="preference-primary" id="preference-login">Sign in to get your link</button>'}`);
    if (!signedIn) {
      byId('preference-login').onclick = () => { dialog.close(); openAuthModal(window.studioInvite); };
      return;
    }
    const link = byId('preference-url');
    const status = byId('preference-status');
    const url = new URL('/', location.origin);
    url.searchParams.set('ref', currentUser.walletId);
    link.value = url.href;
    link.onclick = () => link.select();
    byId('preference-copy').onclick = async () => {
      try {
        await navigator.clipboard.writeText(link.value);
        status.textContent = 'Invite link copied.';
      } catch {
        link.focus();
        link.select();
        status.textContent = 'Select Copy on your device to share this link.';
      }
    };
  };

  // Keep the existing payment, referral and recovery controls attached to
  // their own handlers. Collapse secondary wallet tools until requested.
  const wallet = byId('credits-modal');
  const title = wallet.querySelector('h3');
  title.id = 'studio-wallet-title';
  title.textContent = 'Export credits';
  title.nextElementSibling.textContent = 'One credit covers one successful HD export.';
  wallet.setAttribute('role', 'dialog');
  wallet.setAttribute('aria-modal', 'true');
  wallet.setAttribute('aria-labelledby', title.id);
  const balance = byId('modal-wallet-balance').parentElement.parentElement;
  balance.classList.add('wallet-overview');
  const signInForBalance = document.createElement('button');
  signInForBalance.type = 'button';
  signInForBalance.textContent = 'Sign in to view balance';
  signInForBalance.className = 'cv-btn';
  signInForBalance.onclick = () => { closeCreditsModal(); openAuthModal(openCreditsModal); };
  balance.append(signInForBalance);
  function updateWalletView() {
    signInForBalance.hidden = Boolean(currentUser);
    balance.firstElementChild.hidden = !currentUser && !byId('modal-wallet-id').textContent.trim().startsWith('Wallet ');
    adPreferences.hidden = !currentUser;
    byId('adult-ads-attestation-checkbox').checked = Boolean(currentUser?.adultAdsAttested);
  }
  const invite = byId('copy-ref-btn').parentElement;
  invite.classList.add('wallet-invite');
  invite.firstElementChild.firstElementChild.textContent = 'Invite a creator';
  invite.firstElementChild.lastElementChild.textContent = 'Earn five credits each for an eligible referral.';
  byId('copy-ref-btn').textContent = 'Get invite link';
  byId('copy-ref-btn').onclick = () => { closeCreditsModal(); window.studioInvite(); };

  function disclosure(text, content) {
    const details = document.createElement('details');
    details.className = 'wallet-disclosure';
    const summary = document.createElement('summary');
    summary.textContent = text;
    summary.tabIndex = 0; // Include each summary in the app's focus trap.
    details.append(summary, ...content);
    wallet.firstElementChild.append(details);
    return details;
  }
  const history = byId('wallet-history-list');
  const historySection = history.parentElement;
  disclosure('Recent activity', [history]);
  historySection.remove();
  const recovery = disclosure('Wallet recovery', [byId('wallet-recovery-masked').parentElement.parentElement, byId('restore-code-input').parentElement]);
  const adPreferences = disclosure('Ad preferences', [byId('adult-ads-attestation-box')]);
  const restoreInput = byId('restore-code-input');
  restoreInput.setAttribute('aria-label', 'Backup key to restore credits');
  restoreInput.autocomplete = 'off';
  restoreInput.spellcheck = false;
  window.walletViewEpoch = 0;
  function clearRecovery() {
    window.walletViewEpoch++;
    revealedRecoveryCode = '';
    const raw = byId('wallet-recovery-input');
    raw.value = '';
    raw.classList.add('hidden');
    byId('wallet-recovery-masked').classList.remove('hidden');
    const reveal = byId('wallet-recovery-reveal-btn');
    reveal.disabled = false;
    reveal.textContent = 'Reveal';
    restoreInput.value = '';
  }
  new MutationObserver(() => {
    if (!recovery.open && !wallet.classList.contains('hidden')) clearRecovery();
  }).observe(recovery, { attributes: true, attributeFilter: ['open'] });
  new MutationObserver(() => {
    if (wallet.classList.contains('hidden')) {
      clearRecovery();
      wallet.querySelectorAll('.wallet-disclosure').forEach(item => { item.open = false; });
    } else {
      wallet.firstElementChild.scrollTop = 0;
      updateWalletView();
    }
  }).observe(wallet, { attributes: true, attributeFilter: ['class'] });
  new MutationObserver(updateWalletView).observe(byId('modal-wallet-id'), { childList: true });
  // A user may open a panel while the initial session check is in flight.
  new MutationObserver(() => {
    if (!dialog.open) return;
    if (byId('preference-auth')) updateProfile();
    else if (Boolean(byId('preference-url')) !== Boolean(currentUser?.walletId)) window.studioInvite();
  }).observe(byId('sidebar-auth-card'), { childList: true });
  byId('credit-packs-grid').after(invite);
  wallet.addEventListener('click', event => {
    if (event.target === wallet) closeCreditsModal();
  });
  byId('auth-error').setAttribute('role', 'alert');
  byId('auth-email').autocomplete = 'email';
  byId('auth-name').autocomplete = 'name';
  byId('auth-name').maxLength = 60;
  function syncAuthMode(register) {
    byId('auth-password').autocomplete = register ? 'new-password' : 'current-password';
    byId('auth-name').disabled = !register;
    byId('auth-tab-reg').setAttribute('aria-pressed', String(register));
    byId('auth-tab-login').setAttribute('aria-pressed', String(!register));
  }
  syncAuthMode(false);
  byId('auth-form').addEventListener('reset', () => syncAuthMode(false));
  for (const tab of ['auth-tab-reg', 'auth-tab-login']) {
    byId(tab).addEventListener('click', () => {
      syncAuthMode(tab === 'auth-tab-reg');
      byId('auth-error').classList.add('hidden');
    });
  }
  const authModal = byId('auth-modal');
  authModal.querySelector('[aria-label="Close sign in modal"]').onclick = () => cvDialogClose('auth-modal');
  authModal.onclick = event => { if (event.target === authModal) cvDialogClose('auth-modal'); };
  byId('auth-email').setAttribute('data-autofocus', '');
  byId('auth-modal-title').nextElementSibling.textContent = 'Access your clips, projects and export credits.';
  byId('auth-dark-panel').querySelector('h4').textContent = 'Caption preview';
  byId('auth-dark-panel').querySelector('p').textContent = 'Choose a sample style.';
})();
