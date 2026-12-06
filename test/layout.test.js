import { test } from 'node:test';
import assert from 'node:assert/strict';
import { geometry, ASPECT } from '../public/js/felt-layout.js';

// The table's layout, as the table and the replayer draw it: every size from heads-up to ten seats,
// each game's hand of cards (two, four, five), on a wide screen, a narrower one and a phone held upright,
// with every seat drawn and with only some taken. No player's box or cards may reach over another
// player's box, and every seat stays on the table area. (Where each bet ends up is checked on the drawn
// table, where it is measured as drawn and moved clear: scratch/layout-sweep.py.)
const MODES = {
  wide: { portrait: false, wide: true, aspect: ASPECT.wide, unitPx: 0 },
  land: { portrait: false, wide: false, aspect: ASPECT.land, unitPx: 0 },
  port: { portrait: true, wide: false, aspect: ASPECT.port, unitPx: 0 },
  // a phone, its bets never smaller than their smallest type
  phone: { portrait: true, wide: false, aspect: ASPECT.port, unitPx: 380 / 64 },
};
const hit = (a, b, k = 0.15) => a.l < b.r - k && b.l < a.r - k && a.t < b.b - k && b.t < a.b - k;

test('the layout: for every table size, game and screen, no seats meet', () => {
  const problems = [];
  for (const [name, m] of Object.entries(MODES)) {
    for (let n = 2; n <= 10; n++) {
      for (const holeN of [2, 4, 5]) {
        if (holeN === 5 && n > 9) continue; // the deck deals PLO5 to nine at most
        const shows = [null];
        for (let k = 0; k < 8; k++) shows.push(Array.from({ length: n }, (_, i) => i === 0 || ((i * 7 + k * 3) % 5) < 3));
        for (const shown of shows) {
          const g = geometry(n, m.portrait, holeN, shown, 0, { wide: m.wide, aspect: m.aspect, unitPx: m.unitPx });
          assert.equal(g.length, n);
          const seen = (i) => !shown || shown[i];
          const at = `${name} ${n} seats ${holeN} cards${shown ? ' (some taken)' : ''}`;
          for (let i = 0; i < n; i++) {
            if (!seen(i)) continue;
            for (let j = 0; j < n; j++) {
              if (i === j || !seen(j)) continue;
              if (hit(g[i].box, g[j].plate)) problems.push(`${at}: seat ${i}'s cards reach over seat ${j}`);
            }
            // each seat on the table area, its cards included
            const ux = m.portrait ? 100 / 64 : 1;
            assert.ok(g[i].box.l * ux >= -0.5 && g[i].plate.r * ux <= 100.5, `${at}: seat ${i} is off the table area`);
          }
        }
      }
    }
  }
  assert.deepEqual(problems.slice(0, 12), []);
});
