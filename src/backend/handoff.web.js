import { Permissions, webMethod } from 'wix-web-module';
import { secrets } from 'wix-secrets-backend.v2';
import { elevate } from 'wix-auth';
import { fetch } from 'wix-fetch';
import { grantHubAccess } from 'backend/hubAccess';

const elevatedGetSecretValue = elevate(secrets.getSecretValue);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ENV_PATTERN = /^[a-z]+$/;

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
  if (typeof token !== 'string' || token.length < 20) {
    throw handoffFailed('bad_token_format');
  }

  if (env !== undefined && (typeof env !== 'string' || !ENV_PATTERN.test(env))) {
    throw handoffFailed('bad_env_format');
  }

  let stage = 'read_configuration';
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;

  try {
    const testEnabled = await readHandoffSecret('ErepioHandoffTestEnabled');

    if (testEnabled.value !== 'true') {
      throw handoffFailed('test_flag_not_true');
    }

    const suffix = env ? `_${env}` : '';
    const [apiUrl, handoffSecret] = await Promise.all([
      readHandoffSecret(`ErepioApiUrl${suffix}`),
      readHandoffSecret(`ErepioHandoffSecret${suffix}`)
    ]);

    if (typeof apiUrl.value !== 'string' || !apiUrl.value.startsWith('https://')
      || typeof handoffSecret.value !== 'string' || !handoffSecret.value) {
      throw handoffFailed('bad_url_or_secret_config');
    }

    stage = 'php_exchange_request';
    const exchangeStartedAt = Date.now();
    const response = await fetch(`${apiUrl.value.replace(/\/+$/, '')}/api/support-hub/wix/handoff/exchange`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Wix-Handoff-Secret': handoffSecret.value
      },
      body: JSON.stringify({ token })
    });

    // Diagnostic: status and timing only, never the token or response body.
    console.log('Handoff exchange response:', response.status,
      'exchange_ms:', Date.now() - exchangeStartedAt, 'total_ms:', elapsed());

    if (!response.ok) {
      throw handoffFailed(`php_http_${response.status}`);
    }

    stage = 'php_exchange_response_json';
    const result = await response.json();
    const email = result && result.user && typeof result.user.email === 'string'
      ? result.user.email.trim().toLowerCase()
      : '';

    if (!result || result.authorized !== true || !EMAIL_PATTERN.test(email)) {
      throw handoffFailed('php_not_authorized_or_no_email');
    }

    stage = 'wix_member_and_role_grant';
    const sessionToken = await grantHubAccess(email);

    console.log('Handoff succeeded, total_ms:', elapsed());
    return { sessionToken };
  } catch (error) {
    console.log('Handoff errored at stage:', stage, 'total_ms:', elapsed());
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
