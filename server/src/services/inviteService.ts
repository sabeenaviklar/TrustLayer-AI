import { Membership, MembershipStatus, WorkspaceRole } from '../models/Membership';
import { User } from '../models/User';

/**
 * Workspace invite consent flow (issue #37).
 *
 * Invites always start in `invited` status — even when the email already
 * belongs to a registered user, and even for the `owner` role. A membership
 * only becomes `active` when the invited user explicitly accepts, so nobody
 * is added to a workspace (let alone as owner) without their consent.
 * Pending invites sent to an unregistered email are linked to the account
 * when that email signs up, still `invited`, so the new user can accept or
 * decline after login.
 *
 * The model dependencies are injectable so the state transitions can be
 * unit-tested without a database.
 */

export class InviteError extends Error {
  statusCode: number;
  code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface InviteDeps {
  membershipModel?: any;
  userModel?: any;
}

function models(deps: InviteDeps) {
  return {
    MembershipModel: deps.membershipModel ?? Membership,
    UserModel: deps.userModel ?? User,
  };
}

export function normalizeEmail(email: string): string {
  return email.toLowerCase().trim();
}

/** Only active members may access a workspace; invited/declined grant none. */
export function hasWorkspaceAccess(status: MembershipStatus): boolean {
  return status === 'active';
}

export interface CreateInviteInput {
  workspaceId: any;
  email: string;
  role?: WorkspaceRole;
}

/**
 * Create (or revive) an invite. Always lands in `invited` status.
 * - Existing user: linked by userId, still `invited` until they accept.
 * - Unknown email: stored as invitedEmail, linked on signup.
 * - Already active member: 409. Already invited: 409.
 * - Previously declined: revived back to `invited` with the new role,
 *   instead of colliding with the unique membership indexes.
 */
export async function createInvite(
  input: CreateInviteInput,
  deps: InviteDeps = {}
): Promise<{ membership: any; targetUser: any | null }> {
  const { MembershipModel, UserModel } = models(deps);
  const normalizedEmail = normalizeEmail(input.email);
  const role: WorkspaceRole = input.role || 'member';

  const targetUser = await UserModel.findOne({ email: normalizedEmail });

  const existing = targetUser
    ? await MembershipModel.findOne({
        workspaceId: input.workspaceId,
        userId: targetUser._id,
      })
    : await MembershipModel.findOne({
        workspaceId: input.workspaceId,
        invitedEmail: normalizedEmail,
      });

  if (existing) {
    if (existing.status === 'active') {
      throw new InviteError(
        'This user is already a member of this workspace.',
        409,
        'ALREADY_MEMBER'
      );
    }
    if (existing.status === 'invited') {
      throw new InviteError(
        'An invitation has already been sent to this email.',
        409,
        'ALREADY_INVITED'
      );
    }
    // declined -> revive the same record as a fresh invite
    existing.role = role;
    existing.status = 'invited';
    if (targetUser) {
      existing.userId = targetUser._id;
    } else {
      existing.invitedEmail = normalizedEmail;
    }
    await existing.save();
    return { membership: existing, targetUser: targetUser ?? null };
  }

  const membership = await MembershipModel.create({
    workspaceId: input.workspaceId,
    ...(targetUser
      ? { userId: targetUser._id }
      : { invitedEmail: normalizedEmail }),
    role,
    status: 'invited',
  });

  return { membership, targetUser: targetUser ?? null };
}

export interface RespondToInviteInput {
  workspaceId: any;
  membershipId: any;
  userId: any;
  action: 'accept' | 'decline';
}

/**
 * Accept or decline an invite. Only the invited user may respond:
 * accept -> `active`, decline -> `declined` (kept per schema conventions,
 * grants no access). Anyone else gets 403; a membership that is no longer
 * `invited` gets 409.
 */
export async function respondToInvite(
  input: RespondToInviteInput,
  deps: InviteDeps = {}
): Promise<any> {
  const { MembershipModel } = models(deps);

  const membership = await MembershipModel.findById(input.membershipId);
  if (
    !membership ||
    membership.workspaceId.toString() !== input.workspaceId.toString()
  ) {
    throw new InviteError('Invitation not found in this workspace.', 404, 'NOT_FOUND');
  }

  if (!membership.userId || membership.userId.toString() !== input.userId.toString()) {
    throw new InviteError(
      'Only the invited user can respond to this invitation.',
      403,
      'FORBIDDEN'
    );
  }

  if (membership.status !== 'invited') {
    throw new InviteError(
      'This invitation is no longer pending.',
      409,
      'INVITE_NOT_PENDING'
    );
  }

  membership.status = input.action === 'accept' ? 'active' : 'declined';
  await membership.save();
  return membership;
}

/**
 * Link pending email invites to a freshly signed-up account. Status stays
 * `invited` — linking is not consent; the user still accepts or declines.
 * Returns how many invites were linked.
 */
export async function linkPendingInvitesOnSignup(
  input: { userId: any; email: string },
  deps: InviteDeps = {}
): Promise<number> {
  const { MembershipModel } = models(deps);
  const normalizedEmail = normalizeEmail(input.email);

  const pending = await MembershipModel.find({
    invitedEmail: normalizedEmail,
    status: 'invited',
  });

  let linked = 0;
  for (const membership of pending) {
    if (!membership.userId) {
      membership.userId = input.userId;
      await membership.save();
      linked++;
    }
  }
  return linked;
}
