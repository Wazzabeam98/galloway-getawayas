import { createRouteHandlerClient } from '@supabase/auth-helpers-nextjs';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { adminClient } from '@/lib/supabaseAdmin';
import { sendEmail, emailLayout, escapeHtml, button, NEUTRAL_SUBTITLE } from '@/lib/email';
import { logError, logInfo } from '@/lib/logError';
import { idsFrom, decideBatch, MAX_BATCH } from '@/lib/reviewQueue';
import {
    reviewDigest, approvalBlockers, needsWeeklyHours, schemeLabel,
    planForTrade, TRIAL_PERIOD_LABEL, SUBSCRIPTION_MONTHLY, commissionRateFor,
} from '@/lib/serviceProviders';
import { ASSIGNABLE_MCCS } from '@/lib/serviceOrders';
import { SHAPES, shapeOf } from '@/lib/serviceSlots';
import { refreshVenuePoint } from '@/lib/venuePoint';
import { revalidateExperiences } from '@/lib/revalidatePublic';
import { listingLinkFor } from '@/lib/serviceSubmittedConfirm';

export const dynamic = 'force-dynamic';

// The reason, set apart from our own words.
//
// It used to be a plain paragraph in the same size and colour as the two
// sentences either side of it, so a short reason — "no" is a real one somebody
// typed — read as part of our sentence rather than as a quote of ours. Indented
// behind a rule, it is obviously the thing we said.
//
// Newlines survive as <br>: HTML collapses them, so a reason typed over three
// lines otherwise arrives as one. Escaped first, so the <br> we add is the only
// markup that gets through.
function quoted(note: string): string {
    const body = escapeHtml(note).split('\n').join('<br>');

    return '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 16px;">'
        + '<tr><td style="border-left:4px solid #e5e7eb;padding:2px 0 2px 16px;">'
        + '<p style="margin:0;font-size:16px;color:#374151;">' + body + '</p>'
        + '</td></tr></table>';
}

// The address a decision is sent to.
//
// `contact_email` is optional on the row — a guest experience sign-up never
// asks for one — so it is routinely blank, and a blank must not mean "tell
// nobody". The address behind it is the email on the owner account, the one
// they signed in with, which is always present. So: their contact email if
// they gave one, otherwise their account email, otherwise (and only then)
// nothing — which the caller treats as a reason to refuse the decision rather
// than decide it in silence.
//
// (Route26 was approved on 1 December 2026 with a blank contact_email and its
// owner, Sarah, was never notified: the decision saved, the email was skipped,
// and the only trace was a `to: null` row in the error list. This is what makes
// the account email the fallback, and the refusal below the floor.)
async function recipientFor(
    admin: ReturnType<typeof adminClient>,
    provider: { contact_email?: string | null; owner_id?: string | null },
): Promise<string> {
    const direct = String(provider.contact_email || '').trim();
    if (direct) return direct;
    const ownerId = String(provider.owner_id || '').trim();
    if (!ownerId) return '';
    try {
        const { data } = await admin.auth.admin.getUserById(ownerId);
        return String((data && data.user && data.user.email) || '').trim();
    } catch {
        return '';
    }
}


