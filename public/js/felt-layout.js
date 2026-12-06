// The table's layout, shared by the table and the replayer, so a replayed hand is drawn as the game draws
// it: where each seat, its cards and its bet go, in percent of the table area, and how small the middle
// has to be drawn to keep the board clear of them (boardFit).
// ---------- layout ----------
// Sizes in units of --u (a hundredth of the table's width, or a 64th when it stands upright): the
// player boxes and how far a fanned hand reaches past the left edge of its box.
export const SIZES = {
  land: { box: 22, me: 26, card: 5.8, myCard: 7.4, reach: 8.4, myReach: 10.6, perU: 1 },
  // on a wide screen the boxes are narrower and the fans of four and five cards tighter, as on PokerNow,
  // so seats beside the board leave it room
  wide: { box: 20, me: 25, card: 5.8, myCard: 7.4, reach: 8.2, myReach: 10.6, perU: 1, step: { 2: 0.5, 4: 0.27, 5: 0.22 }, tilt: { 2: 6.5, 4: 16.5, 5: 18 } },
  // (upright, as on a phone, the cards are drawn a little bigger so they read at that size)
  port: { box: 21, me: 26.5, card: 6.3, myCard: 9.2, reach: 8.2, myReach: 11.6, perU: 100 / 64 },
};
const STEP = { 2: 0.5, 4: 0.32, 5: 0.27 };

// How far a fanned hand of n cards sticks out to the left of its box, in units, the tilt of the
// outside card included.
const TILT = { 2: 6.5, 4: 19.5, 5: 21 };
const PIVOT = 1.5; // the cards turn about a point this many card heights below their top (transform-origin 50% 150%)
export function overhang(z, n, me) {
  const w = me ? z.myCard : z.card;
  const reach = me ? z.myReach : z.reach;
  const tilt = w * 1.2 * PIVOT * Math.sin((((z.tilt || TILT)[n] || 7) * Math.PI) / 180);
  return Math.max(0, w * (1 + (n - 1) * ((z.step || STEP)[n] || 0.4)) - reach + tilt);
}

// Where everything sits, in percent of the table area. Position 0 is the bottom middle (my seat when
// I play) and the rest go round clockwise. The bottom seat gets a little more room for its bigger cards.
// Bets sit on the line from a seat to the middle, just clear of that seat's box and cards and inside the
// felt; the dealer button sits on the top right corner of the box.
export const ASPECT = { land: 1.72, wide: 1.95, port: 0.74, portMax: 0.8 };
export const FELT = { land: { cx: 50, cy: 48, rx: 35, ry: 32 }, wide: { cx: 50, cy: 47, rx: 35.7, ry: 34.8 }, port: { cx: 50, cy: 49, rx: 37, ry: 39 } };
// Angles for seats with these weights around an ellipse with radii a and b, the first one at the
// bottom, going clockwise, each taking a share of the edge in proportion to its weight. The edge
// within band of the middle, up or down, hardly counts, so the seats pass over it.
export function spread(weights, a, b, band = 0) {
  const N = 720;
  const cum = new Float64Array(N + 1);
  let px = a, py = 0;
  for (let k = 1; k <= N; k++) {
    const th = (k / N) * 2 * Math.PI;
    const x = a * Math.cos(th), y = b * Math.sin(th);
    cum[k] = cum[k - 1] + Math.hypot(x - px, y - py) * (Math.abs(y + py) / 2 < band ? 0.06 : 1);
    px = x; py = y;
  }
  const total = cum[N];
  const unit = total / weights.reduce((s, w) => s + w, 0);
  const angleAt = (len) => {
    len = ((len % total) + total) % total;
    let lo = 0, hi = N;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] < len) lo = mid; else hi = mid; }
    const f = (len - cum[lo]) / (cum[hi] - cum[lo] || 1);
    return ((lo + f) / N) * 2 * Math.PI;
  };
  const bottom = cum[N / 4];
  let at = bottom - (weights[0] * unit) / 2;
  return weights.map((w) => { const mid = at + (w * unit) / 2; at += w * unit; return angleAt(mid); });
}

