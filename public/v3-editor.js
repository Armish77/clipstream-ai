/* Enhance the existing editor. The original save and export handlers remain the
   authority for validation, undo, ownership, credit holds and rendering. */
(() => {
  const el = id => document.getElementById(id);
  const modal = el('clip-editor-modal');
  const card = modal.querySelector('.ce-card');
  const cues = el('ce-captions');
  const start = el('ce-start');
  const end = el('ce-end');
  const ratio = el('ce-ratio');
  const style = el('ce-style');
  const header = el('ce-heading').parentElement;
  const close = header.querySelector('button');
  const undo = el('ce-undo');
  const redo = el('ce-redo');
  const add = cues.parentElement.querySelector('button[onclick="ceAddCue()"]');
  const save = card.querySelector('button[onclick="saveClipEdits()"]');
  const icon = name => '<i data-lucide="' + name + '" aria-hidden="true"></i>';
  const body = document.createElement('div');
  body.className = 'cut-workspace';
  body.innerHTML = `
    <div class="cut-left">
      <div class="cut-stage">
        <div class="cut-media">
          <video playsinline preload="metadata" aria-label="Preview edited clip"></video>
          <div class="caption-overlay"><span class="caption-text"></span></div>
        </div>
        <span class="cut-message" role="status"></span>
      </div>
      <div class="cut-toolbar">
        <span class="cut-clock"><output id="cut-time"></output> / <span id="cut-length"></span></span>
        <div class="cut-transport">
          <button type="button" id="cut-back" aria-label="Back five seconds" title="Back five seconds">−5s</button>
          <button type="button" id="cut-play" data-autofocus aria-label="Play" title="Play or pause (Space)">${icon('play')}${icon('pause')}</button>
          <button type="button" id="cut-forward" aria-label="Forward five seconds" title="Forward five seconds">+5s</button>
        </div>
        <select id="cut-rate" aria-label="Preview playback speed">
          <option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="1.5">1.5×</option><option value="2">2×</option>
        </select>
      </div>
      <div class="cut-timeline">
        <div class="cut-scale" aria-hidden="true"></div>
        <div class="cut-track" aria-hidden="true"></div>
        <div class="cut-head"></div>
        <input type="range" id="cut-seek" min="0" step="0.01" value="0" aria-label="Seek through clip">
      </div>
    </div>
    <div class="cut-panel">
      <div class="cut-tabs">
        <button type="button" aria-controls="cut-lines">${icon('captions')} Captions</button>
        <button type="button" aria-controls="cut-trim">${icon('sliders-horizontal')} Clip settings</button>
      </div>
      <div id="cut-lines"><div class="cut-labels"><span></span></div></div>
      <div id="cut-trim" hidden></div>
    </div>`;
  const find = selector => body.querySelector(selector);
  const video = find('video');
  const slider = find('#cut-seek');
  const media = find('.cut-media');
  const overlay = find('.caption-text');
  const notice = find('.cut-message');
  const timeline = find('.cut-timeline');
  const tabs = body.querySelectorAll('.cut-tabs button');
  const trim = find('#cut-trim');
  const lines = find('#cut-lines');
  const exportButton = document.createElement('button');
  exportButton.type = 'button';
  exportButton.id = 'cut-export';
  exportButton.innerHTML = icon('download') + ' Export';
  const heading = el('ce-heading');
  heading.textContent = 'Clip editor';
  const project = document.createElement('span');
  project.className = 'cut-project';
  header.className = 'cut-top';
  save.textContent = 'Save';
  save.className = 'cut-save';
  undo.textContent = '↶';
  redo.textContent = '↷';
  undo.title = 'Undo (Ctrl + Z)';
  redo.title = 'Redo (Ctrl + Shift + Z)';
  undo.setAttribute('aria-label', 'Undo');
  redo.setAttribute('aria-label', 'Redo');
  header.append(project, undo, redo, save, exportButton, close);
  const range = start.closest('div');
  start.step = end.step = '0.01';
  const format = ratio.closest('div');
  const note = document.createElement('p');
  note.textContent = 'Use source time in seconds. Keep your clip between 15 and 60 seconds.';
  trim.append(range, note, el('ce-title').closest('label'), format, el('ce-speech-cleanup').closest('label'));
  range.classList.add('cut-pair');
  format.classList.add('cut-pair');
  const styleLabel = style.closest('label');
  styleLabel.classList.add('cut-style');
  lines.prepend(styleLabel);
  lines.querySelector('.cut-labels').append(add);
  lines.append(cues);
  card.replaceChildren(header, body);
  card.classList.add('cut-editor');
  window.lucide?.createIcons({ root: body.parentElement });

  // Offer the same complete set of caption styles as the import workspace.
  for (const option of el('vod-quick-style').options) {
    const existing = [...style.options].find(item => item.value === option.value);
    if (existing) existing.textContent = option.textContent;
    else style.add(option.cloneNode(true));
  }
  const openOriginal = window.openClipEditor;
  const saveOriginal = window.saveClipEdits;
  const renderState = window.ceApplyState;
  let clip;
  let offset = 0;
  let frame;
  let rows = [];
  let currentLine;
  let startAnchor;
  const duration = () => Math.max(0, Number(end.value) - Number(start.value));
  const sourceTime = () => video.currentTime + offset;
  const clock = seconds => {
    const value = Math.max(0, Math.floor(seconds));
    return Math.floor(value / 60) + ':' + String(value % 60).padStart(2, '0');
  };
  function switchTab(next) {
    for (const tab of tabs) {
      const selected = tab === next;
      tab.setAttribute('aria-pressed', String(selected));
      el(tab.getAttribute('aria-controls')).hidden = !selected;
    }
  }
  tabs.forEach(tab => tab.onclick = () => switchTab(tab));

  function updateFrame() {
    const [w, h] = ratio.value.split(':').map(Number);
    media.style.setProperty('--cut-ratio', w / h);
    media.dataset.style = style.value;
    const y = clip.timedCaptions?.[0]?.presentation?.y || 1510;
    media.style.setProperty('--caption-y', (y / 19.2) + '%');
  }
  function updateTimeline() {
    if (!clip) return;
    const length = duration();
    slider.max = String(length);
    find('#cut-length').textContent = clock(length);
    const ticks = find('.cut-scale');
    const track = find('.cut-track');
    track.replaceChildren();
    ticks.replaceChildren();
    for (let i = 0; i <= 4; i++) {
      const tick = document.createElement('span');
      tick.textContent = clock(length * i / 4);
      ticks.append(tick);
    }
    rows = Array.from(cues.children, row => {
      const read = name => row.querySelector('[data-cue-' + name + ']').value;
      const from = Number(read('start'));
      const to = Number(read('end'));
      const text = read('text').trim();
      const original = clip.timedCaptions?.[row.dataset.origIdx];
      if (text && length && to > from && from < length && to > 0) {
        const block = document.createElement('span');
        block.style.left = (100 * Math.max(0, from) / length) + '%';
        block.style.width = (100 * (Math.min(length, to) - Math.max(0, from)) / length) + '%';
        block.title = text;
        if (to - from > length * 0.04) block.textContent = text;
        track.append(block);
      }
      return {row, from, to, text, original};
    });
    find('.cut-labels span').textContent = rows.length === 1 ? '1 caption' : rows.length + ' captions';
    currentLine = undefined;
    overlay.replaceChildren();
    updateFrame();
    updatePosition();
  }

  // Use the clip's existing framing data in the source preview.
  function cropAt(time) {
    const path = clip.previewPath || [];
    let center = Number(clip.previewCenters?.[0] ?? 50);
    if (path.length) {
      const i = path.findIndex(point => point.t > time);
      const a = i < 0 ? path.at(-1) : path[Math.max(0, i - 1)];
      const b = i < 0 ? a : path[i];
      const fraction = b.cut || b.t <= a.t ? 0 : Math.max(0, (time - a.t) / (b.t - a.t));
      center = Number(a.percent) + fraction * (b.percent - a.percent);
    }
    return ratio.value === '9:16' && Number.isFinite(center) ? Math.max(0, Math.min(100, center)) : 50;
  }
  function updatePosition(followSeek = false) {
    if (!clip) return;
    const length = duration();
    const time = Math.max(0, Math.min(length, sourceTime() - Number(start.value)));
    if (!video.paused && time >= length) video.pause();
    const pos = length ? 100 * time / length : 0;
    timeline.style.setProperty('--cut-pos', pos + '%');
    slider.value = String(time);
    find('#cut-time').textContent = clock(time);
    video.style.objectPosition = cropAt(sourceTime() - clip.startTime) + '% center';
    const line = rows.find(item => time >= item.from && time < item.to);
    if (currentLine === line && !followSeek) return;
    currentLine = line;
    for (const item of rows) item.row.classList.toggle('is-playing', item === line);
    if (line && !lines.hidden && (!video.paused || followSeek) && !cues.contains(document.activeElement)) {
      const box = line.row.getBoundingClientRect();
      const panel = cues.getBoundingClientRect();
      if (box.bottom > panel.bottom || box.top < panel.top) cues.scrollTop += box.top - panel.top - 8;
    }
    if (!line || style.value === 'none') { overlay.replaceChildren(); return; }
    const original = line.original;
    const unchanged = original?.text === line.text && style.value === clip.captionStyle;
    overlay.innerHTML = renderCaptionCue(unchanged ? original : {
      text: line.text, activeIndex: original?.activeIndex ?? -1
    });
  }
  function seek(relative) {
    const at = Math.max(0, Math.min(duration(), relative));
    video.currentTime = Math.max(0, Number(start.value) + at - offset);
    updatePosition(true);
  }
  function play() {
    if (sourceTime() >= Number(end.value) || sourceTime() < Number(start.value)) seek(0);
    video.play().catch(error => {
      if (error.name !== 'AbortError') notice.textContent = 'Preview unavailable. Check the source video.';
    });
  }
  function togglePlay() {
    if (video.paused) play();
    else video.pause();
  }
  function step(seconds) { seek(sourceTime() - Number(start.value) + seconds); }
  function tick() {
    updatePosition();
    if (!video.paused) frame = requestAnimationFrame(tick);
  }
  video.onloadedmetadata = () => {
    if (!clip) return;
    notice.textContent = '';
    seek(0);
  };
  video.onerror = () => {
    if (!clip) return;
    if (video.getAttribute('src') === clip.previewUrl && clip.videoUrl && clip.videoUrl !== clip.previewUrl) {
      offset = 0;
      video.src = clip.videoUrl;
      return;
    }
    notice.textContent = 'This preview is unavailable. The source may have expired.';
  };
  video.onplay = () => {
    find('#cut-play').setAttribute('aria-label','Pause');
    body.classList.add('is-playing');
    tick();
  };
  video.onpause = () => {
    find('#cut-play').setAttribute('aria-label','Play');
    body.classList.remove('is-playing');
    cancelAnimationFrame(frame);
    updatePosition();
  };
  video.onseeked = () => updatePosition();
  video.onclick = togglePlay;
  find('#cut-play').onclick = togglePlay;
  find('#cut-back').onclick = () => step(-5);
  find('#cut-forward').onclick = () => step(5);
  find('#cut-rate').onchange = event => { video.playbackRate = Number(event.target.value); };
  slider.oninput = () => seek(Number(slider.value));
  modal.addEventListener('keydown', event => {
    if (event.target.matches('input, textarea, select, [contenteditable]') || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.code === 'Space' && !event.target.closest('button')) togglePlay();
    else if (event.key === 'ArrowLeft') step(-1);
    else if (event.key === 'ArrowRight') step(1);
    else return;
    event.preventDefault();
  });
  window.ceSeekCue = button => {
    const line = button.closest('.ce-cue');
    seek(Number(line.querySelector('[data-cue-start]').value));
    play();
  };

  // The original cue input builder rounds to tenths. Preserve the real
  // timestamps on both initial open and undo/redo before any user changes.
  function restorePrecision(state) {
    Array.from(cues.children).forEach((row, index) => {
      for (const key of ['start', 'end']) {
        const input = row.querySelector('[data-cue-' + key + ']');
        input.step = '0.01';
        const value = state[index]?.[key];
        if (value !== undefined) input.value = String(Number(Number(value).toFixed(3)));
      }
    });
  }
  window.ceApplyState = state => {
    renderState(state);
    restorePrecision(state.cues);
    startAnchor = Number(start.value);
    updateTimeline();
    seek(0);
  };
  // Cue timestamps are clip-relative. Move the relative origin on a trim
  // so the same syllable still appears at the same source frame.
  function trimChanged() {
    if (!start.value || !end.value || duration() <= 0) return;
    const delta = startAnchor - Number(start.value);
    if (delta) {
      for (const row of cues.children) {
        for (const input of row.querySelectorAll('[data-cue-start],[data-cue-end]')) {
          input.value = (Number(input.value) + delta).toFixed(2);
        }
      }
      startAnchor = Number(start.value);
    }
    if (clip.previewUrl && clip.videoUrl && (Number(start.value) < clip.startTime || Number(end.value) > clip.endTime)) {
      offset = 0;
      if (video.getAttribute('src') !== clip.videoUrl) video.src = clip.videoUrl;
    }
    updateTimeline();
    seek(0);
  }
  start.onchange = end.onchange = trimChanged;
  style.onchange = ratio.onchange = updateTimeline;
  cues.addEventListener('input', updateTimeline);
  new MutationObserver(updateTimeline).observe(cues, {childList:true});

  window.openClipEditor = index => {
    clip = generatedClips[index];
    if (!clip) return;
    for (const playing of document.querySelectorAll('video')) if (!playing.paused) playing.pause();
    openOriginal(index);
    project.textContent = clip.title || 'Untitled clip';
    start.value = clip.startTime;
    end.value = clip.endTime;
    startAnchor = Number(start.value);
    offset = clip.previewUrl ? Number(clip.startTime) : 0;
    restorePrecision(clip.timedCaptions || []);
    switchTab(tabs[0]);
    cues.scrollTop = 0;
    notice.textContent = 'Loading preview…';
    video.src = clip.previewUrl || clip.videoUrl || activeVideoUrl;
    find('#cut-rate').value = '1';
    updateTimeline();
  };

  new MutationObserver(() => {
    if (!modal.classList.contains('hidden')) return;
    clip = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    cancelAnimationFrame(frame);
  }).observe(modal, {attributes:true, attributeFilter:['class']});

  function commit(exportNow) {
    const index = editingClipIdx;
    const edited = generatedClips[index];
    if (!edited || edited !== clip) return;
    const before = ceCollectState();
    const length = duration();
    if (!start.value || !end.value || Number(start.value) < 0 || length < 15 || length > 60) {
      switchTab(tabs[1]);
      start.focus();
      alert('Choose a clip between 15 and 60 seconds.');
      return;
    }
    if (Number.isFinite(video.duration) && offset === 0 && !edited.previewUrl && Number(end.value) > video.duration + 0.05) {
      switchTab(tabs[1]);
      end.focus();
      notice.textContent = 'End time exceeds the source length (' + video.duration.toFixed(1) + 's).';
      return;
    }
    const trimmed = edited.startTime !== Number(start.value) || edited.endTime !== Number(end.value);
    if (trimmed) {
      for (const row of rows) {
        if (row.to <= 0 || row.from >= length) row.row.querySelector('[data-cue-text]').value = '';
      }
    }
    // A trimmed clip no longer matches its bounded preview. Switch to the
    // original source before the results player is rebuilt by saveOriginal.
    const oldPreview = edited.previewUrl;
    if (trimmed && edited.videoUrl) delete edited.previewUrl;
    saveOriginal();
    if (!modal.classList.contains('hidden')) {
      if (oldPreview) edited.previewUrl = oldPreview;
      ceApplyState(before);
      return;
    }
    if (exportNow) {
      if (edited.isStudioDemo) window.studioDemoExport(edited);
      else exportClip(index);
    }
  }
  save.onclick = () => commit(false);
  exportButton.onclick = () => commit(true);

  const progress = el('export-modal');
  progress.setAttribute('role','dialog');
  progress.setAttribute('aria-labelledby','export-modal-title');
  const bar = el('export-modal-bar');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', 'Rendering video');
  new MutationObserver(() => {
    bar.setAttribute('aria-valuenow', String(parseFloat(bar.style.width) || 0));
  }).observe(bar, { attributes:true, attributeFilter:['style'] });
})();
