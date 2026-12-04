import wixData from 'wix-data';
import { authorization, authentication } from 'wix-members-backend';
import { members } from 'wix-members.v2';
import { elevate } from 'wix-auth';

export const HUB_ROLE_ID = 'ca9842b0-3d22-41cd-8161-e5654e50f5c5';
export const GRANTS_COLLECTION = 'HubAccessGrants';
export const GRANT_TTL_MINUTES = 60;

const AUTH = { suppressAuth: true };
const elevatedQueryMembers = elevate(members.queryMembers);
const elevatedCreateMember = elevate(members.createMember);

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

export async function grantHubAccess(email) {
  let member = await step('member_lookup_failed', () => findMemberByEmail(email));

  if (!member) {
    try {
      const created = await step('grant_create_member_failed', () => elevatedCreateMember({
        member: { loginEmail: email, privacyStatus: 'PRIVATE' }
      }));
      member = created.member ?? created;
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

  if (member.status === 'PENDING' || member.status === 'APPLICANT') {
    await step('grant_approve_failed', () => authentication.approveByEmail(email));
  }

  await step('grant_assign_role_failed', () => authorization.assignRole(HUB_ROLE_ID, member._id, AUTH));

  await step('grant_record_failed', () => wixData.save(GRANTS_COLLECTION, {
    _id: member._id,
    memberId: member._id,
    grantedAt: new Date()
  }, AUTH));

  return step('grant_session_token_failed', () => authentication.generateSessionToken(email));
}

export async function expireHubAccess() {
  const cutoff = new Date(Date.now() - GRANT_TTL_MINUTES * 60 * 1000);
  let removed = 0;

  for (let batch = 0; batch < 50; batch += 1) {
    const page = await wixData.query(GRANTS_COLLECTION)
      .lt('grantedAt', cutoff)
      .limit(100)
      .find(AUTH);

    if (!page.items.length) {
      break;
    }

    for (const grant of page.items) {
      try {
        await authorization.removeRole(HUB_ROLE_ID, grant.memberId, AUTH);
      } catch (error) {
        console.warn('removeRole failed', grant.memberId);
      }
      await wixData.remove(GRANTS_COLLECTION, grant._id, AUTH);
      removed += 1;
    }
  }

  return { removed };
}
