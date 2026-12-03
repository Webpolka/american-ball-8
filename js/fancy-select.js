/**
 * fancy-select.js — кастомные dropdown-селекты для настроек (только десктоп).
 *
 * Заменяет ВИД нативных селектов #set-quality и #set-aim на премиальные
 * dropdown'ы в стиле интерфейса, не дублируя бизнес-логику: нативный <select>
 * остаётся в DOM и продолжает быть единственным источником значения.
 * Кастомный виджет читает option'ы из селекта и при выборе выставляет
 * select.value + dispatch('change') — существующие обработчики в ui.js
 * (onchange → storage.saveSettings) работают без изменений.
 *
 * Когда включать:
 *   - только desktop: (hover: hover) and (pointer: fine);
 *   - никогда в нативном окружении Capacitor (window.Capacitor.isNativePlatform).
 * Переключение автоматическое: подписка на change у media query — на тач- и
 * мобильных устройствах остаётся нативный селект, виджет снимается.
 *
 * Поведение: клик по триггеру — открыть/закрыть; стрелки/Enter/Escape/Home/End;
 * клик вне — закрыть; список позиционируется fixed к viewport (хостится в body,
 * поэтому не обрезается оверлеями) и переворачивается вверх, если снизу мало
 * места; метки берутся из локализованных option'ов (обновляются на смену языка).
 */

const MQ_DESKTOP = '(hover: hover) and (pointer: fine)';
const SELECTORS = ['#set-quality', '#set-aim'];
const CLOSE_MS = 170;           // согласовано с transition в css (fs-list)
const VIEWPORT_MARGIN = 8;
const LIST_GAP = 6;

const CARET_SVG =
  '<svg class="fs-caret" viewBox="0 0 24 24" aria-hidden="true">' +
  '<path d="M7 10l5 5 5-5" fill="none" stroke="currentColor" stroke-width="2" ' +
  'stroke-linecap="round" stroke-linejoin="round"/></svg>';

const state = {
  mq: null,
  widgets: new Map(), // HTMLSelectElement -> widget
};

function isBrowser() {
  return typeof document !== 'undefined' && typeof window !== 'undefined';
}

function isNativeApp() {
  try { return Boolean(window.Capacitor?.isNativePlatform?.()); }
  catch { return false; }
}

function shouldEnhance() {
  return Boolean(state.mq?.matches) && !isNativeApp();
}

/* ── Виджет ─────────────────────────────────────────────────────────────── */

