import { authentication } from 'wix-members-frontend';
import { session } from 'wix-storage-frontend';
import wixLocationFrontend from 'wix-location-frontend';
import wixWindowFrontend from 'wix-window-frontend';

let loggingOut = false;
let lastActivityWrite = 0;

// Skip the missing-marker logout for this long after a /hubauth handoff, so a
// slow first load cannot log the member out while the markers are being written.
const HANDOFF_GRACE_MS = 10 * 1000;

/** @param {number} now */
function inHandoffGrace(now) {
  const handoffAt = Number(session.getItem('hubHandoffAt'));
  return Number.isFinite(handoffAt) && handoffAt > 0 && handoffAt <= now
    && now - handoffAt < HANDOFF_GRACE_MS;
}

/** @param {string} [reason] */
async function endHubSession(reason) {
  if (loggingOut) return;
  loggingOut = true;

  // Diagnostic: reason code only, no member details.
  console.log('Hub session ended:', reason || 'unknown', 'path:', wixLocationFrontend.path.join('/'));

  for (const key of ['hubStart', 'hubLastSeen', 'hubHandoffAt']) {
    try {
      session.removeItem(key);
    } catch {
      console.error('Hub session storage unavailable');
    }
  }

  try {
    await authentication.logout();
  } catch {
    console.error('Hub session logout failed');
  }
  wixLocationFrontend.to('https://www.erepio.info/');
}

function recordActivity(force = false) {
  if (loggingOut || wixLocationFrontend.path.join('/') === 'hubauth') return;

  const now = Date.now();
  try {
    if (!authentication.loggedIn()) return;

    const start = Number(session.getItem('hubStart'));
    const lastSeen = Number(session.getItem('hubLastSeen'));
    const markersMissing = !Number.isFinite(start) || start <= 0 || start > now
      || !Number.isFinite(lastSeen) || lastSeen <= 0 || lastSeen > now;

    if (markersMissing) {
      if (inHandoffGrace(now)) {
        console.log('Hub session markers missing during handoff grace period; check skipped');
        return;
      }
      void endHubSession('markers_missing');
      return;
    }
    if (now - start > 2 * 60 * 60 * 1000) {
      void endHubSession('max_session_exceeded');
      return;
    }
    if (now - lastSeen > 15 * 60 * 1000) {
      void endHubSession('idle_timeout');
      return;
    }

    if (force || now - lastActivityWrite >= 60 * 1000) {
      session.setItem('hubLastSeen', String(now));
      lastActivityWrite = now;
    }
  } catch {
    void endHubSession('storage_error');
  }
}

$w.onReady(function () {
  if (wixWindowFrontend.rendering.env !== 'browser'
    || wixLocationFrontend.path.join('/') === 'hubauth') return;

  recordActivity(true);
  if (loggingOut) return;

  $w('*').forEach(element => {
    for (const event of ['onClick', 'onMouseIn', 'onKeyPress', 'onChange']) {
      if (typeof element[event] === 'function') {
        element[event](() => recordActivity());
      }
    }
  });
});
