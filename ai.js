'use strict';
/* ИИ-противник: планирует весь ход целиком (до двух юнитов: движение + действие).
 * Перебирает варианты на копии партии настоящими правилами сервера, оценивает позицию с учётом ролей юнитов
 * и того, чем соперник сможет ответить. Сложный дополнительно разыгрывает лучший ответный ход соперника.
 * Честный: не видит скрытых Диверсантов и чужих мин, не знает, что лежит в ящиках. */
const R = require('./public/shared.js');

const N = R.N;
const T_ = R.UNIT_TYPES;

// beam — сколько веток держим, top — сколько готовых ходов перепроверяем, defense — вес угрозы от соперника,
// noise — случайность, reply — ширина поиска ответного хода, budget — потолок времени на ход (мс)
const LEVELS = {
  easy: { beam: 2, top: 2, defense: 0.08, noise: 32, reply: 0, budget: 60, hunt: 0.3, roles: 0.8 },
  medium: { beam: 4, top: 3, defense: 0.4, noise: 26, reply: 0, budget: 160, hunt: 1, roles: 1 },
  hard: { beam: 32, top: 14, defense: 0.85, noise: 0.3, reply: 4, budget: 600, hunt: 1.25, roles: 1 },
};

// Ценность юнита для размена (Командир считается отдельно, по здоровью)
const VALUE = {
  assault: 34, sniper: 48, scout: 32, skeleton: 18, medic: 42, drone: 28, shieldbearer: 38, signaller: 32, defender: 34,
  grenadier: 48, heavy: 46, engineer: 46, sapper: 36, liquidator: 50, saboteur: 54, tracker: 32, necromancer: 56,
  zombie: 9, paramedic: 48, poisoner: 46, elephant: 72, icemage: 66, bishop: 64, sosud: 76, turret: 18, barrier: 3, elf: 40,
};
// Кто в строю держится позади: лечат, призывают, усиливают
const BACKLINE = new Set(['medic', 'paramedic', 'signaller', 'engineer', 'necromancer', 'elf']);
const WIN = 1e6;

const enemy = (s) => (s === 'blue' ? 'red' : 'blue');

// ---------------------------------------------------------------- Копия партии
function cloneState(g) {
  return {
    sim: true,
    walls: g.walls.slice(),
    units: g.units.map((u) => {
      const c = Object.assign({}, u);
      if (u.buffs) c.buffs = Object.assign({}, u.buffs);
      if (u.item) c.item = Object.assign({}, u.item);
      return c;
    }),
    crates: g.crates.slice(),
    mines: g.mines.slice(),
    turn: g.turn, round: g.round, turnNo: g.turnNo, activated: g.activated.slice(), winner: g.winner,
    luck: Object.assign({}, g.luck),
    luckBuff: { blue: g.luckBuff.blue && Object.assign({}, g.luckBuff.blue), red: g.luckBuff.red && Object.assign({}, g.luckBuff.red) },
    grabbed: g.grabbed ? Object.assign({}, g.grabbed) : { blue: 0, red: 0 },
    log: [], seq: g.seq, turnEndsAt: 0, events: null,
  };
}
// То, что знает сторона: без скрытых врагов и чужих мин (кроме увиденных Сапёром)
function viewFor(g, side) {
  const v = cloneState(g);
  v.units = v.units.filter((u) => !(u.alive && u.side !== side && R.isHidden(g, u)));
  // чужой подарок Эльфа для этой стороны — обычный ящик
  v.crates = g.crates.map((c) => (c.gift && c.gift !== side ? { id: c.id, x: c.x, y: c.y } : c));
  v.mines = g.mines.filter((m) => m.side === side ||
    g.units.some((u) => u.alive && u.side === side && T_[u.type].mineSight && R.cheb(u, m) <= T_[u.type].mineSight));
  return v;
}