// Approving or declining a business application.
//
// A route rather than a write from the browser, for two reasons: the decision
// has to be checked against `is_admin` on the server, and approving sends an
// email. Neither belongs in a client component.
export async function POST(req: Request) {
    try {
        const supabase = createRouteHandlerClient({ cookies });

        // getUser() asks the auth server. getSession() would only decode the
        // cookie, so anyone could claim to be an admin by editing it.
        const { data: auth } = await supabase.auth.getUser();
        if (!auth || !auth.user) {
            return NextResponse.json({ ok: false, error: 'Not signed in.' }, { status: 401 });
        }

        const admin = adminClient();

        const { data: me } = await admin
            .from('profiles')
            .select('is_admin')
            .eq('id', auth.user.id)
            .maybeSingle();

        if (!me || me.is_admin !== true) {
            return NextResponse.json({ ok: false, error: 'Not allowed.' }, { status: 403 });
        }

        // One decision, as data rather than as a Response, so the same code
        // answers a single press and a batch. See lib/reviewQueue.ts.
        const decideOne = async (body: any): Promise<{ status: number; body: any }> => {
            const id = String(body.id || '');
            const decision = String(body.decision || '');
            const note = String(body.note || '').trim();
            const hide = body.hide === true;

            // Four decisions, not two. An application is approved or declined;
            // a live provider's edits are accepted or turned down. They are named
            // separately rather than inferred from the row, so a click made
            // against a stale screen is refused instead of doing the other thing.
            const DECISIONS = [
                'approve', 'decline', 'approve_changes', 'decline_changes', 'verify_registration',
                // Whose business it is. Not a decision about an application, but
                // it belongs on this route for the same reason the others do: it
                // has to be checked against is_admin on the server, and it is not
                // a thing a provider may do to their own row.
                'make_in_house', 'make_external',
                // The Stripe category for an "other" provider, assigned by hand
                // after reading what they described. Its own act, like verifying
                // a registration — and a blocker holds approval until it is done.
                'assign_category',
            ];

            if (!id || DECISIONS.indexOf(decision) === -1) {
                return { status: 400, body: { ok: false, error: 'Nothing to decide.' } };
            }

            const declining = decision === 'decline' || decision === 'decline_changes';

            if (declining && !note) {
                return { status: 400, body: { ok: false, error: 'A decline needs a reason — it is sent to them.' } };
            }

            const { data: provider } = await admin
                .from('service_providers')
                .select('id, owner_id, business_name, logo, contact_email, status, approved_digest, changes_pending_at, trade, description, audience, stripe_payouts_enabled, photos, does_gas, does_oil, plan, trial_ends_at, kind, pricing_choice, billable_hourly_rate, covered_bands, stripe_mcc, stripe_product_description, custom_label, shape, commission_rate')
                .eq('id', id)
                .maybeSingle();

            if (!provider) {
                return { status: 404, body: { ok: false, error: 'That business no longer exists.' } };
            }

            const { data: regRows } = await admin
                .from('service_provider_registrations')
                .select('provider_id, scheme, number, verified_at, verified_number, expires_at')
                .eq('provider_id', id);

            const registrations = regRows || [];

            // IN-HOUSE, OR SOMEBODY ELSE'S BUSINESS
            //
            // `kind` decides two things that matter: whether the cleaner may be
            // paid by the hour, and whether commission is taken at all. It used to
            // be settable only by editing the row in production by hand, which is
            // the wrong tool for a setting of that weight — no check on who did
            // it, and no record that it happened.
            //
            // Not emailed. It changes nothing the provider sees or agreed to; it
            // says whose business this is.
            if (decision === 'make_in_house' || decision === 'make_external') {
                const toInHouse = decision === 'make_in_house';
                const now = new Date().toISOString();

                const patch: any = { kind: toInHouse ? 'in_house' : 'external', updated_at: now };

                // Flipping an hourly cleaner back to external.
                //
                // The database refuses the flip on its own -- the check says
                // hourly is cleaning AND in-house -- so without this the owner
                // would get a raw constraint error and no idea what to do. Worse
                // would be clearing the hourly fields regardless: she would land
                // on the banded model with no band prices, and a banded provider
                // with no prices covers no size and disappears from every search
                // while looking perfectly complete on screen.
                //
                // So it is handled where handling is safe and refused where it is
                // not. Safe means she already has at least one band price to fall
                // back onto.
                if (!toInHouse && String(provider.pricing_choice || '') === 'hourly') {
                    const { data: bandRows } = await admin
                        .from('service_provider_prices')
                        .select('band_key, price')
                        .eq('provider_id', id);

                    const priced = (bandRows || []).filter((r: any) => Number(r.price) > 0);

                    if (priced.length === 0) {
                        return { status: 409, body: {
                                ok: false,
                                error: 'She is paid by the hour and has no prices per house size to fall back on. '
                                    + 'Ask her to set at least one size price first — otherwise she would go '
                                    + 'external with nothing priced and stop appearing in any search.',
                            } };
                    }

                    // One statement, because the check constraint is evaluated
                    // against the finished row: moving `kind` without moving
                    // `pricing_choice` in the same update is what it refuses.
                    patch.pricing_choice = 'bands';
                    patch.billable_hourly_rate = null;
                    patch.covered_bands = [];
                }

                const { error: kindError } = await admin
                    .from('service_providers')
                    .update(patch)
                    .eq('id', id);

                if (kindError) {
                    return { status: 500, body: { ok: false, error: kindError.message } };
                }

                // Logged the way the other admin actions here are, and with the
                // user on it: this decides a pricing model and whether commission
                // is charged, so who changed it is the point of recording it.
                await logError(
                    'service-provider-kind-changed',
                    {
                        provider: id,
                        business: provider.business_name || null,
                        trade: provider.trade || null,
                        from: provider.kind || 'external',
                        to: patch.kind,
                        hourly_cleared: patch.pricing_choice === 'bands',
                    },
                    { path: '/api/admin/providers', userId: auth.user.id }
                );

                return { status: 200, body: {
                    ok: true,
                    emailed: false,
                    kind: patch.kind,
                    hourlyCleared: patch.pricing_choice === 'bands',
                } };
            }

            // Recording that a number has been checked. Its own decision because
            // it is its own act — done in another tab, against the register
            // itself, and it might still end in a decline.
            //
            // `verified_number` is stamped from the row as it stands, which is the
            // number that was just looked up. That is what makes the tick mean
            // something: edit the number afterwards and it stops matching, so the
            // listing is unverified again without anybody having to remember.
            if (decision === 'verify_registration') {
                const scheme = String(body.scheme || '');
                const found = registrations.filter((r: any) => String(r.scheme || '') === scheme)[0];

                if (!found) {
                    return { status: 404, body: { ok: false, error: 'They have not given a number for that scheme.' } };
                }

                const expires = String(body.expires_at || '').trim();

                const { error: verifyError } = await admin
                    .from('service_provider_registrations')
                    .update({
                        verified_at: new Date().toISOString(),
                        verified_by: auth.user.id,
                        verified_number: found.number,
                        expires_at: expires || null,
                        updated_at: new Date().toISOString(),
                    })
                    .eq('provider_id', id)
                    .eq('scheme', scheme);

                if (verifyError) {
                    return { status: 500, body: { ok: false, error: verifyError.message } };
                }

                // Nothing is emailed. The business is told when the decision goes
                // out; being told their number was looked at is noise.
                return { status: 200, body: { ok: true, emailed: false, verified: schemeLabel(scheme) } };
            }

            // ASSIGNING A PAYOUT CATEGORY TO AN "OTHER" PROVIDER
            //
            // A chef is always a caterer, so its code comes from the trade and
            // there is nothing to decide. "Something else" has no fixed code —
            // the owner reads what they described and picks one, together with
            // the word a guest will read on the shop. Its own act, like
            // verifying a registration, and recorded the same way: who assigned
            // it and when, because it decides a payout category.
            //
            // Two things are written together and neither is optional: a code a
            // guest never sees (stripe_mcc) and a word a guest always sees
            // (custom_label). The blocker that holds approval clears only once
            // both are set — see categoryBlockers.
            if (decision === 'assign_category') {
                if (String(provider.audience || '') !== 'guest') {
                    return { status: 400, body: { ok: false, error: 'Only a guest business is categorised here; a host trade is not.' } };
                }

                const mcc = String(body.mcc || '').trim();
                const label = String(body.custom_label || '').trim();
                // The shape decides the booking model AND the exclusivity — a
                // "comes to you" holds the date, the others don't — so
                // exclusive_per_date is derived from it, not ticked separately.
                // The provider's sign-up answers pre-fill it; this is where it is
                // confirmed. Falls back to the current shape if none was sent.
                const shape = SHAPES.indexOf(String(body.shape) as any) !== -1
                    ? String(body.shape)
                    : shapeOf(provider);

                if (!ASSIGNABLE_MCCS.some((m) => m.code === mcc)) {
                    return { status: 400, body: { ok: false, error: 'Pick a category from the list.' } };
                }
                if (!label) {
                    return { status: 400, body: { ok: false, error: 'Give the word a guest will read for this business.' } };
                }

                const { error: catError } = await admin
                    .from('service_providers')
                    .update({
                        stripe_mcc: mcc,
                        stripe_product_description: label + ' for holiday guests.',
                        custom_label: label,
                        shape,
                        // Kept in sync with the shape so the order route's
                        // pre-check and the partial unique index keep working.
                        exclusive_per_date: shape === 'comes_to_you',
                        category_assigned_by: auth.user.id,
                        category_assigned_at: new Date().toISOString(),
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', id);

                if (catError) {
                    return { status: 500, body: { ok: false, error: catError.message } };
                }

                // A record of a decision, not a failure: kept, but as
                // information so it stays out of the error list.
                await logInfo(
                    'service-provider-category-assigned',
                    {
                        provider: id,
                        business: provider.business_name || null,
                        mcc,
                        label,
                    },
                    { path: '/api/admin/providers', userId: auth.user.id }
                );

                // Not emailed. It changes nothing the provider agreed to; it is
                // the platform deciding what category their account carries.
                return { status: 200, body: { ok: true, emailed: false, category: label } };
            }

            // Nothing restricted goes live unchecked.
            //
            // The screen disables the button for the same reason and off the same
            // function, but a disabled button is a courtesy — this is the control.
            // A stale tab, a second click, or somebody who has edited their number
            // since the page loaded all arrive here.
            if (decision === 'approve') {
                // A set-times or comes-to-you guest experience is bookable off its
                // weekly hours, so it must not be approved with an empty template —
                // the submit RPC refuses the same, and this is the control behind the
                // greyed Approve. Only counted when the shape needs it.
                let weeklyHoursSet: boolean | undefined;
                if (needsWeeklyHours(provider)) {
                    const { count } = await admin
                        .from('slot_availability')
                        .select('provider_id', { count: 'exact', head: true })
                        .eq('provider_id', id);
                    weeklyHoursSet = (count || 0) > 0;
                }
                const stops = approvalBlockers(provider, registrations, undefined, { weeklyHoursSet });

                if (stops.length > 0) {
                    return { status: 409, body: { ok: false, error: stops.join(' ') } };
                }
            }

            const decidingChanges = decision === 'approve_changes' || decision === 'decline_changes';

            // A decision has to match the state it was made against. Without this,
            // a second click on a slow connection would decide twice and send two
            // emails — and approving an application from a screen that has since
            // gone live would clear the wrong thing.
            const expected = decidingChanges ? 'approved' : 'pending_review';

            if (provider.status !== expected) {
                return { status: 409, body: { ok: false, error: 'That has already been decided.' } };
            }

            if (decidingChanges && !provider.changes_pending_at) {
                return { status: 409, body: { ok: false, error: 'There are no changes waiting on that one.' } };
            }

            // A decision that is sent to the business must have somewhere to go.
            // The decision is deliberately saved before the email, so a dead
            // network cannot undo a decision that was made — but "there is nobody
            // to tell" is a different thing from "the send failed", and it is
            // knowable now, before anything is written. A provider must never go
            // live, or be turned down, with no way to be told and nobody noticing.
            // So the recipient is resolved up front and a decision with no address
            // anywhere is refused loudly — the same shape as a decline with no
            // reason — instead of saving the row and skipping the email in silence.
            const recipient = await recipientFor(admin, provider);
            if (!recipient) {
                return { status: 409, body: { ok: false, error:
                    'This business has no contact email, and there is no email on its '
                    + 'owner account either, so they cannot be told of the decision. Add '
                    + 'a contact email to the listing before deciding it.' } };
            }

            const now = new Date().toISOString();

            // The digest is stamped from the row as it stands, which is what has
            // just been looked at. It is written here and nowhere else — that is
            // what stops a provider deciding for themselves that their own edits
            // need no review.
            const digest = reviewDigest(provider);

            let patch: any;

            if (decision === 'approve') {
                patch = {
                    status: 'approved', approved_at: now, declined_at: null, review_note: null,
                    approved_digest: digest, changes_pending_at: null, updated_at: now,
                };

                // What they pay, settled in the same write that puts them live.
                //
                // THE CLOCK NO LONGER STARTS HERE. It used to: approval stamped
                // `trial_ends_at`, on the reasoning that approval is when the
                // promise is made. The trouble is that approval is not when the
                // value arrives. A tradesman approved in September who hears
                // nothing until January would have spent his whole free period
                // waiting for us to find him work, which is a bill for our own
                // lack of traffic.
                //
                // So the stamp lives at the first enquiry instead — see
                // app/api/services/enquiries/route.ts, and trialEndsAt in
                // lib/serviceProviders.ts for the reasoning. The guard that went
                // with it ("only if it is null") went with it too; it is doing
                // the same job in the new place.
                //
                // What still belongs here is the plan, re-derived from the trade
                // rather than trusted off the row. `plan` has a column default of
                // 'commission' and the row is written from the browser, so what
                // is sitting there is whatever the default happened to be when
                // they started — which for a plumber is wrong.
                const plan = planForTrade(String(provider.trade || ''));
                patch.plan = plan;

                if (plan === 'subscription') {
                    // Whatever is in the column, a subscription provider is 0%.
                    // The default is 0.10 and a row written before the plan
                    // existed is still carrying it.
                    patch.commission_rate = 0;
                }
            } else if (decision === 'decline') {
                patch = { status: 'declined', declined_at: now, review_note: note, updated_at: now };
            } else if (decision === 'approve_changes') {
                // Still live, still approved — the edits were already on the site.
                // All that changes is that they have now been seen.
                patch = { approved_digest: digest, changes_pending_at: null, review_note: null, updated_at: now };
            } else {
                // Turned down. Hiding is a separate choice: some edits are worth a
                // word and some cannot stay up. The digest still moves, because
                // this version has been looked at and should not come back round.
                patch = {
                    review_note: note, changes_pending_at: null, approved_digest: digest, updated_at: now,
                };
                if (hide) patch.status = 'hidden';
            }

            const { error: writeError } = await admin
                .from('service_providers')
                .update(patch)
                .eq('id', id)
                // Decided from the state it was read in, checked again at the
                // write. Two admins clicking at once otherwise both succeed.
                .eq('status', expected);

            if (writeError) {
                return { status: 500, body: { ok: false, error: writeError.message } };
            }

            // A guest venue provider approved without a map point (signed up
            // before the wizard geocoded, or the lookup was down) gets one now, so
            // the listing goes live with its "Where you'll be" map. Best effort:
            // never undoes or delays the decision (lib/venuePoint.ts).
            if ((decision === 'approve' || decision === 'approve_changes') && String(provider.audience || '') === 'guest') {
                await refreshVenuePoint(admin, id, { onlyIfMissing: true });
            }

            // The decision is saved by this point. An email that fails must not
            // undo it — but it must not be passed off as having gone, either. The
            // whole point of the decision is that the business hears about it.
            //
            // sendEmail returns false rather than throwing, so the try/catch below
            // catches nothing on the ordinary failure path: no API key, a refusal
            // from Resend, a dead network. Those come back as `false` and have to
            // be read.
            let emailed = false;

            try {
                if (recipient) {
                    const name = escapeHtml(provider.business_name || 'your business');

                    const FOOT = 'You are receiving this because you listed a business on Galloway Getaways.';

                    let subject: string;
                    let html: string;

                    if (decision === 'approve') {
                        // What it costs, in the email that makes the promise.
                        //
                        // NO DATE HERE ANY MORE, because at approval there is not
                        // one — the six months start when we send him his first
                        // enquiry, which may be months away or never. Quoting a
                        // date computed here would be inventing one, and the
                        // whole reason the clock moved is that a date stamped at
                        // approval charges him for our silence.
                        //
                        // What replaces it is a promise about when he WILL be
                        // told, which the email that stamps the clock then keeps.
                        const terms = patch.plan === 'subscription'
                            ? '<p style="margin:0 0 16px;font-size:16px;">Your first '
                                + TRIAL_PERIOD_LABEL + ' are free, and they do not start today — they start'
                                + ' when we send you your first enquiry. If we do not find you any work,'
                                + ' you are not paying for it.</p>'
                                + '<p style="margin:0 0 16px;font-size:16px;">After those '
                                + TRIAL_PERIOD_LABEL + ' it is £' + SUBSCRIPTION_MONTHLY
                                + ' a month, and we take no commission on your work — you quote and get paid'
                                + ' direct, the same as you do now. We will tell you the day your free period'
                                + ' starts and write to you well before anything is due. There is nothing to'
                                + ' set up today.</p>'
                            : '<p style="margin:0 0 16px;font-size:16px;">There is nothing to pay to be listed.'
                                + ' We take 10% of a job when you accept one through the site, and nothing at'
                                + ' all when you do not.</p>';

                        subject = 'You are listed on Galloway Getaways';
                        html = provider.audience === 'guest'
                            // An experience is booked and paid through us, by guests
                            // — not found by hosts looking for a trade — so it gets
                            // its own words, and "See your listing" opens the listing
                            // (its editor), never the sign-up wizard's first step.
                            ? emailLayout(
                                '<p style="margin:0 0 16px;font-size:16px;">Good news — <strong>' + name
                                    + '</strong> has been approved and is now live on Galloway Getaways.</p>'
                                    + '<p style="margin:0 0 16px;font-size:16px;">Guests staying across Dumfries &amp; Galloway can find your experience and book it now. We will email you whenever someone books.</p>'
                                    // Live before payouts are set up (Airbnb's model);
                                    // their share is held until then.
                                    + (provider.stripe_payouts_enabled !== true
                                        ? '<p style="margin:0 0 16px;font-size:16px;">Set up payouts from your dashboard so we can pay you — your share of each booking is held safely until you do.</p>'
                                        : '')
                                    + '<p style="margin:0 0 16px;font-size:16px;">There is nothing to pay to be listed. When a guest books, we keep '
                                    + Math.round(commissionRateFor(provider) * 100) + '% and pay the rest to you.</p>'
                                    + button(listingLinkFor(provider), 'See your listing'),
                                FOOT, undefined, NEUTRAL_SUBTITLE
                            )
                            : emailLayout(
                                '<p style="margin:0 0 16px;font-size:16px;">Good news — <strong>' + name
                                    + '</strong> has been approved and is now on the site.</p>'
                                    + '<p style="margin:0 0 16px;font-size:16px;">People looking for your trade in the areas you cover can now find you. We will email you whenever somebody asks for work.</p>'
                                    + terms
                                    + button(listingLinkFor(provider), 'See your listing'),
                                FOOT, undefined, NEUTRAL_SUBTITLE
                            );
                    } else if (decision === 'decline') {
                        subject = 'About your Galloway Getaways listing';
                        html = provider.audience === 'guest'
                            // The reason, then where to fix it: the listing, which
                            // shows the same note in its "Action required" banner and
                            // sends it back from there.
                            ? emailLayout(
                                '<p style="margin:0 0 16px;font-size:16px;">Thanks for sending us <strong>' + name
                                    + '</strong>. We couldn’t approve it yet — here’s what to change:</p>'
                                    + quoted(note)
                                    + '<p style="margin:0 0 16px;font-size:16px;">Make the changes in your listing — it shows this note at the top — then send it back to us for review.</p>'
                                    + button(listingLinkFor(provider), 'Make your changes'),
                                FOOT, undefined, NEUTRAL_SUBTITLE
                            )
                            : emailLayout(
                                '<p style="margin:0 0 16px;font-size:16px;">Thanks for sending in <strong>' + name
                                    + '</strong>. We are not able to list it as it stands.</p>'
                                    + quoted(note)
                                    + '<p style="margin:0 0 16px;font-size:16px;">You can change it and send it back to us whenever you like.</p>'
                                    + button(listingLinkFor(provider), 'Update your details'),
                                FOOT, undefined, NEUTRAL_SUBTITLE
                            );
                    } else if (decision === 'approve_changes') {
                        // They were told we would look and come back to them, so
                        // we do — even though nothing visible changes, because a
                        // promise that quietly expires is worse than no promise.
                        subject = 'Your changes have been checked';
                        html = emailLayout(
                            '<p style="margin:0 0 16px;font-size:16px;">We have looked at the changes you made to <strong>'
                                + name + '</strong>. Nothing needs doing — you stayed on the site throughout.</p>'
                                + button(listingLinkFor(provider), 'See your listing'),
                            FOOT, undefined, NEUTRAL_SUBTITLE
                        );
                    } else {
                        subject = 'About the changes to your listing';
                        html = emailLayout(
                            '<p style="margin:0 0 16px;font-size:16px;">We have looked at the changes you made to <strong>'
                                + name + '</strong>, and we are not able to leave them as they are.</p>'
                                + quoted(note)
                                + '<p style="margin:0 0 16px;font-size:16px;">'
                                + (hide
                                    ? 'Your listing is hidden for now. Change it and send it back to us, and we will put it straight back up.'
                                    : 'Your listing is still up. Change it whenever you can and we will take another look.')
                                + '</p>'
                                + button(listingLinkFor(provider), 'Update your details'),
                            FOOT, undefined, NEUTRAL_SUBTITLE
                        );
                    }

                    emailed = await sendEmail(recipient, subject, html);
                }
            } catch (mailErr: any) {
                emailed = false;
            }

            if (!emailed) {
                await logError('service-provider-decision-email', {
                    provider: id,
                    decision: decision,
                    to: recipient || null,
                });
            }

            // The decision stands either way, so this is not an error status. The
            // screen decides what to say about `emailed`.
            return { status: 200, body: { ok: true, emailed: emailed } };
        };

        const requestBody = await req.json();
        const ids = idsFrom(requestBody);

        // Bulk is approvals only, and only on this route because it is the
        // same route: launch morning is one press on ten businesses, not ten
        // presses. Everything else here is triage — a decline carries a reason
        // written for one business, and verifying a registration is a look at
        // one certificate — so those stay one at a time and say so.
        if (ids.length > 1) {
            if (requestBody.decision !== 'approve') {
                return NextResponse.json(
                    { ok: false, error: 'Only approvals can be done in bulk.' },
                    { status: 400 }
                );
            }
            if (ids.length > MAX_BATCH) {
                return NextResponse.json(
                    { ok: false, error: `That is more than ${MAX_BATCH} at once. Do it in smaller batches.` },
                    { status: 400 }
                );
            }

            const result = await decideBatch(ids, async (id) => {
                const one = await decideOne({ ...requestBody, id, ids: undefined });
                return {
                    ok: one.body && one.body.ok !== false,
                    error: one.body && one.body.error,
                    emailed: one.body && one.body.emailed,
                };
            });

            // Approving/declining/converting a provider changes what the public
            // experiences grid and home shelf show — refresh them at once. One
            // grid bust covers the batch, plus each provider's own page — before
            // approval its cached copy is only a redirect to the owner preview
            // (lib/revalidatePublic).
            revalidateExperiences(ids);
            return NextResponse.json(result);
        }

        const single = await decideOne(requestBody);
        revalidateExperiences(ids);
        return NextResponse.json(single.body, { status: single.status });
    } catch (err: any) {
        await logError('service-provider-decision', err);
        return NextResponse.json({ ok: false, error: 'Something went wrong.' }, { status: 500 });
    }
}
