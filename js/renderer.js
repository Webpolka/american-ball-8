/**
 * renderer.js — весь рендер на Canvas 2D.
 *
 * Visual Polish (этап 2.5): процедурные текстуры, объёмные борта и лузы,
 * глянцевые шары с блеском и тенями, атмосферный фон, читаемое прицеливание.
 *
 * Производительность: статика (фон, стол, спрайты шаров) кэшируется в
 * offscreen-canvas; в кадре — только drawImage и динамические элементы.
 * Кэш перестраивается при смене уровня или изменении DPR.
 * API и игровая механика не изменялись (только отрисовка).
 */

import { Storage } from './storage.js';
import { computeAimPath } from './aim.js';
import { EIGHTBALL_TABLE } from './eightball/table.js';
import { t } from './i18n.js';

/** Локализованное название лузы по индексу (0–5, порядок EIGHTBALL_TABLE). */
const pocketName = (i) => t(`rules.pocket${i}`);

const DW = 1280; // дизайн-ширина
const DH = 720;  // дизайн-высота

// Игровой вид: bbox всех столов (200..1080 × 100..620) + запас под корпус
// бортов (18px от линии) и небольшой зазор. Сцена масштабируется по этой
// области — меньше пустых полей, стол крупнее, пропорции неизменны.
const GAME_VIEW = { x: 160, y: 70, w: 960, h: 580 };

/** Дескриптор стола для задника меню (уровней больше нет — один стол
 *  American 8-Ball). Формат совместим с ensureCaches/buildTable. */
const MENU_TABLE = { name: 'menu', table: EIGHTBALL_TABLE };

/** Детерминированный ГПСЧ для процедурных текстур (без мерцания при ребилде). */
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pathPolygon(ctx, points) {
  ctx.beginPath();
  points.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
  ctx.closePath();
}

/** Пересечение луча с окружностью; t — расстояние до ближней точки. */
// (геометрия прицеливания вынесена в js/aim.js)

// ────────────────────────── Оформление шаров American 8-Ball ──────────────────────────

// Классические цвета американского пула: 1 жёлтый, 2 синий, 3 красный,
// 4 фиолетовый, 5 оранжевый, 6 зелёный, 7 бордовый; 8-я — чёрная.
export const EB_PALETTE = [
  '#ffce3a', '#2255d6', '#e03131', '#7048c8', '#f76707', '#2f9e44', '#9c2b2b',
];

/**
 * Стиль шара 8-Ball по номеру (чистая функция для тестов):
 *   { type: 'solid',  base } — сплошные 1–7;
 *   { type: 'eight',  base } — восьмёрка;
 *   { type: 'stripe', base } — полосатые 9–15 (полоса наследует цвет 1–7);
 *   null — биток/неизвестный номер (обрабатывает вызывающий код).
 */
export function ballStyle8(num) {
  if (num >= 1 && num <= 7) return { type: 'solid', base: EB_PALETTE[num - 1] };
  if (num === 8) return { type: 'eight', base: '#171921' };
  if (num >= 9 && num <= 15) return { type: 'stripe', base: EB_PALETTE[num - 9] };
  return null;
}

const COARSE_POINTER = (typeof window !== 'undefined' && window.matchMedia)
  ? window.matchMedia('(pointer: coarse)').matches : false;

