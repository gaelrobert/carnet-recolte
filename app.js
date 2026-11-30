import { STRINGS } from './i18n.js';
import * as store from './store.js';
import { processPhoto } from './photo.js';
import { buildExport } from './zip.js';

/* The first two picking days of a variety teach recognition (10 photos each); any later day checks it
   (6 photos in all). Pomologue splits the days the same way. Photos may be taken on as many days as wanted. */
const LEARN_DAYS = 2;
const GOALS = { learn: 10, check: 6 };
const VIEWS = ['side', 'stem', 'eye'];
const ATTRIBUTES = new Set(['capture', 'accept', 'for', 'role', 'href', 'rows']);

const view = document.getElementById('view');
const backLink = document.getElementById('back');
const brand = document.getElementById('brand');
const langButton = document.getElementById('lang');
const toastBox = document.getElementById('toast');
const dialog = document.getElementById('confirm');

const state = {
  lang: initialLanguage(),
  token: 0,
  busy: false,
  last: null,
  viewChoice: null,
  backup: null,
  includeAll: false,
  preparing: false,
  installPrompt: null,
  thumbs: new Map(),
  fullUrl: null,
};

function initialLanguage() {
  try {
    const saved = localStorage.getItem('lang');
    if (saved === 'fr' || saved === 'en') return saved;
  } catch (_) { /* optional */ }
  return (navigator.language || 'fr').toLowerCase().startsWith('en') ? 'en' : 'fr';
}

function t(key, values = {}) {
  const text = STRINGS[state.lang][key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
}
const counted = (key, n) => t(`${key}_${n < 2 ? 'one' : 'other'}`, { n });
const photosText = (n) => counted('photo', n);

function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') element.className = value;
    else if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else if (ATTRIBUTES.has(key) || key.includes('-')) element.setAttribute(key, value === true ? '' : value);
    else element[key] = value;
  }
  element.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return element;
}

const VIEW_ICONS = {
  side: '<path d="M32 18c-5-5-20-4-22 12-2 14 9 28 16 28 3 0 4-2 6-2s3 2 6 2c7 0 18-14 16-28-2-16-17-17-22-12Z"/><path d="M32 18c0-5 2-9 6-12"/><path d="M38 12c4-4 9-4 12-2-2 4-7 6-12 2Z"/>',
  stem: '<circle cx="32" cy="32" r="25"/><circle cx="32" cy="32" r="10"/><path d="M32 32l7-9"/><circle cx="32" cy="32" r="2" fill="currentColor"/>',
  eye: '<circle cx="32" cy="32" r="25"/><circle cx="32" cy="32" r="8"/><path d="M32 24v-6M32 40v6M24 32h-6M40 32h6M26 26l-4-4M38 38l4 4M38 26l4-4M26 38l-4 4"/>',
};

function viewIcon(name) {
  const box = h('span', { class: 'view-icon', 'aria-hidden': 'true' });
  box.innerHTML = `<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">${VIEW_ICONS[name]}</svg>`;
  return box;
}

function localDay(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function showDay(day, weekday = false) {
  const [year, month, date] = day.split('-').map(Number);
  const options = { day: 'numeric', month: 'long' };
  if (weekday) options.weekday = 'long';
  if (year !== new Date().getFullYear()) options.year = 'numeric';
  const text = new Date(year, month - 1, date).toLocaleDateString(state.lang === 'fr' ? 'fr-FR' : 'en-GB', options);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function showSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} ${state.lang === 'fr' ? 'Ko' : 'KB'}`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} ${state.lang === 'fr' ? 'Mo' : 'MB'}`;
  return `${(bytes / 1024 ** 3).toFixed(2)} ${state.lang === 'fr' ? 'Go' : 'GB'}`;
}

function summarize(photos) {
  const days = [...new Set(photos.map((photo) => photo.day))].sort();
  const perDay = new Map(days.map((day) => [day, 0]));
  photos.forEach((photo) => perDay.set(photo.day, perDay.get(photo.day) + 1));
  const learn = Array.from({ length: LEARN_DAYS }, (_, index) => perDay.get(days[index]) ?? 0);
  const check = days.slice(LEARN_DAYS).reduce((sum, day) => sum + perDay.get(day), 0);
  const complete = learn.every((n) => n >= GOALS.learn) && check >= GOALS.check;
  const done = learn.reduce((sum, n) => sum + Math.min(n, GOALS.learn), 0) + Math.min(check, GOALS.check);
  const progress = done / (LEARN_DAYS * GOALS.learn + GOALS.check);
  return { days, perDay, learn, check, complete, progress };
}

/* Whether photos taken on this day (today included, before its first photo) teach recognition. */
function isLearningDay(days, day) {
  return (days.includes(day) ? days.indexOf(day) : days.length) < LEARN_DAYS;
}

