import wixLocationFrontend from 'wix-location-frontend';
import wixWindowFrontend from 'wix-window-frontend';
import { authentication } from 'wix-members-frontend';
import { session } from 'wix-storage-frontend';
import { exchangeHandoffToken } from 'backend/handoff.web';

let initialized = false;

$w.onReady(async function () {
  if (wixWindowFrontend.rendering.env !== 'browser' || initialized) {
    return;
  }

  initialized = true;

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

    // Write the session markers BEFORE logging in. Once applySessionToken
    // resolves the visitor is a logged-in member, and the masterPage timeout
    // check logs out any member without a valid hubStart. Writing first closes
    // that window, which was widest on a cold first load.
    const now = String(Date.now());
    session.setItem('hubStart', now);
    session.setItem('hubLastSeen', now);
    session.setItem('hubHandoffAt', now);

    await authentication.applySessionToken(result.sessionToken);
    
    // Wait 500ms for Wix to propagate the Hub role before redirecting.
    // Without this, the first redirect on a cold load hits the role check
    // before Wix's server has registered the new role.
    await new Promise(resolve => setTimeout(resolve, 500));
    
    wixLocationFrontend.to('https://www.erepio.info/');
  } catch (error) {
    // If the login itself went through, keep the markers: masterPage still
    // enforces the session limits from hubStart. Clearing them here would
    // leave a logged-in member with no markers, which masterPage logs out.
    let loggedIn = false;
    try {
      loggedIn = authentication.loggedIn();
    } catch {
      loggedIn = false;
    }

    if (!loggedIn) {
      for (const key of ['hubStart', 'hubLastSeen', 'hubHandoffAt']) {
        try {
          session.removeItem(key);
        } catch {
          console.error('Hub session storage unavailable');
        }
      }
    }
    // No valid handoff: send the visitor to the Hub, where Wix's server-side
    // role check withholds the page and shows the Restricted Access screen.
    wixLocationFrontend.to('https://www.erepio.info/');
  }
});