// ---------------------------------------------------------------- Быстрая геометрия
function makeBoard(st) {
  const wall = new Uint8Array(N * N), block = new Uint8Array(N * N), occ = new Array(N * N).fill(null);
  for (const w of st.walls) { wall[w.y * N + w.x] = 1; block[w.y * N + w.x] = 1; }
  for (const u of st.units) {
    if (!u.alive) continue;
    occ[u.y * N + u.x] = u;
    if (T_[u.type].blocksLOS) block[u.y * N + u.x] = 1;
  }
  return { wall, block, occ };
}
function lineClear(b, x0, y0, x1, y1) {
  const dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1, dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
  let err = dx + dy, x = x0, y = y0;
  for (;;) {
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x += sx; }
    if (e2 <= dx) { err += dx; y += sy; }
    if (x === x1 && y === y1) return true;
    if (b.block[y * N + x]) return false;
  }
}
const los = (b, ax, ay, bx, by) => lineClear(b, ax, ay, bx, by) || lineClear(b, bx, by, ax, ay);
function diagClear(b, self, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  if (!dx || Math.abs(dx) !== Math.abs(dy)) return false;
  const sx = Math.sign(dx), sy = Math.sign(dy);
  for (let i = 1; i < Math.abs(dx); i++) {
    const k = (ay + sy * i) * N + (ax + sx * i);
    if (b.wall[k] || (b.occ[k] && b.occ[k] !== self)) return false;
  }
  return true;
}
const STEPS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const AROUND = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
// Клетки, откуда юнит сможет бить в свой следующий ход (включая текущую)
function reachCells(b, u) {
  const T = T_[u.type];
  const start = u.y * N + u.x;
  const out = [start];
  if (T.static || u.frozen > 0) return out;
  const range = Math.max(1, T.move + ((u.buffs && u.buffs.move) || 0) - (u.slowNext ? 1 : 0));
  const seen = new Uint8Array(N * N);
  seen[start] = 1;
  const free = (x, y) => x >= 0 && y >= 0 && x < N && y < N && !b.wall[y * N + x] && !b.occ[y * N + x];
  if (T.bishop) {
    for (const [dx, dy] of AROUND) if (free(u.x + dx, u.y + dy)) { seen[(u.y + dy) * N + u.x + dx] = 1; out.push((u.y + dy) * N + u.x + dx); }
    for (const [dx, dy] of R.DIAG) for (let x = u.x + dx, y = u.y + dy; free(x, y); x += dx, y += dy) if (!seen[y * N + x]) { seen[y * N + x] = 1; out.push(y * N + x); }
    return out;
  }
  let layer = [start];
  for (let d = 0; d < range && layer.length; d++) {
    const next = [];
    for (const k of layer) {
      const x = k % N, y = (k / N) | 0;
      for (const [dx, dy] of STEPS) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= N || ny >= N) continue;
        const nk = ny * N + nx;
        if (seen[nk]) continue;
        const o = b.occ[nk];
        if (T.trample) { if (o && o.side === u.side) continue; }
        else if (o || (b.wall[nk] && !T.fly)) continue;
        seen[nk] = 1;
        next.push(nk);
        if (!b.wall[nk] && !o) out.push(nk);
      }
    }
    layer = next;
  }
  return out;
}
// Расстояние (в обход стен) от ближайшего юнита из списка до каждой клетки
function distField(b, units) {
  const dist = new Array(N * N).fill(99);
  let layer = [];
  for (const u of units) { dist[u.y * N + u.x] = 0; layer.push(u.y * N + u.x); }
  for (let d = 1; layer.length; d++) {
    const next = [];
    for (const k of layer) {
      const x = k % N, y = (k / N) | 0;
      for (const [dx, dy] of STEPS) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= N || ny >= N) continue;
        const nk = ny * N + nx;
        if (dist[nk] <= d || b.wall[nk]) continue;
        dist[nk] = d;
        next.push(nk);
      }
    }
    layer = next;
  }
  return dist;
}

