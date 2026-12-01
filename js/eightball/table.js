/**
 * eightball/table.js — стандартный стол American 8-Ball и правильная
 * расстановка пирамиды (этап 1 режима American 8-Ball).
 *
 * Формат данных полностью совместим с существующей физикой (createWorld):
 *   { name, friction, table: { points, pockets }, cue: {x,y}, balls: [{x,y}...] }
 *
 * Нумерация шаров определяется ПОЗИЦИЕЙ в массиве balls: physics.createWorld
 * присваивает шару num = index + 1. Поэтому массив всегда упорядочен
 * 1..15: индекс i — шар с номером i+1. Биток (cue) создаётся физикой как
 * balls[0] с isCue — инвариант физики.
 *
 * Правила расстановки (WPA 8-Ball):
 *   - пирамида из 15 шаров, апекс на задней точке (foot spot);
 *   - восьмёрка (8) в центре третьего ряда;
 *   - в задних углах пирамиды — один сплошной (1–7) и один полосатый (9–15);
 *   - остальные шары перемешаны случайно.
 *
 * Разбой: биток ставится за линией дома (head string, 1/4 длины стола от
 * переднего борта). В одиночном режиме стартовая позиция битка — центр дома.
 *
 * Примечание к будущим правилам (этап 2): восьмёрка, забитая при разбое,
 * по WPA НЕ означает поражение — она выставляется на точку (respot) либо
 * партия переигрывается; это будет реализовано в rules.js.
 */

const hyp = (x, y) => Math.sqrt(x * x + y * y); // IEEE-точно (см. physics.js)
export const BALL_R = 14; // радиус шара — согласован с physics.BALL_RADIUS

// Стол: игровое поле (240,160)-(1040,560), пропорция 2:1 (стандарт 8-Ball),
// длинные борта горизонтальны.
const TABLE_X1 = 240, TABLE_Y1 = 160;
const TABLE_X2 = 1040, TABLE_Y2 = 560;

// Габариты поля — для правил (расстановка битка, respot). Отдельный экспорт,
// потому что points[] ниже — это по-прежнему 4 угла поля (габариты), а
// физическая геометрия бортов живёт в cushions (вырезы у луз).
export const TABLE_BOUNDS = { x1: TABLE_X1, y1: TABLE_Y1, x2: TABLE_X2, y2: TABLE_Y2 };

// ── Геометрия луз и бортов ──
// У каждой лузы настоящие устья: борта — раздельные сегменты с разрывами,
// в разрывах — скошенные губы (jaws), сходящиеся к горловине лузы.
const CORNER_MOUTH = 56; // от угла поля до носика борта (вдоль каждого борта)
const CORNER_INSET = 12; // заглубление центра угловой лузы по диагонали
const MIDDLE_MOUTH = 34; // полуширина устья средней лузы вдоль борта
const MIDDLE_DEPTH = 16; // центр средней лузы — ЗА линией борта (глубина кармана)
const JAW_R = 22;        // концы губ — на окружности лузы (радиус меньше pocket.r)
const JAW_SPREAD = (80 * Math.PI) / 180; // разворот губ от осевой линии лузы

// Лузы. Порядок индексов зафиксирован (POCKET_NAMES, Call Shot, бот):
// 0 — левый верхний, 1 — верхняя средняя, 2 — правый верхний,
// 3 — правый нижний, 4 — нижняя средняя, 5 — левый нижний.
export const EIGHTBALL_TABLE = {
  // Габариты поля (границы размещения битка, respot, центр масс).
  points: [
    { x: TABLE_X1, y: TABLE_Y1 },
    { x: TABLE_X2, y: TABLE_Y1 },
    { x: TABLE_X2, y: TABLE_Y2 },
    { x: TABLE_X1, y: TABLE_Y2 },
  ],
  pockets: [
    { x: TABLE_X1 + CORNER_INSET, y: TABLE_Y1 + CORNER_INSET, r: 26 }, // левая верхняя
    { x: 640, y: TABLE_Y1 - MIDDLE_DEPTH, r: 26 },                     // верхняя средняя
    { x: TABLE_X2 - CORNER_INSET, y: TABLE_Y1 + CORNER_INSET, r: 26 }, // правая верхняя
    { x: TABLE_X2 - CORNER_INSET, y: TABLE_Y2 - CORNER_INSET, r: 26 }, // правая нижняя
    { x: 640, y: TABLE_Y2 + MIDDLE_DEPTH, r: 26 },                     // нижняя средняя
    { x: TABLE_X1 + CORNER_INSET, y: TABLE_Y2 - CORNER_INSET, r: 26 }, // левая нижняя
  ],
};