export const Renderer = {
  canvas: null,
  ctx: null,
  dpr: 1,
  // Вид: canvas занимает всё окно; игровая сцена 1280×720 — по центру
  // с масштабом scale (фон рисуется на весь canvas).
  view: { cw: DW, ch: DH, scale: 1, offX: 0, offY: 0 },
  bgCache: null,
  tableCache: null,
  tableKey: null,
  ballSprites: new Map(),

  init(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
  },

  /** Пересчёт вида под размер окна (вызывается из main.js при resize).
   *  topInset / bottomInset — высоты, зарезервированные под панели HUD
   *  (сверху) и подсказок управления (снизу): стол целиком помещается
   *  между ними, по остатку высоты выбирается масштаб, остаток ширины
   *  делится поровну сверху и снизу. */
  resize(cw, ch, topInset = 0, bottomInset = 0, vAlign = 'center') {
    const availH = Math.max(120, ch - topInset - bottomInset);
    const scale = Math.min(cw / GAME_VIEW.w, availH / GAME_VIEW.h);
    // vAlign 'end': сцена прижимается к нижней границе доступной полосы
    // (мобильный landscape — стол практически до нижнего края экрана);
    // 'center' — прежнее поведение (десктоп)
    const extra = Math.max(0, availH - GAME_VIEW.h * scale);
    const padTop = vAlign === 'end' ? extra : extra / 2;
    this.view = {
      cw, ch, scale,
      offX: (cw - GAME_VIEW.w * scale) / 2 - GAME_VIEW.x * scale,
      offY: topInset + padTop - GAME_VIEW.y * scale,
    };
  },

  /** Пересчёт координат окна в дизайн-пространство (для input.js). */
  clientToDesign(clientX, clientY) {
    const v = this.view;
    return {
      x: (clientX - v.offX) / v.scale,
      y: (clientY - v.offY) / v.scale,
    };
  },

  /** Сброс кэша (вызывается из main.js при изменении размера/DPR). */
  invalidate() {
    this.bgCache = null;
    this.tableCache = null;
    this.tableKey = null;
    this.ballSprites.clear();
  },

  makeLayer(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  },

  // ---------- ФОН: космос на весь canvas (кэш) ----------
  buildBackground() {
    const s = this.dpr;
    const v = this.view;
    const W = v.cw, H = v.ch;
    const km = Math.max(W / DW, H / DH); // масштаб декораций
    const c = this.makeLayer(W * s, H * s);
    const x = c.getContext('2d');
    x.scale(s, s);

    // Глубокий космос
    const base = x.createLinearGradient(0, 0, W * 0.3, H);
    base.addColorStop(0, '#0b1230');
    base.addColorStop(0.5, '#080d20');
    base.addColorStop(1, '#05070f');
    x.fillStyle = base;
    x.fillRect(0, 0, W, H);

    // Туманности
    const nebula = (cx, cy, r, color) => {
      const g = x.createRadialGradient(cx, cy, 0, cx, cy, r);
      g.addColorStop(0, color);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      x.fillStyle = g;
      x.fillRect(cx - r, cy - r, r * 2, r * 2);
    };
    nebula(180 * km, 120 * km, 420 * km, 'rgba(84, 58, 160, 0.20)');
    nebula(1120 * km, 620 * km, 480 * km, 'rgba(20, 110, 140, 0.16)');
    nebula(1000 * km, 80 * km, 300 * km, 'rgba(150, 60, 120, 0.10)');
    // боковые сгущения: левый-низ и правый-верх, мягкие и ненавязчивые
    nebula(90 * km, 600 * km, 360 * km, 'rgba(38, 78, 150, 0.14)');
    nebula(1200 * km, 160 * km, 330 * km, 'rgba(60, 44, 130, 0.13)');
    nebula(W / 2, 700 * km, 420 * km, 'rgba(10, 70, 100, 0.10)');

    // Звёзды (детерминированные) — по всему экрану.
    // Приглушённая статичная подложка: далёкий фон, по которому движется
    // живой слой (_renderStarfield). Раньше эти звёзды были ярче живых
    // (0.15–0.85) и визуально маскировали анимацию — глаз видел только
    // неподвижное поле. Держим их заметно слабее живых звёзд.
    // ВРЕМЕННЫЙ диагностический режим: статичная подложка отключается,
    // чтобы видеть только живой слой.
    if (!this._starsDebugOn()) {
      const rnd = mulberry32(20250101);
      for (let i = 0; i < 170; i++) {
        const sx = rnd() * W, sy = rnd() * H;
        const size = 0.5 + rnd() * 1.4;
        const a = 0.07 + rnd() * 0.28;
        x.fillStyle = `rgba(215, 228, 255, ${a.toFixed(2)})`;
        x.beginPath();
        x.arc(sx, sy, size, 0, Math.PI * 2);
        x.fill();
        if (rnd() > 0.94) { // редкий блик-крест
          x.strokeStyle = `rgba(215, 228, 255, ${(a * 0.5).toFixed(2)})`;
          x.lineWidth = 1;
          x.beginPath();
          x.moveTo(sx - 5, sy); x.lineTo(sx + 5, sy);
          x.moveTo(sx, sy - 5); x.lineTo(sx, sy + 5);
          x.stroke();
        }
      }
    }

    // Виньетка
    const R = Math.min(W, H);
    const vig = x.createRadialGradient(W / 2, H / 2, R * 0.45, W / 2, H / 2, R * 0.95);
    vig.addColorStop(0, 'rgba(0,0,0,0)');
    vig.addColorStop(1, 'rgba(0,0,12,0.55)');
    x.fillStyle = vig;
    x.fillRect(0, 0, W, H);

    return c;
  },

  // ---------- СТОЛ (кэш на уровень) ----------
  buildTable(level) {
    const s = this.dpr;
    const c = this.makeLayer(DW * s, DH * s);
    const x = c.getContext('2d');
    x.scale(s, s);
    // Единая геометрия с физикой: контур бортов с устьями луз (или легаси-прямоугольник)
    const pts = level.table.cushions ?? level.table.points;

    // Падающая тень стола
    x.save();
    x.shadowColor = 'rgba(0, 0, 10, 0.8)';
    x.shadowBlur = 48;
    x.shadowOffsetY = 18;
    pathPolygon(x, pts);
    x.fillStyle = '#0e2f3d';
    x.fill();
    x.restore();

    // Сукно: база + крупная фактура + выраженное освещение
    x.save();
    pathPolygon(x, pts);
    x.clip();
    x.fillStyle = '#0e3a4b';
    x.fillRect(0, 0, DW, DH);

    // Низкочастотные пятна освещённости сукна (мягкие «подушки» ворса)
    const rndm = mulberry32(918273);
    for (let i = 0; i < 26; i++) {
      const mx = rndm() * DW, my = rndm() * DH;
      const mr = 90 + rndm() * 190;
      const bright = rndm() > 0.42;
      const blob = x.createRadialGradient(mx, my, 0, mx, my, mr);
      blob.addColorStop(0, bright ? 'rgba(120, 225, 250, 0.075)' : 'rgba(0, 10, 30, 0.10)');
      blob.addColorStop(1, 'rgba(0, 0, 0, 0)');
      x.fillStyle = blob;
      x.fillRect(mx - mr, my - mr, mr * 2, mr * 2);
    }

    // Направленный ворс: короткие диагональные штрихи — видимая фактура
    const rnd2 = mulberry32(424242);
    for (let i = 0; i < 2600; i++) {
      const gx = rnd2() * DW, gy = rnd2() * DH;
      const len = 3 + rnd2() * 7;
      const ang = -0.5 + (rnd2() - 0.5) * 0.5;
      const light = rnd2() > 0.5;
      x.strokeStyle = light
        ? `rgba(140, 230, 250, ${(0.030 + rnd2() * 0.050).toFixed(3)})`
        : `rgba(0, 12, 30, ${(0.040 + rnd2() * 0.070).toFixed(3)})`;
      x.lineWidth = 0.8 + rnd2() * 0.9;
      x.beginPath();
      x.moveTo(gx, gy);
      x.lineTo(gx + Math.cos(ang) * len, gy + Math.sin(ang) * len);
      x.stroke();
    }

    // Мелкое зерно поверх
    const rnd = mulberry32(777);
    for (let i = 0; i < 5200; i++) {
      const gx = rnd() * DW, gy = rnd() * DH;
      const light = rnd() > 0.5;
      x.fillStyle = light
        ? `rgba(120, 220, 240, ${(0.020 + rnd() * 0.045).toFixed(3)})`
        : `rgba(0, 10, 25, ${(0.030 + rnd() * 0.060).toFixed(3)})`;
      x.fillRect(gx, gy, 1.6, 1.6);
    }

    // Широкая диагональная полоса блеска (specular sheen по сукну)
    x.save();
    x.translate(DW / 2, DH / 2);
    x.rotate(-0.5);
    const band = x.createLinearGradient(-420, 0, 40, 0);
    band.addColorStop(0, 'rgba(170, 240, 255, 0)');
    band.addColorStop(0.5, 'rgba(170, 240, 255, 0.070)');
    band.addColorStop(1, 'rgba(170, 240, 255, 0)');
    x.fillStyle = band;
    x.fillRect(-420, -800, 460, 1600);
    x.restore();

    // Микроблёстки на сукне (текстура фетра)
    for (let i = 0; i < 260; i++) {
      const sx = rnd() * DW, sy = rnd() * DH;
      const a = 0.08 + rnd() * 0.22;
      x.fillStyle = `rgba(190, 240, 255, ${a.toFixed(3)})`;
      x.beginPath();
      x.arc(sx, sy, 0.7 + rnd() * 1.0, 0, Math.PI * 2);
      x.fill();
    }

    // «Лампа» над столом: сильный холодный прожектор + тёплая подсветка
    const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
    const cy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
    const light = x.createRadialGradient(cx, cy - 30, 30, cx, cy, 560);
    light.addColorStop(0, 'rgba(150, 235, 255, 0.30)');
    light.addColorStop(0.45, 'rgba(140, 230, 255, 0.09)');
    light.addColorStop(1, 'rgba(0, 6, 22, 0.52)');
    x.fillStyle = light;
    x.fillRect(0, 0, DW, DH);
    const halo = x.createRadialGradient(cx - 180, cy - 120, 10, cx - 180, cy - 120, 440);
    halo.addColorStop(0, 'rgba(255, 244, 220, 0.10)');
    halo.addColorStop(1, 'rgba(255, 244, 220, 0)');
    x.fillStyle = halo;
    x.fillRect(0, 0, DW, DH);

    // Мягкая внутренняя тень у бортов (ambient occlusion контура)
    x.save();
    pathPolygon(x, pts);
    x.shadowColor = 'rgba(0, 6, 16, 0.7)';
    x.shadowBlur = 30;
    x.shadowOffsetX = 0;
    x.shadowOffsetY = 0;
    x.strokeStyle = 'rgba(0, 6, 16, 0.6)';
    x.lineWidth = 26;
    x.stroke();
    x.stroke(); // двойной проход — глубже к кромке
    x.restore();
    x.restore();

    // --- Борта: металл + амортизатор + неон ---
    // Внешний металлический корпус
    pathPolygon(x, pts);
    x.lineJoin = 'round';
    x.strokeStyle = '#0d1324';
    x.lineWidth = 36;
    x.stroke();
    // Тёмная «щель»-разделитель между корпусом и амортизатором (глубина)
    pathPolygon(x, pts);
    x.strokeStyle = 'rgba(2, 5, 12, 0.9)';
    x.lineWidth = 19;
    x.stroke();
    // Металл: вертикальный градиент + перламутровый диагональный отлив
    const railGrad = x.createLinearGradient(0, 100, 0, 620);
    railGrad.addColorStop(0, '#6b7aa8');
    railGrad.addColorStop(0.26, '#3d4a75');
    railGrad.addColorStop(0.5, '#2b3557');
    railGrad.addColorStop(0.74, '#414c74');
    railGrad.addColorStop(1, '#5a6590');
    x.strokeStyle = railGrad;
    x.lineWidth = 30;
    x.stroke();
    const sheen = x.createLinearGradient(0, 0, DW, DH);
    sheen.addColorStop(0.0, 'rgba(200, 222, 255, 0.26)');
    sheen.addColorStop(0.35, 'rgba(200, 222, 255, 0.0)');
    sheen.addColorStop(0.6, 'rgba(120, 180, 255, 0.0)');
    sheen.addColorStop(1, 'rgba(180, 210, 255, 0.20)');
    x.strokeStyle = sheen;
    x.lineWidth = 30;
    x.stroke();
    // Блик верхней кромки
    x.save();
    x.translate(-1.5, -3);
    const hl = x.createLinearGradient(0, 100, 0, 620);
    hl.addColorStop(0, 'rgba(225, 240, 255, 0.55)');
    hl.addColorStop(0.6, 'rgba(225, 240, 255, 0.12)');
    hl.addColorStop(1, 'rgba(225, 240, 255, 0.35)');
    x.strokeStyle = hl;
    x.lineWidth = 7;
    pathPolygon(x, pts);
    x.stroke();
    x.restore();
    // Нижняя кромка: отражённый свет от сукна
    x.save();
    x.translate(1.5, 3);
    const hl2 = x.createLinearGradient(0, 100, 0, 620);
    hl2.addColorStop(0, 'rgba(86, 232, 255, 0.08)');
    hl2.addColorStop(0.6, 'rgba(86, 232, 255, 0.16)');
    hl2.addColorStop(1, 'rgba(86, 232, 255, 0.32)');
    x.strokeStyle = hl2;
    x.lineWidth = 5;
    pathPolygon(x, pts);
    x.stroke();
    x.restore();
    // Внутренний амортизатор: градиент резины с бликом и тенью
    const cush = x.createLinearGradient(0, 100, 0, 620);
    cush.addColorStop(0, '#1d6a84');
    cush.addColorStop(0.45, '#0c2e42');
    cush.addColorStop(1, '#15536a');
    x.strokeStyle = cush;
    x.lineWidth = 12;
    x.stroke();
    // Блик по верху амортизатора
    x.save();
    x.translate(-1, -1.5);
    const cushHl = x.createLinearGradient(0, 100, 0, 620);
    cushHl.addColorStop(0, 'rgba(160, 235, 255, 0.30)');
    cushHl.addColorStop(0.6, 'rgba(160, 235, 255, 0.06)');
    cushHl.addColorStop(1, 'rgba(160, 235, 255, 0.18)');
    x.strokeStyle = cushHl;
    x.lineWidth = 2.5;
    pathPolygon(x, pts);
    x.stroke();
    x.restore();
    // Неон у кромки сукна: широкое мягкое свечение + яркое ядро
    x.save();
    x.shadowColor = 'rgba(86, 232, 255, 0.55)';
    x.shadowBlur = 14;
    x.strokeStyle = 'rgba(86, 232, 255, 0.20)';
    x.lineWidth = 3.2;
    pathPolygon(x, pts);
    x.stroke();
    x.restore();
    x.save();
    x.shadowColor = 'rgba(86, 232, 255, 0.9)';
    x.shadowBlur = 7;
    x.strokeStyle = 'rgba(120, 240, 255, 0.6)';
    x.lineWidth = 1.5;
    pathPolygon(x, pts);
    x.stroke();
    x.restore();

    // Металлические детали: болты в вершинах, маркеры на серединах бортов
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      this.drawBolt(x, a.x, a.y, 5.5);
      this.drawBolt(x, (a.x + b.x) / 2, (a.y + b.y) / 2, 3.5);
    }

    // Лузы: объёмные углубления с металлической губой
    for (const p of level.table.pockets) this.drawPocket(x, p);

    return c;
  },

  drawBolt(x, bx, by, r) {
    const g = x.createRadialGradient(bx - r * 0.4, by - r * 0.4, 0.5, bx, by, r);
    g.addColorStop(0, '#c9d4ec');
    g.addColorStop(0.5, '#7c89ab');
    g.addColorStop(1, '#2c3550');
    x.beginPath();
    x.arc(bx, by, r, 0, Math.PI * 2);
    x.fillStyle = g;
    x.fill();
    x.strokeStyle = 'rgba(10, 14, 28, 0.7)';
    x.lineWidth = 1;
    x.stroke();
  },

  drawPocket(x, p) {
    // Металлическое кольцо-губа
    const ring = x.createLinearGradient(p.x - p.r, p.y - p.r, p.x + p.r, p.y + p.r);
    ring.addColorStop(0, '#9aa7c7');
    ring.addColorStop(0.5, '#4a5674');
    ring.addColorStop(1, '#8d99b8');
    x.beginPath();
    x.arc(p.x, p.y, p.r + 4, 0, Math.PI * 2);
    x.strokeStyle = ring;
    x.lineWidth = 7;
    x.stroke();

    // Тёмное углубление
    const hole = x.createRadialGradient(p.x, p.y - p.r * 0.3, 1, p.x, p.y, p.r);
    hole.addColorStop(0, '#000000');
    hole.addColorStop(0.75, '#050b12');
    hole.addColorStop(1, '#10202e');
    x.beginPath();
    x.arc(p.x, p.y, p.r, 0, Math.PI * 2);
    x.fillStyle = hole;
    x.fill();

    // Внутренняя полутень у верхней кромки + слабый отблеск у нижней
    x.save();
    x.beginPath();
    x.arc(p.x, p.y, p.r, 0, Math.PI * 2);
    x.clip();
    x.strokeStyle = 'rgba(0, 0, 0, 0.55)';
    x.lineWidth = 4;
    x.beginPath();
    x.arc(p.x, p.y + 2, p.r - 2, Math.PI * 1.05, Math.PI * 1.95);
    x.stroke();
    x.strokeStyle = 'rgba(140, 210, 255, 0.10)';
    x.beginPath();
    x.arc(p.x, p.y - 2, p.r - 2, Math.PI * 0.1, Math.PI * 0.9);
    x.stroke();
    x.restore();

    // Мягкое свечение вокруг
    const glow = x.createRadialGradient(p.x, p.y, p.r, p.x, p.y, p.r + 12);
    glow.addColorStop(0, 'rgba(86, 232, 255, 0.10)');
    glow.addColorStop(1, 'rgba(86, 232, 255, 0)');
    x.fillStyle = glow;
    x.beginPath();
    x.arc(p.x, p.y, p.r + 12, 0, Math.PI * 2);
    x.fill();
  },

  // ---------- ШАРЫ (спрайт-кэш) ----------
  ballColors: ['#56e8ff', '#ffb84d', '#ff6b9d', '#7dff8a', '#c98bff', '#ffe45d', '#6ea8ff', '#ff8a5d', '#f5f5f5'],

  getBallSprite(num, isCue, skin = 'eb') {
    // Скин в ключе кэша: наборы спрайтов изолированы — переключение режимов
    // туда-обратно не смешивает оформление.
    const key = `${skin}|${isCue ? 'cue' : num}`;
    if (this.ballSprites.has(key)) return this.ballSprites.get(key);

    const R = 14;
    const S = 4; // суперсэмплинг для чёткости
    const pad = 6;
    const size = (R + pad) * 2 * S;
    const c = this.makeLayer(size, size);
    const x = c.getContext('2d');
    x.scale(S, S);
    const cx = R + pad, cy = R + pad;
    const ebStyle = (!isCue && skin === 'eb') ? ballStyle8(num) : null;
    // тело полосатого шара — белое, полоса рисуется отдельно
    const color = isCue ? '#e9edf6'
      : ebStyle?.type === 'stripe' ? '#f3f5fa'
      : ebStyle ? ebStyle.base
      : this.ballColors[(num - 1) % this.ballColors.length];

    // Тело шара
    const body = x.createRadialGradient(cx - R * 0.38, cy - R * 0.45, R * 0.1, cx, cy, R * 1.15);
    body.addColorStop(0, '#ffffff');
    body.addColorStop(0.28, color);
    body.addColorStop(0.75, this.shade(color, -0.45));
    body.addColorStop(1, this.shade(color, -0.7));
    x.beginPath();
    x.arc(cx, cy, R, 0, Math.PI * 2);
    x.fillStyle = body;
    x.fill();

    // Широкая цветная полоса по центру белого корпуса (шары 9–15)
    if (ebStyle?.type === 'stripe') {
      x.save();
      x.beginPath(); x.arc(cx, cy, R, 0, Math.PI * 2); x.clip();
      const bh = R * 1.15; // высота полосы
      const band = x.createLinearGradient(0, cy - bh / 2, 0, cy + bh / 2);
      band.addColorStop(0, this.shade(ebStyle.base, 0.18));
      band.addColorStop(0.5, ebStyle.base);
      band.addColorStop(1, this.shade(ebStyle.base, -0.18));
      x.fillStyle = band;
      x.fillRect(cx - R, cy - bh / 2, R * 2, bh);
      // объём: затемнение к краям сферы поверх полосы и белого
      const sh = x.createRadialGradient(cx - R * 0.38, cy - R * 0.45, R * 0.2, cx, cy, R * 1.15);
      sh.addColorStop(0, 'rgba(10, 16, 32, 0)');
      sh.addColorStop(0.72, 'rgba(10, 16, 32, 0)');
      sh.addColorStop(1, 'rgba(10, 16, 32, 0.38)');
      x.fillStyle = sh;
      x.fillRect(cx - R, cy - R, R * 2, R * 2);
      x.restore();
    }

    // Холодный контровой блик снизу-справа
    const rim = x.createRadialGradient(cx + R * 0.45, cy + R * 0.5, R * 0.1, cx + R * 0.45, cy + R * 0.5, R * 0.9);
    rim.addColorStop(0, 'rgba(140, 200, 255, 0.35)');
    rim.addColorStop(1, 'rgba(140, 200, 255, 0)');
    x.save();
    x.beginPath();
    x.arc(cx, cy, R, 0, Math.PI * 2);
    x.clip();
    x.fillStyle = rim;
    x.fillRect(cx - R, cy - R, R * 2, R * 2);

    // Основной specular
    const spec = x.createRadialGradient(cx - R * 0.4, cy - R * 0.5, 0.5, cx - R * 0.4, cy - R * 0.5, R * 0.55);
    spec.addColorStop(0, 'rgba(255,255,255,0.95)');
    spec.addColorStop(0.4, 'rgba(255,255,255,0.35)');
    spec.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = spec;
    x.beginPath();
    x.ellipse(cx - R * 0.35, cy - R * 0.45, R * 0.42, R * 0.32, -0.5, 0, Math.PI * 2);
    x.fill();

    // Вторичный микро-блик
    x.fillStyle = 'rgba(255,255,255,0.35)';
    x.beginPath();
    x.ellipse(cx + R * 0.3, cy + R * 0.15, R * 0.12, R * 0.07, 0.6, 0, Math.PI * 2);
    x.fill();
    x.restore();

    // Номер в белом круге
    if (!isCue) {
      x.beginPath();
      x.arc(cx, cy + R * 0.05, R * 0.52, 0, Math.PI * 2);
      x.fillStyle = '#f4f6fb';
      x.fill();
      x.fillStyle = '#1a2338';
      x.font = `bold ${Math.round(R * 0.72)}px "Segoe UI", Arial, sans-serif`;
      x.textAlign = 'center';
      x.textBaseline = 'middle';
      x.fillText(String(num), cx, cy + R * 0.09);
    }

    // Тонкая тёмная кромка
    x.beginPath();
    x.arc(cx, cy, R - 0.5, 0, Math.PI * 2);
    x.strokeStyle = 'rgba(10, 16, 32, 0.45)';
    x.lineWidth = 1;
    x.stroke();

    const sprite = { img: c, size: (R + pad) * 2, R };
    this.ballSprites.set(key, sprite);
    return sprite;
  },

  /** Осветление/затемнение hex-цвета (t: -1..1). */
  shade(hex, t) {
    const n = parseInt(hex.slice(1), 16);
    const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    const f = (v) => Math.round(t >= 0 ? v + (255 - v) * t : v * (1 + t));
    return `rgb(${f(r)}, ${f(g)}, ${f(b)})`;
  },

  // ---------- Живое звёздное небо (лёгкая анимация фона) ----------
  // Слой живёт внутри игрового rAF-цикла (render вызывается из tick) —
  // отдельных циклов нет; скрытая вкладка не получает rAF, dt зажат,
  // поэтому анимация сама останавливается. prefers-reduced-motion —
  // только статичное небо из bgCache.

  _starfield: null,      // { stars: [...] } — нормализованные координаты (0..1)
  _animT: 0,             // накопленное время анимации (сек, с clamp dt)
  _shoot: null,          // активная падающая звезда
  _nextShootAt: 6,       // момент следующей (сек, по _animT)
  _rmQuery: undefined,   // matchMedia('(prefers-reduced-motion: reduce)')
  _starsDebug: undefined, // ВРЕМЕННЫЙ диагностический режим (кэш флага)

  /**
   * ВРЕМЕННЫЙ диагностический режим звёздного неба (не для продакшена):
   * статичная подложка отключается, остаётся 24 живые звезды со скоростью ×3.5.
   * Включить: открыть игру с ?stars=debug (или в консоли
   * localStorage.setItem('stars-debug','1') и перезагрузить страницу).
   * Выключить: ?stars=off (или localStorage.removeItem('stars-debug')).
   * Проверку делаем один раз и кэшируем — на кадр не влияет.
   */
  _starsDebugOn() {
    if (this._starsDebug === undefined) {
      try {
        const q = new URLSearchParams(location.search).get('stars');
        if (q === 'debug') localStorage.setItem('stars-debug', '1');
        else if (q === 'off') localStorage.removeItem('stars-debug');
        this._starsDebug = localStorage.getItem('stars-debug') === '1';
        if (this._starsDebug) console.info('[stars] диагностический режим: статичные звёзды скрыты, 24 звезды, скорость ×3.5');
      } catch { this._starsDebug = false; }
    }
    return this._starsDebug;
  },

  /** prefers-reduced-motion: при включённой настройке анимация не рисуется. */
  _reducedMotionOn() {
    if (this._rmQuery === undefined) {
      try {
        this._rmQuery = (typeof window.matchMedia === 'function')
          ? window.matchMedia('(prefers-reduced-motion: reduce)')
          : null;
      } catch { this._rmQuery = null; }
    }
    return !!(this._rmQuery && this._rmQuery.matches);
  },

  /**
   * Детерминированное поле «живых» звёзд: 3 слоя глубины с общим направлением
   * дрейфа (космос, через который медленно движемся) и небольшой вариацией
   * скорости/угла у каждой звезды — упорядоченно, без хаотичного разлёта.
   */
  _buildStarfield() {
    const rnd = mulberry32(82051231);
    const BASE_ANGLE = 2.55; // общее направление дрейфа (рад): влево-вниз, едва заметно
    const LAYERS = [         // дальний → ближний: медленнее → быстрее
      { share: 0.40, v: [1.5, 3.5], spread: 0.16, r: [0.5, 1.0], a: [0.22, 0.50] },
      { share: 0.35, v: [4, 7], spread: 0.22, r: [0.7, 1.4], a: [0.28, 0.60] },
      { share: 0.25, v: [8, 13], spread: 0.28, r: [1.0, 1.8], a: [0.35, 0.72] },
    ];
    const range = (r) => r[0] + rnd() * (r[1] - r[0]);
    const stars = [];
    // ВРЕМЕННЫЙ диагностический режим: 24 звезды и скорость ×3.5,
    // чтобы движение было очевидно невооружённым глазом за 2–3 с.
    const dbg = this._starsDebugOn();
    const spd = dbg ? 3.5 : 1;
    const n = dbg ? 24 : 96;
    for (let i = 0; i < n; i++) {
      const pick = rnd();
      const L = pick < LAYERS[0].share ? LAYERS[0] : pick < 0.75 ? LAYERS[1] : LAYERS[2];
      const angle = BASE_ANGLE + (rnd() - 0.5) * 2 * L.spread;
      const v = range(L.v);
      const fade = rnd() < 0.22; // некоторые плавно появляются и исчезают
      stars.push({
        nx: rnd(), ny: rnd(),
        vx: Math.cos(angle) * v * spd,    // свой вектор в пределах слоя
        vy: Math.sin(angle) * v * spd,
        r: range(L.r),
        base: range(L.a),
        speed: 0.25 + rnd() * 0.65,       // медленное мерцание (рад/с)
        phase: rnd() * Math.PI * 2,
        fade,
        fadePeriod: 9 + rnd() * 9,        // 9–18 с на цикл появления/ухода
        fadePhase: rnd() * Math.PI * 2,
        blue: rnd() < 0.35,               // часть звёзд голубоватые
      });
    }
    return { stars };
  },

  _renderStarfield(ctx, w, h, dt) {
    if (this._reducedMotionOn()) return; // статичное небо — анимации нет
    if (!this._starfield) this._starfield = this._buildStarfield();
    this._animT += dt;
    const t = this._animT;
    ctx.save();
    for (const st of this._starfield.stars) {
      const tw = 0.62 + 0.38 * Math.sin(t * st.speed + st.phase);
      let a = st.base * tw;
      if (st.fade) {
        a *= 0.5 + 0.5 * Math.sin(t * (Math.PI * 2 / st.fadePeriod) + st.fadePhase);
      }
      if (a < 0.02) continue;
      // пространственный дрейф: каждая звезда плывёт по своему вектору
      // (скорость зависит от слоя глубины), позиции заворачиваются по краям
      const px = (((st.nx * w + st.vx * t) % w) + w) % w;
      const py = (((st.ny * h + st.vy * t) % h) + h) % h;
      ctx.fillStyle = st.blue ? `rgba(196, 218, 255, ${a.toFixed(3)})`
        : `rgba(220, 232, 255, ${a.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(px, py, st.r, 0, Math.PI * 2);
      ctx.fill();
    }
    this._renderShootingStar(ctx, w, h, dt, t);
    ctx.restore();
  },

  /**
   * Падающие звёзды: аккуратная светящаяся точка с мягким коротким хвостом,
   * по диагонали; интервалы случайные, в среднем каждые ~5 с (без потока).
   */
  _renderShootingStar(ctx, w, h, dt, t) {
    if (!this._shoot) {
      if (t < this._nextShootAt) return;
      const fromLeft = Math.random() < 0.5;
      const speed = w * (0.13 + Math.random() * 0.10); // скорость варьируется
      const angle = 0.16 + Math.random() * 0.14;       // наклон диагонали варьируется
      this._shoot = {
        x: fromLeft ? -24 : w + 24,
        y: Math.random() * h * 0.55,
        vx: (fromLeft ? 1 : -1) * speed * Math.cos(angle),
        vy: speed * Math.sin(angle),
        life: 0,
        dur: 0.8 + Math.random() * 0.5,
      };
    }
    const s = this._shoot;
    s.life += dt;
    if (s.life >= s.dur) {
      this._shoot = null;
      this._nextShootAt = t + 3.5 + Math.random() * 4.5; // в среднем ~5–6 с
      return;
    }
    const px = s.x + s.vx * s.life;
    const py = s.y + s.vy * s.life;
    const fade = Math.sin(Math.PI * (s.life / s.dur)); // мягкое появление и уход
    const dirX = Math.sign(s.vx);
    const tail = w * 0.09;                              // короткий слабый след
    const tx = px - dirX * tail;
    const ty = py - (s.vy / Math.abs(s.vx)) * tail;
    const g = ctx.createLinearGradient(px, py, tx, ty);
    g.addColorStop(0, `rgba(220, 232, 255, ${(0.35 * fade).toFixed(3)})`);
    g.addColorStop(1, 'rgba(220, 232, 255, 0)');
    ctx.strokeStyle = g;
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(tx, ty);
    ctx.stroke();
    ctx.fillStyle = `rgba(228, 238, 255, ${(0.5 * fade).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(px, py, 1.2, 0, Math.PI * 2);
    ctx.fill();
  },

  // ---------- КАДР ----------
  ensureCaches(level) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (dpr !== this.dpr || !this.bgCache) {
      this.dpr = dpr;
      this.bgCache = this.buildBackground();
      this.tableCache = null;
      this.ballSprites.clear();
    }
    const key = `${level.name}|${level.table.points.length}|${level.table.cushions?.length ?? 0}|${level.table.pockets.length}`;
    if (!this.tableCache || this.tableKey !== key) {
      this.tableCache = this.buildTable(level);
      this.tableKey = key;
    }
  },

  render(game, input) {
    const ctx = this.ctx;
    const now = performance.now();
    const dt = this._lastNow ? Math.min((now - this._lastNow) / 1000, 0.05) : 0.016;
    this._lastNow = now;
    // секунды с загрузки страницы: пульсации Call Shot и кольца битка
    // (та же шкала, что у _callHintUntil)
    const t = now / 1000;
    const menuLike = !(game.world && (game.state === 'play' || game.state === 'pause'));

    this.ensureCaches(menuLike ? MENU_TABLE : game.level);
    const v = this.view;
    const s = this.dpr;

    // Фон: весь canvas (без игровой трансформации)
    ctx.setTransform(s, 0, 0, s, 0, 0);
    ctx.drawImage(this.bgCache, 0, 0, v.cw, v.ch);

    // Живое звёздное небо поверх кэша: мерцание, редкие появления/исчезания,
    // дрейф и редкая падающая звезда (см. _renderStarfield). Лёгкая статичная
    // небо-подложка остаётся в bgCache — живой слой лишь добавляет жизнь.
    this._renderStarfield(ctx, v.cw, v.ch, dt);

    // Игровая сцена 1280×720: по центру canvas с сохранением пропорций
    ctx.setTransform(s * v.scale, 0, 0, s * v.scale, s * v.offX, s * v.offY);

    // Стол: в игре — полностью, в меню — приглушённо как задник
    if (menuLike) {
      ctx.globalAlpha = 0.28;
      ctx.drawImage(this.tableCache, 0, 0, DW, DH);
      ctx.globalAlpha = 1;
      return;
    }

    ctx.drawImage(this.tableCache, 0, 0, DW, DH);

    // Прицеливание не рисуется во время размещения битка (ball in hand
    // в American 8-Ball): game.placing есть только у EightBallGame.
    // На ходу бота/удалённого игрока указатель скрывается: бот вычисляет
    // и выполняет удар одним действием, показывать нечего (game.canAct).
    const aiming = game.state === 'play' && !game.shotInProgress
      && Storage.settings?.aimHelp !== 'off' && !game.placing
      && (game.canAct?.() ?? true);
    const world = game.world;
    const cue = world.balls[0];

    // На таче mouse.inside остаётся false (координаты ставит только
    // mousemove), поэтому прицел рисуем и при активном тач-наведении:
    // левый джойстик (поворот) или заряд силы.
    const ls = input?.stick?.left;
    const touchAiming = (ls && ls.id !== null) || !!input?.charging;
    // На мобильных устройствах (coarse primary pointer) прицельный луч
    // остаётся видимым всё время прицеливания — курсора мыши нет, и
    // снятие пальца с джойстика не должно гасить луч.
    const mobileAiming = COARSE_POINTER && aiming;
    if (aiming && (input?.mouse.inside || touchAiming || mobileAiming)) {
      this.renderAiming(ctx, game, cue, input);
    }

    // Прицеливание соперника (онлайн): монохромный луч и кольцо силы.
    // Показываем только на чужом ходу, пока шары стоят и данные свежи
    // (game.peerAim гасится по TTL, удару, смене хода и уходу соперника).
    const peerAim = game.peerAim;
    if (peerAim && game.state === 'play' && !game.shotInProgress
        && !(game.canAct?.() ?? true) && !game.placing) {
      this.renderPeerAim(ctx, game, cue, peerAim);
    }

    // Рука соперника при выставлении битка (онлайн): та же SVG-рука, что у
    // локального курсора, но серая полупрозрачная. Биток рисуется на её
    // позиции штатным способом (renderBalls/renderBallShadows получили game
    // и смещают биток на peerCue). Показываем только на чужом ходу, пока
    // шары стоят (game.peerCue гасится по CUE_PLACED, смене хода, TTL…).
    const peerCue = game.peerCue;
    if (peerCue && game.state === 'play' && !game.shotInProgress
        && !(game.canAct?.() ?? true) && !game.placing) {
      this.renderPeerCueHand(ctx, peerCue);
    }

    this.renderBallShadows(ctx, world, game);
    // скин шаров: все режимы v2 — American 8-Ball (классические цвета)
    this.renderBalls(ctx, world, 'eb', game);
    // Своя рука при размещении битка на таче (ball in hand): поверх шаров,
    // hotspot «хватает» биток; на десктопе cueHandHint = null (там CSS-курсор)
    if (this.cueHandHint) this.renderLocalCueHand(ctx, this.cueHandHint);
    // Call Shot: выбор шара/лузы на столе, подсветка объявления, hover
    this.renderCallShot(ctx, game, world, t, input);
    this.drawParticles(ctx, dt);

    // пульс битка не рисуем, пока биток «в руке соперника» (рисуется на
    // позиции peerCue) — иначе кольцо останется на старом месте
    if (Storage.settings?.quality !== 'low' && !game.peerCue) {
      this.renderCuePulse(ctx, cue, t);
    }
  },

  renderAiming(ctx, game, cue, input) {
    const charging = !!input.charging;
    // направление удара — зафиксированный aim.angle (в момент нажатия ЛКМ
    // луч сохраняет направление из режима наведения, без разворота)
    const dx = Math.cos(game.aim.angle);
    const dy = Math.sin(game.aim.angle);

    // Предсказание траектории (aim.js): первое препятствие, одно отражение,
    // короткий луч прицельного шара
    const path = computeAimPath(cue, { x: dx, y: dy }, game.world);
    const help = Storage.settings?.aimHelp === 'full';

    // Основной луч: свечение + пунктир, до первого препятствия
    ctx.save();
    ctx.lineCap = 'round';
    ctx.setLineDash([12, 9]);
    const grad = ctx.createLinearGradient(cue.x, cue.y, path.end.x, path.end.y);
    grad.addColorStop(0, 'rgba(255, 190, 90, 0.85)');
    grad.addColorStop(1, 'rgba(255, 190, 90, 0.35)');
    ctx.strokeStyle = grad;
    ctx.lineWidth = 5;
    ctx.globalAlpha = 0.25;
    ctx.beginPath(); ctx.moveTo(cue.x + dx * cue.r, cue.y + dy * cue.r); ctx.lineTo(path.end.x, path.end.y); ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(cue.x + dx * cue.r, cue.y + dy * cue.r); ctx.lineTo(path.end.x, path.end.y); ctx.stroke();
    ctx.setLineDash([]);

    // Ровно одно отражение от борта (помощь «Полная»):
    // два прохода (свечение + линия), как у основного луча, иначе сегмент
    // теряется на тёмном сукне
    if (help && path.reflect) {
      const rg = ctx.createLinearGradient(path.ghost.x, path.ghost.y, path.reflect.end.x, path.reflect.end.y);
      rg.addColorStop(0, 'rgba(255, 200, 110, 0.9)');
      rg.addColorStop(1, 'rgba(255, 200, 110, 0.45)');
      ctx.strokeStyle = rg;
      ctx.setLineDash([9, 8]);
      ctx.lineWidth = 5;
      ctx.globalAlpha = 0.22;
      ctx.beginPath(); ctx.moveTo(path.ghost.x, path.ghost.y); ctx.lineTo(path.reflect.end.x, path.reflect.end.y); ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.moveTo(path.ghost.x, path.ghost.y); ctx.lineTo(path.reflect.end.x, path.reflect.end.y); ctx.stroke();
      ctx.setLineDash([]);
    }

    // Призрачный шар в точке контакта (борт/шар)
    if (path.ghost) {
      ctx.beginPath();
      ctx.arc(path.ghost.x, path.ghost.y, cue.r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 210, 130, 0.10)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 210, 130, 0.65)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Дополнительный луч прицельного шара: короткий, без отражений;
    // два прохода — заметный, но визуально мягче основного
    if (help && path.objectRay) {
      const o = path.objectRay;
      ctx.strokeStyle = 'rgba(140, 230, 255, 0.9)';
      ctx.lineWidth = 5;
      ctx.globalAlpha = 0.25;
      ctx.beginPath(); ctx.moveTo(o.from.x, o.from.y); ctx.lineTo(o.end.x, o.end.y); ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.moveTo(o.from.x, o.from.y); ctx.lineTo(o.end.x, o.end.y); ctx.stroke();
      ctx.fillStyle = 'rgba(170, 240, 255, 0.95)';
      ctx.beginPath();
      ctx.arc(o.end.x, o.end.y, 3, 0, Math.PI * 2);
      ctx.fill();
    }

    // Аккуратная точка окончания основного луча
    ctx.fillStyle = 'rgba(255, 210, 130, 0.75)';
    ctx.beginPath();
    ctx.arc(path.end.x, path.end.y, 2.5, 0, Math.PI * 2);
    ctx.fill();

    if (charging) {
      // Кий: оттянут назад по линии удара, длина растёт с силой
      const power = game.aim.power;
      const backLen = 26 + power * 64;
      const bx = cue.x - dx * backLen, by = cue.y - dy * backLen;
      const stick = ctx.createLinearGradient(bx, by, cue.x - dx * cue.r, cue.y - dy * cue.r);
      stick.addColorStop(0, '#3d2c1e');
      stick.addColorStop(1, '#c9a06a');
      ctx.strokeStyle = stick;
      ctx.lineCap = 'round';
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(cue.x - dx * (cue.r + 2), cue.y - dy * (cue.r + 2));
      ctx.stroke();
      // светлый наконечник
      ctx.fillStyle = '#8fd8ff';
      ctx.beginPath();
      ctx.arc(cue.x - dx * (cue.r + 3), cue.y - dy * (cue.r + 3), 2.4, 0, Math.PI * 2);
      ctx.fill();

      // Кольцо силы вокруг битка: зелёный → красный
      if (power > 0.01) {
        const hue = 120 * (1 - power);
        ctx.strokeStyle = `hsla(${hue}, 100%, 60%, 0.9)`;
        ctx.lineWidth = 3.5;
        ctx.shadowColor = `hsla(${hue}, 100%, 60%, 0.8)`;
        ctx.shadowBlur = 8;
        ctx.beginPath();
        ctx.arc(cue.x, cue.y, cue.r + 6, -Math.PI / 2, -Math.PI / 2 + power * Math.PI * 2);
        ctx.stroke();
        ctx.shadowBlur = 0;
      }
    } else {
      // Аккуратный прицел у курсора (только в режиме наведения)
      ctx.strokeStyle = 'rgba(223, 233, 255, 0.55)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(input.mouse.x, input.mouse.y, 9, 0, Math.PI * 2);
      ctx.moveTo(input.mouse.x - 14, input.mouse.y); ctx.lineTo(input.mouse.x - 5, input.mouse.y);
      ctx.moveTo(input.mouse.x + 5, input.mouse.y); ctx.lineTo(input.mouse.x + 14, input.mouse.y);
      ctx.moveTo(input.mouse.x, input.mouse.y - 14); ctx.lineTo(input.mouse.x, input.mouse.y - 5);
      ctx.moveTo(input.mouse.x, input.mouse.y + 5); ctx.lineTo(input.mouse.x, input.mouse.y + 14);
      ctx.stroke();
    }
    ctx.restore();
  },

  /**
   * Прицеливание соперника в онлайн-матче: та же геометрия, что у
   * локального луча (computeAimPath), но строго монохромная — бело-серые
   * линии без цветных свечений, чтобы чужой прицел не путался со своим.
   * Сила — белое кольцо вокруг битка (та же форма, что цветное локальное).
   */
  renderPeerAim(ctx, game, cue, peerAim) {
    const dx = Math.cos(peerAim.rAngle);
    const dy = Math.sin(peerAim.rAngle);
    const path = computeAimPath(cue, { x: dx, y: dy }, game.world);
    const help = Storage.settings?.aimHelp === 'full';
    // плавное ПОЯВЛЕНИЕ за 0.2 с — только от монотонного shown (не сбрасывается
    // входящими пакетами, поэтому луч не мерцает); далее сильная полупрозрачность
    // (0.22), пока соперник целится (гашение — мгновенное, из net-слоя)
    const fade = Math.min(1, (peerAim.shown ?? 0) / 0.2) * 0.22;
    if (fade <= 0) return;

    ctx.save();
    ctx.globalAlpha = fade;
    ctx.lineCap = 'round';
    ctx.setLineDash([12, 9]);
    const grad = ctx.createLinearGradient(cue.x, cue.y, path.end.x, path.end.y);
    grad.addColorStop(0, 'rgba(235, 240, 248, 0.8)');
    grad.addColorStop(1, 'rgba(235, 240, 248, 0.3)');
    ctx.strokeStyle = grad;
    ctx.lineWidth = 5;
    ctx.globalAlpha = 0.22 * fade;
    ctx.beginPath(); ctx.moveTo(cue.x + dx * cue.r, cue.y + dy * cue.r); ctx.lineTo(path.end.x, path.end.y); ctx.stroke();
    ctx.globalAlpha = fade;
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(cue.x + dx * cue.r, cue.y + dy * cue.r); ctx.lineTo(path.end.x, path.end.y); ctx.stroke();
    ctx.setLineDash([]);

    if (help && path.reflect) {
      const rg = ctx.createLinearGradient(path.ghost.x, path.ghost.y, path.reflect.end.x, path.reflect.end.y);
      rg.addColorStop(0, 'rgba(235, 240, 248, 0.85)');
      rg.addColorStop(1, 'rgba(235, 240, 248, 0.4)');
      ctx.strokeStyle = rg;
      ctx.setLineDash([9, 8]);
      ctx.lineWidth = 5;
      ctx.globalAlpha = 0.2 * fade;
      ctx.beginPath(); ctx.moveTo(path.ghost.x, path.ghost.y); ctx.lineTo(path.reflect.end.x, path.reflect.end.y); ctx.stroke();
      ctx.globalAlpha = fade;
      ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.moveTo(path.ghost.x, path.ghost.y); ctx.lineTo(path.reflect.end.x, path.reflect.end.y); ctx.stroke();
      ctx.setLineDash([]);
    }

    if (path.ghost) {
      ctx.beginPath();
      ctx.arc(path.ghost.x, path.ghost.y, cue.r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(235, 240, 248, 0.08)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(235, 240, 248, 0.6)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    if (help && path.objectRay) {
      const o = path.objectRay;
      ctx.strokeStyle = 'rgba(235, 240, 248, 0.85)';
      ctx.lineWidth = 5;
      ctx.globalAlpha = 0.22 * fade;
      ctx.beginPath(); ctx.moveTo(o.from.x, o.from.y); ctx.lineTo(o.end.x, o.end.y); ctx.stroke();
      ctx.globalAlpha = fade;
      ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.moveTo(o.from.x, o.from.y); ctx.lineTo(o.end.x, o.end.y); ctx.stroke();
      ctx.fillStyle = 'rgba(245, 248, 252, 0.9)';
      ctx.beginPath();
      ctx.arc(o.end.x, o.end.y, 3, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.fillStyle = 'rgba(235, 240, 248, 0.7)';
    ctx.beginPath();
    ctx.arc(path.end.x, path.end.y, 2.5, 0, Math.PI * 2);
    ctx.fill();

    // Кольцо силы соперника: монохромный эквивалент цветного локального
    if (peerAim.rPower > 0.01) {
      ctx.strokeStyle = 'rgba(245, 248, 252, 0.9)';
      ctx.lineWidth = 3.5;
      ctx.shadowColor = 'rgba(245, 248, 252, 0.7)';
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.arc(cue.x, cue.y, cue.r + 6, -Math.PI / 2, -Math.PI / 2 + peerAim.rPower * Math.PI * 2);
      ctx.stroke();
      ctx.shadowBlur = 0;
    }
    ctx.restore();
  },

  renderBallShadows(ctx, world, game = null) {
    // при выставлении битка соперником его биток рисуется под рукой (peerCue)
    const pc = game?.peerCue ?? null;
    ctx.save();
    for (const b of world.balls) {
      if (!b.active || b.sinking) continue;
      const px = (pc && b.isCue) ? pc.rx : b.x;
      const py = (pc && b.isCue) ? pc.ry : b.y;
      const g = ctx.createRadialGradient(px + 3, py + 5, 1, px + 3, py + 5, b.r * 1.3);
      g.addColorStop(0, 'rgba(0, 0, 8, 0.45)');
      g.addColorStop(1, 'rgba(0, 0, 8, 0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(px + 3, py + 5, b.r * 1.15, b.r * 0.85, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  },

  renderBalls(ctx, world, skin = 'eb', game = null) {
    // при выставлении битка соперником его биток рисуется под рукой (peerCue)
    const pc = game?.peerCue ?? null;
    for (const b of world.balls) {
      if (!b.active) continue;
      const px = (pc && b.isCue) ? pc.rx : b.x;
      const py = (pc && b.isCue) ? pc.ry : b.y;
      const sp = this.getBallSprite(b.num, b.isCue, skin);
      const scale = b.sinking ? Math.max(0, 1 - b.sinking.t) : 1;
      if (scale <= 0) continue;
      const size = sp.size * scale;
      ctx.drawImage(sp.img, px - size / 2, py - size / 2, size, size);
    }
  },

  // ---------- Рука соперника при выставлении битка (cue:move) ----------

  _peerHandImg: null,

  /** Тот же SVG, что у локального CSS-курсора (hand-open.svg). */
  _peerHand() {
    if (this._peerHandImg === null && typeof Image !== 'undefined') {
      const img = new Image();
      img.src = 'assets/cursors/hand-open.svg';
      this._peerHandImg = img;
    }
    return this._peerHandImg;
  },

  /**
   * Серая полупрозрачная рука под курсором соперника: тот же размер (48px)
   * и тот же hotspot (24 29), что у локального курсора, — рука «держит»
   * биток точно так же. Мировое состояние не трогаем: реальный биток
   * встанет на место по cue:placed.
   */
  renderPeerCueHand(ctx, pc) {
    const img = this._peerHand();
    if (!img || !img.complete || !img.naturalWidth) return; // SVG ещё грузится
    ctx.save();
    ctx.globalAlpha = 0.55;
    ctx.filter = 'grayscale(1)'; // серая — сразу отличается от своей руки
    ctx.drawImage(img, pc.rx - 24, pc.ry - 29, 48, 48);
    ctx.restore();
  },

  // ---------- Своя рука при размещении битка на сенсорном экране ----------

  /** CSS-курсор Ball-in-Hand на таче не виден (mouse.inside не ставится
   *  касаниями) — руку рисуем на канвасе. main.js каждый кадр кладёт сюда
   *  { x, y, closed } либо null (вне размещения / десктоп). */
  cueHandHint: null,

  _localHandImgs: null,

  /** Те же SVG, что у CSS-курсора (hand-open.svg / hand-closed.svg). */
  _localHand(name) {
    if (this._localHandImgs === null && typeof Image !== 'undefined') {
      const open = new Image();
      open.src = 'assets/cursors/hand-open.svg';
      const closed = new Image();
      closed.src = 'assets/cursors/hand-closed.svg';
      this._localHandImgs = { open, closed };
    }
    return this._localHandImgs?.[name] ?? null;
  },

  /**
   * Полноцветная рука над битком: открытая ладонь — подсказка «биток можно
   * двигать» (у позиции битка), сжатый захват — пока палец на экране. Тот же
   * размер (48px) и hotspot (24 29), что у десктопного курсора: точка хвата
   * совпадает с центром битка.
   */
  renderLocalCueHand(ctx, hint) {
    const img = this._localHand(hint.closed ? 'closed' : 'open');
    if (!img || !img.complete || !img.naturalWidth) return; // SVG ещё грузится
    ctx.save();
    ctx.drawImage(img, hint.x - 24, hint.y - 29, 48, 48);
    ctx.restore();
  },

  // ---------- Частицы (события физики) ----------

  particles: [],

  /**
   * Call Shot (добровольный, прямо на столе):
   *  - hover объектного шара — мягкое кольцо (доступен для выбора);
   *  - выбранный шар (callPick.ball) — тёплое пульсирующее кольцо,
   *    лузы мягко мигают — теперь выбирается луза;
   *  - завершённое объявление (manualCall) — шар и луза выделены до
   *    завершения удара;
   *  - кратковременная подсказка «Шар N → Луза» рисуется на канвасе
   *    (без панелей), исчезает через ~2.5 с.
   */
  renderCallShot(ctx, game, world, now, input) {
    const pick = game.callPick ?? null;
    const call = game.manualCall ?? null;
    if (!pick && !call && !game.canCall?.()) return;

    const pulse = 1 + 0.08 * Math.sin(now * 6);
    const active = game.canCall?.() ?? false;
    const mouse = (!active || input?.charging) ? null
      : (input?.mouse?.inside ? input.mouse : null);
    ctx.save();

    // — hover: шар под курсором, доступный для объявления —
    let hoverBall = null;
    if (mouse) {
      let bestD = Infinity;
      for (const b of game.callableBalls?.() ?? []) {
        const d = Math.hypot(b.x - mouse.x, b.y - mouse.y);
        if (d <= b.r * 1.6 && d < bestD) { hoverBall = b; bestD = d; }
      }
      if (hoverBall) {
        ctx.beginPath();
        ctx.arc(hoverBall.x, hoverBall.y, hoverBall.r + 3.5, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(255, 235, 180, 0.6)';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }

    // — выбранный шар (выбор в процессе или завершённое объявление) —
    const calledNum = pick?.ball ?? call?.ball ?? null;
    if (calledNum != null) {
      const b = world.balls[calledNum];
      if (b && b.active) {
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.r + 5 * pulse, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(255, 184, 77, 0.95)';
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.r + 9, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(255, 184, 77, 0.35)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }

    // — лузы: мигание при выборе лузы; выделение объявленной —
    const pickingPocket = pick?.ball != null;
    if (pickingPocket || call) {
      const hoverPocket = mouse && pickingPocket
        ? world.table.pockets.findIndex(
          (p) => Math.hypot(p.x - mouse.x, p.y - mouse.y) <= (p.r ?? 24) * 1.8)
        : -1;
      world.table.pockets.forEach((p, i) => {
        const isCalled = call?.pocketIndex === i;
        const isHover = pickingPocket && i === hoverPocket;
        const blink = pickingPocket
          ? 0.5 + 0.32 * Math.sin(now * 4 + i * 1.3) : 0;
        const base = isCalled ? 1.3 * pulse : isHover ? 1.12 : 0.95;
        ctx.beginPath();
        ctx.arc(p.x, p.y, (p.r ?? 24) * base, 0, Math.PI * 2);
        ctx.strokeStyle = isCalled
          ? 'rgba(120, 255, 190, 1)'
          : isHover
            ? 'rgba(160, 240, 255, 0.85)'
            : `rgba(150, 232, 255, ${blink.toFixed(3)})`;
        ctx.lineWidth = isCalled ? 4 : isHover ? 3 : 2.2;
        if (isCalled || isHover || pickingPocket) ctx.stroke();
        // внешний контур для контраста на фоне борта
        if (pickingPocket && !isCalled) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, (p.r ?? 24) * 1.18, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(150, 232, 255, ${(blink * 0.45).toFixed(3)})`;
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }
      });
    }

    // — кратковременная подсказка о завершённом объявлении (на канвасе) —
    if (call) {
      const key = `${call.ball}-${call.pocketIndex}`;
      if (this._callHintKey !== key) {
        this._callHintKey = key;
        this._callHintUntil = now + 2.5;
      }
      if (now <= this._callHintUntil) {
        const k = Math.min(1, (this._callHintUntil - now) / 0.6);
        const pts = world.table.points;
        const cx = (pts[0].x + pts[2].x) / 2;
        const cy = pts[0].y - 55; // выше от поверхности стола (по ТЗ +20–30px)
        ctx.globalAlpha = Math.max(0, k).toFixed(3) * 1;
        ctx.font = '600 16px "Segoe UI", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(255, 214, 140, 0.95)';
        ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
        ctx.shadowBlur = 6;
        ctx.fillText(t('hud.callShot', { n: call.ball, pocket: pocketName(call.pocketIndex) }), cx, cy);
        ctx.shadowBlur = 0;
        ctx.globalAlpha = 1;
      }
    } else {
      this._callHintKey = null;
    }

    // — подсказка во время выбора лузы —
    if (pickingPocket && !call) {
      const pts = world.table.points;
      const cx = (pts[0].x + pts[2].x) / 2;
      const cy = pts[0].y - 55; // выше от поверхности стола (по ТЗ +20–30px)
      ctx.font = '600 16px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(140, 230, 255, 0.85)';
      ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
      ctx.shadowBlur = 6;
      ctx.fillText(t('hud.choosePocket', { n: pick.ball }), cx, cy);
      ctx.shadowBlur = 0;
    }

    ctx.restore();
  },

  spawnBurst(ev) {
    if (Storage.settings?.quality === 'low' || this.particles.length > 120) return;
    if (ev.type === 'pocket') {
      this.particles.push({ kind: 'ripple', x: ev.x, y: ev.y, life: 0.5, max: 0.5, size: 10 });
      return;
    }
    const n = Math.min(12, 3 + Math.round(ev.strength / 60));
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 40 + Math.random() * 160;
      this.particles.push({
        kind: 'spark',
        x: ev.x, y: ev.y,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        life: 0.22 + Math.random() * 0.18, max: 0.4,
        size: 1.2 + Math.random() * 1.6,
        color: ev.type === 'hit-wall' ? '140, 230, 255' : '255, 214, 140',
      });
    }
  },

  drawParticles(ctx, dt) {
    if (!this.particles.length) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life -= dt;
      if (p.life <= 0) { this.particles.splice(i, 1); continue; }
      const k = p.life / p.max;
      if (p.kind === 'ripple') {
        ctx.strokeStyle = `rgba(140, 230, 255, ${(0.5 * k).toFixed(3)})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size + (1 - k) * 26, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        p.x += p.vx * dt; p.y += p.vy * dt;
        p.vx *= 0.92; p.vy *= 0.92;
        ctx.fillStyle = `rgba(${p.color}, ${(0.85 * k).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * k, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  },

  /** Мягкая пульсация вокруг битка — «ваш ход». */
  renderCuePulse(ctx, cue, t) {
    const a = 0.18 + 0.12 * Math.sin(t * 2.4);
    ctx.save();
    ctx.strokeStyle = `rgba(86, 232, 255, ${a.toFixed(2)})`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cue.x, cue.y, cue.r + 7 + Math.sin(t * 2.4) * 1.5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  },
};
