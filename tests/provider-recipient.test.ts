// Who a provider email actually goes to — lib/providerRecipient.
//
// The rule in one place: contact_email when it has one, otherwise the owner's
// account address, otherwise nothing. The whole point is that a blank
// contact_email (how Route26 was approved to nobody) no longer drops the email.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installAliases } from './helpers/stub';

installAliases();

const { providerEmailRecipient } = require('@/lib/providerRecipient');

// An admin stub whose auth.admin.getUserById returns a fixed owner email, and
// records whether it was asked at all.
function adminWith(ownerEmail: string | null) {
    const calls: string[] = [];
    const admin = {
        auth: {
            admin: {
                getUserById: async (id: string) => {
                    calls.push(id);
                    return { data: { user: ownerEmail ? { email: ownerEmail } : null }, error: null };
                },
            },
        },
    };
    return { admin, calls };
}

test('contact_email wins, and the account is not even looked up', async () => {
    const { admin, calls } = adminWith('owner@account.test');
    const to = await providerEmailRecipient(admin, { contact_email: 'shop@biz.test', owner_id: 'o1' });
    assert.equal(to, 'shop@biz.test');
    assert.equal(calls.length, 0, 'no auth lookup when contact_email is present');
});

test('a blank contact_email falls back to the owner account address', async () => {
    const { admin, calls } = adminWith('owner@account.test');
    assert.equal(await providerEmailRecipient(admin, { contact_email: '', owner_id: 'o1' }), 'owner@account.test');
    assert.equal(await providerEmailRecipient(admin, { contact_email: '   ', owner_id: 'o1' }), 'owner@account.test');
    assert.equal(await providerEmailRecipient(admin, { contact_email: null, owner_id: 'o1' }), 'owner@account.test');
    assert.equal(calls.length, 3, 'the account is looked up each time contact_email is blank');
});

test('no contact_email and no owner_id returns empty, with no lookup', async () => {
    const { admin, calls } = adminWith('owner@account.test');
    assert.equal(await providerEmailRecipient(admin, { contact_email: '', owner_id: null }), '');
    assert.equal(calls.length, 0);
});

test('blank contact_email and an owner with no account email returns empty', async () => {
    const { admin } = adminWith(null);
    assert.equal(await providerEmailRecipient(admin, { contact_email: '', owner_id: 'o1' }), '');
});

test('a thrown auth lookup is swallowed, not propagated', async () => {
    const admin = { auth: { admin: { getUserById: async () => { throw new Error('boom'); } } } };
    assert.equal(await providerEmailRecipient(admin, { contact_email: '', owner_id: 'o1' }), '');
});

test('a null provider returns empty', async () => {
    const { admin } = adminWith('owner@account.test');
    assert.equal(await providerEmailRecipient(admin, null), '');
    assert.equal(await providerEmailRecipient(admin, undefined), '');
});