function createWidget(select) {
  const wrap = document.createElement('span');
  wrap.className = 'fancy-select';

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'fs-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.innerHTML = `<span class="fs-value"></span>${CARET_SVG}`;

  const list = document.createElement('ul');
  list.className = 'fs-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('tabindex', '-1');

  const options = [...select.options].map((opt) => {
    const li = document.createElement('li');
    li.className = 'fs-option';
    li.setAttribute('role', 'option');
    li.setAttribute('tabindex', '-1');
    li.dataset.value = opt.value;
    li.textContent = opt.text;
    list.appendChild(li);
    return li;
  });

  select.parentNode.insertBefore(wrap, select);
  wrap.append(trigger, select); // нативный селект прячется CSS-ом внутри wrap
  select.classList.add('fs-native');
  select.tabIndex = -1;

  const w = {
    select, wrap, trigger, list, options,
    open: false,
    activeIndex: -1,
    closeTimer: 0,
    valueDesc: null,
    handlers: {},
  };

  /* Значение селекта — единственный источник истины. Перехватываем запись
     select.value на уровне экземпляра (loadSettingsForm присваивает напрямую,
     без события), чтобы метка триггера всегда показывала актуальное значение. */
  const desc = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(select), 'value');
  if (desc && desc.set) {
    w.valueDesc = desc;
    Object.defineProperty(select, 'value', {
      get() { return desc.get.call(select); },
      set(v) { desc.set.call(select, v); sync(w); },
      configurable: true,
    });
  }

  const onTriggerClick = () => { w.open ? close(w) : open(w); };
  const onTriggerKeydown = (e) => {
    if (w.open) {
      if (e.key === 'Escape') { e.preventDefault(); close(w); return; }
      if (e.key === 'Tab') { close(w, { refocus: false }); return; }
      return; // пока список в фокусе — клавиатуру обрабатывает listKeydown
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp'
      || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      open(w);
    }
  };
  const onListKeydown = (e) => {
    if (!w.open) return;
    const n = w.options.length;
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); setActive(w, (w.activeIndex + 1 + n) % n); break;
      case 'ArrowUp': e.preventDefault(); setActive(w, (w.activeIndex - 1 + n) % n); break;
      case 'Home': e.preventDefault(); setActive(w, 0); break;
      case 'End': e.preventDefault(); setActive(w, n - 1); break;
      case 'Enter': case ' ': e.preventDefault(); pick(w, w.activeIndex); break;
      case 'Escape': e.preventDefault(); close(w); break;
      case 'Tab': close(w, { refocus: false }); break;
      default: break;
    }
  };
  const onOptionClick = (e) => {
    const li = e.target.closest('.fs-option');
    if (!li) return;
    pick(w, w.options.indexOf(li));
  };
  const onDocPointerDown = (e) => {
    if (!w.open) return;
    if (w.wrap.contains(e.target) || w.list.contains(e.target)) return;
    close(w, { refocus: false });
  };
  const onReposition = () => { if (w.open) position(w); };

  trigger.addEventListener('click', onTriggerClick);
  trigger.addEventListener('keydown', onTriggerKeydown);
  list.addEventListener('keydown', onListKeydown);
  list.addEventListener('click', onOptionClick);
  document.addEventListener('pointerdown', onDocPointerDown, true);
  window.addEventListener('scroll', onReposition, true);
  window.addEventListener('resize', onReposition);

  w.handlers = { onTriggerClick, onTriggerKeydown, onListKeydown, onOptionClick, onDocPointerDown, onReposition };

  sync(w);
  return w;
}

/** Обновить метку триггера и состояние option'ов из нативного селекта. */
function sync(w) {
  const sel = w.select;
  const idx = Math.max(0, sel.selectedIndex);
  w.trigger.querySelector('.fs-value').textContent = sel.options[idx]?.text ?? '';
  w.options.forEach((li, i) => {
    const selected = i === idx;
    li.classList.toggle('selected', selected);
    li.setAttribute('aria-selected', String(selected));
  });
  if (w.open) position(w);
}

function setActive(w, index) {
  if (index < 0 || index >= w.options.length) return;
  w.activeIndex = index;
  w.options.forEach((li, i) => li.classList.toggle('active', i === index));
  w.options[index]?.focus();
}

function open(w) {
  if (w.open) return;
  clearTimeout(w.closeTimer);
  // Список живёт в body: никакие overflow/backdrop-filter оверлеев его не режут.
  w.list.classList.remove('closing');
  if (w.list.parentNode !== document.body) document.body.appendChild(w.list);
  w.open = true;
  w.wrap.classList.add('open');
  w.trigger.setAttribute('aria-expanded', 'true');
  w.list.setAttribute('aria-label', labelOf(w.select));
  sync(w); // метка и подсветка выбранного — на случай внешних изменений
  setActive(w, Math.max(0, w.select.selectedIndex));
  position(w);
  // Старт анимации: сначала скрытое состояние, затем класс open.
  requestAnimationFrame(() => w.list.classList.add('open'));
}

function close(w, { refocus = true } = {}) {
  if (!w.open) return;
  w.open = false;
  w.wrap.classList.remove('open');
  w.trigger.setAttribute('aria-expanded', 'false');
  w.list.classList.remove('open');
  w.list.classList.add('closing');
  w.closeTimer = setTimeout(() => {
    w.list.classList.remove('closing');
    if (!w.open && w.list.parentNode === document.body) {
      w.wrap.appendChild(w.list);
      w.list.style.left = w.list.style.top = '';
      w.list.style.maxHeight = w.list.style.minWidth = '';
    }
  }, CLOSE_MS);
  if (refocus) w.trigger.focus();
}

function pick(w, index) {
  if (index < 0 || index >= w.options.length) return;
  const value = w.options[index].dataset.value;
  if (w.select.value !== value) {
    w.select.value = value;               // наш setter → sync(w)
    w.select.dispatchEvent(new Event('change')); // существующая логика ui.js
  } else {
    sync(w);
  }
  close(w);
}