function advice({ days, perDay, check, complete }, today) {
  if (complete) return { text: t('allDone'), ok: true };
  const todays = perDay.get(today) ?? 0;
  if (isLearningDay(days, today)) {
    return { text: todays >= GOALS.learn ? t('needNewDay') : t('todayLearn', { goal: GOALS.learn, n: todays }) };
  }
  if (check >= GOALS.check) return { text: t('learnShort', { goal: GOALS.learn }) };
  return { text: t('todayCheck', { photos: photosText(GOALS.check - check) }) };
}

function meter(progress) {
  return h('div', { class: 'meter', 'aria-hidden': 'true' }, h('span', { style: `width:${Math.round(progress * 100)}%` }));
}

/* The current tree for new apple photos: the one chosen, or the only one. '' means "not specified". */
function currentTree(variety, trees) {
  if (variety.currentTreeId == null) return trees.length === 1 ? trees[0] : null;
  return trees.find((tree) => tree.id === variety.currentTreeId) ?? null;
}

function treePicker(trees, selected, onchange) {
  return h('label', { class: 'tree-pick' },
    h('span', {}, t('treeLabel')),
    h('select', { onchange: (event) => onchange(event.target.value || '') },
      trees.map((tree) => h('option', { value: tree.id, selected: tree.id === selected?.id }, tree.label)),
      h('option', { value: '', selected: !selected }, t('noTree'))));
}

const TREE_ICON = '<path d="M32 58V36M32 44l-8-6M32 40l7-5"/><path d="M20 38c-8 0-12-6-10-12 1-5 6-7 9-6 0-8 6-14 13-14s13 6 13 14c3-1 8 1 9 6 2 6-2 12-10 12Z"/>';

function treeTiles(trees, photos, varietyId) {
  return h('ul', { class: 'trees' },
    trees.map((tree) => h('li', {}, h('a', { href: `#/tree/${tree.id}` },
      tree.photo ? thumbImage(tree, '') : treeBlank(),
      h('span', { class: 'tree-name' }, tree.label),
      h('span', { class: 'tree-count' }, photosText(photos.filter((photo) => photo.treeId === tree.id).length))))),
    h('li', {}, h('a', { href: `#/addtree/${varietyId}` },
      h('span', { class: 'tree-add-box', 'aria-hidden': 'true' }, '+'),
      h('span', { class: 'tree-name' }, t('addTree')))));
}

function treeBlank() {
  const box = h('span', { class: 'tree-blank', 'aria-hidden': 'true' });
  box.innerHTML = `<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">${TREE_ICON}</svg>`;
  return box;
}

/* Apple photos grouped by picking day, newest day first. `days` are all the variety's days, which say
   whether a day teaches or checks recognition. */
function dayGroups(photos, days, today, name) {
  const shown = [...new Set(photos.map((photo) => photo.day))].sort().reverse();
  return shown.map((day) => {
    const own = photos.filter((photo) => photo.day === day);
    const role = isLearningDay(days, day) ? t('roleLearn') : t('roleCheck');
    return [
      h('h2', { class: 'day-head' },
        h('span', {}, day === today ? t('today') : showDay(day, true)),
        h('span', { class: 'day-meta' }, `${photosText(own.length)} · ${role}`)),
      photoGrid(own, name),
    ];
  });
}

const cleanName = (text) => text.trim().replace(/\s+/g, ' ').slice(0, 60);

function nextShot(variety, photos, today) {
  const todays = photos.filter((photo) => photo.day === today).sort((a, b) => a.takenAt.localeCompare(b.takenAt));
  const last = todays[todays.length - 1];
  let apple = 1;
  let next = 'side';
  if (last) {
    apple = last.appleNo;
    const used = new Set(todays.filter((photo) => photo.appleNo === apple).map((photo) => photo.view));
    const open = VIEWS.find((name) => !used.has(name));
    if (variety.newAppleAfter === last.id || !open) {
      apple += 1;
    } else {
      next = open;
    }
  }
  const choice = state.viewChoice?.varietyId === variety.id ? state.viewChoice.view : null;
  return { apple, view: choice || next, hasPhotoOfApple: Boolean(last && last.appleNo === apple) };
}

function toast(message) {
  toastBox.textContent = message;
  toastBox.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { toastBox.hidden = true; }, 3600);
}

function confirmAction(message) {
  document.getElementById('confirm-text').textContent = message;
  const yes = document.getElementById('confirm-yes');
  const no = document.getElementById('confirm-no');
  yes.textContent = t('confirmDelete');
  no.textContent = t('cancel');
  return new Promise((resolve) => {
    const finish = (answer) => {
      yes.onclick = null;
      no.onclick = null;
      dialog.oncancel = null;
      dialog.close();
      resolve(answer);
    };
    yes.onclick = () => finish(true);
    no.onclick = () => finish(false);
    dialog.oncancel = (event) => { event.preventDefault(); finish(false); };
    dialog.showModal();
    no.focus();
  });
}

