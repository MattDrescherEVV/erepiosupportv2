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
    session.setItem('hubHandoffAt', now);

    await authentication.applySessionToken(result.sessionToken);
    
    await new Promise(resolve => setTimeout(resolve, 500));
    
    wixLocationFrontend.to('https://www.erepio.info/');
  } catch {
    if (markersStarted) {
      for (const key of ['hubStart', 'hubLastSeen', 'hubHandoffAt']) {
        try {
          session.removeItem(key);
        } catch {
          console.error('Hub session storage unavailable');
        }
      }
    }
    wixLocationFrontend.to('https://www.erepio.info/');
  }
});
