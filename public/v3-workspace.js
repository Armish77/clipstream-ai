/* The starter project and style catalogue share the app’s normal player and editor. */
(() => {
  const byId = id => document.getElementById(id);
  const track = byId('style-track');
  const quick = byId('vod-quick-style');
  const modalStyle = byId('modal-style');
  const home = byId('page-vod');
  const results = byId('clips-section');
  const pageTitles = {
    vod:'New clips', podcast:'Podcast', live:'Live Studio',
    studio:'Studio & Schedule', clips:'My Clips & Campaigns', admin:'Founder Console'
  };

  function stopPreview() {
    home.querySelectorAll('video').forEach(video => video.pause());
    cv3CloseSheet();
  }

  let libraryRequest = 0;
  window.refreshFinishedExports = async () => {
    const request = ++libraryRequest;
    const section = byId('finished-exports');
    const list = byId('finished-list');
    list.replaceChildren();
    section.hidden = !currentUser;
    if (!currentUser) return;
    list.textContent = 'Checking available exports…';
    try {
      const res = await fetch('/api/library/exports', {cache:'no-store'});
      const result = await safeReadJson(res);
      if (libraryRequest !== request) return;
      if (!res.ok || !Array.isArray(result.files)) throw Error();
      list.replaceChildren();
      if (!result.files.length) list.textContent = 'No completed downloads available. Save a local copy when you export.';
      for (const file of result.files) {
        const row = document.createElement('div');
        const title = new Date(file.finishedAt).toLocaleString();
        const size = file.size ? ' · ' + (file.size/1048576).toFixed(1) + ' MB' : '';
        if (file.available === false) {
          row.textContent = title + size + ' · File no longer available';
          list.append(row);
          continue;
        }
        const link = document.createElement('a');
        link.download = file.name;
        link.href = '/exports/' + encodeURIComponent(file.name);
        link.textContent = 'Download MP4';
        const expiry = file.restoreUntil > Date.now() ? ' · Backup until ' + new Date(file.restoreUntil).toLocaleString() : ' · Temporary';
        link.setAttribute('aria-label', 'Download export from ' + title);
        row.append(title + size + expiry, link);
        list.append(row);
      }
    } catch {
      if (request === libraryRequest) list.textContent = 'Could not load exports. Use Refresh clips to retry.';
    }
  };

  // An account switch must retire private media, including hidden players,
  // drafts and late callbacks from the previous session.
  window.clearWorkspaceMedia = () => {
    libraryRequest++;
    byId('finished-exports').hidden = true;
    stopPreview();
    cv3ClearStageClip();
    previewObserver?.disconnect();
    if (exportWait) cancelExportWait();
    if (isClipProcessing()) hideProgress();
    for (const id of ['clip-editor-modal','caption-modal','credits-modal']) {
      if (!byId(id).classList.contains('hidden')) cvDialogClose(id);
    }
    for (const id of ['home-stage-video','podcast-preview-video']) {
      const player = byId(id);
      player.pause();
      player.removeAttribute('src');
      player.removeAttribute('poster');
      player.load();
    }
    for (const id of ['finished-list','clips-grid','home-recent-list','my-vod-clips','my-live-clips','podcast-clips-grid','ce-captions']) byId(id).replaceChildren();
    results.classList.add('hidden');
    byId('podcast-results').classList.add('hidden');
    for (const id of ['vod-url','podcast-url','podcast-file','ce-title']) byId(id).value = '';
    pendingUploadFile = null;
    generatedClips = [];
    activeVideoUrl = '';
    cv3SelectedClip = -1;
    currentHeatMap = null;
    for (const key of Object.keys(clipExtras)) delete clipExtras[key];
    clearVodPreview();
    window.studioUploadChanged();
    cv3RenderRecent();
    if (currentPage === 'clips') renderMyClips();
  };

  window.studioPageChanged = page => {
    byId('studio-place').textContent = pageTitles[page] || 'Workspace';
    if (page !== 'vod') stopPreview();
    else if (!results.classList.contains('hidden')) byId('back-to-projects').click();
    if (page !== 'live') byId('demo-video')?.pause();
    window.scrollTo(0, 0);
  };

  // Only presentation examples. Option values come from the existing caption selector.
  const examples = {
    hormozi:['talk','Change your','mindset'],
    minimal:['studio','Little things','matter.'],
    mrbeast:['run','Never','give up'],
    neon:['city','After','dark'],
    whitecard:['surf','Enjoy the','ride'],
    podcast:['road','Tell your','story'],
    hype:['run','Go','further'],
    box:['city','My','process'],
    fill:['surf','Catch the','wave'],
    word:['studio','','Focus'],
    clean:['talk','In the','studio'],
    twowords:['road','Dream','bigger'],
    viral:['talk','Think','different'],
    premium:['studio','A quieter','life.'],
    dynamic:['surf','Let’s','go'],
    modern:['road','On the','road'],
    gaming:['city','Level','up'],
    hinglish:['run','Chalo','chalein'],
    none:['studio','','']
  };
  for (const [value,[photo,first,last]] of Object.entries(examples)) {
    const option = [...quick.options].find(item => item.value === value);
    if (!option) continue;
    modalStyle.add(option.cloneNode(true));
    const button = document.createElement('button');
    button.className = 'look';
    button.dataset.style = value;
    button.type = 'button';
    button.innerHTML = `<span class="look-photo"><img src="/v3/${photo}.webp" alt="">
      <span class="look-copy ${value}" aria-hidden="true"><span>${first} <b>${last}</b></span></span>
      <span class="look-tick"><i data-lucide="check"></i></span></span>
      <span class="look-label"></span>`;
    button.querySelector('.look-label').textContent = option.textContent;
    button.addEventListener('click', () => pickStyle(value));
    track.append(button);
  }
  function settingsLabel() {
    byId('clip-settings-summary').textContent = ['vod-quick-lang','vod-quick-layout']
      .map(id => byId(id).selectedOptions[0]?.textContent).join('  ·  ');
  }
  window.syncClipStyle = () => {
    modalStyle.value = quick.value;
    for (const button of track.children) {
      button.setAttribute('aria-pressed', String(quick.value === button.dataset.style));
    }
  };
  quick.addEventListener('change', () => pickStyle(quick.value));
  modalStyle.addEventListener('change', () => pickStyle(modalStyle.value));
  byId('vod-more-options').addEventListener('change',settingsLabel);
  byId('caption-modal').addEventListener('change', () => {
    const frame = byId('opt-framing').value;
    if ([...byId('vod-quick-layout').options].some(item => item.value === frame)) {
      byId('vod-quick-layout').value = frame;
    }
    settingsLabel();
  });
  window.addEventListener('load',settingsLabel);
  settingsLabel();
  window.syncClipStyle();

  const all = byId('styles-all');
  const back = byId('styles-back');
  const forward = byId('styles-forward');
  function checkEdges() {
    back.disabled = track.scrollLeft < 1;
    forward.disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 2;
  }
  function slide(direction) {
    const width = track.children[1].offsetLeft - track.firstElementChild.offsetLeft;
    const distance = width * Math.max(1, Math.floor((track.clientWidth + 18) / width));
    track.scrollBy({left:direction*distance, behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
  }
  back.onclick = () => slide(-1);
  forward.onclick = () => slide(1);
  track.addEventListener('scroll',checkEdges,{passive:true});
  new ResizeObserver(checkEdges).observe(track);
  all.onclick = () => {
    const expanded = track.classList.toggle('expanded');
    all.setAttribute('aria-expanded',String(expanded));
    all.textContent = expanded ? 'Show less' : 'View all';
    for (const button of [back, forward]) button.classList.toggle('hidden',expanded);
    if (!expanded) track.querySelector('[aria-pressed="true"]').scrollIntoView({block:'nearest',inline:'nearest'});
  };

  const address = byId('vod-url');
  window.studioUploadChanged = () => {
    byId('vod-input-error').classList.add('hidden');
    byId('clear-upload').classList.toggle('hidden', !pendingUploadFile);
    address.disabled = Boolean(pendingUploadFile);
    address.classList.toggle('hidden', Boolean(pendingUploadFile));
    byId('vod-file-name').classList.toggle('hidden', !pendingUploadFile);
    byId('choose-video-label').textContent = pendingUploadFile ? 'Change video' : 'Upload video';
    if (pendingUploadFile) {
      clearVodPreview();
      clearTimeout(oembedTimer);
    } else {
      byId('vod-file').value = '';
      byId('vod-file-name').textContent = '';
      address.placeholder = 'Direct HTTPS video link or supported public URL';
    }
  };
  byId('clear-upload').onclick = () => {
    pendingUploadFile = null;
    window.studioUploadChanged();
    address.focus();
  };
  address.addEventListener('input', () => byId('vod-input-error').classList.add('hidden'));

  window.studioResults = clips => {
    const demo = Boolean(clips[0]?.isStudioDemo);
    results.classList.toggle('is-sample',demo);
    byId('sample-context').hidden = !demo;
    if (currentPage === 'vod') window.scrollTo(0,0);
    requestAnimationFrame(() => {
      if (demo) {
        results.querySelectorAll('[id^="expbtn-"] span').forEach(span => span.textContent = 'Sample export');
        byId('home-stage-selected-note').textContent = 'Silent preview · NASA / Jessica Meir';
      } else {
        byId('home-stage-selected-note').textContent = 'Vertical preview · final framing may vary';
      }
      window.lucide?.createIcons();
    });
  };
  byId('back-to-projects').onclick = () => {
    stopPreview();
    cv3ClearStageClip();
    const player = byId('home-stage-video');
    player.removeAttribute('src');
    player.load();
    results.classList.add('hidden');
    window.scrollTo(0,0);
  };
  byId('home-recent-list').addEventListener('click', event => {
    if (!event.target.closest('[data-clip-idx]')) return;
    results.classList.remove('hidden');
    window.scrollTo(0,0);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && byId('home-preview-col').classList.contains('is-sheet')) cv3CloseSheet();
  });

  let loadingSample = false;
  async function openSample() {
    byId('workspace-help').close();
    if (loadingSample || !byId('progress-card').classList.contains('hidden')) return;
    if (generatedClips.length && !generatedClips[0].isStudioDemo) {
      if (!confirm('Replace the current results with the sample? Download your edits first.')) return;
    }
    goToPage('vod');
    loadingSample = true;
    const progress = byId('progress-card');
    progress.dataset.sample = 'true';
    byId('import-source').querySelector('span').textContent = 'NASA · Jessica Meir';
    progress.classList.remove('hidden');
    results.classList.add('hidden');
    byId('error-card').classList.add('hidden');
    setProgressText('Opening sample project','Loading the NASA interview and saved Whisper captions.');
    setProgress(null);
    try {
      const response = await fetch('/v3/sample.json');
      if (!response.ok) throw Error();
      const data = await response.json();

      const clips = generatedClips[0]?.isStudioDemo ? generatedClips : data.map((clip,index) => ({
        ...clip, isStudioDemo:true, videoUrl:'/v3/interview.mp4', captionStyle:quick.value,
        poster:'/v3/clip-' + index + '.jpg', framingStyle:'center', captionText:clip.timedCaptions.map(cue => cue.text).join(' ')
      }));
      for (const clip of clips) {
        clip.captionStyle = quick.value;
        for (const cue of clip.timedCaptions) cue.presentation = window.studioCaptionPresentation(cue, clip.captionStyle);
      }
      activeVideoUrl = clips[0].videoUrl;
      setProgress(100);
      renderClips(clips,'NASA · 60 seconds with Jessica Meir',null);
    } catch {
      showError('The sample could not load. Check your connection and try again.');
    } finally {
      progress.classList.add('hidden');
      delete progress.dataset.sample;
      loadingSample = false;
    }
  }
  document.querySelectorAll('[data-sample]').forEach(button => button.addEventListener('click',openSample));

  const sampleDialog = byId('sample-export');
  const preview = sampleDialog.querySelector('video');
  sampleDialog.addEventListener('close', () => preview.pause());
  function timecode(seconds) {
    return new Date(Math.round(seconds * 1000)).toISOString().slice(11,23).replace('.',',');
  }
  window.studioDemoExport = clip => {
    stopPreview();
    byId('sample-export-name').textContent = clip.title;
    preview.src = clip.videoUrl + '#t=' + clip.startTime + ',' + clip.endTime;
    const download = byId('download-cues');
    download.disabled = !clip.timedCaptions.length;
    download.onclick = () => {
      const captions = clip.timedCaptions.map((cue,i) =>
        [i+1,timecode(cue.start)+' --> '+timecode(cue.end),cue.text].join('\n')).join('\n\n');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([captions+'\n'],{type:'application/x-subrip'}));
      link.download = 'Jessica-Meir-'+clip.startTime+'.srt';
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),10000);
    };
    sampleDialog.showModal();
  };
  window.lucide?.createIcons();
})();
