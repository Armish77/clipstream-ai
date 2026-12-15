// Preserve the original forms, players, request handlers and permission checks.
(() => {
  const byId = id => document.getElementById(id);
  const podcast = byId('page-podcast');
  const live = byId('page-live');
  const library = byId('page-clips');
  const studio = byId('page-studio');

  function setHeading(page, title, description) {
    const heading = page.querySelector('h1');
    heading.textContent = title;
    heading.nextElementSibling.textContent = description;
    heading.parentElement.classList.add('space-heading');
  }

  setHeading(podcast, 'Podcast clips', 'Pair a speaker with muted gameplay in a vertical split.');
  const input = byId('podcast-url');
  const episode = input.closest('label');
  const drop = byId('podcast-dropzone');
  const record = podcast.querySelector('[data-tab-record]');
  input.placeholder = 'Paste an episode link';
  episode.classList.add('episode-link');
  episode.querySelector('span').textContent = 'Episode URL';
  drop.before(episode);
  drop.querySelector('div').textContent = 'Choose a file or drop it here';
  record.parentElement.classList.add('episode-record');
  record.nextElementSibling.textContent = 'Use a browser tab';
  podcast.querySelectorAll('.cv4-grouphead').forEach((label, i) => {
    label.textContent = i === 0 ? 'Episode source' : 'Captions';
  });

  const picker = byId('podcast-style-cards');
  const styleSelect = byId('podcast-style');
  const sample = byId('podcast-preview-empty');
  const previewTitle = sample.closest('section').querySelector('h2');
  const sourcePreview = byId('podcast-preview-video');
  const previewNote = byId('podcast-preview-note');
  const gameplay = byId('podcast-gameplay-controls');
  const layout = gameplay.closest('section');
  picker.nextElementSibling.remove();
  layout.classList.remove('cv4-card');
  layout.querySelector('h2').textContent = 'Gameplay';
  layout.querySelector('.cv4-layoutcards').remove();
  layout.querySelector('p').remove();
  gameplay.querySelector('.cv4-label').textContent = 'Optional MP4 · up to 400 MB';
  gameplay.querySelector('p').remove();
  byId('podcast-episode-controls').insertBefore(layout, byId('podcast-episode-controls').querySelector('button[type="submit"]'));
  sample.replaceChildren();
  const speaker = document.createElement('div');
  const gameplaySample = document.createElement('div');
  const caption = document.createElement('div');
  speaker.className = 'sample-speaker';
  gameplaySample.className = 'sample-gameplay';
  caption.className = 'sample-seam';
  sample.append(speaker, gameplaySample, caption);
  sample.setAttribute('aria-label', 'Example vertical split, speaker above and gameplay below');

  function updateSample() {
    for (const card of picker.children) {
      card.tabIndex = card.getAttribute('aria-checked') === 'true' ? 0 : -1;
    }
    const style = picker.querySelector('[aria-checked="true"] .cv4-sample');
    caption.replaceChildren();
    if (style && styleSelect.value !== 'none') caption.append(style.cloneNode(true));
  }
  // The original style selector replaces every card when the value changes.
  // Keep one tab stop and return focus to the replacement after activation.
  styleSelect.addEventListener('change', updateSample);
  picker.addEventListener('click', event => {
    if (!event.target.closest('[role="radio"]')) return;
    updateSample();
    picker.children[styleSelect.selectedIndex]?.focus();
  });
  picker.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const count = picker.children.length;
    const next = {
      ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1,
      Home: -styleSelect.selectedIndex, End: count - 1 - styleSelect.selectedIndex
    }[event.key];
    if (next === undefined || !count) return;
    event.preventDefault();
    picker.children[(styleSelect.selectedIndex + next + count) % count].click();
  });
  updateSample();

  function updatePreview() {
    const example = sourcePreview.classList.contains('hidden');
    if (example) sourcePreview.pause();
    previewTitle.textContent = example ? 'Layout example' : 'Source preview';
    previewNote.textContent = example
      ? '50/50 split · 1080 × 1920'
      : 'Render a clip preview to see its gameplay and captions.';
    sourcePreview.closest('.cv4-stage').classList.toggle('shows-source', !example);
  }
  new MutationObserver(updatePreview).observe(sourcePreview, {attributes: true, attributeFilter: ['class']});
  updatePreview();

  // The source, generated previews and library clips are reused across visits.
  // Stop audio on navigation while retaining the current playback positions.
  for (const page of [podcast, library, live, byId('tab-exports-view')]) {
    new MutationObserver(() => {
      if (page.classList.contains('hidden')) page.querySelectorAll('video').forEach(video => video.pause());
    }).observe(page, {attributes:true, attributeFilter:['class']});
  }

  setHeading(live, 'Live Studio', 'Monitor a broadcast and save highlights as the action unfolds.');
  const connection = byId('live-title').closest('.cv-card');
  connection.querySelector('.live-connect-note').remove();
  connection.querySelector(':scope > p').textContent = 'Only active sessions use live minutes. Monitoring ends when you stop the session.';
  const demo = byId('live-demo-card');
  demo.querySelector('h2').textContent = 'Live clipping demo';
  demo.querySelector('.demo-head span:first-of-type').remove();
  demo.querySelector('.demo-head span').textContent = 'Recorded stream with sample detections · No credits used';
  demo.querySelector('p:last-child').remove();
  byId('demo-video').poster = '/img-poster-stream.jpg';
  demo.querySelector('[onclick="demoClipNow()"]').textContent = 'Clip now';
  demo.querySelector('[onclick="demoReplay()"]').textContent = 'Replay';
  demo.querySelector('[download]').textContent = 'Download HD sample';
  demo.querySelector('[onclick="openCreditsModal()"]').textContent = 'View credits';
  demo.querySelectorAll('#demo-cards button').forEach((button, i) => {
    button.firstElementChild.textContent = 'Highlight ' + (i + 1);
    button.lastElementChild.textContent = 'Preview highlight';
  });
  byId('demo-cards').addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    for (const other of byId('demo-cards').children) other.classList.toggle('current-highlight', other === button);
  });
  demo.querySelectorAll('[onclick="demoReset()"],[onclick="demoReplay()"]').forEach(button => button.addEventListener('click', () => {
    demo.querySelector('.current-highlight')?.classList.remove('current-highlight');
  }));
  byId('live-error').querySelector('button').setAttribute('aria-label','Dismiss live notice');
  byId('live-error').setAttribute('role','alert');
  byId('demo-feed').setAttribute('role','log');
  const jump = document.createElement('button');
  jump.type = 'button';
  jump.className = 'demo-jump';
  jump.textContent = 'Try the demo';
  jump.addEventListener('click', () => {
    toggleLiveDemo(false);
    demo.scrollIntoView({block: 'start'});
    byId('demo-video').focus({preventScroll: true});
    demoDraw();
  });
  live.querySelector('.space-heading').append(jump);
  const twitch = byId('twitch-body').parentElement;
  twitch.querySelector('h3').textContent = 'Connect Twitch';
  twitch.querySelector('h3 + span').remove();
  twitch.querySelector('p').textContent = 'Save clips manually from your own live channel with Twitch’s official sign-in.';
  const liveSettings = byId('live-frame-layout').closest('.order-2').lastElementChild;
  liveSettings.querySelector('h3 span').textContent = 'Frame & captions';
  liveSettings.querySelector('h3 + p').remove();
  const layoutLabels = ['Full frame · 9:16', 'Webcam & gameplay · 40/60', 'Facecam only'];
  Array.from(byId('live-frame-layout').options).forEach((option, i) => {
    option.textContent = layoutLabels[i] || option.textContent;
  });
  const captionPositions = {bottom:'Bottom', 'lower-third':'Lower third', top:'Top third', middle:'Middle · at the seam'};
  function shortenPositions() {
    for (const option of byId('live-caption-layout').options) option.textContent = captionPositions[option.value] || option.textContent;
  }
  byId('live-frame-layout').addEventListener('change', shortenPositions);
  shortenPositions();
  for (const option of byId('live-style').options) option.textContent = option.textContent.split(' (')[0];
  byId('live-lang').querySelector('[value="hinglish"]').textContent = 'Roman Hinglish';
  function describeLanguage() {
    byId('live-lang').nextElementSibling.textContent = byId('live-lang').value === 'hinglish'
      ? 'Hindi and English captions in the Roman alphabet.'
      : 'Transcribe the stream in English.';
  }
  byId('live-lang').addEventListener('change', describeLanguage);
  describeLanguage();
  const demoVideo = byId('demo-video');
  // The waveform's pixel width depends on the visible pane, including after navigation.
  new ResizeObserver(() => {
    if (demoVideo.clientWidth) demoDraw();
    else demoVideo.pause();
  }).observe(demoVideo);

  setHeading(library, 'Clips & campaigns', 'Browse briefs from Content Rewards and revisit your clips.');
  library.querySelector('.vc-eyebrow').remove();
  library.querySelector('.vc-campaign-heading button').textContent = 'Refresh campaigns';
  library.querySelector('.vc-campaign-info').remove();
  library.querySelector('.vc-search span').remove();
  byId('tab-btn-exports').textContent = 'My clips';
  byId('tab-exports-view').querySelector('h3').textContent = 'Clip library';
  byId('tab-exports-view').querySelector('p').textContent = 'Live clips and highlights generated in this session.';
  byId('tab-exports-view').querySelector('button span').textContent = 'Refresh clips';

  setHeading(studio, 'Studio & schedule', 'Manage exports, publishing and workspace preferences.');
  const brand = byId('brand-name').closest('section');
  const exports = byId('exports-list').closest('section');
  const schedule = byId('schedule-list').closest('section');
  const workspaces = byId('ws-list').closest('section');
  const storage = byId('storage-stats').closest('section');
  const mcp = studio.querySelector('pre').closest('section');
  exports.querySelector('h2').textContent = 'Exported clips';
  schedule.querySelector('p').replaceChildren(
    'YouTube posting needs channel access. Instagram and TikTok schedules create reminders. ',
    byId('yt-status')
  );
  workspaces.querySelector('p').textContent = 'Group projects into separate workspaces on this device.';
  for (const [panel, id] of [[workspaces,'ws-status'], [schedule,'sched-status']]) {
    const status = document.createElement('p');
    status.id = id;
    panel.append(status);
  }
  for (const id of ['ws-status','sched-status','storage-status','brand-status']) byId(id).setAttribute('role','status');
  byId('ws-name').maxLength = 40;
  byId('brand-name').maxLength = 60;
  byId('sched-title').maxLength = 100;
  byId('ws-name').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) addWorkspace();
  });
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'cv-btn';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => {
    clearScheduleForm();
    byId('sched-status').textContent = '';
  });
  byId('sched-form').append(cancel);
  storage.querySelector('h2').textContent = 'Storage & retention';
  storage.querySelector('p').textContent = 'Set a limit to 0 to keep those files indefinitely. Scheduled clips and active recordings are protected.';
  const tabs = document.createElement('nav');
  tabs.className = 'studio-sections';
  tabs.setAttribute('aria-label', 'Studio sections');
  studio.firstElementChild.after(tabs);
  const sections = {
    Publishing: [exports, schedule],
    'Brand kit': [brand],
    Workspaces: [workspaces],
    Storage: [storage],
    Integrations: [mcp],
  };
  function showSection(name) {
    for (const [label, panels] of Object.entries(sections)) {
      for (const panel of panels) panel.hidden = label !== name;
    }
    for (const tab of tabs.children) tab.setAttribute('aria-pressed', String(tab.textContent === name));
  }
  for (const name of Object.keys(sections)) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.textContent = name;
    tab.addEventListener('click', () => showSection(name));
    tabs.append(tab);
  }
  showSection('Publishing');
  byId('sched-platform').setAttribute('aria-label', 'Posting platform');
  byId('sched-at').setAttribute('aria-label', 'Date and time of post');
  byId('sched-title').setAttribute('aria-label', 'Post title');
})();