function thumbImage(photo, alt) {
  // Not lazy: thumbnails are small local files, and Safari has laid out lazy images in grids wrongly.
  const image = h('img', { alt });
  const cached = state.thumbs.get(photo.id);
  if (cached) {
    image.src = cached;
  } else {
    store.getThumb(photo.id).then((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      state.thumbs.set(photo.id, url);
      image.src = url;
    });
  }
  return image;
}

function forgetThumb(id) {
  const url = state.thumbs.get(id);
  if (url) URL.revokeObjectURL(url);
  state.thumbs.delete(id);
}

function installBanner() {
  if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) return null;
  try { if (localStorage.getItem('install-dismissed')) return null; } catch (_) { /* optional */ }
  const iphone = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (!iphone && !state.installPrompt) return null;
  const close = () => {
    try { localStorage.setItem('install-dismissed', '1'); } catch (_) { /* optional */ }
    render();
  };
  const install = async () => {
    const prompt = state.installPrompt;
    state.installPrompt = null;
    await prompt.prompt();
    render();
  };
  return h('section', { class: 'notice' },
    h('strong', {}, t('installTitle')),
    h('p', {}, iphone ? t('installIos') : t('installLead')),
    h('div', { class: 'notice-actions' },
      !iphone && h('button', { class: 'small primary', type: 'button', onclick: install }, t('installButton')),
      h('button', { class: 'small', type: 'button', onclick: close }, t('dismiss'))));
}

async function renderHome() {
  const [varieties, photos, trees] = await Promise.all([store.listVarieties(), store.listPhotos(), store.listTrees()]);
  if (!varieties.length) {
    return [
      installBanner(),
      h('h1', {}, t('emptyTitle')),
      h('p', { class: 'lead' }, t('emptyLead')),
      h('h2', {}, t('planTitle')),
      h('ol', { class: 'plan' }, ['planTree', 'plan1', 'plan2', 'plan3'].map((key) => h('li', {}, t(key)))),
      h('div', { class: 'dock' }, h('a', { class: 'button primary', href: '#/add' }, t('addVarieties'))),
    ];
  }
  const pending = photos.filter((photo) => !photo.exportedAt).length
    + trees.filter((tree) => tree.photo && !tree.exportedAt).length;
  const collator = new Intl.Collator(state.lang);
  const cards = [...varieties].sort((a, b) => collator.compare(a.name, b.name)).map((variety) => {
    const own = photos.filter((photo) => photo.varietyId === variety.id);
    const treeCount = trees.filter((tree) => tree.varietyId === variety.id).length;
    const { days, complete, progress } = summarize(own);
    const status = complete ? t('complete') : own.length ? photosText(own.length) : t('notStarted');
    const facts = [
      days.length > 0 && counted('day', days.length),
      treeCount > 0 && counted('tree', treeCount),
      days.length > 0 && t('lastDay', { day: showDay(days[days.length - 1]) }),
    ].filter(Boolean).join(' · ');
    return h('li', {}, h('a', { class: 'card', href: `#/variety/${variety.id}` },
      h('span', { class: 'card-head' },
        h('span', { class: 'card-name' }, variety.name),
        h('span', { class: `card-status${complete ? ' ok' : ''}` }, status)),
      meter(progress),
      facts && h('span', { class: 'card-line' }, facts)));
  });
  return [
    installBanner(),
    h('h1', {}, t('homeTitle')),
    (photos.length > 0 || trees.some((tree) => tree.photo)) && h('a', { class: `backup-strip${pending ? ' due' : ''}`, href: '#/backup' },
      h('span', {}, pending ? t('toBackup', { photos: photosText(pending) }) : t('allSaved')),
      h('span', { class: 'strip-action' }, t('backupAction'))),
    h('ul', { class: 'cards' }, cards),
    h('div', { class: 'dock' }, h('a', { class: 'button', href: '#/add' }, t('addVarieties'))),
  ];
}

function renderAdd() {
  const field = h('textarea', { id: 'names', rows: 8, placeholder: t('addPlaceholder'), autocapitalize: 'words', spellcheck: false });
  const submit = async (event) => {
    event.preventDefault();
    const { added, repeated } = await store.addVarieties(field.value.split(/\r?\n/));
    if (!added && !repeated) { toast(t('nothingAdded')); return; }
    const parts = [];
    if (added) parts.push(t('added', { varieties: counted('variety', added) }));
    if (repeated) parts.push(t('repeated', { n: repeated }));
    toast(parts.join(' · '));
    location.hash = '#/';
  };
  return [
    h('h1', {}, t('addTitle')),
    h('p', { class: 'lead' }, t('addLead')),
    h('form', { onsubmit: submit },
      h('label', { class: 'field-label', for: 'names' }, t('addLabel')),
      field,
      h('div', { class: 'dock' }, h('button', { class: 'button primary', type: 'submit' }, t('addButton')))),
  ];
}