// ---------------------------------------------------------------- Угрозы
// Максимальный урон, который юнит e способен нанести по t в свой следующий ход
function strikeDamage(b, e, t, cells) {
  const T = T_[e.type], TT = T_[t.type];
  const dmg = R.unitDmg(e), range = R.unitRange(e);
  const item = e.item;
  const sniper = R.sniperLocked(e);
  const maxReach = Math.max(range, T.ability === 'freeze' ? R.FREEZE.range : 0, item && item.type === 'shotgun' ? 2 : 0);
  let best = 0;
  for (const k of cells) {
    const x = k % N, y = (k / N) | 0;
    const d = Math.max(Math.abs(x - t.x), Math.abs(y - t.y));
    if (d > maxReach) continue;
    const here = x === e.x && y === e.y;
    if (sniper && !here) continue; // Снайпер не стреляет после движения
    let v = 0;
    if (d >= T.minRange && d <= range && (T.bishop ? diagClear(b, e, x, y, t.x, t.y) : T.lob || los(b, x, y, t.x, t.y))) {
      v = dmg;
      if (T.scatter && d >= 2) v = Math.max(1, v - 1);
      if (T.backstab && !TT.detect && R.isBehind({ x, y }, t)) v = t.type === 'commander' ? Math.min(v * 2, 6) : Math.max(v, t.hp);
      if (T.ability === 'double' && d === 1 && !(e.doubleCd > 1)) v = dmg * 2;
    }
    if (item && item.type === 'shotgun' && d >= 1 && d <= 2 && los(b, x, y, t.x, t.y)) v = Math.max(v, R.itemStat('shotgun', item.tier, 'dmg'));
    if (T.ability === 'detonate' && d <= 1) v = Math.max(v, R.DETONATE.dmg);
    if (T.ability === 'freeze' && !(e.freezeCd > 1) && d <= R.FREEZE.range && los(b, x, y, t.x, t.y)) v = Math.max(v, 1);
    if (v > best) { best = v; if (best >= t.hp) break; }
  }
  return best;
}
function lossFor(t, dmg, hp) {
  if (t.type === 'commander') return dmg >= hp ? 4000 : dmg * (hp <= 6 ? 22 : 13);
  const v = VALUE[t.type] || 30;
  return dmg >= hp ? v * (0.45 + 0.55 * hp / t.maxHp) + 8 : v * 0.55 * dmg / t.maxHp;
}
// Сколько сторона att может отнять у соперника за свой ход (два самых опасных юнита + турели и зомби)
function threatValue(st, b, att) {
  const attackers = [], autos = [], targets = [];
  for (const u of st.units) {
    if (!u.alive) continue;
    if (u.side === att) {
      if (T_[u.type].static || T_[u.type].auto) { if (T_[u.type].dmg > 0) autos.push(u); } else attackers.push(u);
    } else if (!R.isHidden(st, u)) targets.push(u);
  }
  if (!targets.length) return 0;
  const aura = targets.map((t) => st.units.some((o) => o.alive && o !== t && o.side === t.side && T_[o.type].aura && R.cheb(o, t) <= 1));
  const hits = attackers.map((e) => {
    const cells = reachCells(b, e);
    return targets.map((t, i) => {
      let v = strikeDamage(b, e, t, cells);
      if (v > 1 && aura[i] && !T_[e.type].backstab) v -= 1;
      return v;
    });
  });
  const hp = targets.map((t) => t.hp);
  const shield = targets.map((t) => (t.item && t.item.type === 'shield' ? t.item.charges : 0));
  let total = 0;
  const apply = (i, dmg) => {
    if (shield[i] > 0) { shield[i]--; total += 8; return; }
    const d = Math.min(dmg, hp[i]);
    if (d <= 0) return;
    total += lossFor(targets[i], d, hp[i]);
    hp[i] -= d;
  };
  for (const a of autos) {
    const cells = T_[a.type].auto ? reachCells(b, a) : null;
    let pick = -1;
    targets.forEach((t, i) => {
      const can = cells
        ? cells.some((k) => Math.max(Math.abs(k % N - t.x), Math.abs(((k / N) | 0) - t.y)) <= 1)
        : R.cheb(a, t) <= T_[a.type].range && R.cheb(a, t) >= T_[a.type].minRange && los(b, a.x, a.y, t.x, t.y);
      if (can && hp[i] > 0 && (pick < 0 || hp[i] < hp[pick])) pick = i;
    });
    if (pick >= 0) apply(pick, R.unitDmg(a));
  }
  // Можно ли добить Командира двумя атаками — это проверяется отдельно, самое важное
  const ci = targets.findIndex((t) => t.type === 'commander');
  if (ci >= 0) {
    const two = hits.map((h) => h[ci]).sort((x, y) => y - x).slice(0, 2).reduce((a, v) => a + v, 0);
    if (two - shield[ci] * 3 >= hp[ci] && hp[ci] > 0) total += 3000;
  }
  const used = new Set();
  for (let pick = 0; pick < 2; pick++) {
    let be = -1, bt = -1, bv = 0;
    for (let e = 0; e < attackers.length; e++) {
      if (used.has(e)) continue;
      for (let i = 0; i < targets.length; i++) {
        const v = hits[e][i];
        if (v <= 0 || hp[i] <= 0) continue;
        const gain = shield[i] > 0 ? 8 : lossFor(targets[i], Math.min(v, hp[i]), hp[i]);
        if (gain > bv) { bv = gain; be = e; bt = i; }
      }
    }
    if (be < 0) break;
    used.add(be);
    apply(bt, hits[be][bt]);
  }
  return total;
}