// ── Контур бортов (cushions): замкнутый полигон с вырезами устьев ──
// Используется физикой столкновений, прицельным лучом и отрисовкой —
// единая геометрия для всех трёх. Обход по часовой стрелке.
const unit = (x, y) => {
  const l = hyp(x, y) || 1;
  return { x: x / l, y: y / l };
};

/** Осевая линия лузы: направление «наружу» (от стола к карману).
 *  Угловые лузы вставлены по диагонали, средние смотрят перпендикулярно борту. */
function pocketOut(p) {
  return unit(
    Math.sign(p.x - (TABLE_X1 + TABLE_X2) / 2),
    Math.sign(p.y - (TABLE_Y1 + TABLE_Y2) / 2),
  );
}

/**
 * Концы губ (jaws) лузы: точки на окружности JAW_R, развёрнутые на ±JAW_SPREAD
 * от осевой линии — на ДАЛЬНЕЙ от стола половине круга лузы. Тогда замыкающий
 * отрезок «губа–губа» — это дно кармана: он лежит ЗА зоной захвата
 * (радиус захвата = pocket.r * 0.75 = 19.5 > JAW_R * cos(JAW_SPREAD) + BALL_R),
 * и шар, вошедший в устье, гарантированно захватывается раньше, чем коснётся дна.
 */
function jawEnds(pocket) {
  const o = pocketOut(pocket);
  const rot = (a) => ({
    x: o.x * Math.cos(a) - o.y * Math.sin(a),
    y: o.x * Math.sin(a) + o.y * Math.cos(a),
  });
  const ja = rot(-JAW_SPREAD), jb = rot(JAW_SPREAD);
  return [
    { x: pocket.x + ja.x * JAW_R, y: pocket.y + ja.y * JAW_R },
    { x: pocket.x + jb.x * JAW_R, y: pocket.y + jb.y * JAW_R },
  ];
}

const [P_TL, P_TM, P_TR, P_BR, P_BM, P_BL] = EIGHTBALL_TABLE.pockets;
const MX1 = 640 - MIDDLE_MOUTH, MX2 = 640 + MIDDLE_MOUTH; // устья средних луз

// Вырез устья в порядке обхода: [губа входа, губа выхода] — дно кармана.
function notch(pocket) {
  return jawEnds(pocket);
}

const tlTipTop = { x: TABLE_X1 + CORNER_MOUTH, y: TABLE_Y1 };
const tlTipLeft = { x: TABLE_X1, y: TABLE_Y1 + CORNER_MOUTH };
const trTipTop = { x: TABLE_X2 - CORNER_MOUTH, y: TABLE_Y1 };
const trTipRight = { x: TABLE_X2, y: TABLE_Y1 + CORNER_MOUTH };
const brTipRight = { x: TABLE_X2, y: TABLE_Y2 - CORNER_MOUTH };
const brTipBottom = { x: TABLE_X2 - CORNER_MOUTH, y: TABLE_Y2 };
const blTipBottom = { x: TABLE_X1 + CORNER_MOUTH, y: TABLE_Y2 };
const blTipLeft = { x: TABLE_X1, y: TABLE_Y2 - CORNER_MOUTH };

EIGHTBALL_TABLE.cushions = [
  // верхний борт (слева направо) с устьем верхней средней лузы
  tlTipTop,
  { x: MX1, y: TABLE_Y1 }, ...notch(P_TM),
  { x: MX2, y: TABLE_Y1 }, trTipTop,
  ...notch(P_TR), trTipRight,
  // правый борт (сверху вниз) с угловым устьем
  brTipRight,
  ...notch(P_BR), brTipBottom,
  // нижний борт (справа налево) с устьем нижней средней лузы
  { x: MX2, y: TABLE_Y2 }, ...notch(P_BM),
  { x: MX1, y: TABLE_Y2 }, blTipBottom,
  ...notch(P_BL), blTipLeft,
  // левый борт (снизу вверх) с угловым устьем
  tlTipLeft,
  ...notch(P_TL), // замыкание на tlTipTop (начало)
];

