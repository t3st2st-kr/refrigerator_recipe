// Fridge recipe app - Step 1: photo upload, ingredient recognition, manual editing.
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_NAME_LEN = 30;
const MAX_INGREDIENTS = 50;
const MAX_IMAGE_SIDE = 1280;
const REQUEST_TIMEOUT_MS = 70_000;
const UNDO_TOAST_MS = 10_000;

const $ = (id) => document.getElementById(id);
const el = {
  dropzone: $('dropzone'), dzEmpty: $('dz-empty'), preview: $('preview'), fileInput: $('file-input'),
  uploadError: $('upload-error'), btnPick: $('btn-pick'), btnReplace: $('btn-replace'), btnRemove: $('btn-remove'),
  btnRecognize: $('btn-recognize'), status: $('recognize-status'), statusText: $('recognize-status-text'),
  errBox: $('recognize-error'), errText: $('recognize-error-text'), btnRetry: $('btn-retry'),
  chips: $('chips'), emptyHint: $('empty-hint'), addForm: $('add-form'), addInput: $('add-input'),
  addMsg: $('add-msg'), count: $('count'), btnClear: $('btn-clear'), btnRecipes: $('btn-recipes'),
  toast: $('toast'), toastText: $('toast-text'), toastAction: $('toast-action'),
};

const state = {
  /** @type {{id:number,name:string,source:'ai'|'manual'}[]} */
  ingredients: [],
  imageDataUrl: null,
  previewUrl: null,
  busy: false,
  nextId: 1,
  editingId: null,
};
/** The open inline editor, if any: { commit() } (see buildChip). */
let activeEdit = null;
let abortCtl = null;

/* ---------------- helpers ---------------- */
const normKey = (s) => s.toLowerCase().replace(/\s+/g, '');
const cleanName = (s) => s.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LEN);

let toastTimer = null;
function showToast(text, actionLabel, onAction, ms = 6000) {
  clearTimeout(toastTimer);
  el.toastText.textContent = text;
  if (actionLabel) {
    el.toastAction.textContent = actionLabel;
    el.toastAction.hidden = false;
    el.toastAction.onclick = () => { hideToast(); onAction?.(); };
  } else {
    el.toastAction.hidden = true;
    el.toastAction.onclick = null;
  }
  el.toast.hidden = false;
  toastTimer = setTimeout(hideToast, ms);
}
function hideToast() { el.toast.hidden = true; clearTimeout(toastTimer); }

function setAddMsg(text) { el.addMsg.textContent = text || ''; }

function emitChange() {
  window.dispatchEvent(new CustomEvent('ingredients-changed', { detail: getIngredients() }));
}
/** Public API for Step 2: current ingredient names. */
export function getIngredients() { return state.ingredients.map((i) => i.name); }
window.fridge = { getIngredients };

/* ---------------- ingredient list ---------------- */
/** Add names; returns {added, duplicates, rejected}. */
function addIngredients(names, source) {
  const res = { added: 0, duplicates: [], rejected: 0 };
  const keys = new Set(state.ingredients.map((i) => normKey(i.name)));
  for (const raw of names) {
    const name = cleanName(raw);
    if (!name) { res.rejected++; continue; }
    const k = normKey(name);
    if (keys.has(k)) { res.duplicates.push(name); continue; }
    if (state.ingredients.length >= MAX_INGREDIENTS) { res.rejected++; continue; }
    keys.add(k);
    state.ingredients.push({ id: state.nextId++, name, source });
    res.added++;
  }
  return res;
}

function removeIngredient(id) {
  const idx = state.ingredients.findIndex((i) => i.id === id);
  if (idx === -1) return;
  const [removed] = state.ingredients.splice(idx, 1);
  commit();
  // Keep keyboard focus in the list: next chip, else previous, else the add box.
  const labels = el.chips.querySelectorAll('.chip-label');
  (labels[idx] ?? labels[idx - 1] ?? el.addInput).focus();
  showToast(`'${removed.name}' 삭제됨`, '실행 취소', () => {
    const exists = state.ingredients.some((i) => normKey(i.name) === normKey(removed.name));
    if (!exists) {
      state.ingredients.splice(Math.min(idx, state.ingredients.length), 0, removed);
      commit();
      el.chips.querySelector(`[data-id="${removed.id}"] .chip-label`)?.focus();
    }
  }, UNDO_TOAST_MS);
}

function renameIngredient(id, newRaw) {
  const item = state.ingredients.find((i) => i.id === id);
  if (!item) return;
  const name = cleanName(newRaw);
  if (!name || name === item.name) return;
  const dup = state.ingredients.some((i) => i.id !== id && normKey(i.name) === normKey(name));
  if (dup) { setAddMsg(`'${name}'은(는) 이미 있는 재료예요.`); return; }
  item.name = name;
  item.source = 'manual'; // user-edited items are kept when re-recognizing
  setAddMsg('');
}