// ---------------------------------------------------------------- Оценка позиции
function material(u) {
  const T = T_[u.type];
  let v;
  if (u.type === 'commander') v = u.hp * 13 - Math.max(0, 5 - u.hp) * 12;
  else v = (VALUE[u.type] || 30) * (0.4 + 0.6 * u.hp / u.maxHp) + Math.max(0, u.maxHp - T.hp) * 2;
  if (u.item) {
    const c = u.item.charges || 1;
    v += u.item.type === 'shield' ? 9 * c : u.item.type === 'shotgun' ? 13 * c : 6 * c;
  }
  const bf = u.buffs || {};
  v += (bf.dmg || 0) * 10 + (bf.range || 0) * 6 + (bf.move || 0) * 4 + (bf.steady || 0) * 10;
  if (u.poisoned > 0) v -= (u.poisonStacks || 1) * u.poisoned * (u.type === 'commander' ? 6 : 5);
  if (u.frozen > 0 && !T.static) v -= u.frozen * 6;
  return v;
}

// Расстановка по ролям: бойцы идут вперёд, поддержка и Командир — за их спинами
function positionValue(st, b, side, cfg) {
  const mine = st.units.filter((u) => u.alive && u.side === side);
  const foes = st.units.filter((u) => u.alive && u.side !== side && u.type !== 'barrier' && !R.isHidden(st, u));
  if (!foes.length) return 0;
  const dist = distField(b, foes);
  const at = (u) => Math.min(dist[u.y * N + u.x], 14);
  const mobile = mine.filter((u) => !T_[u.type].static && !T_[u.type].auto);
  const fighters = mobile.filter((u) => u.type !== 'commander' && !BACKLINE.has(u.type) && u.type !== 'saboteur');
  const front = fighters.length ? Math.min(...fighters.map(at)) : null;
  const alone = !mobile.some((u) => u.type !== 'commander');
  const push = 1 + Math.max(0, st.round - 6) * 0.14; // затянувшийся бой — давим сильнее
  const ec = foes.find((f) => f.type === 'commander');
  let s = 0;
  for (const u of mobile) {
    const T = T_[u.type];
    const d = at(u);
    if (u.type === 'commander') {
      if (alone || st.round >= 16) s -= d * 2.5 * push;
      else {
        s -= Math.max(0, 5 - d) * 5 * cfg.roles;
        if (front != null && d <= front) s -= (front - d + 1) * 6 * cfg.roles;
      }
      continue;
    }
    if (BACKLINE.has(u.type) && front != null) {
      if (d <= front + 0) s -= (front - d + 1) * 8 * cfg.roles; // впереди бойцов — нельзя
      if (d <= 2) s -= (3 - d) * 6 * cfg.roles;
      s -= Math.max(0, d - front - 3) * 1.5 * push; // и не отставать слишком далеко
      if (u.type === 'medic') {
        let w = null;
        for (const a of mine) if (a !== u && !T_[a.type].static && (!w || a.maxHp - a.hp > w.maxHp - w.hp)) w = a;
        if (w && w.maxHp > w.hp) s -= R.cheb(u, w) * 2 * cfg.roles;
        else s -= Math.max(0, Math.min(...mine.filter((a) => a !== u).map((a) => R.cheb(u, a)), 9) - 1) * 1.5;
      }
      if (u.type === 'paramedic' && (u.reviveUses || 0) < R.REVIVE.uses) {
        const dead = st.units.filter((a) => a.side === side && R.revivable(st, a));
        if (dead.length) s -= Math.min(...dead.map((a) => R.cheb(u, a))) * 2.5;
      }
      continue;
    }
    if (u.type === 'saboteur') {
      s -= d * 1.4 * push;
      if (R.isHidden(st, u)) s += 9;
    } else if (R.unitRange(u) >= 3) {
      s -= Math.abs(d - 3) * 2 * push; // стрелки держат дистанцию
      if (d <= 1) s -= 8;
    } else {
      s -= d * (T.role === 'tank' ? 2 : 1.7) * push;
    }
    if (ec) s -= R.cheb(u, ec) * 0.7 * cfg.hunt * push;
    if (T.aura) s += Math.min(3, mine.filter((a) => a !== u && !T_[a.type].static && R.cheb(a, u) <= 1).length) * 3;
    if (st.crates.length) s -= Math.min(...st.crates.map((c) => R.cheb(u, c))) * (u.type === 'scout' ? 0.8 : 0.25);
  }
  return s;
}