// extra: more room to keep around the board, in units (upright, for the list of runs under it)
export function geometry(n, portrait, holeN, shown = null, extra = 0, { wide: wideOn = false, aspect = null, unitPx = 0 } = {}) {
  const wide = !portrait && !!wideOn;
  const z = portrait ? SIZES.port : wide ? SIZES.wide : SIZES.land;
  const P = portrait
    ? { cx: 50, cy: 48.5, px: 40, py: 43, mine: 1.55, boxh: 7.2, myBoxh: 7.6, pill: [8.5, 3.4], aim: 10, dot: 3, board: 11.2 }
    : wide ? { cx: 50, cy: 49.5, px: 42, py: 38.8, mine: 1.3, boxh: 7, myBoxh: 7.4, pill: [10, 3.1], aim: 14, dot: 2.6, board: 5.6 }
      : { cx: 50, cy: 48, px: 42, py: 40, mine: 1.3, boxh: 6.4, myBoxh: 6.8, pill: [10, 3.1], aim: 14, dot: 2.6 };
  const F = portrait ? FELT.port : wide ? FELT.wide : FELT.land;
  // a bet is never drawn smaller than 12px type: on a small table its pill takes more of it
  if (unitPx > 0) P.pill = [Math.max(P.pill[0], 66 / unitPx), Math.max(P.pill[1], 23 / unitPx)];
  // work in units: x in % of the width divided by ux, y in % of the height divided by uy
  const ux = z.perU;
  const uy = z.perU * (portrait ? aspect || ASPECT.port : wide ? ASPECT.wide : ASPECT.land);
  // Seats are spaced evenly along the edge of the table measured in box sizes, not by angle: a box is
  // much wider than it is tall, so seats along the top and bottom need more of the edge than seats at
  // the sides. The bottom seat takes a little more again.
  const weights = Array.from({ length: n }, (_, i) => (i === 0 ? P.mine : 1));
  const tall = Math.max(P.boxh, z.card * 1.2 + 0.5);
  // Upright, the board is nearly as wide as the table: seats at the sides keep above or below it. On a
  // wide screen they do too, as on PokerNow, so no name or card reaches over the board.
  const band = P.board ? (P.board + extra + P.boxh / 2) / tall : 0;
  const C = { x: F.cx / ux, y: F.cy / uy };
  // how far from the top or bottom a box has to be for a chat bubble to fit beyond it
  const room = (4.6 + P.boxh / 2) * uy + 0.5;
  const R = { x: (F.rx / ux) * 0.84, y: (F.ry / uy) * 0.84 };
  // With many seats there is not room for them all above and below the board: then the band narrows,
  // step by step, until no two boxes meet, and the board gets smaller instead (fitBoard).
  // (w: each seat's share of the edge; tl: the height a seat takes, in units)
  const placeWith = (w, tl, bd) => {
    const angles = spread(w, P.px / ux / z.box, P.py / uy / tl, bd * tall / tl);
    return clearBets(apart(angles, seatsAt(angles)));
  };
  // Two seats side by side in a row (the two at the top of a table held upright) whose box and cards
  // still meet are moved apart across, as far as the table area allows: the one on the right further
  // right, then the one on the left further left.
  function apart(angles, list) {
    const dx = list.map(() => 0);
    for (let round = 0; round < 3; round++) {
      let moved = false;
      for (let i = 0; i < list.length; i++) for (let j = 0; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (i === j || !seen(i) || !seen(j) || a.x >= b.x || Math.abs(a.y - b.y) > 4) continue;
        // b is to the right of a: b's cards reach left toward a's box
        const need = Math.max(a.plate.r - b.box.l, a.box.r - b.plate.l) + 0.6;
        if (need <= 0 || a.box.b <= b.plate.t || b.box.b <= a.plate.t) continue;
        const r0 = list[j].x;
        dx[j] += need * ux;
        list = seatsAt(angles, dx);
        const got = (list[j].x - r0) / ux;
        if (got < need - 0.05) { dx[i] -= (need - got) * ux; list = seatsAt(angles, dx); }
        moved = true;
      }
      if (!moved) break;
    }
    return list;
  }
  // two seats meet when one's box or cards reach over the other's
  const hit = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
  // (only seats that are drawn count: free seats are hidden while you are seated)
  const seen = (i) => !shown || shown[i];
  const meets = (list) => list.reduce((k, a, i) => k + (seen(i) ? list.filter((b, j) => j > i && seen(j) && (hit(a.box, b.plate) || hit(b.box, a.plate))).length : 0), 0);
  // With many seats and big hands of cards (Omaha, ten seats on a wide screen, nine upright) some can
  // meet as laid out: then the bottom seat, with the biggest cards, takes a larger share of the edge,
  // and the seats take more height each, for the seats up the sides, whichever first brings none together.
  let w = weights;
  let tl = tall;
  let fewest = null;
  for (const [more, k] of [[0, 1], [0.25, 1], [0, 0.85], [0.25, 0.85], [0.5, 1], [0, 1.15], [0.25, 1.15], [0, 0.72], [0.5, 0.85], [0.5, 1.15], [0.75, 1], [0.25, 0.72], [0.5, 0.72], [0.75, 1.3], [1, 1]]) {
    const ww = weights.map((x, i) => (i === 0 ? x + more : x));
    const m = meets(placeWith(ww, tall * k, portrait ? band : 0));
    if (!fewest || m < fewest.m) fewest = { m, ww, tl: tall * k };
    if (!m) break;
  }
  w = fewest.ww;
  tl = fewest.tl;
  const place = (bd) => placeWith(w, tl, bd);
  if (!band) return place(0);
  // Upright the board is nearly as wide as the table, so the seats at the sides always keep above or
  // below it (and the pot over it): as far as they can without two seats meeting, the most room first.
  if (portrait) {
    let least = null;
    for (const f of [1, 0.9, 0.8, 0.68]) {
      const out = place(band * f);
      const m = meets(out);
      if (!m) return out;
      if (!least || m < least.m) least = { m, out };
    }
    return least.out;
  }
  // the widest band that brings no seats together that would not meet anyway
  const base = meets(place(0));
  for (const f of [1, 0.7, 0.45, 0.2]) {
    const out = place(band * f);
    if (meets(out) <= base) return out;
  }
  return place(0);

  function seatsAt(angles, dx = null) { return weights.map((wt, i) => {
    const t = angles[i];
    const c = Math.cos(t);
    const sn = Math.sin(t);
    const me = i === 0;
    const bw = me ? z.me : z.box;
    const over = overhang(z, holeN, me);
    // keep the box, and the cards fanned to its left, on the table area
    const half = (bw / 2) * ux;
    // (the dealer button sits on the right edge of the box)
    const x = Math.max(half + over * ux + 0.6, Math.min(100 - half - P.dot * ux * 0.6, P.cx + P.px * c + (dx ? dx[i] : 0)));
    const y = P.cy + P.py * sn;
    const S = { x: x / ux, y: y / uy };
    // the box with its cards: wider on the left, and the cards a little taller than the box
    const card = (me ? z.myCard : z.card) * 1.2;
    const box = { l: S.x - bw / 2 - over, r: S.x + bw / 2, t: S.y - Math.max(me ? P.myBoxh : P.boxh, card + 1.2) / 2, b: S.y + Math.max(me ? P.myBoxh : P.boxh, card + 0.4) / 2 };
    // a hand's label hangs a little below the cards: a bet from a seat above the middle keeps clear of it
    const reach = sn < 0 ? { ...box, b: box.b + 0.7 } : box;
    // Where the bet goes: out of the box toward the middle, aimed above or below it so bets from the
    // sides stay off the board (aimK), and far enough to be on the felt. across < 1 puts it more in front
    // of its own player than toward the middle.
    const ray = (aimK, across) => {
      const off = (S.y < C.y - 0.5 ? -P.aim : S.y > C.y + 0.5 ? P.aim : 0) * aimK;
      let d = { x: (C.x - S.x) * across, y: C.y + off - S.y };
      const len = Math.hypot(d.x, d.y) || 1;
      d = { x: d.x / len, y: d.y / len };
      const exit = Math.min(
        d.x > 1e-6 ? (reach.r - S.x) / d.x : d.x < -1e-6 ? (reach.l - S.x) / d.x : Infinity,
        d.y > 1e-6 ? (reach.b - S.y) / d.y : d.y < -1e-6 ? (reach.t - S.y) / d.y : Infinity,
      );
      const along = Math.abs(d.x) * (P.pill[0] / 2) + Math.abs(d.y) * (P.pill[1] / 2);
      let dist = exit + along + 0.6;
      // and far enough in to be on the felt: where the ray enters the inner ellipse
      const ox = (S.x - C.x) / R.x, oy = (S.y - C.y) / R.y, vx = d.x / R.x, vy = d.y / R.y;
      const qa = vx * vx + vy * vy, qb = 2 * (ox * vx + oy * vy), qc = ox * ox + oy * oy - 1;
      const disc = qb * qb - 4 * qa * qc;
      if (qc > 0 && disc > 0) dist = Math.max(dist, (-qb - Math.sqrt(disc)) / (2 * qa));
      return { S, d, len, dist: Math.min(dist, len * 0.8) };
    };
    // On a wide screen a seat along the top or the bottom has a second place to try, more in front of
    // itself, for when the first lands on its own cards or on a neighbour (clearBets picks).
    const rays = [ray(1, 1)];
    if (wide) rays.push(ray(1 - Math.abs(sn), 1 - 0.6 * Math.abs(sn)));
    const { d, dist } = rays[0];
    const B = { x: S.x + d.x * dist, y: S.y + d.y * dist };
    return {
      x, y,
      box, reach, rays,
      // where this seat's bet sits, so the board keeps clear of it too
      bet: { l: B.x - P.pill[0] / 2, r: B.x + P.pill[0] / 2, t: B.y - P.pill[1] / 2, b: B.y + P.pill[1] / 2 },
      // close to the left edge a hand's label lines up with the cards instead of centring under them
      edge: S.x - bw / 2 - over < 7,
      bx: B.x * ux, by: B.y * uy,
      upper: sn < -0.25,
      // a chat bubble goes on the outside of the box when there is room for it there
      bubbleIn: sn < -0.25 ? y < room : y > 100 - room,
      plate: { l: S.x - bw / 2 - 0.4, r: S.x + bw / 2 + 0.4, t: S.y - (me ? P.myBoxh : P.boxh) / 2 - 0.3, b: S.y + (me ? P.myBoxh : P.boxh) / 2 + 0.3 },
    };
  }); }

  // Each bet takes the first of its places that is clear of its own box, of every other player and of
  // the bets already placed; failing that, it moves on toward the middle until it is clear of them.
  function clearBets(list) {
    const placed = [];
    const pill = (ray, k) => {
      const B = { x: ray.S.x + ray.d.x * k, y: ray.S.y + ray.d.y * k };
      return { B, r: { l: B.x - P.pill[0] / 2, r: B.x + P.pill[0] / 2, t: B.y - P.pill[1] / 2, b: B.y + P.pill[1] / 2 } };
    };
    list.forEach((s, i) => {
      if (!seen(i)) return;
      const blocked = (r) => hit(r, s.reach) || hit(r, s.plate) || placed.some((q) => hit(r, q))
        || list.some((o, j) => j !== i && seen(j) && (hit(r, o.reach) || hit(r, o.plate)));
      let pick = null;
      for (const ray of s.rays) { const at = pill(ray, ray.dist); if (!blocked(at.r)) { pick = at; break; } }
      for (const ray of s.rays) {
        if (pick) break;
        let k = ray.dist;
        let at = pill(ray, k);
        while (k < ray.len * 0.8 && blocked(at.r)) { k += 0.4; at = pill(ray, k); }
        if (!blocked(at.r)) pick = at;
      }
      if (!pick) pick = pill(s.rays[0], s.rays[0].dist);
      s.bet = pick.r;
      s.bx = pick.B.x * ux;
      s.by = pick.B.y * uy;
      placed.push(pick.r);
    });
    return list;
  }
}