async function capture(event, variety, shot, replaces) {
  const input = event.target;
  const file = input.files && input.files[0];
  input.value = '';
  if (!file || state.busy) return;
  state.busy = true;
  render();
  try {
    let processed;
    try {
      processed = await processPhoto(file);
    } catch (_) {
      toast(t('errorRead'));
      return;
    }
    const now = new Date();
    const record = {
      id: store.newId(),
      varietyId: variety.id,
      day: localDay(now),
      takenAt: now.toISOString(),
      appleNo: shot.apple,
      view: shot.view,
      treeId: shot.treeId || null,
      width: processed.width,
      height: processed.height,
      size: processed.size,
      crc: processed.crc,
      sharpness: processed.sharpness,
      brightness: processed.brightness,
      framing: processed.framing,
      warnings: processed.warnings,
      exportedAt: null,
    };
    try {
      await store.addPhoto(record, processed.blob, processed.thumb);
    } catch (error) {
      toast(error && error.name === 'QuotaExceededError' ? t('errorFull') : t('errorSave'));
      return;
    }
    if (replaces) {
      await store.deletePhoto(replaces.id);
      forgetThumb(replaces.id);
      const current = await store.getVariety(variety.id);
      if (current && current.newAppleAfter === replaces.id) {
        await store.putVariety({ ...current, newAppleAfter: record.id });
      }
    }
    state.last = { id: record.id, varietyId: variety.id, warnings: record.warnings };
    state.viewChoice = null;
    state.backup = null;
    navigator.storage?.persist?.().catch(() => {});
  } finally {
    state.busy = false;
    await render();
  }
  // A warning scrolled out of sight is no warning: bring it into view.
  if (state.last?.warnings.length) document.querySelector('.feedback')?.scrollIntoView({ block: 'nearest' });
}

/* Opens a tree photo from the camera, then hands it to `work` to be saved. */
async function withTreePicture(event, work) {
  const input = event.target;
  const file = input.files && input.files[0];
  input.value = '';
  if (!file || state.busy) return;
  state.busy = true;
  render();
  try {
    let processed;
    try {
      processed = await processPhoto(file);
    } catch (_) {
      toast(t('errorRead'));
      return;
    }
    const picture = {
      takenAt: new Date().toISOString(),
      width: processed.width,
      height: processed.height,
      size: processed.size,
      crc: processed.crc,
    };
    try {
      await work(picture, processed);
    } catch (error) {
      toast(error && error.name === 'QuotaExceededError' ? t('errorFull') : t('errorSave'));
      return;
    }
    state.backup = null;
    navigator.storage?.persist?.().catch(() => {});
  } finally {
    state.busy = false;
    render();
  }
}

function captureTree(event, tree) {
  return withTreePicture(event, async (picture, processed) => {
    await store.putTreeWithPicture({ ...tree, photo: picture, exportedAt: null }, processed.blob, processed.thumb);
    forgetThumb(tree.id);
  });
}

function cameraButton(label, className, onchange) {
  return h('label', { class: `button ${className}${state.busy ? ' is-busy' : ''}`, 'aria-disabled': state.busy ? 'true' : null },
    h('span', {}, state.busy ? t('saving') : label),
    h('input', { type: 'file', accept: 'image/*', capture: 'environment', disabled: state.busy, onchange }));
}

function photoGrid(photos, name) {
  return h('ul', { class: 'grid' }, photos.map((photo) => h('li', {},
    h('a', { href: `#/photo/${photo.id}`, 'aria-label': `${name}, ${t('apple', { n: photo.appleNo })}, ${t(`view_${photo.view}`)}` },
      thumbImage(photo, ''),
      photo.warnings.length > 0 && h('span', { class: 'flag', 'aria-hidden': 'true' }, '!')))));
}

