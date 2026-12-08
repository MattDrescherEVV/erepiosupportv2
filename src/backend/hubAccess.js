import wixData from 'wix-data';
import { authorization, authentication } from 'wix-members-backend';
import { members } from 'wix-members.v2';
import { elevate } from 'wix-auth';

// Wix member role "Erepio Hub Access" (Contacts > Site Member Access > Role ID).
// Every Hub page is restricted to this role; only a verified Erepio handoff assigns it.
export const HUB_ROLE_ID = 'ca9842b0-3d22-41cd-8161-e5654e50f5c5';

// Admin-only collection that records when each member was granted the role.
export const GRANTS_COLLECTION = 'HubAccessGrants';

// How long one handoff grants access. The expiry job runs hourly, so actual
// access ends between GRANT_TTL_MINUTES and GRANT_TTL_MINUTES + 60 minutes.
export const GRANT_TTL_MINUTES = 60;

// Pass 2 can run about a second after pass 1 created the member, before
// Wix's member search can find them. Keep looking this long before failing.
const PASS2_LOOKUP_WAIT_MS = 4000;

const AUTH = { suppressAuth: true };
const elevatedQueryMembers = elevate(members.queryMembers);
const elevatedCreateMember = elevate(members.createMember);
const elevatedGetMember = elevate(members.getMember);
const elevatedDeleteMember = elevate(members.deleteMember);

// A brand-new member can take a few seconds to be approved and findable.
// One shared limit for approving + confirming. Keep it under Wix's ~14s
// backend call limit, which also has to cover the erepio token check.
const APPROVAL_WAIT_MS = 6000;
const APPROVAL_CHECK_INTERVAL_MS = 500;

// Runs one grant step and rethrows a fixed reason code if it fails.
// Logs the step code plus Wix's error code/name only: never the email or tokens.
async function step(code, fn) {
  try {
    return await fn();
  } catch (error) {
    const detail = error && (error.code || error.name) ? String(error.code || error.name) : 'unknown';
    console.error('Grant step failed:', code, detail);
    throw new Error(code);
  }
}

async function findMemberByEmail(email) {
  const result = await elevatedQueryMembers()
    .eq('loginEmail', email)
    .limit(1)
    .find();
  return result.items.length ? result.items[0] : null;
}

/**
 * Logs the verified Erepio user in to Wix and grants the Hub role.
 * Only called after Erepio PHP has confirmed the handoff token.
 * Returns a Wix session token for applySessionToken().
 *
 * Order matters: the member must exist, be approved and hold the Hub role
 * BEFORE the session token is generated, so the session the browser receives
 * already has access to Support Home.
 */
