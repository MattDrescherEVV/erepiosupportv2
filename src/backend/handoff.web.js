import { Permissions, webMethod } from 'wix-web-module';
import { secrets } from 'wix-secrets-backend.v2';
import { elevate } from 'wix-auth';
import { fetch } from 'wix-fetch';
import { grantHubAccess } from 'backend/hubAccess';

const elevatedGetSecretValue = elevate(secrets.getSecretValue);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// erepio adds env=<WIX_HANDOFF_ENV> to the handoff link. Secret names use it as a
// suffix (ErepioApiUrl_<env>), so only lowercase letters, digits and _ are allowed.
const ENV_PATTERN = /^[a-z0-9_]{1,32}$/;

// Accepts harmless formatting differences in env (capital letters, spaces, an
// empty value, or env repeated in the link) instead of failing the login.
// Returns undefined for "no env", null when the value cannot be used.
const normalizeEnv = (env) => {
  const raw = Array.isArray(env) ? env[env.length - 1] : env;
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const value = raw.trim().toLowerCase();
  if (value === '') {
    return undefined;
  }
  return ENV_PATTERN.test(value) ? value : null;
};

// env is a public URL setting, not a secret: log a short, cleaned copy so a
// misconfigured WIX_HANDOFF_ENV can be spotted in Wix Logs.
const describeEnv = (env) => {
  if (typeof env !== 'string') {
    return Array.isArray(env) ? 'array' : typeof env;
  }
  return env.slice(0, 32).replace(/[^A-Za-z0-9_-]/g, '?');
};

const handoffFailed = (reason) => {
  // Logs a reason code only: never the token, secrets, or response body.
  console.error('Handoff failed:', reason || 'unknown');
  return new Error('Handoff failed');
};

const readHandoffSecret = async (name) => {
  try {
    return await elevatedGetSecretValue(name);
  } catch {
    throw handoffFailed(`secret_lookup_failed_${name}`);
  }
};

export const exchangeHandoffToken = webMethod(Permissions.Anyone, async (token, env) => {
  if (typeof token !== 'string' || token.length < 20 || token.includes('.')) {
    throw handoffFailed('bad_token_format');
  }

  let envName = normalizeEnv(env);
  if (envName === null) {
    // Not usable as a secret suffix: sign in with this site's default erepio settings.
    console.warn('Handoff env ignored:', describeEnv(env));
    envName = undefined;
  }

  let stage = 'read_configuration';

  try {
    const testEnabled = await readHandoffSecret('ErepioHandoffTestEnabled');

    if (testEnabled.value !== 'true') {
      throw handoffFailed('test_flag_not_true');
    }

    let apiUrl;
    let handoffSecret;

    // env-specific settings (ErepioApiUrl_<env>) are optional. If this site does
    // not have them, use the default ErepioApiUrl / ErepioHandoffSecret instead
    // of failing the login.
    if (envName) {
      try {
        [apiUrl, handoffSecret] = await Promise.all([
          elevatedGetSecretValue(`ErepioApiUrl_${envName}`),
          elevatedGetSecretValue(`ErepioHandoffSecret_${envName}`)
        ]);
      } catch {
        console.warn('Handoff env has no settings on this site, using defaults:', envName);
        apiUrl = undefined;
        handoffSecret = undefined;
      }
    }

    if (!apiUrl || !handoffSecret) {
      [apiUrl, handoffSecret] = await Promise.all([
        readHandoffSecret('ErepioApiUrl'),
        readHandoffSecret('ErepioHandoffSecret')
      ]);
    }

    if (typeof apiUrl.value !== 'string' || !apiUrl.value.startsWith('https://')
      || typeof handoffSecret.value !== 'string' || !handoffSecret.value) {
      throw handoffFailed('bad_url_or_secret_config');
    }

    const exchange = async (exchangeToken, requestContinuation = false) => {
      stage = 'php_exchange_request';
      const response = await fetch(`${apiUrl.value.replace(/\/+$/, '')}/api/support-hub/wix/handoff/exchange`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Wix-Handoff-Secret': handoffSecret.value
        },
        body: JSON.stringify({ token: exchangeToken, request_continuation: requestContinuation })
      });

      if (!response.ok) {
        throw handoffFailed(`php_http_${response.status}`);
      }

      stage = 'php_exchange_response_json';
      return response.json();
    };

    const completeHandoff = async (result, deferNewSession, allowProvisioning = true) => {
      const email = result && result.user && typeof result.user.email === 'string'
        ? result.user.email.trim().toLowerCase()
        : '';

      if (!result || result.authorized !== true || !EMAIL_PATTERN.test(email)) {
        throw handoffFailed('php_not_authorized_or_no_email');
      }

      stage = 'wix_member_and_role_grant';
      return grantHubAccess(email, { deferNewSession, allowProvisioning });
    };

    const first = await exchange(token, true);
    const continuation = typeof first?.continuation === 'string' && first.continuation.startsWith('continue.')
      ? first.continuation
      : '';
    const sessionToken = await completeHandoff(first, Boolean(continuation));
    if (sessionToken !== null) {
      return { sessionToken };
    }

    const next = await exchange(continuation);
    if (typeof next?.handoff_token !== 'string' || !next.handoff_token.startsWith('second.')) {
      throw handoffFailed('bad_second_handoff_token');
    }

    return { sessionToken: await completeHandoff(await exchange(next.handoff_token), false, false) };
  } catch (error) {
    if (error && error.message === 'Handoff failed') {
      throw error;
    }
    // Only fixed reason codes are logged; raw exception messages could carry
    // URLs, emails or other request details.
    const STEP_CODE = /^(grant|member)_[a-z_]+$/;
    const reason = error && typeof error.message === 'string' && STEP_CODE.test(error.message)
      ? error.message
      : `${stage}_exception`;
    throw handoffFailed(reason);
  }
});