/** Метка настройки (для aria-label) — текст локализованного <label>. */
function labelOf(select) {
  return select.closest('label')?.querySelector('[data-i18n]')?.textContent?.trim()
    ?? select.id;
}

/** Позиционирование fixed-списка к viewport: правый край по триггеру,
    с клампом в экран; при нехватке места снизу — переворот вверх. */
function position(w) {
  const list = w.list;
  const r = w.trigger.getBoundingClientRect();
  list.style.visibility = 'hidden';
  list.style.maxHeight = '';
  const margin = VIEWPORT_MARGIN;
  const vh = window.innerHeight;
  const spaceBelow = vh - r.bottom - margin - LIST_GAP;
  const spaceAbove = r.top - margin - LIST_GAP;
  const maxH = Math.max(120, Math.min(300, Math.max(spaceBelow, spaceAbove)));
  list.style.maxHeight = `${maxH}px`;
  const lh = Math.min(list.scrollHeight, maxH);
  const openUp = spaceBelow < lh && spaceAbove > spaceBelow;
  const top = openUp ? Math.max(margin, r.top - LIST_GAP - lh) : r.bottom + LIST_GAP;
  const width = Math.max(list.offsetWidth, r.width);
  list.style.minWidth = `${Math.round(r.width)}px`;
  let left = r.right - width;                       // правый край по триггеру
  left = Math.min(Math.max(margin, left), window.innerWidth - margin - width);
  list.style.left = `${Math.round(left)}px`;
  list.style.top = `${Math.round(top)}px`;
  list.style.visibility = '';
}

function destroyWidget(w) {
  close(w, { refocus: false });
  clearTimeout(w.closeTimer);
  if (w.list.parentNode === document.body) w.list.remove();
  const { select } = w;
  const h = w.handlers;
  w.trigger.removeEventListener('click', h.onTriggerClick);
  w.trigger.removeEventListener('keydown', h.onTriggerKeydown);
  w.list.removeEventListener('keydown', h.onListKeydown);
  w.list.removeEventListener('click', h.onOptionClick);
  document.removeEventListener('pointerdown', h.onDocPointerDown, true);
  window.removeEventListener('scroll', h.onReposition, true);
  window.removeEventListener('resize', h.onReposition);
  if (w.valueDesc) delete select.value; // вернуть прототипный аксессор
  const wrap = w.wrap;
  wrap.parentNode.insertBefore(select, wrap);
  wrap.remove();
  select.classList.remove('fs-native');
  select.tabIndex = 0;
}

/* ── Публичный API ──────────────────────────────────────────────────────── */

/** Применить кастомный вид ко всем целевым селектам (desktop-only). */
function enhanceAll() {
  for (const sel of SELECTORS) {
    const select = document.querySelector(sel);
    if (select && !state.widgets.has(select)) {
      state.widgets.set(select, createWidget(select));
    }
  }
}

/** Вернуть всем селектам нативный вид (мобильные, Capacitor). */
function destroyAll() {
  for (const w of state.widgets.values()) destroyWidget(w);
  state.widgets.clear();
}

function refresh() {
  if (shouldEnhance()) enhanceAll();
  else destroyAll();
}

/**
 * Инициализация. Вызывается один раз из main.js после UI.init().
 * В небраузерном окружении (Node-тесты) — no-op.
 */
export function init() {
  if (!isBrowser() || state.mq) return;
  try {
    if (typeof window.matchMedia !== 'function'
      || typeof document.querySelector !== 'function') return;
    state.mq = window.matchMedia(MQ_DESKTOP);
    refresh();
    const onMqChange = () => refresh();
    if (state.mq.addEventListener) state.mq.addEventListener('change', onMqChange);
    else if (state.mq.addListener) state.mq.addListener(onMqChange); // старые Safari
  } catch {
    // нестандартное окружение — селекты остаются нативными
  }
}

/** Подписка на смену языка из main.js (ui.js уже перерисовал option'ы). */
export function onLanguageChanged() {
  if (!isBrowser()) return;
  for (const w of state.widgets.values()) sync(w);
}

export default { init, onLanguageChanged };
