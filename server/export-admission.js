// Shared single-render admission for VOD exports and live clips.
//
// The render slot is process-local and synchronous. Claim it BEFORE any
// asynchronous credit reservation, so two requests can never both pass the
// busy check while an earlier reservation is still pending. If reservation
// is refused or throws, the slot is released before returning, so a failed
// request never wedges every later export.
export function createRenderGate() {
  let active = false;
  return {
    isBusy() { return active; },
    tryAcquire() {
      if (active) return null;
      active = true;
      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        active = false;
      };
    },
  };
}

export async function admitExport(gate, reserveHold = null) {
  const releaseSlot = gate.tryAcquire();
  if (!releaseSlot) return { admitted: false, reason: 'busy', hold: null, release() {} };
  let hold = null;
  try {
    hold = reserveHold ? await reserveHold() : null;
  } catch (error) {
    releaseSlot();
    throw error;
  }
  if (reserveHold && !hold) {
    releaseSlot();
    return { admitted: false, reason: 'insufficient_credits', hold: null, release() {} };
  }
  let released = false;
  return {
    admitted: true,
    reason: null,
    hold,
    release() {
      if (released) return;
      released = true;
      releaseSlot();
    },
  };
}
