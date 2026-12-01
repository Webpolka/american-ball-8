/**
 * tests/audio-test.mjs — регрессионные тесты аудиосистемы (этап 5, блоки A+B):
 * микшер (шины/мастер/mute), миграция настроек, лимитер перегруза, синтез.
 * Запуск: node tests/audio-test.mjs
 */

// ---------- Заглушки window / AudioContext / localStorage ----------
const noop = () => {};

/** Фейковый AudioContext: записывает созданные узлы и маршруты. */
class FakeParam {
  constructor(v = 1) { this.value = v; }
  setValueAtTime(v) { this.value = v; this.sets = this.sets || []; this.sets.push(v); }
  exponentialRampToValueAtTime(v) { this.rampTo = v; }
  setTargetAtTime(v) { this.value = v; this.targets = this.targets || []; this.targets.push(v); }
}
class FakeNode {
  constructor(ac, kind) {
    this.context = ac; this.kind = kind;
    this.gain = new FakeParam(); this.frequency = new FakeParam(); this.detune = new FakeParam(0);
    this.connections = []; this.started = 0; this.stopped = []; this.onended = null;
  }
  connect(dest) { this.connections.push(dest); if (dest && dest instanceof FakeNode) this.context.graph.push([this.kind, dest.kind]); return dest; }
  start(t) { this.started++; this.startAt = t; }
  stop(t) { this.stopped.push(t); if (this.onended) this.onended(); }
}
class FakeAudioContext {
  constructor() {
    this.state = 'suspended';       // браузер создаёт контекст suspended
    this.currentTime = 1;
    this.sampleRate = 44100;
    this.graph = [];                // маршруты [источник, приёмник]
    this.resumed = 0;
    this.oscillators = [];
    this.sources = [];
    this.filters = [];
  }
  createGain() { const n = new FakeNode(this, 'gain'); this.gains ??= []; this.gains.push(n); return n; }
  createOscillator() { const n = new FakeNode(this, 'osc'); this.oscillators.push(n); return n; }
  createBufferSource() { const n = new FakeNode(this, 'buffer'); this.sources.push(n); return n; }
  createBiquadFilter() { const n = new FakeNode(this, 'filter'); this.filters.push(n); return n; }
  createBuffer(ch, len, rate) { return { getChannelData: () => new Float32Array(len) }; }
  resume() { this.state = 'running'; this.resumed++; return Promise.resolve(); }
}

/** Фейковый медиа-элемент (HTMLAudio) для тестов музыкального проигрывателя. */
class FakeMedia {
  constructor(src) {
    this.src = src; this.volume = 1; this.paused = true; this.preload = ''; this.loop = false;
    this.listeners = {}; this.playCalls = 0; this.loadCalls = 0;
    FakeMedia.all.push(this);
  }
  play() { this.paused = false; this.playCalls++; return Promise.resolve(); }
  pause() { this.paused = true; }
  load() { this.loadCalls++; }
  addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); }
  trigger(t) { (this.listeners[t] ??= []).forEach((fn) => fn()); }
}
FakeMedia.all = [];

/** Фейковый localStorage с предзаполнением (для миграции). */
class FakeStorage {
  constructor(initial = {}) { this.map = new Map(Object.entries(initial)); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, v); }
  removeItem(k) { this.map.delete(k); }
}

