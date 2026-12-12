const PICKUP_LEAD_MS = 15 * 60_000;

export function loanStatus(loan, now) {
  if (now >= loan.end) {
    if (loan.status === 'checked_out') return 'overdue';
    if (loan.status === 'reserved') return 'missed';
  }
  return loan.status;
}

export function lenderQueues(loans, now, itemId = '') {
  const queues = { pickup: [], upcoming: [], checkedOut: [], history: [] };
  for (const loan of loans) {
    if (itemId && loan.itemId !== itemId) continue;
    const status = loanStatus(loan, now);
    if (status === 'reserved') {
      const destination = now >= loan.start - PICKUP_LEAD_MS ? 'pickup' : 'upcoming';
      queues[destination].push(loan);
    } else if (status === 'checked_out' || status === 'overdue') {
      queues.checkedOut.push(loan);
    } else {
      queues.history.push(loan);
    }
  }
  queues.pickup.sort((first, second) => first.end - second.end);
  queues.upcoming.sort((first, second) => first.start - second.start);
  queues.checkedOut.sort((first, second) => first.end - second.end);
  queues.history.sort((first, second) => (second.returnedAt ?? second.end) - (first.returnedAt ?? first.end));
  return queues;
}
