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
  const quality = el('ce-quality');
  const title = el('ce-title');
  const cleanup = el('ce-speech-cleanup');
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
        <span class="cut-source-note" role="status" hidden></span>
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
  const sourceNote = find('.cut-source-note');
  const cleanupNote = cleanup.closest('label').querySelector('.ce-field-note');
  const cleanupHelp = cleanupNote.textContent;
  const timeline = find('.cut-timeline');
  const track = find('.cut-track');
  const timeLabel = find('#cut-time');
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
  start.step = end.step = '0.001';
  const format = ratio.closest('div');
  const titleLabel = title.closest('label');
  titleLabel.replaceChildren('Clip title', title);
  const note = document.createElement('p');
  note.textContent = 'Use source time in seconds. Keep your clip between 15 and 60 seconds.';
  const resolution = document.createElement('p');
  resolution.id = 'cut-resolution';
  quality.setAttribute('aria-describedby', resolution.id);
  for (const option of quality.options) {
    option.textContent = {high:'High', standard:'Standard', low:'Fast'}[option.value];
  }
  trim.append(range, note, titleLabel, format, resolution, cleanup.closest('label'));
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
  let pendingSeek = null;
  let bounded = false;
  const seconds = n => Number(n.toFixed(3));
  const duration = () => Math.max(0, seconds(Number(end.value) - Number(start.value)));
  const sourceTime = () => pendingSeek ?? (video.currentTime + offset);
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
    const short = quality.value === 'low' ? 720 : 1080;
    const scale = short / Math.min(w, h);
    resolution.textContent = 'Output size ' + (w * scale) + ' × ' + (h * scale) + ' px';
    if (ratio.disabled) resolution.textContent += '. Split screen uses a vertical frame.';
    project.textContent = title.value.trim() || clip.title || 'Untitled clip';
    const split = ratio.disabled || ['speed','split','stacked'].includes(clip.framingStyle);
    cleanup.disabled = split;
    cleanupNote.textContent = split ? 'Speech cleanup is unavailable for split layouts.' : cleanupHelp;
    const extras = clipExtras[editingClipIdx];
    const effects = [];
    if (split && ratio.value === '9:16') effects.push('split layout');
    if (!split && (cleanup.checked || clip.removeSilence)) effects.push('audio cuts');
    if (extras?.reactionId || extras?.sticker) effects.push('overlays');
    sourceNote.hidden = !effects.length;
    sourceNote.textContent = effects.length ? 'Source preview excludes ' + effects.join(' and ') + '.' : '';
  }

  function updateRow(item) {
    const {row, block} = item;
    const length = duration();
    item.from = row.querySelector('[data-cue-start]').valueAsNumber;
    item.to = row.querySelector('[data-cue-end]').valueAsNumber;
    item.text = row.querySelector('[data-cue-text]').value.trim();
    const from = Math.max(0, item.from);
    const to = Math.min(length, item.to);
    block.hidden = !item.text || !(to > from);
    row.classList.toggle('is-outside', item.to <= 0 || item.from >= length);
    if (block.hidden) return;
    block.style.left = (100 * from / length) + '%';
    block.style.width = (100 * (to - from) / length) + '%';
    block.title = item.text;
    block.textContent = to - from > length * 0.04 ? item.text : '';
  }
  function updateTimeline() {
    if (!clip) return;
    const length = duration();
    slider.max = String(length);
    find('#cut-length').textContent = clock(length);
    const ticks = find('.cut-scale');
    ticks.replaceChildren();
    for (let i = 0; i <= 4; i++) {
      const tick = document.createElement('span');
      tick.textContent = clock(length * i / 4);
      ticks.append(tick);
    }
    rows = Array.from(cues.children, row => {
      const item = {row, block:document.createElement('span'), original:clip.timedCaptions?.[row.dataset.origIdx]};
      updateRow(item);
      return item;
    });
    track.replaceChildren(...rows.map(item => item.block));
    find('.cut-labels span').textContent = rows.length === 1 ? '1 caption' : rows.length + ' captions';
    updateFrame();
    updatePosition(false, true);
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
  function renderLine(line) {
    if (!line || style.value === 'none') {
      overlay.replaceChildren();
      return;
    }
    // Match saveClipEdits. Only the original transcript knows which word
    // was spoken. Edited and manually added text is a whole timed line.
    const cue = line.original?.text === line.text ? line.original
      : {text:line.text, layoutText:line.text, activeIndex:-1};
    const placement = clip.template === 'podcast' ? 'podcast-heading' : 'bottom';
    const p = window.studioCaptionPresentation(cue, style.value, placement);
    media.style.setProperty('--caption-y', (p.y / 19.2) + '%');
    // ASS uses a 1920-unit script height for every output aspect ratio.
    overlay.style.setProperty('--cut-size', (p.size / 19.2) + 'cqh');
    overlay.style.setProperty('--cut-stroke', (2 * p.outline / 19.2) + 'cqh');
    overlay.innerHTML = p.words.length ? renderCaptionCue({ presentation:p }) : '';
  }
  function updatePosition(followSeek = false, refresh = false) {
    if (!clip) return;
    const length = duration();
    const time = Math.max(0, Math.min(length, seconds(sourceTime() - Number(start.value))));
    if (!video.paused && time >= length) {
      video.pause();
      if (sourceTime() > Number(end.value)) video.currentTime = Math.max(0, Number(end.value) - offset);
    }
    const pos = length ? 100 * time / length : 0;
    timeline.style.setProperty('--cut-pos', pos + '%');
    slider.value = String(time);
    const label = clock(time);
    if (timeLabel.textContent !== label) timeLabel.textContent = label;
    video.style.objectPosition = cropAt(sourceTime() - clip.startTime) + '% center';
    const line = time < length ? rows.find(item => item.text && time >= item.from && time < item.to) : undefined;
    if (line !== currentLine) {
      currentLine?.row.classList.remove('is-playing');
      currentLine = line;
      currentLine?.row.classList.add('is-playing');
      refresh = true;
    }
    if (refresh) renderLine(line);
    if (!refresh && !followSeek) return;
    if (line && !lines.hidden && (!video.paused || followSeek) && !cues.contains(document.activeElement)) {
      const box = line.row.getBoundingClientRect();
      const panel = cues.getBoundingClientRect();
      if (box.bottom > panel.bottom || box.top < panel.top) cues.scrollTop += box.top - panel.top - 8;
    }
  }
  function seek(relative) {
    if (!clip || !Number.isFinite(relative)) return;
    const at = Math.max(0, Math.min(duration(), relative));
    const target = Number(start.value) + at;
    pendingSeek = video.readyState ? null : target;
    if (pendingSeek === null) video.currentTime = Math.max(0, target - offset);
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
    video.playbackRate = Number(find('#cut-rate').value);
    seek((pendingSeek ?? Number(start.value)) - Number(start.value));
  };
  function loadSource() {
    pendingSeek = sourceTime();
    bounded = false;
    offset = 0;
    video.src = clip.videoUrl;
  }
  video.onerror = () => {
    if (!clip) return;
    if (bounded && clip.videoUrl && clip.videoUrl !== clip.previewUrl) {
      loadSource();
      return;
    }
    notice.textContent = 'This preview is unavailable. The source may have expired.';
  };
  video.onplay = () => {
    cancelAnimationFrame(frame);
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
  video.ontimeupdate = () => {
    if (document.hidden || video.paused) updatePosition();
  };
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
    const at = line.querySelector('[data-cue-start]').valueAsNumber;
    if (!Number.isFinite(at) || at >= duration() || line.querySelector('[data-cue-end]').valueAsNumber <= 0) return;
    seek(at);
    play();
  };

  // The original cue input builder rounds to tenths. Preserve the real
  // timestamps on both initial open and undo/redo before any user changes.
  function restorePrecision(state) {
    Array.from(cues.children).forEach((row, index) => {
      for (const key of ['start', 'end']) {
        const input = row.querySelector('[data-cue-' + key + ']');
        input.step = '0.001';
        const value = state[index]?.[key];
        if (value !== undefined) input.value = value === '' ? '' : String(seconds(Number(value)));
      }
    });
  }
  // Commit a single undo entry when typing starts, so Ctrl+Z and the
  // button both work before blur. Transport state never enters history.
  function snapshot() {
    ceFocusSnapshot = JSON.stringify(ceCollectState());
  }
  window.ceBindHistory = () => {
    if (modal.dataset.ceHistoryBound) return;
    modal.dataset.ceHistoryBound = '1';
    const panel = find('.cut-panel');
    panel.addEventListener('input', () => {
      if (!ceFocusSnapshot) return;
      ceHistory.undo.push(ceFocusSnapshot);
      if (ceHistory.undo.length > 50) ceHistory.undo.shift();
      ceHistory.redo = [];
      ceFocusSnapshot = null;
      ceSyncHistoryButtons();
    });
    panel.addEventListener('change', snapshot);
    panel.addEventListener('focusout', () => {
      if (clip && !ceFocusSnapshot) snapshot();
    });
    modal.addEventListener('keydown', event => {
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      event.preventDefault();
      // The trim change handler shifts clip-relative captions on blur.
      // Include this shift in the redo entry even when still typing.
      if (event.target === start || event.target === end) {
        event.target.blur();
        event.target.focus();
      }
      if (key === 'y' || event.shiftKey) ceRedo();
      else ceUndo();
    });
  };
  function refreshRows() {
    if (!clip) return;
    cueChanges.takeRecords();
    updateTimeline();
    snapshot();
  }
  const cueChanges = new MutationObserver(refreshRows);
  cueChanges.observe(cues, {childList:true});
  window.ceApplyState = state => {
    const at = sourceTime();
    const focused = document.activeElement;
    const rowIndex = rows.findIndex(item => item.row.contains(focused));
    const fieldIndex = rowIndex < 0 ? -1 : Array.from(rows[rowIndex].row.children).indexOf(focused);
    renderState(state);
    restorePrecision(state.cues);
    startAnchor = Number(start.value);
    refreshRows();
    seek(at - startAnchor);
    if (rowIndex >= 0) (rows[rowIndex]?.row.children[fieldIndex] || add).focus();
  };
  window.ceAddCue = () => {
    cePushHistory();
    const length = duration();
    const last = Math.max(0, ...rows.map(item => item.to || 0));
    const from = last < length ? last : Math.max(0, length - 2);
    const to = Math.min(length, seconds(from + 2));
    cues.insertAdjacentHTML('beforeend', ceCueRow({ start:from, end:to, text:'' }, null));
    const row = cues.lastElementChild;
    row.querySelector('[data-cue-start]').value = from;
    row.querySelector('[data-cue-end]').value = to;
    for (const input of row.querySelectorAll('input[type=number]')) input.step = '0.001';
    refreshRows();
    row.querySelector('[data-cue-text]').focus();
    seek(from);
  };
  // Cue timestamps are clip-relative. Move the relative origin on a trim
  // so the same syllable still appears at the same source frame.
  function trimChanged() {
    if (!start.value || Number(start.value) < 0) return;
    const delta = startAnchor - Number(start.value);
    if (delta) {
      for (const row of cues.children) {
        for (const input of row.querySelectorAll('[data-cue-start],[data-cue-end]')) {
          if (input.value) input.value = seconds(Number(input.value) + delta);
        }
      }
      startAnchor = Number(start.value);
    }
    if (bounded && clip.videoUrl && (Number(start.value) < clip.startTime || Number(end.value) > clip.endTime)) {
      loadSource();
    }
    video.pause();
    updateTimeline();
    seek(0);
  }
  start.onchange = end.onchange = trimChanged;
  style.onchange = ratio.onchange = () => {
    updateFrame();
    updatePosition(false, true);
  };
  quality.onchange = cleanup.onchange = updateFrame;
  title.oninput = () => { project.textContent = title.value.trim() || clip.title || 'Untitled clip'; };
  cues.addEventListener('input', event => {
    const row = event.target.closest('.ce-cue');
    const item = rows.find(line => line.row === row);
    if (!item) return;
    updateRow(item);
    updatePosition(false, item === currentLine);
  });

  window.openClipEditor = index => {
    clip = generatedClips[index];
    if (!clip) return;
    for (const playing of document.querySelectorAll('video')) if (!playing.paused) playing.pause();
    openOriginal(index);
    start.value = clip.startTime;
    end.value = clip.endTime;
    startAnchor = Number(start.value);
    bounded = Boolean(clip.previewUrl);
    offset = bounded ? Number(clip.startTime) : 0;
    pendingSeek = startAnchor;
    ratio.disabled = ['podcast','gameplay'].includes(clip.template);
    if (ratio.disabled) ratio.value = '9:16';
    restorePrecision(clip.timedCaptions || []);
    switchTab(tabs[0]);
    cues.scrollTop = 0;
    trim.scrollTop = 0;
    notice.textContent = 'Loading preview…';
    video.src = clip.previewUrl || clip.videoUrl || activeVideoUrl;
    find('#cut-rate').value = '1';
    refreshRows();
  };

  new MutationObserver(() => {
    if (!modal.classList.contains('hidden')) return;
    clip = null;
    rows = [];
    currentLine = undefined;
    // Each open starts with a fresh history. Release the previous transcript
    // and its input nodes even if the editor is never opened again.
    cues.replaceChildren();
    track.replaceChildren();
    overlay.replaceChildren();
    ceHistory = { undo:[], redo:[] };
    ceFocusSnapshot = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    cancelAnimationFrame(frame);
  }).observe(modal, {attributes:true, attributeFilter:['class']});

  function invalid(field, message) {
    switchTab(lines.contains(field) ? tabs[0] : tabs[1]);
    field.focus();
    field.setCustomValidity(message);
    field.reportValidity();
    field.setCustomValidity('');
  }
  function commit(exportNow) {
    const index = editingClipIdx;
    const edited = generatedClips[index];
    if (!edited || edited !== clip) return;
    const length = duration();
    if (!start.value || !end.value || Number(start.value) < 0 || length < 15 || length > 60) {
      return invalid(!start.value || Number(start.value) < 0 ? start : end, 'Choose a clip between 15 and 60 seconds.');
    }
    if (!bounded && Number.isFinite(video.duration) && Number(end.value) > video.duration + 0.05) {
      return invalid(end, 'End time exceeds the source length (' + video.duration.toFixed(2) + 's).');
    }
    const trimmed = edited.startTime !== Number(start.value) || edited.endTime !== Number(end.value);
    const outside = [];
    for (const item of rows) {
      if (!item.text) continue;
      if (trimmed && item.original && item.to > item.from && (item.to <= 0 || item.from >= length)) {
        outside.push(item);
        continue;
      }
      if (!(Math.min(length, item.to) > Math.max(0, item.from))) {
        const field = !Number.isFinite(item.from) || item.from >= length ? 'start' : 'end';
        return invalid(item.row.querySelector('[data-cue-' + field + ']'), 'Enter a start and a later end inside the clip.');
      }
    }
    // A trimmed clip no longer matches its bounded preview. Switch to the
    // original source before the results player is rebuilt by saveOriginal.
    const oldPreview = edited.previewUrl;
    const path = edited.previewPath;
    const shift = edited.startTime - Number(start.value);
    if (path && shift) edited.previewPath = path.map(point => ({...point, t:seconds(point.t + shift)}));
    if (trimmed && edited.videoUrl) delete edited.previewUrl;
    for (const item of outside) item.row.querySelector('[data-cue-text]').value = '';
    saveOriginal();
    if (!modal.classList.contains('hidden')) {
      if (oldPreview) edited.previewUrl = oldPreview;
      if (path) edited.previewPath = path;
      for (const item of outside) item.row.querySelector('[data-cue-text]').value = item.text;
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
