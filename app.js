(() => {
  const DEFAULT_REPO = 'arturatti/piPanda-voice-inbox';
  const STORAGE_REPO = 'pipanda_gh_repo';
  const STORAGE_TOKEN = 'pipanda_gh_pat';
  const STORAGE_VAD = 'pipanda_vad_db';
  const STORAGE_SILENCE = 'pipanda_silence_ms';

  const DB_MIN = -58;
  const DB_MAX = -6;

  const DB_NAME = 'pipanda_voice_db';
  const STORE_NAME = 'recordings';

  const state = {
    manifest: { words: [], syllables: [] },
    tab: 'words',
    mode: 'auto',
    onlyMissing: true,
    setFilter: 'all',
    currentKey: null,
    localItems: new Map(), // id -> { id, path, blob, status: 'pending'|'synced', updatedAt }
    remotePaths: new Set(),
    repo: localStorage.getItem(STORAGE_REPO) || DEFAULT_REPO,
    token: localStorage.getItem(STORAGE_TOKEN) || '',
    vadDb: parseFloat(localStorage.getItem(STORAGE_VAD) || '-38'),
    silenceMs: parseInt(localStorage.getItem(STORAGE_SILENCE) || '750', 10),
    syncing: false,
    stream: null,
    audioCtx: null,
    processor: null,
    sourceNode: null,
    isListening: false,
    manualRecording: false,
    speechStartedAt: 0,
    lastVoiceAt: 0,
    cooldownUntil: 0,
    preRollChunks: [],
    activeChunks: [],
    noiseFloorDb: -54,
    calibratingUntil: 0,
    wakeLock: null,
    playingAudio: null,
  };

  const els = {
    syncStatus: document.getElementById('syncStatus'),
    syncNowBtn: document.getElementById('syncNowBtn'),
    syncBadge: document.getElementById('syncBadge'),
    settingsBtn: document.getElementById('settingsBtn'),
    tabWords: document.getElementById('tabWords'),
    tabSyllables: document.getElementById('tabSyllables'),
    countWords: document.getElementById('countWords'),
    countSyllables: document.getElementById('countSyllables'),
    onlyMissingToggle: document.getElementById('onlyMissingToggle'),
    progressFill: document.getElementById('progressFill'),
    cardCounter: document.getElementById('cardCounter'),
    setFilter: document.getElementById('setFilter'),
    setFilterWrap: document.getElementById('setFilterWrap'),
    promptCard: document.getElementById('promptCard'),
    cardTopic: document.getElementById('cardTopic'),
    cardState: document.getElementById('cardState'),
    promptText: document.getElementById('promptText'),
    promptSub: document.getElementById('promptSub'),
    meterFill: document.getElementById('meterFill'),
    meterThreshold: document.getElementById('meterThreshold'),
    recorderHint: document.getElementById('recorderHint'),
    modeAuto: document.getElementById('modeAuto'),
    modeManual: document.getElementById('modeManual'),
    prevBtn: document.getElementById('prevBtn'),
    recordBtn: document.getElementById('recordBtn'),
    recordBtnLabel: document.getElementById('recordBtnLabel'),
    nextBtn: document.getElementById('nextBtn'),
    playBtn: document.getElementById('playBtn'),
    deleteBtn: document.getElementById('deleteBtn'),
    settingsModal: document.getElementById('settingsModal'),
    closeSettingsBtn: document.getElementById('closeSettingsBtn'),
    ghRepoInput: document.getElementById('ghRepoInput'),
    ghTokenInput: document.getElementById('ghTokenInput'),
    saveGhBtn: document.getElementById('saveGhBtn'),
    refreshRemoteBtn: document.getElementById('refreshRemoteBtn'),
    vadSlider: document.getElementById('vadSlider'),
    vadVal: document.getElementById('vadVal'),
    silenceSlider: document.getElementById('silenceSlider'),
    silenceVal: document.getElementById('silenceVal'),
    exportZipBtn: document.getElementById('exportZipBtn'),
    clearLocalBtn: document.getElementById('clearLocalBtn'),
  };

  function itemId(tab, key) {
    return `${tab}/${key}.wav`;
  }

  function extractTokenFromHash() {
    if (!location.hash) return;
    const raw = location.hash.replace(/^#/, '');
    const params = new URLSearchParams(raw);
    const token = params.get('token');
    const repo = params.get('repo');
    let changed = false;
    if (token) {
      state.token = token.trim();
      localStorage.setItem(STORAGE_TOKEN, state.token);
      changed = true;
    }
    if (repo) {
      state.repo = repo.trim();
      localStorage.setItem(STORAGE_REPO, state.repo);
      changed = true;
    }
    if (changed) {
      history.replaceState(null, '', location.pathname + location.search);
    }
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadAllLocal() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        state.localItems.clear();
        for (const rec of req.result || []) {
          state.localItems.set(rec.id, rec);
        }
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function putLocalRecord(record) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => {
        state.localItems.set(record.id, record);
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    });
  }

  async function deleteLocalRecord(id) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => {
        state.localItems.delete(id);
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    });
  }

  async function clearAllLocal() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => {
        state.localItems.clear();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    });
  }

  function isRecorded(tab, key) {
    const id = itemId(tab, key);
    return state.localItems.has(id) || state.remotePaths.has(id);
  }

  function isPendingSync(tab, key) {
    const rec = state.localItems.get(itemId(tab, key));
    return Boolean(rec && rec.status === 'pending');
  }

  function getTabItems(tab = state.tab) {
    return tab === 'words' ? state.manifest.words : state.manifest.syllables;
  }

  function getFilteredItems() {
    let items = getTabItems();
    if (state.tab === 'words' && state.setFilter !== 'all') {
      items = items.filter((it) => it.setId === state.setFilter);
    }
    if (state.onlyMissing) {
      items = items.filter((it) => !isRecorded(state.tab, it.key));
    }
    return items;
  }

  function ensureValidCurrentKey() {
    const all = getTabItems();
    const filtered = getFilteredItems();
    if (state.currentKey && filtered.some((it) => it.key === state.currentKey)) {
      return;
    }
    if (filtered.length > 0) {
      state.currentKey = filtered[0].key;
      return;
    }
    if (state.currentKey && all.some((it) => it.key === state.currentKey)) {
      return;
    }
    state.currentKey = all[0]?.key || null;
  }

  function populateSetFilter() {
    const seen = new Map();
    for (const w of state.manifest.words) {
      if (!seen.has(w.setId)) seen.set(w.setId, w.setTitle);
    }
    els.setFilter.innerHTML = '<option value="all">Все темы</option>';
    for (const [id, title] of seen.entries()) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = title;
      els.setFilter.appendChild(opt);
    }
    els.setFilter.value = state.setFilter;
  }

  function formatExampleSplit(split, target) {
    const parts = split.split('-');
    return parts
      .map((p) => (p.toLowerCase() === target.toLowerCase() ? `<strong>${p}</strong>` : p))
      .join('-');
  }

  function renderCountsAndSync() {
    const wordsDone = state.manifest.words.filter((w) => isRecorded('words', w.key)).length;
    const sylsDone = state.manifest.syllables.filter((s) => isRecorded('syllables', s.key)).length;
    els.countWords.textContent = `${wordsDone}/${state.manifest.words.length}`;
    els.countSyllables.textContent = `${sylsDone}/${state.manifest.syllables.length}`;

    const total = getTabItems().length;
    const done = state.tab === 'words' ? wordsDone : sylsDone;
    const pct = total ? Math.round((done / total) * 100) : 0;
    els.progressFill.style.width = `${pct}%`;

    let pendingCount = 0;
    for (const rec of state.localItems.values()) {
      if (rec.status === 'pending') pendingCount++;
    }
    els.syncBadge.textContent = `☁️ ${pendingCount}`;
    els.syncNowBtn.classList.toggle('has-pending', pendingCount > 0);
  }

  function renderCard() {
    ensureValidCurrentKey();
    renderCountsAndSync();

    els.tabWords.classList.toggle('active', state.tab === 'words');
    els.tabSyllables.classList.toggle('active', state.tab === 'syllables');
    els.setFilterWrap.style.display = state.tab === 'words' ? 'inline' : 'none';

    const list = getFilteredItems();
    const all = getTabItems();
    const item = all.find((x) => x.key === state.currentKey);

    if (!item || (state.onlyMissing && list.length === 0)) {
      const total = all.length;
      const done = all.filter((x) => isRecorded(state.tab, x.key)).length;
      els.cardCounter.textContent = `${done} / ${total}`;
      els.cardTopic.textContent = 'Готово!';
      els.cardState.textContent = 'Всё записано';
      els.cardState.className = 'badge-state saved';
      els.promptText.textContent = state.tab === 'words' ? 'Все слова готовы 🎉' : 'Все слоги готовы 🎉';
      els.promptSub.textContent = 'Снимите «Только неготовые», чтобы переслушать или перезаписать.';
      els.playBtn.disabled = true;
      els.deleteBtn.disabled = true;
      stopCapture();
      return;
    }

    const pos = list.findIndex((x) => x.key === item.key);
    els.cardCounter.textContent = `${pos >= 0 ? pos + 1 : 1} / ${list.length}`;

    const recorded = isRecorded(state.tab, item.key);
    const pending = isPendingSync(state.tab, item.key);

    if (state.tab === 'words') {
      els.cardTopic.textContent = item.setTitle;
      els.promptText.textContent = item.display;
      els.promptSub.textContent = 'произнесите слово целиком';
    } else {
      els.cardTopic.textContent = `Слог · ${item.setTitle}`;
      els.promptText.textContent = item.text;
      els.promptSub.innerHTML = `как в слове: ${formatExampleSplit(item.exampleSplit, item.text)}`;
    }

    if (pending) {
      els.cardState.textContent = 'Сохранено (ждёт GitHub)';
      els.cardState.className = 'badge-state pending';
    } else if (recorded) {
      els.cardState.textContent = 'Готово на GitHub ✓';
      els.cardState.className = 'badge-state saved';
    } else {
      els.cardState.textContent = 'Не записано';
      els.cardState.className = 'badge-state';
    }

    els.playBtn.disabled = !recorded;
    els.deleteBtn.disabled = !recorded;
  }

  function stepCard(delta) {
    const list = getFilteredItems();
    if (!list.length) return;
    let idx = list.findIndex((x) => x.key === state.currentKey);
    if (idx < 0) idx = 0;
    const nextIdx = (idx + delta + list.length) % list.length;
    state.currentKey = list[nextIdx].key;
    renderCard();
  }

  function moveNextMissingAfterSave() {
    const list = getFilteredItems();
    if (list.length === 0) {
      state.currentKey = null;
      renderCard();
      return;
    }
    if (state.onlyMissing) {
      state.currentKey = list[0].key;
      renderCard();
      return;
    }
    stepCard(1);
  }

  // --- Audio & WAV encoder ---
  function mergeFloatChunks(chunks) {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }

  function encodeWav16(samples, sampleRate) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const writeStr = (off, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, samples.length * 2, true);
    let pos = 44;
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      pos += 2;
    }
    return new Blob([buffer], { type: 'audio/wav' });
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !state.wakeLock) {
        state.wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (_) {}
  }

  function releaseWakeLock() {
    try {
      state.wakeLock?.release();
    } catch (_) {}
    state.wakeLock = null;
  }

  async function ensureMicrophone() {
    if (navigator.audioSession) {
      try {
        navigator.audioSession.type = 'play-and-record';
      } catch (_) {}
    }
    if (!state.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      state.audioCtx = new Ctx({ sampleRate: 48000 });
    }
    if (state.audioCtx.state === 'suspended') {
      await state.audioCtx.resume();
    }
    if (!state.stream) {
      try {
        state.stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 1,
          },
        });
      } catch (_) {
        state.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
      state.sourceNode = state.audioCtx.createMediaStreamSource(state.stream);
      state.processor = state.audioCtx.createScriptProcessor(2048, 1, 1);
      state.processor.onaudioprocess = onAudioProcess;
      state.sourceNode.connect(state.processor);
      state.processor.connect(state.audioCtx.destination);
    }
  }

  function calcRms(buf) {
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    return Math.sqrt(sum / buf.length);
  }

  function rmsToDb(rms) {
    return 20 * Math.log10(Math.max(rms, 1e-5));
  }

  function dbToPct(db) {
    return Math.max(0, Math.min(100, Math.round(((db - DB_MIN) / (DB_MAX - DB_MIN)) * 100)));
  }

  function getEffectiveThresholdDb() {
    return Math.min(-14, Math.max(state.vadDb, state.noiseFloorDb + 8));
  }

  function normalizeSamples(samples) {
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > peak) peak = a;
    }
    if (peak < 0.008 || peak >= 0.82) return samples;
    const gain = Math.min(6.0, 0.82 / peak);
    const out = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      out[i] = Math.max(-1, Math.min(1, samples[i] * gain));
    }
    return out;
  }

  function releaseMicrophone() {
    try {
      state.processor?.disconnect();
      state.sourceNode?.disconnect();
      state.stream?.getTracks().forEach((t) => t.stop());
    } catch (_) {}
    state.processor = null;
    state.sourceNode = null;
    state.stream = null;
    if (state.audioCtx) {
      const ctx = state.audioCtx;
      state.audioCtx = null;
      if (ctx.state !== 'closed') {
        ctx.close().catch(() => {});
      }
    }
    if (navigator.audioSession) {
      try {
        navigator.audioSession.type = 'playback';
      } catch (_) {}
    }
  }

  async function finalizeUtterance(chunks) {
    const key = state.currentKey;
    const tab = state.tab;
    if (!key) return;
    const rawSamples = mergeFloatChunks(chunks);
    const sampleRate = state.audioCtx ? state.audioCtx.sampleRate : 48000;
    if (rawSamples.length < sampleRate * 0.12) {
      els.recorderHint.textContent = 'Слишком короткий звук — повторите слово';
      return;
    }
    const samples = normalizeSamples(rawSamples);
    const blob = encodeWav16(samples, sampleRate);
    const id = itemId(tab, key);
    await putLocalRecord({
      id,
      path: id,
      blob,
      status: 'pending',
      updatedAt: Date.now(),
    });

    els.promptCard.classList.add('flash-done');
    setTimeout(() => els.promptCard.classList.remove('flash-done'), 320);

    moveNextMissingAfterSave();
    scheduleSync();
  }

  function onAudioProcess(ev) {
    if (!state.isListening) return;
    const input = ev.inputBuffer.getChannelData(0);
    const copy = new Float32Array(input);
    const rms = calcRms(copy);
    const db = rmsToDb(rms);
    const now = performance.now();

    els.meterFill.style.width = `${dbToPct(db)}%`;

    if (state.mode === 'manual') {
      if (state.manualRecording) {
        state.activeChunks.push(copy);
      }
      return;
    }

    // Auto VAD mode
    if (now < state.cooldownUntil) {
      return;
    }

    if (now < state.calibratingUntil) {
      state.noiseFloorDb = state.noiseFloorDb * 0.75 + Math.min(-24, db) * 0.25;
      els.meterThreshold.style.left = `${dbToPct(getEffectiveThresholdDb())}%`;
      return;
    }

    // pre-roll ~320 ms (around 7-8 chunks of 2048 at 48kHz)
    state.preRollChunks.push(copy);
    if (state.preRollChunks.length > 8) state.preRollChunks.shift();

    const thresholdDb = getEffectiveThresholdDb();
    els.meterThreshold.style.left = `${dbToPct(thresholdDb)}%`;

    if (state.speechStartedAt === 0) {
      if (db >= thresholdDb) {
        state.speechStartedAt = now;
        state.lastVoiceAt = now;
        state.activeChunks = [...state.preRollChunks];
        els.promptCard.classList.remove('listening');
        els.promptCard.classList.add('speaking');
        els.recorderHint.textContent = 'Запись идёт…';
      }
    } else {
      state.activeChunks.push(copy);
      if (db >= thresholdDb - 4) {
        state.lastVoiceAt = now;
      } else if (now - state.lastVoiceAt >= state.silenceMs) {
        const speechDuration = state.lastVoiceAt - state.speechStartedAt;
        const captured = state.activeChunks;
        state.speechStartedAt = 0;
        state.activeChunks = [];
        state.preRollChunks = [];
        els.promptCard.classList.remove('speaking');
        els.promptCard.classList.add('listening');

        if (speechDuration >= 140) {
          state.cooldownUntil = now + 450;
          els.recorderHint.textContent = 'Сохранено! Читайте следующее…';
          finalizeUtterance(captured);
        } else {
          els.recorderHint.textContent = 'Слушаю — произнесите слово…';
        }
      }
    }
  }

  async function startCapture() {
    try {
      await ensureMicrophone();
      await requestWakeLock();
      state.isListening = true;
      state.speechStartedAt = 0;
      state.activeChunks = [];
      state.preRollChunks = [];

      if (state.mode === 'auto') {
        state.calibratingUntil = performance.now() + 350;
        state.noiseFloorDb = -54;
        els.promptCard.classList.add('listening');
        els.recordBtn.classList.add('active');
        els.recordBtnLabel.textContent = 'Стоп';
        els.recorderHint.textContent = 'Слушаю — просто читайте по одному слову';
      } else {
        state.manualRecording = true;
        els.promptCard.classList.add('speaking');
        els.recordBtn.classList.add('active');
        els.recordBtnLabel.textContent = 'Стоп';
        els.recorderHint.textContent = 'Идёт запись… нажмите «Стоп», когда закончите';
      }
    } catch (err) {
      els.recorderHint.textContent = 'Нет доступа к микрофону. Проверьте HTTPS и разрешения Safari.';
      console.error(err);
    }
  }

  async function stopCapture({ saveManual = true } = {}) {
    if (!state.isListening) {
      releaseMicrophone();
      return;
    }
    const wasManual = state.mode === 'manual' && state.manualRecording;
    const chunks = state.activeChunks;
    state.isListening = false;
    state.manualRecording = false;
    state.speechStartedAt = 0;
    state.activeChunks = [];
    state.preRollChunks = [];
    els.promptCard.classList.remove('listening', 'speaking');
    els.recordBtn.classList.remove('active');
    els.recordBtnLabel.textContent = state.mode === 'auto' ? 'Начать' : 'Запись';
    els.meterFill.style.width = '0%';
    releaseWakeLock();
    els.recorderHint.textContent = state.mode === 'auto'
      ? 'Пауза. Нажмите «Начать» для автопотока'
      : 'Нажмите «Запись» и произнесите слово';

    if (wasManual && saveManual && chunks.length > 0) {
      await finalizeUtterance(chunks);
    }
    releaseMicrophone();
  }

  async function playCurrent() {
    if (!state.currentKey) return;
    await stopCapture({ saveManual: false });
    if (navigator.audioSession) {
      try {
        navigator.audioSession.type = 'playback';
      } catch (_) {}
    }

    const id = itemId(state.tab, state.currentKey);
    let url = null;
    const localRec = state.localItems.get(id);
    if (localRec?.blob) {
      url = URL.createObjectURL(localRec.blob);
    } else if (state.remotePaths.has(id) && state.token) {
      try {
        const res = await ghFetch(`/repos/${state.repo}/contents/${id}?ref=main`, {
          headers: { Accept: 'application/vnd.github.raw+json' },
        });
        if (res.ok) {
          const blob = await res.blob();
          url = URL.createObjectURL(blob);
        }
      } catch (_) {}
    }
    if (!url) return;

    if (state.playingAudio) {
      state.playingAudio.pause();
    }
    const audio = new Audio(url);
    state.playingAudio = audio;
    audio.onended = () => URL.revokeObjectURL(url);
    audio.play().catch(() => {});
  }

  // --- GitHub API Sync ---
  function ghFetch(path, opts = {}) {
    const headers = {
      Authorization: `Bearer ${state.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.headers || {}),
    };
    return fetch(`https://api.github.com${path}`, { ...opts, headers, cache: 'no-store' });
  }

  function setSyncStatus(text, kind = '') {
    els.syncStatus.textContent = text;
    els.syncStatus.className = `sync-status ${kind}`.trim();
  }

  async function refreshRemoteList() {
    if (!state.token) {
      setSyncStatus('Нет GitHub-токена (откройте ⚙️)', 'warn');
      return;
    }
    setSyncStatus('Проверка GitHub…');
    try {
      const res = await ghFetch(`/repos/${state.repo}/git/trees/main?recursive=1`);
      if (res.status === 404 || res.status === 409) {
        state.remotePaths.clear();
        setSyncStatus('Репо готов (пока пуст)', 'ok');
        renderCard();
        return;
      }
      if (!res.ok) {
        setSyncStatus(`GitHub ошибка: HTTP ${res.status}`, 'err');
        return;
      }
      const data = await res.json();
      state.remotePaths.clear();
      for (const node of data.tree || []) {
        if (node.type === 'blob' && node.path.endsWith('.wav')) {
          state.remotePaths.add(node.path);
        }
      }
      setSyncStatus(`Подключено (${state.remotePaths.size} на GitHub)`, 'ok');
      renderCard();
    } catch (e) {
      setSyncStatus('Нет сети — пишу в память телефона', 'warn');
    }
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = String(reader.result || '');
        resolve(res.split(',')[1] || '');
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  let syncTimer = null;
  function scheduleSync() {
    let pending = 0;
    for (const r of state.localItems.values()) if (r.status === 'pending') pending++;
    if (pending >= 10) {
      clearTimeout(syncTimer);
      syncPendingToGitHub();
      return;
    }
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncPendingToGitHub, 12000);
  }

  async function syncPendingToGitHub() {
    if (state.syncing || !state.token) return;
    const pending = [...state.localItems.values()].filter((r) => r.status === 'pending').slice(0, 20);
    if (!pending.length) return;

    state.syncing = true;
    setSyncStatus(`Отправка ${pending.length} в GitHub…`);
    try {
      // 1. Create blobs in small batches
      const treeEntries = [];
      for (const rec of pending) {
        const content = await blobToBase64(rec.blob);
        const br = await ghFetch(`/repos/${state.repo}/git/blobs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content, encoding: 'base64' }),
        });
        if (!br.ok) throw new Error(`blob ${br.status}`);
        const blobData = await br.json();
        treeEntries.push({
          path: rec.path,
          mode: '100644',
          type: 'blob',
          sha: blobData.sha,
        });
      }

      // 2. Get head commit & base tree
      const refRes = await ghFetch(`/repos/${state.repo}/git/ref/heads/main`);
      if (!refRes.ok) throw new Error(`ref ${refRes.status}`);
      const refData = await refRes.json();
      const headSha = refData.object.sha;

      const commitRes = await ghFetch(`/repos/${state.repo}/git/commits/${headSha}`);
      if (!commitRes.ok) throw new Error(`commit ${commitRes.status}`);
      const commitData = await commitRes.json();

      // 3. Create tree & commit & move ref
      const treeRes = await ghFetch(`/repos/${state.repo}/git/trees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          base_tree: commitData.tree.sha,
          tree: treeEntries,
        }),
      });
      if (!treeRes.ok) throw new Error(`tree ${treeRes.status}`);
      const newTree = await treeRes.json();

      const newCommitRes = await ghFetch(`/repos/${state.repo}/git/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: `Озвучка: +${pending.length} WAV`,
          tree: newTree.sha,
          parents: [headSha],
        }),
      });
      if (!newCommitRes.ok) throw new Error(`newCommit ${newCommitRes.status}`);
      const newCommit = await newCommitRes.json();

      const patchRes = await ghFetch(`/repos/${state.repo}/git/refs/heads/main`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha: newCommit.sha }),
      });
      if (!patchRes.ok) throw new Error(`patch ${patchRes.status}`);

      for (const rec of pending) {
        rec.status = 'synced';
        state.remotePaths.add(rec.path);
        await putLocalRecord(rec);
      }

      setSyncStatus(`Залито (${state.remotePaths.size} на GitHub)`, 'ok');
      renderCard();

      // If more queued, continue right away
      const left = [...state.localItems.values()].some((r) => r.status === 'pending');
      if (left) {
        state.syncing = false;
        return syncPendingToGitHub();
      }
    } catch (e) {
      setSyncStatus(`Ошибка синка (${e.message}) — записи в памяти телефона`, 'warn');
    } finally {
      state.syncing = false;
    }
  }

  // --- Minimal STORE ZIP exporter (offline backup) ---
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  async function downloadLocalZip() {
    const items = [...state.localItems.values()];
    if (!items.length) return;
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;

    for (const rec of items) {
      const nameBytes = enc.encode(rec.path);
      const data = new Uint8Array(await rec.blob.arrayBuffer());
      const crc = crc32(data);

      const lh = new ArrayBuffer(30);
      const lv = new DataView(lh);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      parts.push(new Uint8Array(lh), nameBytes, data);

      const ch = new ArrayBuffer(46);
      const cv = new DataView(ch);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      central.push(new Uint8Array(ch), nameBytes);

      offset += 30 + nameBytes.length + data.length;
    }

    let cdSize = 0;
    for (const c of central) cdSize += c.length;
    const eocd = new ArrayBuffer(22);
    const ev = new DataView(eocd);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, items.length, true);
    ev.setUint16(10, items.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);

    const zipBlob = new Blob([...parts, ...central, new Uint8Array(eocd)], { type: 'application/zip' });
    const url = URL.createObjectURL(zipBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'pipanda-voice-local.zip';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  // --- Wire UI ---
  function updateThresholdUi() {
    els.vadVal.textContent = `${Math.round(state.vadDb)} dB`;
    els.vadSlider.value = String(state.vadDb);
    els.meterThreshold.style.left = `${dbToPct(getEffectiveThresholdDb())}%`;
    els.silenceVal.textContent = String(state.silenceMs);
    els.silenceSlider.value = String(state.silenceMs);
  }

  function closeModal() {
    els.settingsModal.classList.add('hidden');
  }

  function wireEvents() {
    els.tabWords.addEventListener('click', () => {
      stopCapture({ saveManual: false });
      state.tab = 'words';
      state.currentKey = null;
      renderCard();
    });
    els.tabSyllables.addEventListener('click', () => {
      stopCapture({ saveManual: false });
      state.tab = 'syllables';
      state.currentKey = null;
      renderCard();
    });
    els.onlyMissingToggle.addEventListener('change', (e) => {
      state.onlyMissing = e.target.checked;
      state.currentKey = null;
      renderCard();
    });
    els.setFilter.addEventListener('change', (e) => {
      state.setFilter = e.target.value;
      state.currentKey = null;
      renderCard();
    });

    els.modeAuto.addEventListener('click', () => {
      stopCapture({ saveManual: false });
      state.mode = 'auto';
      els.modeAuto.classList.add('active');
      els.modeManual.classList.remove('active');
      els.recordBtnLabel.textContent = 'Начать';
      els.recorderHint.textContent = 'Отключите AirPods — встроенный микрофон iPhone пишет чище';
    });
    els.modeManual.addEventListener('click', () => {
      stopCapture({ saveManual: false });
      state.mode = 'manual';
      els.modeManual.classList.add('active');
      els.modeAuto.classList.remove('active');
      els.recordBtnLabel.textContent = 'Запись';
      els.recorderHint.textContent = 'Нажмите «Запись» и произнесите слово';
    });

    els.recordBtn.addEventListener('click', () => {
      if (state.isListening) stopCapture({ saveManual: true });
      else startCapture();
    });
    els.prevBtn.addEventListener('click', async () => {
      await stopCapture({ saveManual: false });
      if (state.onlyMissing) {
        state.onlyMissing = false;
        els.onlyMissingToggle.checked = false;
      }
      stepCard(-1);
    });
    els.nextBtn.addEventListener('click', () => {
      if (state.mode === 'manual' && state.isListening) stopCapture({ saveManual: false });
      stepCard(1);
    });
    els.playBtn.addEventListener('click', playCurrent);
    els.deleteBtn.addEventListener('click', async () => {
      if (!state.currentKey) return;
      const id = itemId(state.tab, state.currentKey);
      els.deleteBtn.disabled = true;
      await deleteLocalRecord(id);
      if (state.remotePaths.has(id) && state.token) {
        setSyncStatus(`Удаление ${id} с GitHub…`);
        try {
          const metaRes = await ghFetch(`/repos/${state.repo}/contents/${id}?ref=main`);
          if (metaRes.ok) {
            const meta = await metaRes.json();
            const delRes = await ghFetch(`/repos/${state.repo}/contents/${id}`, {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                message: `Удаление ${id}`,
                sha: meta.sha,
                branch: 'main',
              }),
            });
            if (delRes.ok) {
              state.remotePaths.delete(id);
              setSyncStatus(`Удалено (${state.remotePaths.size} на GitHub)`, 'ok');
            } else {
              setSyncStatus(`Не удалось удалить с GitHub (${delRes.status})`, 'err');
            }
          } else if (metaRes.status === 404) {
            state.remotePaths.delete(id);
          }
        } catch (_) {
          setSyncStatus('Нет сети — удалено только локально', 'warn');
        }
      }
      renderCard();
    });

    els.syncNowBtn.addEventListener('click', syncPendingToGitHub);
    els.settingsBtn.addEventListener('click', () => {
      els.ghRepoInput.value = state.repo;
      els.ghTokenInput.value = state.token;
      els.settingsModal.classList.remove('hidden');
    });
    els.closeSettingsBtn.addEventListener('click', closeModal);
    els.settingsModal.addEventListener('click', (e) => {
      if (e.target === els.settingsModal) closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !els.settingsModal.classList.contains('hidden')) closeModal();
    });

    els.saveGhBtn.addEventListener('click', async () => {
      state.repo = els.ghRepoInput.value.trim() || DEFAULT_REPO;
      state.token = els.ghTokenInput.value.trim();
      localStorage.setItem(STORAGE_REPO, state.repo);
      if (state.token) localStorage.setItem(STORAGE_TOKEN, state.token);
      else localStorage.removeItem(STORAGE_TOKEN);
      closeModal();
      await refreshRemoteList();
      syncPendingToGitHub();
    });
    els.refreshRemoteBtn.addEventListener('click', refreshRemoteList);

    els.vadSlider.addEventListener('input', (e) => {
      state.vadDb = parseFloat(e.target.value);
      localStorage.setItem(STORAGE_VAD, String(state.vadDb));
      updateThresholdUi();
    });
    els.silenceSlider.addEventListener('input', (e) => {
      state.silenceMs = parseInt(e.target.value, 10);
      localStorage.setItem(STORAGE_SILENCE, String(state.silenceMs));
      updateThresholdUi();
    });

    els.exportZipBtn.addEventListener('click', downloadLocalZip);
    let clearConfirmTimer = null;
    els.clearLocalBtn.addEventListener('click', async () => {
      if (!els.clearLocalBtn.dataset.armed) {
        els.clearLocalBtn.dataset.armed = '1';
        els.clearLocalBtn.textContent = 'Точно очистить кэш?';
        clearConfirmTimer = setTimeout(() => {
          delete els.clearLocalBtn.dataset.armed;
          els.clearLocalBtn.textContent = 'Очистить локальный кэш';
        }, 3000);
        return;
      }
      clearTimeout(clearConfirmTimer);
      delete els.clearLocalBtn.dataset.armed;
      els.clearLocalBtn.textContent = 'Очистить локальный кэш';
      await clearAllLocal();
      renderCard();
      closeModal();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        syncPendingToGitHub();
      }
    });
  }

  async function init() {
    extractTokenFromHash();
    updateThresholdUi();
    wireEvents();

    const resp = await fetch('manifest.json', { cache: 'no-store' });
    state.manifest = await resp.json();
    populateSetFilter();
    await loadAllLocal();
    renderCard();
    await refreshRemoteList();
    syncPendingToGitHub();
  }

  init();
})();