let failures = 0;
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name} ${extra}`); failures++; }
};

const freshAudio = (settings, lsInitial = {}) => {
  FakeMedia.all = [];
  globalThis.window = {
    AudioContext: FakeAudioContext,
    Audio: FakeMedia,
    localStorage: new FakeStorage(lsInitial),
    addEventListener: noop,
  };
  return { AudioMod: import('../js/audio.js'), StorageMod: import('../js/storage.js') };
};

(async () => {
  const { MUSIC_TRACKS } = await import('../js/audio.js');
  // ---------- 1. Микшер: шины и маршрутизация ----------
  {
    const { AudioMod } = freshAudio();
    const { Audio } = await AudioMod;
    Audio.init({ volume: 0.8, muted: false, sfx: true, sfxVolume: 0.8, musicVolume: 0.4 });
    check('M1 микшер: контекст и все три шины созданы',
      Audio.ctx && Audio.master && Audio.sfxBus && Audio.musicBus);
    check('M1 микшер: sfxBus и musicBus идут в мастер (маршруты в графе)',
      (() => {
        const routes = Audio.ctx.graph;
        const gainToGain = routes.filter(([a, b]) => a === 'gain' && b === 'gain').length;
        return gainToGain >= 2; // sfxBus→master и musicBus→master
      })());
    check('M1 микшер: мастер подключён к назначению',
      Audio.master.connections.length === 1 && Audio.master.connections[0] === Audio.ctx.destination);
  }

  // ---------- 2. applySettings: громкости, mute, легаси sfx ----------
  {
    const { AudioMod } = freshAudio();
    const { Audio } = await AudioMod;
    const s = { volume: 0.7, muted: false, sfx: true, sfxVolume: 0.5, musicVolume: 0.3 };
    Audio.init(s);
    check('M2 громкости: мастер/эффекты/музыка применены',
      Audio.master.gain.value === 0.7 && Audio.sfxBus.gain.value === 0.5 && Audio.musicBus.gain.value === 0.3);
    s.muted = true; Audio.applySettings();
    check('M2 mute: мастер = 0, шины не тронуты',
      Audio.master.gain.value === 0 && Audio.sfxBus.gain.value === 0.5 && Audio.musicBus.gain.value === 0.3);
    s.muted = false; s.sfx = false; Audio.applySettings();
    check('M2 легаси sfx=false: sfxBus = 0, музыка играет',
      Audio.sfxBus.gain.value === 0 && Audio.musicBus.gain.value === 0.3);
    s.sfx = true; Audio.applySettings();
    check('M2 sfx обратно включён: sfxBus = sfxVolume', Audio.sfxBus.gain.value === 0.5);
  }

  // ---------- 3. Unlock: resume по первому жесту ----------
  {
    const { AudioMod } = freshAudio();
    const { Audio } = await AudioMod;
    Audio.init({ volume: 0.8, muted: false, sfx: true, sfxVolume: 0.8, musicVolume: 0.4 });
    check('M3 unlock: контекст suspended до жеста', Audio.ctx.state === 'suspended' && Audio.ctx.resumed === 0);
    Audio.unlock();
    check('M3 unlock: resume() вызван, состояние running', Audio.ctx.resumed === 1 && Audio.ctx.state === 'running');
    Audio.unlock();
    check('M3 unlock: повторный вызов безопасен', Audio.ctx.resumed === 1);
  }

  // ---------- 4. Синтез: все звуки создают голоса в sfxBus ----------
  {
    const { AudioMod } = freshAudio();
    const { Audio } = await AudioMod;
    Audio.init({ volume: 1, muted: false, sfx: true, sfxVolume: 1, musicVolume: 0.4 });
    const countNodes = () => Audio.ctx.oscillators.length + Audio.ctx.sources.length;
    const before = countNodes();
    Audio.click();
    Audio.strike(0.5);
    Audio.hitBall(800);
    Audio.hitWall(400);
    Audio.hitLip(200);
    Audio.pocket();
    Audio.win();
    const created = countNodes() - before;
    check('M4 синтез: все 7 звуков создают голоса', created >= 14, `голосов: ${created}`);
    // все новые осцилляторы маршрутизированы в sfxBus (через цепочки)
    check('M4 синтез: голоса идут в sfxBus',
      Audio.ctx.oscillators.every((o) => o.connections.length > 0));
    check('M4 синтез: питч и громкость зависят от силы (hitBall 2000 vs 50)',
      (() => {
        const b1 = Audio.ctx.oscillators.length;
        Audio.ctx.currentTime += 1; // сброс троттлинга
        Audio.hitBall(2000); const f1 = Audio.ctx.oscillators[b1]?.frequency.value;
        Audio.ctx.currentTime += 1;
        Audio.hitBall(50); const f2 = Audio.ctx.oscillators[b1 + 1]?.frequency.value;
        return f1 > f2;
      })());
  }

  // ---------- 5. Лимитер перегруза ----------
  {
    const { AudioMod } = freshAudio();
    const { Audio } = await AudioMod;
    Audio.init({ volume: 1, muted: false, sfx: true, sfxVolume: 1, musicVolume: 0.4 });
    const before = Audio.ctx.oscillators.length;
    for (let i = 0; i < 40; i++) Audio.hitBall(1000); // шторм в одном кадре
    const created = Audio.ctx.oscillators.length - before;
    check('M5 лимитер: шторм 40 коллизий → не более ~2 голосов (троттлинг 30мс)', created <= 4, `создано: ${created}`);
    // бюджет: много разных типов за окно 100мс
    const before2 = Audio.ctx.oscillators.length + Audio.ctx.sources.length;
    for (let i = 0; i < 30; i++) {
      Audio.ctx.currentTime += 0.005; // внутри окна бюджета
      Audio.hitBall(500); Audio.hitWall(500); Audio.strike(0.5);
    }
    const created2 = Audio.ctx.oscillators.length + Audio.ctx.sources.length - before2;
    check('M5 лимитер: бюджет голосов на окно соблюдён', created2 <= 13 * 9, `создано: ${created2}`);
  }

  // ---------- 6. Mute глушит синтез на уровне шины ----------
  {
    const { AudioMod } = freshAudio();
    const { Audio } = await AudioMod;
    Audio.init({ volume: 0.8, muted: true, sfx: true, sfxVolume: 0.8, musicVolume: 0.4 });
    Audio.click(); Audio.strike(1); Audio.pocket();
    check('M6 mute: голоса создаются, но мастер = 0 (тишина на выходе)',
      Audio.master.gain.value === 0 && Audio.ctx.oscillators.length > 0);
  }

  // ---------- 7. Миграция настроек в storage ----------
  {
    const { StorageMod } = freshAudio(null, {
      lbh_settings_v1: JSON.stringify({ volume: 0.5, sfx: false, quality: 'low', aimHelp: 'line' }),
    });
    const { Storage } = await StorageMod;
    Storage.init();
    check('S7 миграция: старое sfx=false → sfxVolume=0', Storage.settings.sfxVolume === 0);
    check('S7 миграция: новые ключи получили дефолты', Storage.settings.musicVolume === 0.2 && Storage.settings.muted === false && Storage.settings.music === true);
    check('S7 миграция: легаси-поля сохранены', Storage.settings.volume === 0.5 && Storage.settings.sfx === false && Storage.settings.quality === 'low');
    // свежее сохранение — дефолты
    const { StorageMod: SM2 } = freshAudio(null, {});
    const { Storage: S2 } = await SM2;
    S2.init();
    check('S7 свежая установка: sfxVolume=0.8, musicVolume=0.2, muted=false, music=true',
      S2.settings.sfxVolume === 0.8 && S2.settings.musicVolume === 0.2 &&
      S2.settings.muted === false && S2.settings.music === true);
    // старое сохранение без ключа music → музыка включена по умолчанию
    const { StorageMod: SM5 } = freshAudio(null, {
      lbh_settings_v1: JSON.stringify({ volume: 0.6, sfx: true, musicVolume: 0.35 }),
    });
    const { Storage: S5 } = await SM5;
    S5.init();
    check('S7 миграция music: старое сохранение → music=true, musicVolume сохранён',
      S5.settings.music === true && S5.settings.musicVolume === 0.35);
    // явное music=false сохраняется между запусками
    const { StorageMod: SM6 } = freshAudio(null, {
      lbh_settings_v1: JSON.stringify({ music: false, musicVolume: 0.25 }),
    });
    const { Storage: S6 } = await SM6;
    S6.init();
    check('S7 миграция music: music=false сохраняется', S6.settings.music === false && S6.settings.musicVolume === 0.25);
    // сохранение не затирает осознанные значения при повторной загрузке
    S2.settings.sfxVolume = 0.3; S2.saveSettings();
    const { StorageMod: SM3 } = freshAudio(null, { lbh_settings_v1: JSON.stringify(S2.settings) });
    const { Storage: S3 } = await SM3;
    S3.init();
    check('S7 повторная загрузка: sfxVolume=0.3 не перезаписан миграцией', S3.settings.sfxVolume === 0.3);
    // нормализация выхода за диапазон
    const { StorageMod: SM4 } = freshAudio(null, { lbh_settings_v1: JSON.stringify({ sfxVolume: 5, volume: -2 }) });
    const { Storage: S4 } = await SM4;
    S4.init();
    check('S7 нормализация: значения обрезаны в 0..1', S4.settings.sfxVolume === 1 && S4.settings.volume === 0);
  }

  // ---------- 8. Звуки безопасны без контекста и при NaN ----------
  {
    const { AudioMod } = freshAudio();
    const { Audio } = await AudioMod;
    // контекст не инициализирован
    let threw = false;
    try { Audio.click(); Audio.strike(NaN); Audio.hitBall(NaN); Audio.hitWall(NaN); Audio.hitLip(NaN); Audio.pocket(); Audio.win(); }
    catch (e) { threw = true; }
    check('M8 без контекста: все звуки безопасны (no-op)', !threw);
    Audio.init({ volume: 1, muted: false, sfx: true, sfxVolume: 1, musicVolume: 0.4 });
    threw = false;
    try { Audio.strike(NaN); Audio.hitBall(NaN); Audio.hitWall(NaN); Audio.hitLip(NaN); }
    catch (e) { threw = true; }
    check('M8 NaN-strength: нет исключений и NaN-параметров',
      !threw && Number.isFinite(Audio.ctx.oscillators[0].frequency.value));
  }

  // ---------- 9. Баланс громкости и различимость тембров (корректировка SFX) ----------
  {
    const { AudioMod } = freshAudio();
    const { Audio } = await AudioMod;
    Audio.init({ volume: 1, muted: false, sfx: true, sfxVolume: 1, musicVolume: 0.4 });

    // снимает пики огибающих и стартовые частоты осцилляторов после вызова fn
    const probe = (fn) => {
      const g0 = Audio.ctx.gains.length, o0 = Audio.ctx.oscillators.length;
      Audio.ctx.currentTime += 1; // сброс троттлинга
      fn();
      const peaks = Audio.ctx.gains.slice(g0).map((g) => g.gain.sets?.[0] ?? 0);
      const freqs = Audio.ctx.oscillators.slice(o0).map((o) => o.frequency.sets?.[0] ?? 0);
      return { peaks, freqs };
    };

    const strikeP = probe(() => Audio.strike(0.8));
    const ballP = probe(() => Audio.hitBall(1000));
    const ballHardP = probe(() => Audio.hitBall(2000));
    const wallP = probe(() => Audio.hitWall(600));
    const lipP = probe(() => Audio.hitLip(300));
    const pocketP = probe(() => Audio.pocket());
    const winP = probe(() => Audio.win());
    const clickP = probe(() => Audio.click());

    // запас от перегрузки: ни один голос не превышает 0.75
    const allPeaks = [...strikeP.peaks, ...ballP.peaks, ...ballHardP.peaks, ...wallP.peaks, ...lipP.peaks, ...pocketP.peaks, ...winP.peaks, ...clickP.peaks];
    check('M9 запас: пики всех голосов ≤ 0.75', Math.max(...allPeaks) <= 0.75, `max=${Math.max(...allPeaks).toFixed(2)}`);
    // воспринимаемая громкость: пики эффектов ощутимо выше до-корректировочных
    check('M9 громкость: удар кия выраженный (пик ≥ 0.28)', Math.max(...strikeP.peaks) >= 0.28, `max=${Math.max(...strikeP.peaks).toFixed(2)}`);
    check('M9 громкость: сильное столкновение шаров (пик ≥ 0.35)', Math.max(...ballHardP.peaks) >= 0.35, `max=${Math.max(...ballHardP.peaks).toFixed(2)}`);
    // удар кия: яркий транзиент ≥ 1400 Гц
    check('M9 кий: есть яркий транзиент (частота ≥ 1400 Гц)', Math.max(...strikeP.freqs) >= 1400, `maxF=${Math.max(...strikeP.freqs)}`);
    // различимость: доминирующие (первые) тона не пересекаются:
    // шары (высокий клак) > губа (средний) > борт (низкий ток)
    const [ballF, lipF, wallF] = [ballP.freqs[0], lipP.freqs[0], wallP.freqs[0]];
    check('M9 различимость: шары выше губы, губа выше борта', ballF > lipF && lipF > wallF,
      `ball=${ballF} lip=${lipF} wall=${wallF}`);
    // зависимость от силы: сильный удар шара громче слабого
    const soft = probe(() => Audio.hitBall(60));
    const hard = ballHardP;
    check('M9 сила: сильное столкновение громче слабого',
      Math.max(...hard.peaks) > Math.max(...soft.peaks),
      `hard=${Math.max(...hard.peaks).toFixed(2)} soft=${Math.max(...soft.peaks).toFixed(2)}`);
    check('M9 сила: сильное столкновение выше тоном',
      Math.max(...hard.freqs) > Math.max(...soft.freqs));
  }

  // ---------- 10–17. Музыкальный проигрыватель (этап C2: готовые композиции) ----------
  {
    const { AudioMod } = freshAudio();
    const { Audio } = await AudioMod;
    const s = { volume: 0.8, muted: false, sfx: true, sfxVolume: 1, musicVolume: 0.4 };
    Audio.init(s);
    Audio._unlocked = false;
    Audio._stopMusic(); // чистое состояние (синглтон между блоками)

    // M10: запуск только после жеста пользователя
    Audio.applySettings();
    check('M10 музыка: до жеста ничего не запускается', FakeMedia.all.length === 0);
    Audio.unlock();
    check('M10 музыка: один элемент после unlock, играет',
      FakeMedia.all.length === 1 && FakeMedia.all[0].playCalls === 1 && !FakeMedia.all[0].paused);
    check('M10 музыка: src из списка композиций', MUSIC_TRACKS.includes(FakeMedia.all[0].src));
    Audio._fadesSettle();
    const target = Math.min(1, s.volume * s.musicVolume);
    check('M10 музыка: громкость = volume×musicVolume (плавно дошли)',
      Math.abs(FakeMedia.all[0].volume - target) < 0.01, `vol=${FakeMedia.all[0].volume.toFixed(3)} target=${target}`);

    // M11: случайный порядок без немедленного повтора
    const sequence = [FakeMedia.all.find((m) => m.paused === false)?.src];
    for (let i = 0; i < 12; i++) {
      const prev = FakeMedia.all.find((m) => !m.paused)?.src;
      Audio._musicNext();
      Audio._fadesSettle();
      const cur = FakeMedia.all.find((m) => !m.paused)?.src;
      check(`M11 переход ${i + 1}: не повторяет предыдущий трек`, cur !== undefined && cur !== prev, `${prev} → ${cur}`);
      check(`M11 переход ${i + 1}: играет ровно одна композиция`, FakeMedia.all.filter((m) => !m.paused).length === 1);
      sequence.push(cur);
    }

    // M12: конец трека → следующий (событие ended)
    const cur12 = FakeMedia.all.find((m) => !m.paused);
    cur12.trigger('ended');
    Audio._fadesSettle();
    const next12 = FakeMedia.all.find((m) => !m.paused);
    check('M12 ended: переключение на следующий трек', next12 !== undefined && next12 !== cur12);
    check('M12 ended: без немедленного повтора', next12.src !== cur12.src);
    check('M12 ended: старый элемент остановлен', cur12.paused);

    // M13: кроссфейд — во время перехода два слота, громкости движутся навстречу
    const a = FakeMedia.all.find((m) => !m.paused);
    const others = FakeMedia.all.filter((m) => m !== a);
    Audio._musicNext(); // запустили кроссфейд, НЕ завершаем
    const playing = FakeMedia.all.filter((m) => !m.paused);
    check('M13 кроссфейд: во время перехода играют 2 слота', playing.length === 2, `playing=${playing.length}`);
    const incoming = playing.find((m) => m !== a);
    check('M13 кроссфейд: входящий громкость 0 → рост', incoming.volume >= 0 && incoming.volume <= 0.5);
    Audio._fadesSettle();
    check('M13 кроссфейд: после завершения играет одна композиция',
      FakeMedia.all.filter((m) => !m.paused).length === 1);
    check('M13 кроссфейд: исходящий остановлен на 0', a.paused && a.volume === 0);
    void others;

    // M14: пауза — приглушение наполовину, возврат
    const base = Math.min(1, s.volume * s.musicVolume);
    Audio.setPaused(true); Audio._fadesSettle();
    const cur14 = FakeMedia.all.find((m) => !m.paused);
    check('M14 пауза: громкость наполовину', Math.abs(cur14.volume - base * 0.5) < 0.01, `vol=${cur14.volume.toFixed(3)}`);
    Audio.setPaused(false); Audio._fadesSettle();
    check('M14 продолжение: громкость восстановлена', Math.abs(cur14.volume - base) < 0.01);

    // M15: mute плавно затухает, плеер останавливается, ресурсы освобождаются
    const els15 = [...FakeMedia.all];
    s.muted = true; Audio.applySettings();
    check('M15 mute: управление остановлено сразу (переключений треков нет)',
      Audio._musicPlaying === false);
    Audio._fadesSettle();
    check('M15 mute: после затухания всё на паузе и освобождено',
      FakeMedia.all.every((m) => m.paused) && els15.every((m) => m.src === '' && m.loadCalls > 0));
    s.muted = false; Audio.applySettings();
    check('M15 unmute: музыка снова играет', Audio._musicPlaying && FakeMedia.all.some((m) => !m.paused));

    // M16: musicVolume управляет плеером на ходу
    s.musicVolume = 0; Audio.applySettings();
    check('M16 musicVolume=0: остановка', !Audio._musicPlaying && FakeMedia.all.every((m) => m.paused));
    s.musicVolume = 0.4; Audio.applySettings();
    check('M16 musicVolume>0: перезапуск', Audio._musicPlaying && FakeMedia.all.some((m) => !m.paused));
    const cur16 = FakeMedia.all.find((m) => !m.paused);
    Audio._fadesSettle();
    check('M16 musicVolume: громкость применилась', Math.abs(cur16.volume - base) < 0.01);

    // M17: утечки — серия переходов, затем полная уборка
    for (let i = 0; i < 5; i++) { Audio._musicNext(); Audio._fadesSettle(); }
    check('M17 утечки: после серии переходов играет одна композиция',
      FakeMedia.all.filter((m) => !m.paused).length === 1);
    const all17 = [...FakeMedia.all];
    Audio._stopMusic();
    check('M17 утечки: все элементы остановлены', all17.every((m) => m.paused));
    check('M17 утечки: фейдов нет, слоты очищены', Audio._fades.length === 0 && Audio._musicSlots.every((x) => x === null));
    // повторный запуск после остановки
    Audio.unlock();
    check('M17 утечки: перезапуск работает', Audio._musicPlaying && FakeMedia.all.some((m) => !m.paused));

    // M18: переключатель «Музыка Вкл/Выкл» с плавным затуханием/появлением
    Audio._fadesSettle();
    const cur18 = FakeMedia.all.find((m) => !m.paused);
    const vol18 = cur18 ? cur18.volume : 0;
    s.music = false; Audio.applySettings();
    check('M18 музыка off: затухание запущено (элемент ещё не остановлен мгновенно)',
      Audio._musicPlaying === false && cur18 && cur18.src !== '');
    Audio._fadesSettle();
    check('M18 музыка off: плавное затухание до 0, затем пауза и освобождение',
      cur18.paused && cur18.volume === 0 && cur18.src === '' && cur18.loadCalls > 0);
    check('M18 музыка off: слоты очищены', Audio._musicSlots.every((x) => x === null));
    s.music = true; Audio.applySettings();
    check('M18 музыка on: запускается снова', Audio._musicPlaying && FakeMedia.all.some((m) => !m.paused));
    Audio._fadesSettle();
    const new18 = FakeMedia.all.find((m) => !m.paused);
    check('M18 музыка on: громкость плавно возвращена к целевой',
      Math.abs(new18.volume - Math.min(1, s.volume * s.musicVolume)) < 0.01);
    // быстрый toggle off→on во время затухания: без конфликтов, одна играющая
    s.music = false; Audio.applySettings();
    s.music = true; Audio.applySettings();
    Audio._fadesSettle();
    check('M18 быстрый toggle: ровно одна играющая композиция',
      FakeMedia.all.filter((m) => !m.paused).length === 1);
    Audio._stopMusic();
    void vol18;
  }

  // ---------- 19. Баланс: эффекты отчётливо слышны поверх музыки ----------
  {
    const { AudioMod } = freshAudio();
    const { Audio } = await AudioMod;
    Audio.init({ volume: 1, muted: false, sfx: true, sfxVolume: 1, musicVolume: 0.2 });
    // целевая громкость музыки при дефолтных настройках не превышает 0.2
    check('M19 баланс: целевая громкость музыки ≤ 0.2', Audio._musicTarget() <= 0.2,
      `target=${Audio._musicTarget().toFixed(2)}`);
    // пики эффектов минимум вдвое выше громкости музыки
    const peaks = [];
    const g0 = Audio.ctx.gains.length;
    Audio.ctx.currentTime += 1;
    Audio.hitBall(2000); Audio.hitWall(2000); Audio.strike(1);
    for (const g of Audio.ctx.gains.slice(g0)) {
      if (g.gain.sets) peaks.push(...g.gain.sets.filter((v) => v > 0.005));
    }
    check('M19 баланс: пики SFX ≥ 2× громкость музыки', Math.max(...peaks) >= 2 * 0.2,
      `maxSFX=${Math.max(...peaks).toFixed(2)}`);
  }

  if (failures) {
    console.error(`\nАудио-тесты провалены: ${failures}.`);
    process.exit(1);
  }
  console.log('\nВсе аудио-проверки пройдены.');
  process.exit(0); // завершить отложенные таймеры планировщика музыки
})();