async function renderVariety(id) {
  const variety = await store.getVariety(id);
  if (!variety) return missingScreen();
  const [all, trees] = await Promise.all([store.photosOf(id), store.treesOf(id)]);
  const photos = all.sort((a, b) => b.takenAt.localeCompare(a.takenAt));
  trees.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const today = localDay();
  const summary = summarize(photos);
  const tip = advice(summary, today);
  const tree = currentTree(variety, trees);
  const shot = { ...nextShot(variety, photos, today), treeId: tree?.id ?? null };
  const todays = photos.filter((photo) => photo.day === today);

  const treePrompt = !trees.length && !variety.treeLater && h('section', { class: 'prompt' },
    h('strong', {}, t('treePromptTitle')),
    h('p', {}, t('treePromptLead')),
    h('div', { class: 'notice-actions' },
      h('a', { class: 'small primary', href: `#/addtree/${id}` }, t('addTreeButton')),
      h('button', {
        class: 'small',
        type: 'button',
        onclick: async () => { await store.putVariety({ ...variety, treeLater: true }); render(); },
      }, t('dismiss'))));
  const chooseTree = async (treeId) => {
    await store.putVariety({ ...variety, currentTreeId: treeId });
    render();
  };

  const lastPhoto = state.last?.varietyId === id ? todays.find((photo) => photo.id === state.last.id) : null;
  // With a problem, the problem is the headline: "Photo saved" first read as all being well.
  const warned = lastPhoto?.warnings.length > 0;
  const feedback = lastPhoto && h('section', { class: `feedback${warned ? ' warn' : ''}`, role: warned ? 'alert' : null },
    thumbImage(lastPhoto, ''),
    h('div', { class: 'feedback-text' },
      h('strong', {}, warned ? t('retakeTitle') : t('savedShot')),
      warned && h('p', {}, lastPhoto.warnings.map((key) => t(`warn_${key}`)).join(' ')),
      warned && h('p', { class: 'feedback-kept' }, t('keptMeanwhile'))),
    h('label', { class: `small${warned ? ' primary' : ''}` },
      t('retake'),
      h('input', {
        type: 'file', accept: 'image/*', capture: 'environment', disabled: state.busy,
        onchange: (event) => capture(event, variety, { apple: lastPhoto.appleNo, view: lastPhoto.view, treeId: lastPhoto.treeId }, lastPhoto),
      })));

  const selector = h('div', { class: 'views', role: 'group', 'aria-label': t('chooseView') }, VIEWS.map((name) => h('button', {
    type: 'button',
    class: 'view-choice',
    'aria-pressed': String(name === shot.view),
    onclick: () => { state.viewChoice = { varietyId: id, view: name }; render(); },
  }, viewIcon(name), h('span', {}, t(`view_${name}`)))));

  const nextApple = async () => {
    const last = todays[0];
    if (!last) return;
    await store.putVariety({ ...variety, newAppleAfter: last.id });
    state.viewChoice = null;
    render();
  };

  const renameField = h('input', { id: 'rename', type: 'text', value: variety.name, autocapitalize: 'words' });
  const rename = async (event) => {
    event.preventDefault();
    const name = renameField.value.trim().replace(/\s+/g, ' ');
    if (!store.nameKey(name) || name === variety.name) return;
    const others = (await store.listVarieties()).filter((other) => other.id !== id);
    if (others.some((other) => store.nameKey(other.name) === store.nameKey(name))) { toast(t('nameTaken')); return; }
    await store.putVariety({ ...variety, name });
    state.backup = null;
    toast(t('renamed'));
    render();
  };
  const removeVariety = async () => {
    if (!await confirmAction(t('deleteVarietyAsk', { name: variety.name, photos: photosText(photos.length) }))) return;
    await store.deleteVariety(id);
    photos.forEach((photo) => forgetThumb(photo.id));
    state.backup = null;
    location.hash = '#/';
  };

  return [
    h('h1', { class: 'variety-title' }, variety.name),
    h('p', { class: `advice${tip.ok ? ' ok' : ''}` }, tip.text),
    meter(summary.progress),
    treePrompt,
    feedback,
    h('section', { class: 'shot' },
      h('p', { class: 'shot-apple' }, t('apple', { n: shot.apple })),
      h('p', { class: 'shot-hint' }, t(`hint_${shot.view}`)),
      trees.length > 0 && treePicker(trees, tree, chooseTree),
      selector),
    (trees.length > 0 || variety.treeLater) && h('h2', {}, t('treesTitle')),
    (trees.length > 0 || variety.treeLater) && treeTiles(trees, photos, id),
    dayGroups(photos, summary.days, today, variety.name),
    h('details', { class: 'fold' },
      h('summary', {}, t('tipsTitle')),
      h('ul', { class: 'tips' }, ['tip1', 'tip2', 'tip3', 'tip4'].map((key) => h('li', {}, t(key))))),
    h('details', { class: 'fold' },
      h('summary', {}, t('manage')),
      h('form', { class: 'manage', onsubmit: rename },
        h('label', { class: 'field-label', for: 'rename' }, t('renameLabel')),
        renameField,
        h('button', { class: 'button', type: 'submit' }, t('rename')),
        h('button', { class: 'button danger-outline', type: 'button', onclick: removeVariety }, t('deleteVariety')))),
    h('div', { class: 'dock dock-camera' },
      h('button', { class: 'button next-apple', type: 'button', disabled: !shot.hasPhotoOfApple || state.busy, onclick: nextApple }, t('nextApple')),
      cameraButton(t('take'), 'primary take', (event) => capture(event, variety, shot, null))),
  ];
}

