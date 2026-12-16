import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createInvite,
  respondToInvite,
  linkPendingInvitesOnSignup,
  hasWorkspaceAccess,
  InviteError,
} from '../src/services/inviteService';

// Minimal in-memory stand-ins for the Mongoose models, so the invite state
// transitions can be tested without a database (same spirit as csv.test.ts).
let seq = 0;
function makeStore() {
  const memberships: any[] = [];
  const users: any[] = [];

  const matches = (doc: any, query: any) =>
    Object.entries(query).every(
      ([key, value]) => doc[key]?.toString() === (value as any)?.toString()
    );

  const membershipModel = {
    async findOne(query: any) {
      return memberships.find((m) => matches(m, query)) ?? null;
    },
    async find(query: any) {
      return memberships.filter((m) => matches(m, query));
    },
    async findById(id: any) {
      return memberships.find((m) => m._id.toString() === id.toString()) ?? null;
    },
    async create(doc: any) {
      const membership = {
        _id: `membership-${++seq}`,
        ...doc,
        async save() {
          return this;
        },
      };
      memberships.push(membership);
      return membership;
    },
  };

  const userModel = {
    async findOne(query: any) {
      return users.find((u) => matches(u, query)) ?? null;
    },
  };

  return {
    memberships,
    users,
    deps: { membershipModel, userModel },
    addUser(email: string) {
      const user = { _id: `user-${++seq}`, name: email.split('@')[0], email };
      users.push(user);
      return user;
    },
  };
}

test('inviting an existing user stays invited until they accept', async () => {
  const store = makeStore();
  const invitee = store.addUser('invitee@example.com');

  const { membership } = await createInvite(
    { workspaceId: 'ws-1', email: 'Invitee@Example.com', role: 'member' },
    store.deps
  );

  assert.equal(membership.status, 'invited');
  assert.equal(membership.userId, invitee._id);
  assert.equal(hasWorkspaceAccess(membership.status), false);

  const accepted = await respondToInvite(
    {
      workspaceId: 'ws-1',
      membershipId: membership._id,
      userId: invitee._id,
      action: 'accept',
    },
    store.deps
  );
  assert.equal(accepted.status, 'active');
  assert.equal(hasWorkspaceAccess(accepted.status), true);
});

test('owner role also requires consent — no active owner without accept', async () => {
  const store = makeStore();
  const invitee = store.addUser('future-owner@example.com');

  const { membership } = await createInvite(
    { workspaceId: 'ws-1', email: 'future-owner@example.com', role: 'owner' },
    store.deps
  );

  assert.equal(membership.role, 'owner');
  assert.equal(membership.status, 'invited');
  assert.equal(hasWorkspaceAccess(membership.status), false);

  await respondToInvite(
    {
      workspaceId: 'ws-1',
      membershipId: membership._id,
      userId: invitee._id,
      action: 'accept',
    },
    store.deps
  );
  assert.equal(membership.status, 'active');
  assert.equal(membership.role, 'owner');
});

test('declining keeps status declined and grants no access', async () => {
  const store = makeStore();
  const invitee = store.addUser('decliner@example.com');

  const { membership } = await createInvite(
    { workspaceId: 'ws-1', email: 'decliner@example.com' },
    store.deps
  );

  const declined = await respondToInvite(
    {
      workspaceId: 'ws-1',
      membershipId: membership._id,
      userId: invitee._id,
      action: 'decline',
    },
    store.deps
  );

  assert.equal(declined.status, 'declined');
  assert.equal(hasWorkspaceAccess(declined.status), false);

  // A declined invite cannot later be accepted.
  await assert.rejects(
    respondToInvite(
      {
        workspaceId: 'ws-1',
        membershipId: membership._id,
        userId: invitee._id,
        action: 'accept',
      },
      store.deps
    ),
    (err: any) => err instanceof InviteError && err.statusCode === 409
  );
});

