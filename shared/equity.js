// Each player's chance of winning when everyone left is all in and the cards are face up, worked out
// in the browser from the cards on the table only (folded cards count as unknown).
// Hold'em is worked out exactly, every board there could be (before the flop too); Omaha exactly from
// the flop on, and before it from every flop with a few turns and rivers each (within a tenth or two). The hands are
// scored from bit masks (evaluator.js, rankScore), the same scores as bestHand, many times faster.
import { CARD_BIT, CARD_SUIT, rankScore, flushScore } from './evaluator.js';
import { CANONICAL_DECK } from './cards.js';

// recent answers, and on the flop the next street's for every possible turn (about 45 of them)
const cache = new Map();
const CACHE_MAX = 300;
function remember(key, value) {
  cache.set(key, value);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// The key an answer is kept under, the same here and in the page (table.js asks the worker for it).
export const oddsKey = (hands, boards, omaha, out = []) => JSON.stringify([hands.map((h) => [h.seat, h.hole]), boards, omaha, out]);

// For hold'em hands: a function scoring every hand on a full board (five cards as bits bb and suits bs)
// into sc. Seven cards cannot hold a flush and a full house at once, so a flush settles it.
function holdemScorer(hands) {
  const H = hands.length;
  const b1 = new Int32Array(H), b2 = new Int32Array(H), s1 = new Int32Array(H), s2 = new Int32Array(H);
  hands.forEach((h, x) => { b1[x] = CARD_BIT[h.hole[0]]; b2[x] = CARD_BIT[h.hole[1]]; s1[x] = CARD_SUIT[h.hole[0]]; s2[x] = CARD_SUIT[h.hole[1]]; });
  return (bb, bs, sc) => {
    let m1 = 0, m2 = 0, m3 = 0, m4 = 0, cnt = 0;
    for (let k = 0; k < 5; k++) { const y = bb[k]; m4 |= m3 & y; m3 |= m2 & y; m2 |= m1 & y; m1 |= y; cnt += 1 << (3 * bs[k]); }
    // a suit with three board cards or more is the only one that can make a flush
    let fs = -1;
    for (let s = 0; s < 4; s++) if (((cnt >> (3 * s)) & 7) >= 3) fs = s;
    let fm = 0, fc = 0;
    if (fs >= 0) for (let k = 0; k < 5; k++) if (bs[k] === fs) { fm |= bb[k]; fc++; }
    for (let x = 0; x < H; x++) {
      if (fs >= 0) {
        let c = fc, f = fm;
        if (s1[x] === fs) { c++; f |= b1[x]; }
        if (s2[x] === fs) { c++; f |= b2[x]; }
        if (c >= 5) { sc[x] = flushScore(f); continue; }
      }
      let a1 = m1, a2 = m2, a3 = m3, a4 = m4;
      let y = b1[x]; a4 |= a3 & y; a3 |= a2 & y; a2 |= a1 & y; a1 |= y;
      y = b2[x]; a4 |= a3 & y; a3 |= a2 & y; a2 |= a1 & y; a1 |= y;
      sc[x] = rankScore(a1, a2, a3, a4);
    }
  };
}

// For Omaha hands: the same, each hand's best two of its cards with three of the board's.
const THREES = [];
for (let a = 0; a < 5; a++) for (let b = a + 1; b < 5; b++) for (let c = b + 1; c < 5; c++) THREES.push([a, b, c]);
function omahaScorer(hands) {
  const H = hands.length;
  const at = new Int32Array(H + 1);
  const pairs = [];
  hands.forEach((h, x) => {
    at[x] = pairs.length;
    for (let i = 0; i < h.hole.length; i++) for (let j = i + 1; j < h.hole.length; j++) pairs.push([CARD_BIT[h.hole[i]], CARD_BIT[h.hole[j]], CARD_SUIT[h.hole[i]] === CARD_SUIT[h.hole[j]] ? CARD_SUIT[h.hole[i]] : -1]);
  });
  at[H] = pairs.length;
  const p1 = Int32Array.from(pairs, (p) => p[0]), p2 = Int32Array.from(pairs, (p) => p[1]), ps = Int32Array.from(pairs, (p) => p[2]);
  const t1 = new Int32Array(10), t2 = new Int32Array(10), t3 = new Int32Array(10), ts = new Int32Array(10);
  return (bb, bs, sc) => {
    for (let t = 0; t < 10; t++) {
      const [a, b, c] = THREES[t];
      let m1 = bb[a], m2 = 0, m3 = 0;
      m3 |= m2 & bb[b]; m2 |= m1 & bb[b]; m1 |= bb[b];
      m3 |= m2 & bb[c]; m2 |= m1 & bb[c]; m1 |= bb[c];
      t1[t] = m1; t2[t] = m2; t3[t] = m3;
      ts[t] = bs[a] === bs[b] && bs[a] === bs[c] ? bs[a] : -1;
    }
    for (let x = 0; x < H; x++) {
      let best = -1;
      for (let p = at[x]; p < at[x + 1]; p++) {
        const y1 = p1[p], y2 = p2[p], s = ps[p];
        for (let t = 0; t < 10; t++) {
          let a1 = t1[t], a2 = t2[t], a3 = t3[t], a4 = 0;
          a4 |= a3 & y1; a3 |= a2 & y1; a2 |= a1 & y1; a1 |= y1;
          a4 |= a3 & y2; a3 |= a2 & y2; a2 |= a1 & y2; a1 |= y2;
          const v = s >= 0 && ts[t] === s ? flushScore(a1) : rankScore(a1, a2, a3, a4);
          if (v > best) best = v;
        }
      }
      sc[x] = best;
    }
  };
}

// hands: [{ seat, hole }]; boards: the boards of the run being dealt; out: other cards already seen
// (earlier runs, shown folds). Returns Map seat -> percent, each board worth an equal share, ties split.
// keep: an array that gets [key, answer] for this answer and each one worked out on the way (on the
// flop, every turn's), for odds-worker.js to send back to the page.
export function equity(hands, boards, omaha, out = [], keep = null) {
  const key = oddsKey(hands, boards, omaha, out);
  const note = (k, v) => { remember(k, v); if (keep) keep.push([k, v]); };
  if (cache.has(key)) { if (keep) keep.push([key, cache.get(key)]); return cache.get(key); }
  const used = new Set([...hands.flatMap((h) => h.hole), ...boards.flat(), ...out]);
  const rest = CANONICAL_DECK.filter((c) => !used.has(c));
  const rb = Int32Array.from(rest, (c) => CARD_BIT[c]);
  const rs = Int32Array.from(rest, (c) => CARD_SUIT[c]);
  const H = hands.length;
  const scoreAll = omaha ? omahaScorer(hands) : holdemScorer(hands);
  const sc = new Int32Array(H);
  const win = new Int32Array(H);
  const share = new Float64Array(H);
  let trials = 0;
  // the winners on the board in bb/bs, each getting their split of weight
  const settle = (bb, bs, weight, into) => {
    scoreAll(bb, bs, sc);
    let best = -1;
    let n = 0;
    for (let x = 0; x < H; x++) {
      const v = sc[x];
      if (v > best) { best = v; n = 0; win[n++] = x; } else if (v === best) win[n++] = x;
    }
    const v = weight / n;
    for (let k = 0; k < n; k++) into[win[k]] += v;
  };
  const bb = new Int32Array(5), bs = new Int32Array(5);
  if (boards.length === 1) {
    const b = boards[0];
    const known = b.length;
    for (let k = 0; k < known; k++) { bb[k] = CARD_BIT[b[k]]; bs[k] = CARD_SUIT[b[k]]; }
    const need = 5 - known;
    if (need === 0) { settle(bb, bs, 1, share); trials = 1; }
    else if (need === 1) {
      for (let i = 0; i < rest.length; i++) { bb[4] = rb[i]; bs[4] = rs[i]; settle(bb, bs, 1, share); trials++; }
    } else if (need === 2) {
      // every turn with every river; on the way each possible turn keeps its own odds (all its rivers),
      // so when the turn comes its numbers are already worked out
      const byTurn = rest.map(() => new Float64Array(H));
      const one = new Float64Array(H);
      for (let i = 0; i < rest.length; i++) {
        bb[3] = rb[i]; bs[3] = rs[i];
        for (let j = i + 1; j < rest.length; j++) {
          bb[4] = rb[j]; bs[4] = rs[j];
          one.fill(0);
          settle(bb, bs, 1, one);
          for (let x = 0; x < H; x++) { share[x] += one[x]; byTurn[i][x] += one[x]; byTurn[j][x] += one[x]; }
          trials++;
        }
      }
      const rivers = rest.length - 1;
      if (rivers > 0) {
        rest.forEach((c, i) => {
          const k = oddsKey(hands, [[...b, c]], omaha, out);
          if (!cache.has(k)) note(k, new Map(hands.map((h, x) => [h.seat, (byTurn[i][x] / rivers) * 100])));
        });
      }
    } else if (!omaha) {
      // hold'em: every board there could be
      const N = rest.length;
      const idx = new Int32Array(need);
      for (let k = 0; k < need; k++) idx[k] = k;
      for (;;) {
        for (let k = 0; k < need; k++) { bb[known + k] = rb[idx[k]]; bs[known + k] = rs[idx[k]]; }
        settle(bb, bs, 1, share);
        trials++;
        let k = need - 1;
        while (k >= 0 && idx[k] === N - need + k) k--;
        if (k < 0) break;
        idx[k]++;
        for (let m = k + 1; m < need; m++) idx[m] = idx[m - 1] + 1;
      }
    } else {
      // Omaha before the flop: every flop there could be, each with a few turns and rivers drawn from a
      // fixed sequence seeded from the cards (so the numbers stay the same between redraws): about 26,000
      // boards, within a tenth of a point or two of the exact figure
      const N = rest.length;
      const e = need - 2;
      let flops = 1;
      for (let k = 0; k < e; k++) flops = (flops * (N - k)) / (k + 1);
      const per = Math.max(2, Math.round(26000 / flops));
      let seed = hash(key) || 1;
      const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
      const idx = new Int32Array(e);
      for (let k = 0; k < e; k++) idx[k] = k;
      const taken = (i) => { for (let k = 0; k < e; k++) if (idx[k] === i) return true; return false; };
      for (;;) {
        for (let k = 0; k < e; k++) { bb[known + k] = rb[idx[k]]; bs[known + k] = rs[idx[k]]; }
        for (let t = 0; t < per; t++) {
          let i, j;
          do { i = Math.floor(rnd() * N); } while (taken(i));
          do { j = Math.floor(rnd() * N); } while (j === i || taken(j));
          bb[3] = rb[i]; bs[3] = rs[i]; bb[4] = rb[j]; bs[4] = rs[j];
          settle(bb, bs, 1, share);
          trials++;
        }
        let k = e - 1;
        while (k >= 0 && idx[k] === N - e + k) k--;
        if (k < 0) break;
        idx[k]++;
        for (let m = k + 1; m < e; m++) idx[m] = idx[m - 1] + 1;
      }
    }
  } else {
    // several boards a run: each worth an equal share, a fixed sample of how they all come out
    const need = boards.map((b) => Math.max(0, 5 - b.length));
    const total = need.reduce((a, b) => a + b, 0);
    const w = 1 / boards.length;
    trials = sample(total, (pool) => {
      let k = 0;
      boards.forEach((b, bi) => {
        for (let j = 0; j < b.length; j++) { bb[j] = CARD_BIT[b[j]]; bs[j] = CARD_SUIT[b[j]]; }
        for (let j = b.length; j < 5; j++) { bb[j] = CARD_BIT[pool[k]]; bs[j] = CARD_SUIT[pool[k]]; k++; }
        settle(bb, bs, w, share);
      });
    }, rest, key, omaha ? 12000 : 24000);
  }
  const pct = new Map(hands.map((h, x) => [h.seat, trials ? (share[x] / trials) * 100 : 0]));
  note(key, pct);
  return pct;
}

// n fixed random draws of `take` cards from rest, seeded from the key; returns n
function sample(take, each, rest, key, n) {
  let seed = hash(key) || 1;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const pool = rest.slice();
  for (let t = 0; t < n; t++) {
    for (let i = 0; i < take; i++) {
      const j = i + Math.floor(rnd() * (pool.length - i));
      const x = pool[i]; pool[i] = pool[j]; pool[j] = x;
    }
    each(pool);
  }
  return n;
}
