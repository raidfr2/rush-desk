'use strict';
// Lottery wins. Every active account's lottery entries are read; a win is kept (in the store, so it survives a restart)
// until it is dismissed. The win page offers "Continue to checkout", which opens the show's TodayTix page signed in as the winner.

function createLottery({ store, pool, log = () => {}, trace = () => {}, now = Date.now }) {
  const wins = () => (store.state.wins || (store.state.wins = {}));
  let running = null;

  /** Reads every account's entries once. Returns { found, errors }. Two checks at the same time share one run. */
  function check() {
    if (running) return running;
    running = (async () => {
      const { wins: found, errors } = await pool.lotteryWins();
      for (const e of errors) trace('error', 'lottery: ' + e);
      const map = wins();
      let added = 0;
      for (const w of found) {
        const key = `${w.accountId}:${w.id}`;
        if (map[key]) continue;
        map[key] = {
          key, accountId: w.accountId, email: w.email || '', id: w.id, show: w.show, showId: w.showId, at: w.at,
          numSeats: w.numSeats, notifyFrom: w.notifyFrom, notifyTo: w.notifyTo, pageUrl: w.pageUrl, status: w.status, foundAt: now(),
        };
        added++;
        log('info', `lottery win: ${w.show || 'a show'}${w.email ? ' on ' + w.email : ''}`);
        trace('info', `lottery win found: ${w.show} (${w.status})${w.email ? ' on ' + w.email : ''}`);
      }
      if (added) store.save();
      return { found: found.length, added, errors };
    })().finally(() => { running = null; });
    return running;
  }

  return {
    check,
    /** The wins not yet dismissed, newest first. */
    list: () => Object.values(wins()).sort((a, b) => b.foundAt - a.foundAt),
    get: (key) => wins()[key] || null,
    dismiss(key) { if (wins()[key]) { delete wins()[key]; store.save(); } },
  };
}
module.exports = { createLottery };