/** Re-render the list and notify listeners. Use after ANY change to state.ingredients. */
function commit() {
  render();
  emitChange();
}

/** Build one chip (<li>): either the normal view or the inline editor. */
function buildChip(item) {
  const li = document.createElement('li');
  li.className = `chip ${item.source === 'manual' ? 'manual' : 'ai'}`;
  li.dataset.id = String(item.id);

  if (state.editingId === item.id) {
    const input = document.createElement('input');
    input.className = 'chip-edit';
    input.type = 'text';
    input.maxLength = MAX_NAME_LEN;
    input.value = item.name;
    input.setAttribute('aria-label', `${item.name} 이름 수정`);
    let done = false;

    // Normal finish (Enter / Esc / blur): swap ONLY this chip, so other chips keep their
    // DOM nodes and a click that caused the blur is not lost.
    const finish = (save, restoreFocus) => {
      if (done) return;
      done = true;
      activeEdit = null;
      if (save) renameIngredient(item.id, input.value);
      if (state.editingId === item.id) state.editingId = null;
      const fresh = buildChip(item);
      if (li.isConnected) li.replaceWith(fresh);
      updateMeta();
      emitChange();
      if (restoreFocus) fresh.querySelector('.chip-label')?.focus();
    };
    // Silent finish used by render(): save the text without touching the DOM, so the
    // blur fired by removing the input can't trigger a nested render.
    activeEdit = {
      commit() {
        if (done) return;
        done = true;
        activeEdit = null;
        renameIngredient(item.id, input.value);
        if (state.editingId === item.id) state.editingId = null;
      },
    };

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true, true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false, true); }
    });
    input.addEventListener('blur', () => finish(true, false));
    li.append(input);
    return li;
  }

  const label = document.createElement('button');
  label.type = 'button';
  label.className = 'chip-label';
  label.textContent = item.name;
  label.title = `${item.source === 'manual' ? '직접 추가' : 'AI 인식'} · 눌러서 수정`;
  label.setAttribute('aria-label', `${item.name}, 눌러서 수정`);
  label.addEventListener('click', () => { state.editingId = item.id; render(); });
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'chip-del';
  del.textContent = '✕';
  del.setAttribute('aria-label', `${item.name} 삭제`);
  del.addEventListener('click', () => removeIngredient(item.id));
  li.append(label, del);
  return li;
}

function updateMeta() {
  const n = state.ingredients.length;
  el.count.textContent = `재료 ${n}개`;
  el.emptyHint.hidden = n > 0;
  el.btnClear.disabled = n === 0;
  // Step 2 will enable this when n > 0; in Step 1 it stays inactive.
  el.btnRecipes.disabled = true;
}

function render() {
  // If an editor is open, keep what the user typed before the DOM is rebuilt.
  activeEdit?.commit();
  el.chips.textContent = '';
  for (const item of state.ingredients) el.chips.append(buildChip(item));
  updateMeta();
  const editor = el.chips.querySelector('.chip-edit');
  if (editor) { editor.focus(); editor.select(); }
}

/* ---------------- upload ---------------- */
function showUploadError(msg) {
  el.uploadError.textContent = msg || '';
  el.uploadError.hidden = !msg;
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('decode'));
    img.src = url;
  });
}

/** Resize to <=1280px on the long side and re-encode as JPEG. */
async function toResizedDataUrl(url) {
  const img = await loadImage(url);
  const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', 0.85);
}

async function handleFile(file) {
  showUploadError('');
  hideRecognizeFeedback();
  if (!file) return;
  if (!ALLOWED_TYPES.includes(file.type)) {
    showUploadError('JPG, PNG, WEBP 이미지만 올릴 수 있어요.');
    return;
  }
  if (file.size > MAX_FILE_BYTES) {
    showUploadError(`파일이 너무 커요 (${(file.size / 1024 / 1024).toFixed(1)}MB). 최대 10MB까지 가능해요.`);
    return;
  }
  const url = URL.createObjectURL(file);
  try {
    const dataUrl = await toResizedDataUrl(url);
    clearImage();
    state.previewUrl = url;
    state.imageDataUrl = dataUrl;
    el.preview.src = url;
    el.preview.hidden = false;
    el.dzEmpty.hidden = true;
    el.btnPick.hidden = true;
    el.btnReplace.hidden = false;
    el.btnRemove.hidden = false;
    updateRecognizeButton();
  } catch {
    URL.revokeObjectURL(url);
    showUploadError('이미지를 읽을 수 없어요. 다른 파일을 선택해 주세요.');
  }
}

function clearImage() {
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  state.previewUrl = null;
  state.imageDataUrl = null;
  el.preview.removeAttribute('src');
  el.preview.hidden = true;
  el.dzEmpty.hidden = false;
  el.btnPick.hidden = false;
  el.btnReplace.hidden = true;
  el.btnRemove.hidden = true;
  el.fileInput.value = '';
  updateRecognizeButton();
}