async function renderPhoto(id) {
  const photo = await store.getPhoto(id);
  if (!photo) return missingScreen();
  const [variety, trees, blob] = await Promise.all([store.getVariety(photo.varietyId), store.treesOf(photo.varietyId), store.getImage(id)]);
  if (!variety) return missingScreen();
  trees.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const tree = trees.find((item) => item.id === photo.treeId) ?? null;
  if (state.fullUrl) URL.revokeObjectURL(state.fullUrl);
  state.fullUrl = blob ? URL.createObjectURL(blob) : null;
  const moveTo = async (treeId) => {
    await store.putPhoto({ ...photo, treeId: treeId || null });
    render();
  };
  const remove = async () => {
    if (!await confirmAction(t('deletePhotoAsk'))) return;
    await store.deletePhoto(id);
    forgetThumb(id);
    if (state.last?.id === id) state.last = null;
    state.backup = null;
    toast(t('deleted'));
    location.replace(`#/variety/${photo.varietyId}`);
  };
  return [
    h('h1', { class: 'variety-title' }, variety.name),
    h('p', { class: 'lead' }, t('photoMeta', { day: showDay(photo.day, true), apple: photo.appleNo, view: t(`view_${photo.view}`) })),
    state.fullUrl && h('img', { class: 'full', src: state.fullUrl, alt: variety.name }),
    photo.warnings.length > 0 && h('p', { class: 'goal' }, photo.warnings.map((key) => t(`warn_${key}`)).join(' ')),
    trees.length > 0 && h('div', { class: 'photo-tree' }, treePicker(trees, tree, moveTo)),
    h('div', { class: 'actions' }, h('button', { class: 'button danger-outline', type: 'button', onclick: remove }, t('deletePhoto'))),
  ];
}

async function renderTree(id) {
  const tree = await store.getTree(id);
  if (!tree) return missingScreen();
  const [variety, all, blob] = await Promise.all([
    store.getVariety(tree.varietyId),
    store.photosOf(tree.varietyId),
    tree.photo ? store.getImage(id) : null,
  ]);
  if (!variety) return missingScreen();
  const photos = all.filter((photo) => photo.treeId === id).sort((a, b) => b.takenAt.localeCompare(a.takenAt));
  const { days } = summarize(all);
  if (state.fullUrl) URL.revokeObjectURL(state.fullUrl);
  state.fullUrl = blob ? URL.createObjectURL(blob) : null;

  const labelField = h('input', { id: 'tree-label', type: 'text', value: tree.label, maxLength: 60, autocapitalize: 'sentences' });
  const rename = async (event) => {
    event.preventDefault();
    const label = cleanName(labelField.value);
    if (!label || label === tree.label) return;
    await store.putTree({ ...tree, label });
    toast(t('treeRenamed'));
    render();
  };
  const remove = async () => {
    const ask = photos.length
      ? t('deleteTreeAsk', { name: tree.label, photos: photosText(photos.length) })
      : t('deleteTreeAskBare', { name: tree.label });
    if (!await confirmAction(ask)) return;
    await store.deleteTree(tree);
    forgetThumb(id);
    state.backup = null;
    toast(t('treeDeleted'));
    location.replace(`#/variety/${variety.id}`);
  };

  return [
    h('h1', { class: 'variety-title' }, tree.label),
    h('p', { class: 'lead' }, `${variety.name} · ${t('applesFromTree', { photos: photosText(photos.length) })}`),
    state.fullUrl
      ? h('img', { class: 'full', src: state.fullUrl, alt: t('treePictureAlt', { name: tree.label }) })
      : h('p', { class: 'caution' }, t('noTreePicture')),
    h('div', { class: 'actions' },
      cameraButton(tree.photo ? t('retakeTree') : t('takeTree'), tree.photo ? '' : 'primary', (event) => captureTree(event, tree))),
    photos.length ? dayGroups(photos, days, localDay(), variety.name) : h('p', { class: 'caution' }, t('noApplesFromTree')),
    h('details', { class: 'fold' },
      h('summary', {}, t('manageTree')),
      h('form', { class: 'manage', onsubmit: rename },
        h('label', { class: 'field-label', for: 'tree-label' }, t('treeNameLabel')),
        labelField,
        h('button', { class: 'button', type: 'submit' }, t('rename')),
        h('button', { class: 'button danger-outline', type: 'button', onclick: remove }, t('deleteTree')))),
  ];
}