function evaluate(st, side, cfg, defense) {
  if (st.winner) return st.winner === side ? WIN : -WIN;
  const foe = enemy(side);
  const b = makeBoard(st);
  let s = 0;
  for (const u of st.units) if (u.alive) s += u.side === side ? material(u) : -material(u) * 1.05;
  s += ((st.grabbed[side] || 0) - (st.grabbed[foe] || 0)) * 15;
  s += positionValue(st, b, side, cfg);
  for (const m of st.mines) {
    if (m.side !== side) continue;
    if (st.units.some((u) => u.alive && u.side === foe && R.cheb(u, m) <= 3)) s += 4;
  }
  // свой подарок на пути врага — ловушка, рядом со своими — запас лута
  for (const c of st.crates) {
    if (c.gift !== side) continue;
    if (st.units.some((u) => u.alive && u.side === foe && R.cheb(u, c) <= 2)) s += 6;
    else if (st.units.some((u) => u.alive && u.side === side && R.cheb(u, c) <= 2)) s += 3;
  }
  if (defense > 0) s -= threatValue(st, b, foe) * defense;
  s += Math.min(threatValue(st, b, side), 200) * 0.12; // держим соперника под прицелом
  return s;
}
// Недоделанный ход: юнит уже подошёл, но ещё не ударил — учитываем лучший доступный удар
function potential(st, side) {
  if (st.turn !== side || st.winner) return 0;
  let s = 0;
  for (const u of st.units) {
    if (!u.alive || u.side !== side || !st.activated.includes(u.id) || !R.canShoot(st, u)) continue;
    let best = 0;
    for (const t of R.targets(st, u, 'normal')) {
      if (R.isHidden(st, t)) continue;
      const info = R.attackInfo(st, u, t, 'normal');
      best = Math.max(best, lossFor(t, Math.min(info.dmg, t.hp), t.hp));
    }
    s += Math.min(best, 600);
  }
  return s * 0.9;
}