function updateRecognizeButton() {
  el.btnRecognize.disabled = state.busy || !state.imageDataUrl;
}

/* ---------------- recognition ---------------- */
function hideRecognizeFeedback() {
  el.status.hidden = true;
  el.errBox.hidden = true;
}

function setBusy(busy, text) {
  state.busy = busy;
  el.status.hidden = !busy;
  if (busy) { el.errBox.hidden = true; el.statusText.textContent = text; }
  el.btnRecognize.textContent = busy ? '분석 중…' : '재료 인식하기';
  updateRecognizeButton();
}

async function recognize() {
  if (state.busy || !state.imageDataUrl) return;
  setBusy(true, '재료를 찾는 중… (최대 1분 걸릴 수 있어요)');
  abortCtl = new AbortController();
  const timer = setTimeout(() => abortCtl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch('/api/recognize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: state.imageDataUrl }),
      signal: abortCtl.signal,
    });
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok) {
      throw new Error(data?.error?.message || '재료 인식에 실패했어요. 다시 시도해 주세요.');
    }
    applyRecognized(Array.isArray(data?.ingredients) ? data.ingredients : []);
  } catch (e) {
    const msg = e?.name === 'AbortError'
      ? '분석이 너무 오래 걸려 중단했어요. 다시 시도해 주세요.'
      : (e instanceof TypeError ? '연결에 문제가 있어요. 네트워크를 확인하고 다시 시도해 주세요.' : e.message);
    el.errText.textContent = msg;
    el.errBox.hidden = false;
  } finally {
    clearTimeout(timer);
    abortCtl = null;
    setBusy(false);
  }
}

/** Replace untouched AI chips with the new result; keep manual/edited ones. */
function applyRecognized(names) {
  state.ingredients = state.ingredients.filter((i) => i.source === 'manual');
  const res = addIngredients(names, 'ai');
  render();
  emitChange();
  if (names.length === 0) {
    showToast('재료를 찾지 못했어요. 직접 추가해 주세요.');
    el.addInput.focus();
  } else {
    showToast(`재료 ${res.added}개를 찾았어요. 틀린 부분은 고쳐 주세요.`);
  }
}

/* ---------------- events ---------------- */
el.dropzone.addEventListener('click', () => el.fileInput.click());
el.dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.fileInput.click(); }
});
el.btnPick.addEventListener('click', () => el.fileInput.click());
el.btnReplace.addEventListener('click', () => el.fileInput.click());
el.btnRemove.addEventListener('click', () => { clearImage(); showUploadError(''); hideRecognizeFeedback(); });
el.fileInput.addEventListener('change', () => handleFile(el.fileInput.files?.[0]));

['dragenter', 'dragover'].forEach((t) =>
  el.dropzone.addEventListener(t, (e) => { e.preventDefault(); el.dropzone.classList.add('dragover'); }));
['dragleave', 'drop'].forEach((t) =>
  el.dropzone.addEventListener(t, (e) => { e.preventDefault(); el.dropzone.classList.remove('dragover'); }));
el.dropzone.addEventListener('drop', (e) => {
  const files = e.dataTransfer?.files;
  if (!files || files.length === 0) return;
  if (files.length > 1) showUploadError('사진은 한 장만 올릴 수 있어요. 첫 번째 파일을 사용합니다.');
  handleFile(files[0]);
});
// Prevent the browser from navigating to a file dropped outside the zone.
['dragover', 'drop'].forEach((t) => window.addEventListener(t, (e) => e.preventDefault()));

el.btnRecognize.addEventListener('click', recognize);
el.btnRetry.addEventListener('click', recognize);

el.addForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const parts = el.addInput.value.split(/[,，、\n]/).map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) { setAddMsg('재료 이름을 입력해 주세요.'); return; }
  const res = addIngredients(parts, 'manual');
  const msgs = [];
  if (res.duplicates.length) msgs.push(`이미 있는 재료예요: ${res.duplicates.join(', ')}`);
  if (res.rejected) msgs.push(`추가하지 못한 항목 ${res.rejected}개 (최대 ${MAX_INGREDIENTS}개)`);
  setAddMsg(msgs.join(' · '));
  if (res.added) { el.addInput.value = ''; render(); emitChange(); }
  else if (!res.duplicates.length) setAddMsg('추가할 수 있는 재료가 없어요.');
  el.addInput.focus();
});

el.btnClear.addEventListener('click', () => {
  if (state.ingredients.length === 0) return;
  if (!confirm('재료 목록을 모두 지울까요?')) return;
  const backup = state.ingredients;
  state.ingredients = [];
  render();
  emitChange();
  showToast('재료를 모두 지웠어요.', '실행 취소', () => {
    if (state.ingredients.length === 0) { state.ingredients = backup; render(); emitChange(); }
  });
});

render();