async function renderAddTree(varietyId) {
  const variety = await store.getVariety(varietyId);
  if (!variety) return missingScreen();
  const [trees, photos] = await Promise.all([store.treesOf(varietyId), store.photosOf(varietyId)]);
  const fallback = t('treeDefault', { n: trees.length + 1 });
  // Kept in `state` so that what was typed survives the redraw while a photo is being saved.
  const draft = state.treeDraft?.varietyId === varietyId ? state.treeDraft : { varietyId, label: fallback, place: false };
  state.treeDraft = draft;
  const unplaced = photos.filter((photo) => !photo.treeId).length;

  const labelField = h('input', {
    id: 'tree-label', type: 'text', value: draft.label, maxLength: 60, autocapitalize: 'sentences',
    oninput: (event) => { draft.label = event.target.value; },
  });
  const newTree = () => ({
    id: store.newId(),
    varietyId,
    label: cleanName(draft.label) || fallback,
    createdAt: new Date().toISOString(),
    photo: null,
    exportedAt: null,
  });
  const finish = async (tree) => {
    if (draft.place && unplaced > 0) await store.placeUnplaced(varietyId, tree.id);
    const current = await store.getVariety(varietyId);
    if (current) await store.putVariety({ ...current, currentTreeId: tree.id });
    state.treeDraft = null;
    toast(t('treeAdded'));
    location.replace(`#/variety/${varietyId}`);
  };
  const withPhoto = (event) => withTreePicture(event, async (picture, processed) => {
    const tree = { ...newTree(), photo: picture };
    await store.putTreeWithPicture(tree, processed.blob, processed.thumb);
    await finish(tree);
  });
  const withoutPhoto = async () => {
    if (state.busy) return;
    const tree = newTree();
    try {
      await store.putTree(tree);
    } catch (_) {
      toast(t('errorSave'));
      return;
    }
    await finish(tree);
  };

  return [
    h('h1', {}, t('addTreeTitle')),
    h('p', { class: 'lead' }, t('addTreeLead', { name: variety.name })),
    h('label', { class: 'field-label', for: 'tree-label' }, t('treeNameLabel')),
    labelField,
    unplaced > 0 && h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: draft.place, onchange: (event) => { draft.place = event.target.checked; } }),
      h('span', {}, t(trees.length ? 'placeUnplaced' : 'placeExisting', { photos: photosText(unplaced) }))),
    h('div', { class: 'actions' },
      cameraButton(t('takeTree'), 'primary', withPhoto),
      h('button', { class: 'button', type: 'button', disabled: state.busy, onclick: withoutPhoto }, t('addWithoutPhoto'))),
  ];
}