// Линия дома: 1/4 длины стола от переднего (левого) борта.
export const HEAD_STRING_X = TABLE_X1 + (TABLE_X2 - TABLE_X1) / 4; // 440

// Задняя точка (foot spot) — 3/4 длины стола, на ней стоит апекс пирамиды.
export const FOOT_SPOT = { x: TABLE_X1 + (TABLE_X2 - TABLE_X1) * 0.75, y: 360 };

/** Сплошные (solids) и полосатые (stripes); 8 — особый шар. */
export function isSolids(num) { return num >= 1 && num <= 7; }
export function isStripes(num) { return num >= 9 && num <= 15; }
export function isEight(num) { return num === 8; }

/** Человекочитаемые названия луз (порядок индексов 0–5, как в EIGHTBALL_TABLE). */
export const POCKET_NAMES = [
  'Левая верхняя', 'Верхняя средняя', 'Правая верхняя',
  'Правая нижняя', 'Нижняя средняя', 'Левая нижняя',
];

/** Детерминированный ГПСЧ (тот же алгоритм, что в renderer.js). */
export function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Расстояние между центрами соседних шаров: диаметр + 0.6px зазор, чтобы
// физика не получала стартовое перекрытие (дрожь пирамиды на разбое).
const TOUCH = BALL_R * 2 + 0.6;         // 28.6
const ROW_DX = TOUCH * Math.sqrt(3) / 2; // смещение ряда по X (24.77)

/**
 * Построить расстановку. rng — функция случайных чисел (по умолчанию
 * Math.random); для тестов передаётся детерминированный ГПСЧ.
 *
 * Возвращает { cue, balls }, где balls[i] — позиция шара с номером i+1.
 * Слоты пирамиды нумеруются по рядам: ряд k (0..4) содержит k+1 шаров;
 * индекс слота = k(k+1)/2 + j. Слот 4 (центр ряда 2) — восьмёрка,
 * слоты 10 и 14 (задние углы) — сплошной и полосатый.
 */
export function makeRack(rng = Math.random) {
  const rand = (n) => Math.floor(rng() * n);

  // Задние углы: случайный сплошной и случайный полосатый.
  const cornerSolid = 1 + rand(7);        // 1..7
  const cornerStripe = 9 + rand(7);       // 9..15

  // Остальные 13 шаров: 8 закреплена в центре, 12 перемешаны по слотам.
  const rest = [];
  for (let n = 1; n <= 15; n++) {
    if (n !== 8 && n !== cornerSolid && n !== cornerStripe) rest.push(n);
  }
  // Фишер–Йетс
  for (let i = rest.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }

  const slotBall = new Array(15);
  slotBall[4] = 8;                    // центр пирамиды
  slotBall[10] = cornerSolid;         // задний левый угол (дальше от битка по y)
  slotBall[14] = cornerStripe;        // задний правый угол
  const freeSlots = [0, 1, 2, 3, 5, 6, 7, 8, 9, 11, 12, 13];
  freeSlots.forEach((slot, i) => { slotBall[slot] = rest[i]; });

  // Позиции слотов: апекс на foot spot, ряды уходят к дальнему борту.
  const balls = new Array(15);
  let slot = 0;
  for (let k = 0; k <= 4; k++) {
    for (let j = 0; j <= k; j++, slot++) {
      balls[slotBall[slot] - 1] = {
        x: FOOT_SPOT.x + k * ROW_DX,
        y: FOOT_SPOT.y + (j - k / 2) * TOUCH,
      };
    }
  }

  // Биток: центр дома (за линией дома). Правила размещения игроком — этап 2.
  const cue = { x: TABLE_X1 + (HEAD_STRING_X - TABLE_X1) / 2, y: 360 };

  return { cue, balls };
}

/**
 * Полный дескриптор уровня в формате физики: createWorld(makeLevel())
 * создаёт корректный мир 8-Ball (16 шаров, balls[0] — биток).
 */
export function makeLevel(rng = Math.random) {
  const { cue, balls } = makeRack(rng);
  return {
    name: 'American 8-Ball',
    friction: 0.8,
    table: EIGHTBALL_TABLE,
    cue,
    balls,
  };
}