// How small the middle of the table (--bk) has to be drawn so the board keeps clear of every box and bet
// in boxes (in units). Everything in the middle scales about the middle's own centre, which stays put;
// so take the board at full size relative to that centre and find the largest scale that keeps it clear.
// (Upright the seats keep above and below the board instead, and a smaller board would be too small.)
export function boardFit({ area, center, boxes, portrait = false, bk = 1, tags = false }) {
  const b = center && center.querySelector('.boards');
  let t = 1;
  if (b && boxes && boxes.length && !portrait) {
    const A = area.getBoundingClientRect();
    const u = A.width / 100;
    // with tags, the board and the tags beside a hand run more than once, which reach out to its left
    // (asked for only when they would reach a seat as the board is)
    let B = b.getBoundingClientRect();
    if (tags) for (const el of b.querySelectorAll('.rtags .rtag')) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      B = { left: Math.min(B.left, r.left), right: Math.max(B.right, r.right), top: Math.min(B.top, r.top), bottom: Math.max(B.bottom, r.bottom), width: 1 };
    }
    const K = center.getBoundingClientRect();
    if (B.width && u) {
      const kx = (K.left + K.right) / 2, ky = (K.top + K.bottom) / 2;
      const L0 = (B.left - kx) / bk, R0 = (B.right - kx) / bk, T0 = (B.top - ky) / bk, B0 = (B.bottom - ky) / bk;
      const pad = 0.9 * u;
      for (const r of boxes) {
        const rl = r.l * u - pad + A.left - kx, rr = r.r * u + pad + A.left - kx;
        const rt = r.t * u - pad + A.top - ky, rb = r.b * u + pad + A.top - ky;
        if (rr <= L0 || rl >= R0 || rb <= T0 || rt >= B0) continue;
        // how far the board can grow before it meets this box, across or up and down
        const tx = rl >= 0 ? (R0 > 0 ? rl / R0 : 1) : rr <= 0 ? (L0 < 0 ? rr / L0 : 1) : 0;
        const ty = rt >= 0 ? (B0 > 0 ? rt / B0 : 1) : rb <= 0 ? (T0 < 0 ? rb / T0 : 1) : 0;
        t = Math.min(t, Math.max(tx, ty));
      }
    }
  }
  return Math.max(0.6, Math.min(1, t));
}