// ---------------------------------------------------------------- Варианты действий
function canHitFrom(st, u, cell, f) {
  if (!T_[u.type].bishop) return R.canFireAt(st, u, cell, f);
  const ox = u.x, oy = u.y;
  u.x = -9; u.y = -9; // свою старую клетку линия не закрывает
  const r = R.canFireAt(st, u, cell, f);
  u.x = ox; u.y = oy;
  return r;
}
const nearestFoe = (foes, c) => foes.reduce((m, f) => Math.min(m, R.cheb(c, f)), 99);
// Мины, преграды и турели интересны только у тех клеток, что ближе к врагу
const closest = (cells, foes, n) => cells.slice().sort((a, b) => nearestFoe(foes, a) - nearestFoe(foes, b)).slice(0, n);

function actionsFor(st, side, aggressive) {
  const out = [];
  const foes = st.units.filter((o) => o.alive && o.side !== side && !R.isHidden(st, o));
  for (const u of st.units) {
    if (!u.alive || u.side !== side || !R.canUseUnit(st, u)) continue;
    if (R.canShoot(st, u)) {
      for (const t of R.targets(st, u, 'normal')) if (!R.isHidden(st, t)) out.push({ type: 'attack', unitId: u.id, targetId: t.id });
      if (u.item && u.item.type === 'shotgun') {
        for (const t of R.targets(st, u, 'shotgun')) if (!R.isHidden(st, t)) out.push({ type: 'shotgun', unitId: u.id, targetId: t.id });
      }
    }
    const ab = T_[u.type].ability;
    let cells = ab ? R.abilityTargets(st, u) : [];
    if (ab === 'mines' || ab === 'barrier' || ab === 'turret') cells = aggressive || !foes.length || nearestFoe(foes, u) > 5 ? [] : closest(cells, foes, 4);
    if (ab === 'raise' && aggressive) cells = [];
    // Эльф: подарок в руки любому союзнику или на клетку поближе к врагу (ловушка)
    if (ab === 'gift') cells = cells.filter((c) => c.id).concat(aggressive ? [] : closest(cells.filter((c) => !c.id), foes, 3));
    for (const c of cells) out.push({ type: 'ability', unitId: u.id, x: c.x, y: c.y });
    if (!aggressive && u.item && u.item.type === 'landmine' && R.canAct(st, u) && nearestFoe(foes, u) <= 4) {
      for (const c of closest(R.mineCells(st, u), foes, 3)) out.push({ type: 'mine', unitId: u.id, x: c.x, y: c.y });
    }
    if (R.canMove(st, u)) {
      const useful = (c) => R.canAct(st, u) && !(R.sniperLocked(u)) && foes.some((f) => canHitFrom(st, u, c, f));
      for (const c of R.moveCells(st, u)) {
        if (aggressive && !useful(c)) continue;
        out.push({ type: 'move', unitId: u.id, x: c.x, y: c.y });
      }
      if (R.canJet(st, u)) {
        const jumps = R.jetpackCells(st, u).filter((c) => useful(c) || R.crateAt(st, c.x, c.y));
        for (const c of jumps.slice(0, 6)) out.push({ type: 'jetpack', unitId: u.id, x: c.x, y: c.y });
      }
    }
  }
  return out;
}

function hashState(st) {
  let h = st.turn + st.activated.slice().sort().join() + '|' + st.crates.length + '|';
  for (const u of st.units) {
    if (!u.alive) continue;
    h += `${u.id}:${u.x}${u.y},${u.hp},${+u.moved}${+u.acted}${u.frozen || 0}${u.item ? u.item.type + u.item.charges : ''};`;
  }
  for (const m of st.mines) h += 'm' + m.x + m.y;
  return h;
}

// ---------------------------------------------------------------- Поиск
const now = () => Number(process.hrtime.bigint() / 1000000n);
// Перебор отдаёт управление каждые несколько миллисекунд, чтобы сервер не «замирал»
function makeYielder() {
  let last = now();
  return async () => {
    if (now() - last < 12) return;
    await new Promise((r) => setImmediate(r));
    last = now();
  };
}

function apply(engine, st, side, a) {
  const next = cloneState(st);
  const res = engine.apply(next, side, a);
  return res.err ? null : next;
}
function finishTurn(engine, st, side) {
  const s = cloneState(st);
  if (s.turn === side && !s.winner) engine.endTurn(s);
  return s;
}