export async function grantHubAccess(email, { deferNewSession = false, allowProvisioning = true, memberId = null } = {}) {
  // Pass 2 gets the ID of the member pass 1 created in this same handoff and reads it
  // by ID: Wix's email search can miss a brand-new member for 10+ seconds.
  let member = memberId
    ? await step('member_lookup_failed', () => elevatedGetMember(memberId, { fieldsets: ['FULL'] }))
    : await step('member_lookup_failed', () => findMemberByEmail(email));

  if (memberId && typeof member?.loginEmail === 'string' && member.loginEmail.trim().toLowerCase() !== email) {
    throw new Error('member_email_mismatch');
  }

  if (!member && !allowProvisioning) {
    const lookupDeadline = Date.now() + PASS2_LOOKUP_WAIT_MS;
    while (!member && Date.now() < lookupDeadline) {
      await sleep(APPROVAL_CHECK_INTERVAL_MS);
      member = await step('member_lookup_failed', () => findMemberByEmail(email));
    }
  }

  let provisioned = false;
  if (!member && allowProvisioning) {
    try {
      const created = await step('grant_create_member_failed', () => elevatedCreateMember({
        member: { loginEmail: email, privacyStatus: 'PRIVATE' }
      }));
      member = created.member ?? created;
      provisioned = true;
    } catch (error) {
      member = await step('member_lookup_failed', () => findMemberByEmail(email));
      if (!member) {
        throw error;
      }
    }
  }

  if (!member || !member._id) {
    throw new Error('member_lookup_failed');
  }

  if (member.status === 'BLOCKED') {
    throw new Error('member_blocked');
  }

  // Site signup requires manual approval, so a first-time member is not approved yet.
  // A verified Erepio handoff is the approval. Wait until Wix shows the member as
  // approved, so the session token below gives access on this first click.
  if (member.status !== 'APPROVED' && allowProvisioning) {
    const deadline = Date.now() + APPROVAL_WAIT_MS;
    await approveWithRetry(email, deadline);
    const approved = await waitUntilApproved(member._id, deadline);
    if (!approved) {
      let status = 'unknown';
      try {
        status = (await elevatedGetMember(member._id))?.status ?? 'unknown';
      } catch {
        // Status could not be read; continue as not approved.
      }
      if (status === 'BLOCKED') {
        throw new Error('member_blocked');
      }
      console.warn(`hubAccess: member ${member._id} not APPROVED after ${APPROVAL_WAIT_MS}ms (status: ${status}). Continuing to assign role.`);
    }
  }

  await step('grant_assign_role_failed', () => authorization.assignRole(HUB_ROLE_ID, member._id, AUTH));

  // Remember whether the handoff created this member, across repeat clicks,
  // so expiry erases only members the handoff made.
  let existingGrant = null;
  try {
    existingGrant = await wixData.get(GRANTS_COLLECTION, member._id, AUTH);
  } catch {
    existingGrant = null;
  }
  await step('grant_record_failed', () => wixData.save(GRANTS_COLLECTION, {
    _id: member._id,
    memberId: member._id,
    grantedAt: new Date(),
    createdByHandoff: provisioned || existingGrant?.createdByHandoff === true
  }, AUTH));

  if (provisioned && deferNewSession) {
    return { deferredMemberId: member._id, email };
  }

  return step('grant_session_token_failed', () => authentication.generateSessionToken(email));
}

async function approveWithRetry(email, deadline) {
  while (true) {
    try {
      await authentication.approveByEmail(email);
      return;
    } catch (error) {
      if (Date.now() >= deadline) {
        const detail = error && (error.code || error.name) ? String(error.code || error.name) : 'unknown';
        console.error('Grant step failed:', 'grant_approve_failed', detail);
        return;
      }
    }
    await sleep(APPROVAL_CHECK_INTERVAL_MS);
  }
}

async function waitUntilApproved(memberId, deadline) {
  while (Date.now() < deadline) {
    try {
      const member = await elevatedGetMember(memberId);
      if (member?.status === 'APPROVED') {
        return true;
      }
      if (member?.status === 'BLOCKED') {
        return false;
      }
    } catch {
      // Brand-new member may not be readable yet; check again.
    }
    await sleep(APPROVAL_CHECK_INTERVAL_MS);
  }

  console.error('Grant step failed:', 'member_not_approved_in_time', 'timeout');
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Scheduled job (see jobs.config): ends every grant older than GRANT_TTL_MINUTES.
 * Members the handoff created are deleted; members who existed before only lose
 * the Hub role. After that the person sees Restricted Access until they come
 * back through Erepio's Help / Feedback button.
 */
export async function expireHubAccess() {
  const cutoff = new Date(Date.now() - GRANT_TTL_MINUTES * 60 * 1000);
  let removed = 0;

  // Re-query after each batch because removals shift result pages.
  for (let batch = 0; batch < 50; batch += 1) {
    const page = await wixData.query(GRANTS_COLLECTION)
      .lt('grantedAt', cutoff)
      .limit(100)
      .find(AUTH);

    if (!page.items.length) {
      break;
    }

    for (const grant of page.items) {
      let deleted = false;
      if (grant.createdByHandoff === true) {
        try {
          await elevatedDeleteMember(grant.memberId);
          deleted = true;
        } catch (error) {
          // Member may already be gone; fall back to removing the role.
          console.warn('deleteMember failed', grant.memberId);
        }
      }
      if (!deleted) {
        try {
          await authorization.removeRole(HUB_ROLE_ID, grant.memberId, AUTH);
        } catch (error) {
          // Role may already be gone (member deleted or role removed manually).
          console.warn('removeRole failed', grant.memberId);
        }
      }
      await wixData.remove(GRANTS_COLLECTION, grant._id, AUTH);
      removed += 1;
    }
  }

  return { removed };
}
