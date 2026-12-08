import wixLocationFrontend from 'wix-location-frontend';
import wixWindowFrontend from 'wix-window-frontend';
import { authentication, currentMember } from 'wix-members-frontend';
import { session } from 'wix-storage-frontend';
import { exchangeHandoffToken } from 'backend/handoff.web';

// Wix member role "Erepio Hub Access" (same ID as HUB_ROLE_ID in backend/hubAccess.js).
const HUB_ROLE_ID = 'ca9842b0-3d22-41cd-8161-e5654e50f5c5';
const HUB_ROLE_TITLE = 'Erepio Hub Access';
const ROLE_WAIT_MS = 20000;
const ROLE_CHECK_INTERVAL_MS = 1000;

let initialized = false;

// A brand-new member's Hub role can show up a few seconds after login.
// Wait for it so the redirect does not land on Access Restricted.
// Never throws: if the role does not appear in time, warn and let the redirect run.
async function waitForHubRole() {
  const deadline = Date.now() + ROLE_WAIT_MS;
  let reason = 'role_not_listed';

  while (Date.now() < deadline) {
    try {
      const roles = await Promise.race([
        currentMember.getRoles(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), deadline - Date.now()))
      ]);
      if (Array.isArray(roles) && roles.some((role) => role?._id === HUB_ROLE_ID || role?.title === HUB_ROLE_TITLE)) {
        return;
      }
      reason = 'role_not_listed';
    } catch {
      reason = 'roles_unreadable';
    }
    await new Promise((resolve) => setTimeout(resolve, ROLE_CHECK_INTERVAL_MS));
  }

  console.warn(`Hub auth: Erepio Hub Access role not visible after ${ROLE_WAIT_MS}ms (${reason}). Redirecting anyway.`);
}

$w.onReady(async function () {
  if (wixWindowFrontend.rendering.env !== 'browser' || initialized) {
    return;
  }

  initialized = true;
  let markersStarted = false;

  try {
    const { token, env } = wixLocationFrontend.query;
    wixLocationFrontend.queryParams.remove(['token', 'env']);

    if (typeof token !== 'string' || !token.trim()) {
      throw new Error('Access denied');
    }

    const result = await exchangeHandoffToken(token, env);

    if (!result || typeof result.sessionToken !== 'string' || !result.sessionToken.trim()) {
      throw new Error('Access denied');
    }

    const now = String(Date.now());
    markersStarted = true;
    session.setItem('hubStart', now);
    session.setItem('hubLastSeen', now);
    await authentication.applySessionToken(result.sessionToken);
    await waitForHubRole();
  } catch {
    let loggedIn = false;
    try {
      loggedIn = authentication.loggedIn();
    } catch {}

    if (markersStarted && !loggedIn) {
      for (const key of ['hubStart', 'hubLastSeen']) {
        try {
          session.removeItem(key);
        } catch {
          console.error('Hub session storage unavailable');
        }
      }
    }
  }

  wixLocationFrontend.to('https://www.erepio.info/');
});