// Лучший ответ соперника: только удары и подходы под удар
async function bestReply(engine, st, side, cfg, pause) {
  let best = { st: finishTurn(engine, st, side), q: -Infinity };
  best.q = evaluate(best.st, side, cfg, 0);
  let frontier = [st];
  const seen = new Set();
  for (let depth = 0; depth < 4 && frontier.length; depth++) {
    const next = [];
    for (const node of frontier) {
      if (node.turn !== side || node.winner) continue;
      for (const a of actionsFor(node, side, true)) {
        const s = apply(engine, node, side, a);
        if (!s) continue;
        const h = hashState(s);
        if (seen.has(h)) continue;
        seen.add(h);
        if (s.winner === side) return s;
        const q = evaluate(s, side, cfg, 0);
        next.push({ s, q: q + potential(s, side) });
        if (q > best.q) best = { st: s, q };
        await pause();
      }
    }
    next.sort((a, b) => b.q - a.q);
    frontier = next.slice(0, cfg.reply).map((n) => n.s);
  }
  return finishTurn(engine, best.st, side);
}

/* План хода: список действий по порядку. engine: { apply(state, side, action) → { err }, endTurn(state) } */
async function planTurn(game, side, level, engine, banned) {
  const cfg = LEVELS[level] || LEVELS.medium;
  const started = now();
  const pause = makeYielder();
  const noise = () => (Math.random() - 0.5) * cfg.noise * 2;
  const root = viewFor(game, side);
  const foe = enemy(side);
  const start = { st: root, plan: [], end: evaluate(root, side, cfg, cfg.defense) + noise() };
  let done = [start];
  let frontier = [start];
  const seen = new Set([hashState(root)]);

  for (let depth = 0; depth < 6 && frontier.length; depth++) {
    const next = [];
    // время делится между уровнями перебора, чтобы хватило и на действия второго юнита
    const deadline = started + cfg.budget * Math.min(0.75, 0.2 * (depth + 1));
    for (const node of frontier) {
      if (node.st.turn !== side || node.st.winner) continue;
      if (now() > deadline && next.length >= cfg.beam) break;
      for (const a of actionsFor(node.st, side, false)) {
        if (!node.plan.length && banned && banned.has(JSON.stringify(a))) continue;
        const st = apply(engine, node.st, side, a);
        if (!st) continue;
        const h = hashState(st);
        if (seen.has(h)) continue;
        seen.add(h);
        const plan = node.plan.concat(a);
        if (st.winner === side) return plan;
        const end = evaluate(st, side, cfg, cfg.defense) + noise();
        next.push({ st, plan, end, q: end + potential(st, side) });
        await pause();
      }
    }
    next.sort((a, b) => b.q - a.q);
    frontier = next.slice(0, cfg.beam);
    done = done.concat(next.slice().sort((a, b) => b.end - a.end).slice(0, cfg.top));
  }

  // Перепроверка лучших ходов: конец хода по-настоящему (турели, зомби, яд) и ответ соперника
  done.sort((a, b) => b.end - a.end);
  let best = null;
  let checked = 0;
  for (const node of done.slice(0, cfg.top)) {
    // время вышло — выбираем из уже проверенных: оценки с ответом соперника и без него несравнимы
    if (cfg.reply && checked >= 3 && now() - started > cfg.budget * 1.8) break;
    checked++;
    const after = finishTurn(engine, node.st, side);
    let score = evaluate(after, side, cfg, cfg.defense);
    if (cfg.reply && !after.winner) {
      const answered = await bestReply(engine, after, foe, cfg, pause);
      score = score * 0.45 + evaluate(answered, side, cfg, cfg.defense * 0.25) * 0.55;
    }
    score += noise();
    if (!best || score > best.score) best = { score, plan: node.plan };
    await pause();
  }
  return best ? best.plan : [];
}

module.exports = { planTurn, LEVELS };
