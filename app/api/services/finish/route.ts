import { NextResponse } from 'next/server';
import { adminClient } from '@/lib/supabaseAdmin';
import { logError } from '@/lib/logError';
import { announceSubmission } from '@/lib/serviceSubmittedAlert';
import { audienceForTrade, tradeSubmitBlock } from '@/lib/serviceProviders';
import { hasSlotCapacity } from '@/lib/serviceSlots';
import { normaliseUnit, unitMultiplies } from '@/lib/serviceOrders';
import { hashToken, linkExpired, ApplicationRow, PROVIDER_COLUMNS, GUEST_CONTENT_KEYS, pickColumns } from '@/lib/serviceApplications';
import { signedInCaller } from '@/lib/signedInCaller';
import { cookies } from 'next/headers';
import { attachReferral, REFERRAL_COOKIE } from '@/lib/referrals';

export const dynamic = 'force-dynamic';

// The moment the address is proved, and therefore the moment the account is made.
//
// Opening the emailed link is the proof: it went to one address and came back.
// Everything the old /api/services/apply did on its first press happens here
// instead — the auth user, the profile, the service_providers row and its
// children, and the alert to the directors.
//
// The account is created CONFIRMED. It has just been proved by the only method
// that ever proved it, and asking Supabase to send a second confirmation to an
// address that has demonstrably received one would be theatre.
//
// WHAT THIS REFUSES, AND WHY EACH ONE
//
//   no such token      somebody is guessing, or the application was swept
//   expired            past LINK_DAYS; the page offers a new one, this does not
//   already claimed    the link is single-use; a replay makes nothing
//   account exists     the address gained an account between applying and
//                      finishing, and the caller is NOT signed in as it.
//                      Making a second one is impossible and overwriting the
//                      first would be a takeover.
//
// SIGNED IN AS THE ADDRESS. Since every sign-up opens on the email-code step,
// an applicant still holding an old link can easily have an account by the
// time they open it — the code step made it. If the caller is signed in
// (verified with getUser) as the very address the application was made from,
// the application is attached to THAT account: no new user, no password. Both
// halves have proved the same address, so neither is a takeover. Signed in as
// somebody else, it is refused like any other account-exists.
//
// The first three answer identically on purpose. A caller holding a token that
// does not work should not learn WHICH kind of not-working it is — that is the
// difference between "this link is old" and an enumeration oracle over every
// token we have ever issued.

const UNUSABLE = {
    ok: false as const,
    code: 'link_unusable',
    error: 'That link does not work any more. Open it again from your email and we will send you a new one.',
};