test('only the invited user can accept or decline', async () => {
  const store = makeStore();
  store.addUser('invitee@example.com');
  const stranger = store.addUser('stranger@example.com');

  const { membership } = await createInvite(
    { workspaceId: 'ws-1', email: 'invitee@example.com' },
    store.deps
  );

  for (const action of ['accept', 'decline'] as const) {
    await assert.rejects(
      respondToInvite(
        {
          workspaceId: 'ws-1',
          membershipId: membership._id,
          userId: stranger._id,
          action,
        },
        store.deps
      ),
      (err: any) => err instanceof InviteError && err.statusCode === 403
    );
  }
  assert.equal(membership.status, 'invited');
});

test('pending email invite links on signup and can then be accepted', async () => {
  const store = makeStore();

  const { membership, targetUser } = await createInvite(
    { workspaceId: 'ws-1', email: 'new-person@example.com', role: 'member' },
    store.deps
  );
  assert.equal(targetUser, null);
  assert.equal(membership.status, 'invited');
  assert.equal(membership.invitedEmail, 'new-person@example.com');
  assert.equal(membership.userId, undefined);

  // Before signup nobody can accept an unlinked email invite.
  await assert.rejects(
    respondToInvite(
      {
        workspaceId: 'ws-1',
        membershipId: membership._id,
        userId: 'someone',
        action: 'accept',
      },
      store.deps
    ),
    (err: any) => err instanceof InviteError && err.statusCode === 403
  );

  const newUser = store.addUser('new-person@example.com');
  const linked = await linkPendingInvitesOnSignup(
    { userId: newUser._id, email: 'New-Person@Example.com' },
    store.deps
  );

  assert.equal(linked, 1);
  assert.equal(membership.userId, newUser._id);
  // Linking is not consent: still invited, still no access.
  assert.equal(membership.status, 'invited');
  assert.equal(hasWorkspaceAccess(membership.status), false);

  await respondToInvite(
    {
      workspaceId: 'ws-1',
      membershipId: membership._id,
      userId: newUser._id,
      action: 'accept',
    },
    store.deps
  );
  assert.equal(membership.status, 'active');
});

test('duplicate invite and already-active member both conflict', async () => {
  const store = makeStore();
  const invitee = store.addUser('member@example.com');

  const { membership } = await createInvite(
    { workspaceId: 'ws-1', email: 'member@example.com' },
    store.deps
  );

  await assert.rejects(
    createInvite({ workspaceId: 'ws-1', email: 'member@example.com' }, store.deps),
    (err: any) => err instanceof InviteError && err.code === 'ALREADY_INVITED'
  );

  await respondToInvite(
    {
      workspaceId: 'ws-1',
      membershipId: membership._id,
      userId: invitee._id,
      action: 'accept',
    },
    store.deps
  );

  await assert.rejects(
    createInvite({ workspaceId: 'ws-1', email: 'member@example.com' }, store.deps),
    (err: any) => err instanceof InviteError && err.code === 'ALREADY_MEMBER'
  );
});

test('re-inviting after a decline revives the same record as invited', async () => {
  const store = makeStore();
  const invitee = store.addUser('second-chance@example.com');

  const { membership } = await createInvite(
    { workspaceId: 'ws-1', email: 'second-chance@example.com', role: 'member' },
    store.deps
  );
  await respondToInvite(
    {
      workspaceId: 'ws-1',
      membershipId: membership._id,
      userId: invitee._id,
      action: 'decline',
    },
    store.deps
  );
  assert.equal(membership.status, 'declined');

  const revived = await createInvite(
    { workspaceId: 'ws-1', email: 'second-chance@example.com', role: 'owner' },
    store.deps
  );

  assert.equal(revived.membership._id, membership._id);
  assert.equal(revived.membership.status, 'invited');
  assert.equal(revived.membership.role, 'owner');
  assert.equal(store.memberships.length, 1);
});
