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
    byId('preference-name').textContent = currentUser?.name || (currentUser ? 'My account' : 'Guest workspace');
    byId('preference-email').textContent = currentUser?.email || 'Sign in to access your clips and credits.';
    const auth = byId('preference-auth');
    auth.textContent = currentUser ? 'Sign out' : 'Sign in';
    auth.onclick = () => {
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
  }
  new MutationObserver(updateWalletView).observe(wallet, { attributes: true, attributeFilter: ['class'] });
  new MutationObserver(updateWalletView).observe(byId('modal-wallet-id'), { childList: true });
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
    details.append(summary, ...content);
    wallet.firstElementChild.append(details);
  }
  const history = byId('wallet-history-list');
  const historySection = history.parentElement;
  disclosure('Recent activity', [history]);
  historySection.remove();
  disclosure('Wallet recovery', [byId('wallet-recovery-masked').parentElement.parentElement, byId('restore-code-input').parentElement]);
  disclosure('Ad preferences', [byId('adult-ads-attestation-box')]);
  byId('credit-packs-grid').after(invite);
  wallet.addEventListener('click', event => {
    if (event.target === wallet) closeCreditsModal();
  });
  byId('auth-error').setAttribute('role', 'alert');
  byId('auth-email').autocomplete = 'email';
  byId('auth-name').autocomplete = 'name';
  byId('auth-password').autocomplete = 'current-password';
  byId('auth-form').addEventListener('reset', () => { byId('auth-password').autocomplete = 'current-password'; });
  byId('auth-tab-reg').addEventListener('click', () => { byId('auth-password').autocomplete = 'new-password'; });
  byId('auth-tab-login').addEventListener('click', () => { byId('auth-password').autocomplete = 'current-password'; });
  byId('auth-email').setAttribute('data-autofocus', '');
  byId('auth-modal-title').nextElementSibling.textContent = 'Access your clips, projects and export credits.';
  byId('auth-dark-panel').querySelector('h4').textContent = 'Caption preview';
  byId('auth-dark-panel').querySelector('p').textContent = 'Choose a sample style.';
})();