export async function POST(req: Request) {
    try {
        const body = await req.json().catch(() => ({}));
        const token = String(body.token || '').trim();
        const password = String(body.password || '');

        if (!token) return NextResponse.json(UNUSABLE, { status: 400 });

        const admin = adminClient();

        const { data: application } = await admin
            .from('service_applications')
            .select('id, email, name, trade, business_name, contact_phone, payload, token_sent_at, created_at, claimed_at, provider_id')
            .eq('token_hash', hashToken(token))
            .maybeSingle();

        const row = application as ApplicationRow | null;

        if (!row || row.claimed_at || linkExpired(row)) {
            return NextResponse.json(UNUSABLE, { status: 400 });
        }

        const payload = row.payload || {};
        const incoming = payload.provider || {};

        // ------------------------------------------------------------------
        // The capacity invariant, at creation. A per-person slot item is a
        // shared table, and a shared table needs a real number of seats — the
        // same rule /slots/book enforces at booking (lib/serviceSlots.
        // hasSlotCapacity). This route materialises a client-supplied payload
        // verbatim, so refuse the bad state HERE too, before the account is made
        // (nothing is created when this fires — no orphan user). Scoped to slots:
        // a per-person item on a comes-to-you chef is normal and uses no slot
        // capacity. The wizard cannot produce this — guestProviderFields floors a
        // slot's capacity at 1 for both the signed-in save and this apply payload
        // — so this guards a crafted or malformed payload, not a path the UI can
        // walk; it also stops a future serialisation regression writing it.
        // ------------------------------------------------------------------
        if (String(incoming.shape) === 'slot') {
            const items = Array.isArray(payload.items) ? payload.items : [];
            const hasPerPerson = items.some((it: any) => unitMultiplies(normaliseUnit(it && it.unit)));
            if (hasPerPerson && !hasSlotCapacity(incoming)) {
                await logError('service-finish-capacity', { application: row.id, slot_capacity: incoming.slot_capacity ?? null });
                return NextResponse.json({
                    ok: false,
                    error: 'We couldn’t create this listing: a per-person session needs a set number of people, and this one has none. Please set it up again.',
                }, { status: 400 });
            }
        }

        // ------------------------------------------------------------------
        // The submit wall, before the account is made (no orphan user when it
        // fires, like the capacity guard above). The same two rules the sign-up
        // wizard enforces (submitProblems / pricingProblems): a host trade needs a
        // description and a way to price the job — a quote tick, an hourly rate or
        // a flat fee. A guest experience prices per item, so it is held only to
        // its description (a sentence or two). tradeSubmitBlock is the shared
        // rule; the signed-in path enforces the
        // same in the database, via submit_service_provider(). Audience comes from
        // the trade, never the payload, so a crafted audience cannot skip it.
        // ------------------------------------------------------------------
        const submitBlock = tradeSubmitBlock({
            audience: audienceForTrade(row.trade),
            description: incoming.description,
            provides_quote: incoming.provides_quote,
            hourly_rate: incoming.hourly_rate,
            flat_fee: incoming.flat_fee,
        });
        if (submitBlock) {
            await logError('service-finish-invalid-trade', { application: row.id, reason: submitBlock });
            return NextResponse.json({ ok: false, error: submitBlock }, { status: 400 });
        }

        // A host trade needs at least one coverage area — the same wall the
        // signed-in path enforces in submit_service_provider(). Without one the
        // trade is created but can never be matched to a job: it lands in the
        // directory unfindable. tradeSubmitBlock above does not cover this (it is
        // row-shaped and areas are a child table), so it is checked here, against
        // the payload, before the account is made — like the two walls above, so a
        // refusal leaves no orphan user. A guest experience has no coverage wall
        // (its areas are informational), so this is host-trade only; audience
        // comes from the trade, never the payload. The children below log-and-
        // continue on a failed area insert, so this up-front check is also what
        // stops a trade reaching pending_review with the areas silently dropped.
        if (audienceForTrade(row.trade) !== 'guest') {
            const areaList = Array.isArray(payload.areas) ? payload.areas : [];
            if (areaList.length === 0) {
                await logError('service-finish-no-area', { application: row.id });
                return NextResponse.json({
                    ok: false,
                    error: 'a trade listing needs at least one coverage area before it can be submitted',
                }, { status: 400 });
            }
        }

        // ------------------------------------------------------------------
        // The account — theirs already, or made now.
        // ------------------------------------------------------------------
        const caller = await signedInCaller();
        const callerOwnsAddress = !!caller
            && caller.email.trim().toLowerCase() === String(row.email || '').trim().toLowerCase();

        let owner: string;

        if (callerOwnsAddress) {
            owner = caller!.id;

            // One business per trade. If they have already set this trade up
            // on their account (through the wizard, after signing in), a second
            // row would collide — say so rather than fail on the insert. The
            // application stays unclaimed, so nothing is lost.
            const { data: held } = await admin
                .from('service_providers')
                .select('id')
                .eq('owner_id', owner)
                .eq('trade', row.trade)
                .limit(1);
            if (held && held.length) {
                return NextResponse.json({
                    ok: false,
                    code: 'already_applied',
                    error: 'Your account already has an application for this. Open it from your account to carry on.',
                }, { status: 409 });
            }
        } else {
            if (password.length < 8) {
                return NextResponse.json({
                    ok: false,
                    error: 'Passwords need at least 8 characters.',
                }, { status: 400 });
            }

            const { data: made, error: userError } = await admin.auth.admin.createUser({
                email: row.email,
                password,
                email_confirm: true,
                user_metadata: { name: row.name || row.business_name },
            });

            if (userError || !made || !made.user) {
                const message = String((userError && userError.message) || '');

                // Told plainly here, and only here. This is somebody holding a
                // valid link to their own address, so there is no oracle in
                // answering them — they have already proved the address is theirs.
                // The page answers this by signing them in with an emailed code
                // and sending the link again, which lands in the branch above.
                if (/already|registered|exists/i.test(message)) {
                    return NextResponse.json({
                        ok: false,
                        code: 'account_exists',
                        error: 'You already have an account on this address. Sign in and your application will be added to it.',
                    }, { status: 409 });
                }

                await logError('service-finish-create-user', { application: row.id, message });
                return NextResponse.json({
                    ok: false,
                    error: 'We could not make your account. Nothing has been lost — try again in a moment.',
                }, { status: 500 });
            }

            owner = made.user.id;

            // full_name is the PERSON's name (row.name), or blank — never the
            // business name. business_name belongs on service_providers; the
            // shared profile the whole site reads for bylines and messages must
            // not carry it. Only for an account made here — an existing account
            // keeps the profile it has.
            await admin.from('profiles').upsert(
                { id: owner, email: row.email, full_name: row.name || null, is_host: false },
                { onConflict: 'id' }
            );
        }

        // ------------------------------------------------------------------
        // The application itself. Status and submitted_at are set here rather
        // than taken from the payload: this is the moment it was lodged with a
        // proved address, and the applicant does not get a say in it.
        // ------------------------------------------------------------------
        const { data: provider, error: rowError } = await admin
            .from('service_providers')
            .insert({
                // Narrowed to real columns. The stored payload also carries the
                // About-you answers (years, professional title, qualifications,
                // endorsements, what-to-expect…) as TOP-LEVEL keys; the
                // guest_details column has since landed, so they materialise into
                // it here rather than being dropped. This is what carries a trade
                // applicant's expertise hub (and a guest's, on the rare unsigned
                // path) onto the row. A truthy value only, so a blank object is
                // stored as null.
                ...pickColumns(incoming, PROVIDER_COLUMNS),
                ...(Object.keys(pickColumns(incoming, GUEST_CONTENT_KEYS)).length
                    ? { guest_details: pickColumns(incoming, GUEST_CONTENT_KEYS) }
                    : {}),
                // The address every later email goes to — approval, a guest
                // booking, a payout reminder — must never be blank. A guest
                // experience wizard can reach submit with the contact field
                // empty (it seeds from the account email in an effect that may
                // not have run), and a blank here is how Route26 was approved to
                // nobody. Fall back to the proved application address — the one
                // that opened this link — which is always a real inbox.
                contact_email: String(incoming.contact_email || '').trim() || row.email,
                owner_id: owner,
                audience: audienceForTrade(row.trade),
                trade: row.trade,
                status: 'pending_review',
                submitted_at: new Date().toISOString(),
                review_note: null,
                updated_at: new Date().toISOString(),
            })
            .select('id, owner_id, business_name, logo, contact_email, contact_phone, trade, audience, photos, description, status, declined_at, approved_digest, changes_pending_at, does_gas, does_oil')
            .single();

        if (rowError || !provider) {
            await logError('service-finish-insert', { application: row.id, owner, message: rowError && rowError.message });
            return NextResponse.json({
                ok: false,
                error: 'We made your account but could not save the application. Sign in and it will be waiting.',
            }, { status: 500 });
        }

        const id = provider.id;

        // REFERRAL: the unsigned create-account-and-submit twin of the signed-in
        // submit in signup/save — the moment this person has gone on to run an
        // experience (£25) or a trade (£15). Owner-scoped (owner is the account
        // we just made/resolved for this submission) and best-effort.
        try {
            const refCode = cookies().get(REFERRAL_COOKIE)?.value || '';
            if (refCode) {
                const refType = provider.audience === 'guest' ? 'experience' : 'trade';
                await attachReferral(admin, { code: refCode, referredUserId: provider.owner_id, stage: 'active', type: refType });
            }
        } catch (referralErr) {
            await logError('service-finish: could not record the referral', { message: referralErr instanceof Error ? referralErr.message : String(referralErr) });
        }

        // The children. Written after the parent so a failure here leaves a
        // real application rather than an orphan.
        const areas = (payload.areas || []).map((a: any) => ({ ...a, provider_id: id }));
        if (areas.length) {
            // The error used to be thrown away here, so a rejected coverage
            // insert (the radius check was the one that bit) left the provider
            // with no coverage and nobody any the wiser. It does not abort the
            // finish — the application is real and better saved without coverage
            // than not saved at all — but it is logged so it surfaces at
            // /admin/errors instead of only when a provider notices and asks.
            const { error: areasError } = await admin.from('service_areas').insert(areas);
            if (areasError) {
                await logError('service-finish-areas', { application: row.id, provider: id, message: areasError.message });
            }
        }

        // Extras are optional add-ons on a host trade — a surcharge for a big
        // garden, an out-of-hours callout. Losing them degrades the listing but
        // does not stop it being enquired about, so this logs like areas and
        // carries on rather than failing the finish.
        const extras = (payload.extras || []).map((e: any) => ({ ...e, provider_id: id }));
        if (extras.length) {
            const { error: extrasError } = await admin.from('service_provider_extras').insert(extras);
            if (extrasError) {
                await logError('service-finish-extras', { application: row.id, provider: id, message: extrasError.message });
            }
        }

        // Prices are a host trade's rate bands. A trade is contacted by enquiry,
        // not booked on a price the way a guest experience is, so a listing that
        // lost its bands is still reachable — degraded, not broken. Log and carry
        // on, the same as extras and areas.
        const prices = (payload.prices || []).map((p: any) => ({ ...p, provider_id: id }));
        if (prices.length) {
            const { error: pricesError } = await admin.from('service_provider_prices').insert(prices);
            if (pricesError) {
                await logError('service-finish-prices', { application: row.id, provider: id, message: pricesError.message });
            }
        }

        // The menu — a guest trade's items, one for a chef, many for a baker.
        // Stamped with provider_id here, the same as the other children.
        //
        // This one is NOT log-and-continue. The marketplace lists only providers
        // with a priced item; a guest listing whose menu failed to save cannot be
        // booked at all. Better the applicant is told now — with an account and a
        // pending_review listing they can sign in and finish — than shown a
        // success screen over a listing that silently takes no bookings. The row
        // stays unclaimed (still on the chase list) and pending_review (never
        // live), so nothing reaches a guest; only the finish stops here.
        const items = (payload.items || []).map((it: any) => ({ ...it, provider_id: id }));
        if (items.length) {
            const { error: itemsError } = await admin.from('service_provider_items').insert(items);
            if (itemsError) {
                await logError('service-finish-items', { application: row.id, provider: id, message: itemsError.message });
                return NextResponse.json({
                    ok: false,
                    error: 'We made your account, but could not save the things you offer — without them the '
                        + 'listing can’t take bookings. Sign in and add them, and it will be waiting.',
                }, { status: 500 });
            }
        }

        // A slot's weekly opening hours and days off. Stamped with provider_id
        // here like the other children; only a slot has them.
        //
        // The hours are as load-bearing as the menu: sessions are generated from
        // them, so a slot with none has no times to book. Fail loud for the same
        // reason as items — a told applicant over a silently unbookable listing.
        const availability = (payload.slotAvailability || []).map((a: any) => ({ ...a, provider_id: id }));
        if (availability.length) {
            const { error: availabilityError } = await admin.from('slot_availability').insert(availability);
            if (availabilityError) {
                await logError('service-finish-slot-hours', { application: row.id, provider: id, message: availabilityError.message });
                return NextResponse.json({
                    ok: false,
                    error: 'We made your account, but could not save your opening times — without them there are '
                        + 'no sessions to book. Sign in and set them, and it will be waiting.',
                }, { status: 500 });
            }
        }

        const blocks = (payload.slotBlocks || []).map((b: any) => ({ ...b, provider_id: id }));
        if (blocks.length) await admin.from('slot_blocks').insert(blocks);

        // Registrations carry no verified columns from here — only an admin
        // decision writes those, and a fresh application has had none.
        const regs = (payload.registrations || []).map((r: any) => ({
            provider_id: id,
            scheme: String(r.scheme || ''),
            number: String(r.number || '').trim(),
            updated_at: new Date().toISOString(),
        })).filter((r: any) => r.scheme && r.number);
        if (regs.length) await admin.from('service_provider_registrations').insert(regs);

        // Skills go through the known list, because `regulated_concept` is what
        // stops a handyman tagging "boiler repair".
        const labels: string[] = payload.skills || [];
        if (labels.length) {
            const { data: known } = await admin
                .from('service_skills')
                .select('id, label')
                .is('merged_into', null);

            const bySlug = new Map((known || []).map((sk: any) => [String(sk.label).toLowerCase(), sk.id]));
            const rows = labels
                .map((l) => bySlug.get(String(l).toLowerCase()))
                .filter(Boolean)
                .map((skill_id) => ({ provider_id: id, skill_id }));

            if (rows.length) await admin.from('service_provider_skills').insert(rows);
        }

        // Claimed last. If anything above failed we did not get here, and the
        // row stays on the chase list rather than disappearing having done
        // nothing — which is the direction that loses a person quietly.
        const { error: claimError } = await admin
            .from('service_applications')
            .update({ claimed_at: new Date().toISOString(), provider_id: id })
            .eq('id', row.id);

        if (claimError) {
            // Not fatal to the applicant: their account and listing both exist.
            // It leaves them on a chase list they are no longer on, which is
            // visible and wrong in the harmless direction.
            await logError('service-finish-claim', { application: row.id, provider: id, message: claimError.message });
        }

        // And tell us — now, rather than when it was typed. An application
        // nobody has proved is not something to put in front of a person.
        try {
            await announceSubmission(provider);
        } catch (err: any) {
            await logError('service-finish-alert', { provider: id, message: String(err && err.message) });
        }

        return NextResponse.json({ ok: true, providerId: id, email: row.email });
    } catch (err: any) {
        await logError('service-finish', { error: String(err && err.message) });
        return NextResponse.json({ ok: false, error: 'Something went wrong. Try again.' }, { status: 500 });
    }
}
