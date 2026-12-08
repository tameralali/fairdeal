// Each all-in hand's chance of winning, worked out off the page's main thread so the cards turning
// over and the board coming never wait for it (table.js, chances). The answer goes back with every
// other one worked out on the way: on the flop, the odds for each possible turn.
import { equity } from '/shared/equity.js';

self.onmessage = ({ data }) => {
  const { key, hands, boards, omaha, out } = data;
  const entries = [];
  try { equity(hands, boards, omaha, out, entries); } catch { /* no odds for these cards */ }
  // (the first, warming-up sum has no key: nothing to send back but that it is done)
  self.postMessage({ key, entries: key ? entries : [] });
};