function saveFile(file, share) {
  const zip = new File([file.blob], file.name, { type: 'application/zip' });
  const done = () => { file.sent = true; render(); };
  if (share) {
    navigator.share({ files: [zip], title: file.name }).then(done).catch(() => {});
    return;
  }
  const url = URL.createObjectURL(zip);
  const link = h('a', { href: url, download: file.name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120000);
  done();
}

async function renderBackup() {
  const [photos, varieties, trees, estimate, persisted] = await Promise.all([
    store.listPhotos(),
    store.listVarieties(),
    store.listTrees(),
    navigator.storage?.estimate?.().catch(() => null) ?? null,
    navigator.storage?.persisted?.().catch(() => false) ?? false,
  ]);
  // Tree photos are backed up with the apple photos and counted with them.
  const pictured = trees.filter((tree) => tree.photo);
  const pending = photos.filter((photo) => !photo.exportedAt);
  const pendingTrees = pictured.filter((tree) => !tree.exportedAt);
  const chosen = state.includeAll ? photos : pending;
  const chosenTrees = state.includeAll ? pictured : pendingTrees;
  const total = chosen.length + chosenTrees.length;
  const used = photos.reduce((sum, photo) => sum + photo.size, 0) + pictured.reduce((sum, tree) => sum + tree.photo.size, 0);
  const prepare = async () => {
    state.preparing = true;
    render();
    try {
      state.backup = await buildExport({ chosen, chosenTrees, allPhotos: photos, varieties, trees, getImage: store.getImage });
    } catch (_) {
      toast(t('errorExport'));
    } finally {
      state.preparing = false;
      render();
    }
  };
  const list = state.backup?.files ?? [];
  const canShare = (file) => {
    try {
      return Boolean(navigator.canShare?.({ files: [new File([file.blob], file.name, { type: 'application/zip' })] }));
    } catch (_) {
      return false;
    }
  };
  return [
    h('h1', {}, t('backupTitle')),
    h('p', { class: 'lead' }, t('backupLead')),
    h('dl', { class: 'stats' },
      h('div', {}, h('dt', {}, t('statPhotos')), h('dd', {}, String(photos.length + pictured.length))),
      h('div', {}, h('dt', {}, t('statPending')), h('dd', {}, String(pending.length + pendingTrees.length))),
      h('div', {}, h('dt', {}, t('statSpace')), h('dd', {}, showSize(used || (estimate?.usage ?? 0))))),
    h('p', { class: persisted ? 'protected yes' : 'protected' }, persisted ? t('protectedYes') : t('protectedNo')),
    h('label', { class: 'check' },
      h('input', {
        type: 'checkbox',
        checked: state.includeAll,
        onchange: (event) => { state.includeAll = event.target.checked; state.backup = null; render(); },
      }),
      h('span', {}, t('includeAll'))),
    !list.length && h('div', { class: 'actions' },
      total
        ? h('button', { class: 'button primary', type: 'button', disabled: state.preparing, onclick: prepare },
          state.preparing ? t('preparing') : t('prepare', { photos: photosText(total) }))
        : h('p', { class: 'goal ok' }, t('nothingToSave'))),
    state.backup?.missing.length > 0 && h('p', { class: 'goal' }, t('missing', { n: state.backup.missing.length })),
    list.length > 0 && h('ul', { class: 'files' }, list.map((file, index) => h('li', { class: file.confirmed ? 'saved' : '' },
      h('div', { class: 'file-head' },
        h('strong', {}, t('fileLabel', { i: index + 1, n: list.length })),
        h('span', {}, t('fileMeta', { photos: photosText(file.count), size: showSize(file.size) }))),
      file.confirmed
        ? h('p', { class: 'goal ok' }, t('fileConfirmed'))
        : h('div', { class: 'file-actions' },
          h('button', { class: 'button primary', type: 'button', onclick: () => saveFile(file, false) }, t('download')),
          canShare(file) && h('button', { class: 'button', type: 'button', onclick: () => saveFile(file, true) }, t('share')),
          file.sent && h('button', {
            class: 'button',
            type: 'button',
            onclick: async () => {
              await store.markExported(file.ids, new Date().toISOString());
              file.confirmed = true;
              render();
            },
          }, t('confirmSaved')))))),
    list.length > 0 && h('p', { class: 'caution' }, t('afterSave')),
  ];
}

function missingScreen() {
  return [
    h('h1', {}, t('notFound')),
    h('div', { class: 'actions' }, h('a', { class: 'button', href: '#/' }, t('backHome'))),
  ];
}

function currentRoute() {
  const [, screen = '', id = ''] = location.hash.replace(/^#/, '').split('/');
  return { screen, id };
}

async function render() {
  const token = ++state.token;
  const { screen, id } = currentRoute();
  document.documentElement.lang = state.lang;
  document.title = t('appName');
  brand.textContent = t('appName');
  langButton.textContent = state.lang === 'fr' ? 'EN' : 'FR';
  backLink.hidden = !screen;
  backLink.setAttribute('aria-label', t('back'));
  backLink.textContent = '‹';
  const parent = screen === 'photo' ? (await store.getPhoto(id))?.varietyId
    : screen === 'tree' ? (await store.getTree(id))?.varietyId
      : screen === 'addtree' ? id : null;
  backLink.href = parent ? `#/variety/${parent}` : '#/';
  let nodes;
  if (screen === 'add') nodes = renderAdd();
  else if (screen === 'variety') nodes = await renderVariety(id);
  else if (screen === 'photo') nodes = await renderPhoto(id);
  else if (screen === 'tree') nodes = await renderTree(id);
  else if (screen === 'addtree') nodes = await renderAddTree(id);
  else if (screen === 'backup') nodes = await renderBackup();
  else nodes = await renderHome();
  if (token !== state.token) return;
  const open = [...view.querySelectorAll('details')].map((item) => item.open);
  const scroll = window.scrollY;
  view.replaceChildren(...nodes.flat(3).filter(Boolean));
  view.querySelectorAll('details').forEach((item, index) => { item.open = Boolean(open[index]); });
  window.scrollTo(0, render.routeChanged ? 0 : scroll);
  render.routeChanged = false;
}

window.addEventListener('hashchange', () => {
  render.routeChanged = true;
  state.viewChoice = null;
  state.treeDraft = null;
  render();
});
langButton.addEventListener('click', () => {
  state.lang = state.lang === 'fr' ? 'en' : 'fr';
  try { localStorage.setItem('lang', state.lang); } catch (_) { /* optional */ }
  render();
});
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  state.installPrompt = event;
  render();
});
window.addEventListener('appinstalled', () => {
  state.installPrompt = null;
  render();
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
render();
