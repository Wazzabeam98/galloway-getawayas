// The six emails that are the only reason anybody ever pays.
//
// Nobody has a card on file until the end of the six months, so this ladder
// is not a courtesy — it is the mechanism. If these do not go out, the
// subscription does not exist.
//
// The shape: one email that asks for nothing before any email that asks for
// something, and nothing at all after the card is in. A tradesman who has had
// six free months and then gets a bill out of nowhere is a tradesman who
// leaves; a tradesman chased for something he has already done is a tradesman
// who stops reading. Both failures are avoided by the same two rules and both
// live in lib/serviceSubscription.ts, not here.
//
// The wording never invents a date. Every date shown is `trial_ends_at` off
// the row — the same column the ladder counts back from and the same one the
// billing page prints — so an email and a page cannot disagree about the day
// he is going to be charged.

import {
    sendEmail,
    emailLayout,
    escapeHtml,
    button,
    detailRows,
    SITE_URL,
    NEUTRAL_SUBTITLE,
} from '@/lib/email';
import { isAutomatedTestAddress } from '@/lib/testAddresses';
import { providerEmailRecipient } from '@/lib/providerRecipient';
import { logError } from '@/lib/logError';
import { SUBSCRIPTION_MONTHLY, TRIAL_PERIOD_LABEL } from '@/lib/serviceProviders';
import { GRACE_DAYS, Reminder, graceEndsAt, reminderByKey } from '@/lib/serviceSubscription';

const FOOT = 'You are receiving this because you list a business on Galloway Getaways.';

function longDate(value: any): string {
    if (!value) return '';
    return new Date(String(value)).toLocaleDateString('en-GB', {
        day: 'numeric', month: 'long', year: 'numeric',
    });
}

function p(text: string): string {
    return '<p style="margin:0 0 16px;font-size:16px;">' + text + '</p>';
}

// What the money is, said the same way every time.
function terms(): string {
    return detailRows([
        { label: 'What it costs', value: '£' + SUBSCRIPTION_MONTHLY + ' a month' },
        { label: 'Commission on your work', value: 'None — you quote and get paid direct' },
    ]);
}

export function reminderBody(reminder: Reminder, provider: any, link: string | null): string {
    const name = escapeHtml(String(provider.business_name || 'your business'));
    const ends = longDate(provider.trial_ends_at);
    const cta = link ? button(link, 'Add a card') : '';

    if (reminder.key === 'trial_started') {
        return emailLayout(
            p('Somebody has asked for <strong>' + name + '</strong> through Galloway Getaways, '
                + 'so your free period has started today.')
            + p('You have <strong>' + TRIAL_PERIOD_LABEL + ' free</strong>, running to <strong>'
                + escapeHtml(ends) + '</strong>. There is nothing to pay and nothing to set up '
                + 'until then — we will write to you well before anything is due.')
            + terms()
            + p('It starts now rather than when you were approved because what you are paying '
                + 'for is the work we send you, and this is the first of it.'),
            FOOT,
            undefined,
            NEUTRAL_SUBTITLE
        );
    }

    if (reminder.key === 'thirty_days') {
        return emailLayout(
            p('A month left of your free listing for <strong>' + name + '</strong>. It runs to '
                + '<strong>' + escapeHtml(ends) + '</strong>.')
            + p('Nothing to do today — this is just so the date is not a surprise. We will ask you '
                + 'for a card a fortnight before it ends.')
            + terms(),
            FOOT,
            undefined,
            NEUTRAL_SUBTITLE
        );
    }

    if (reminder.key === 'fourteen_days') {
        return emailLayout(
            p('Your free period for <strong>' + name + '</strong> ends on <strong>'
                + escapeHtml(ends) + '</strong> — a fortnight from now.')
            + p('To stay listed, add a card. <strong>Nothing is taken before ' + escapeHtml(ends)
                + '</strong>, so you keep every remaining day of your free period by doing it now '
                + 'rather than later.')
            + terms()
            + cta,
            FOOT,
            undefined,
            NEUTRAL_SUBTITLE
        );
    }

    if (reminder.key === 'seven_days') {
        return emailLayout(
            p('A week left of the free period for <strong>' + name + '</strong>, which ends on '
                + '<strong>' + escapeHtml(ends) + '</strong>.')
            + p('Nothing is taken before then. If you would rather not carry on, ignore this and '
                + 'the listing will come down on its own — there is nothing to cancel.')
            + cta,
            FOOT,
            undefined,
            NEUTRAL_SUBTITLE
        );
    }

    if (reminder.key === 'one_day') {
        return emailLayout(
            p('The free period for <strong>' + name + '</strong> ends <strong>tomorrow</strong>, on '
                + escapeHtml(ends) + '.')
            + p('If a card is not added, your listing stays up for another ' + GRACE_DAYS
                + ' days and then comes off the site. Nothing else happens, and nothing is charged.')
            + cta,
            FOOT,
            undefined,
            NEUTRAL_SUBTITLE
        );
    }

    // grace
    //
    // THE DATE, NOT THE ARITHMETIC. This used to say "it comes down 7 days
    // after 28 August", which makes a man who is already being chased for
    // money go and work out what day that is. It is the one email where the
    // deadline is the entire content, so it gives the deadline.
    const down = longDate(graceEndsAt(provider.trial_ends_at));

    return emailLayout(
        p('Your free period for <strong>' + name + '</strong> ended on <strong>'
            + escapeHtml(ends) + '</strong> and we have not been able to take a payment because '
            + 'there is no card on file.')
        + p('Your listing is still up. It comes down on <strong>' + escapeHtml(down)
            + '</strong> unless a card is added — and if it does come down, '
            + 'nothing is lost: adding a card afterwards puts it straight back, with the same '
            + 'details and no second review.')
        + terms()
        + cta,
        FOOT,
        undefined,
        NEUTRAL_SUBTITLE
    );
}

// Sends one reminder. Returns whether it went.
//
// Returns false rather than throwing on the ordinary failure paths, matching
// sendEmail — the caller has to read it, because an unsent "time to add a
// card" is the one failure that silently costs money.
export async function sendReminder(
    admin: any,
    reminder: Reminder,
    provider: any,
    link: string | null
): Promise<boolean> {
    const to = await providerEmailRecipient(admin, provider);
    if (!to) return false;

    // A test run must not ring a real tradesman's bell.
    if (isAutomatedTestAddress(to)) return false;

    // An email that asks for a card and carries no link is worse than no email:
    // he reads it, means to act, finds nothing to press, and concludes we are
    // shambolic. Refuse to send it and say so loudly instead.
    if (reminder.asks && !link) {
        await logError('service-subscription-no-link', {
            provider: String(provider.id),
            reminder: reminder.key,
            error: 'BILLING_TOKEN_SECRET is not set, so the card link could not be built',
        });
        return false;
    }

    return sendEmail(to, reminder.subject + ' — ' + String(provider.business_name || ''),
        reminderBody(reminder, provider, link));
}

export function billingLink(token: string | null): string | null {
    return token ? SITE_URL + '/services/billing/' + token : null;
}

// The first email, sent from the enquiry route at the moment the clock is
// stamped rather than by the cron the next morning.
//
// It exists as its own function because its caller is not the cron and should
// not have to know which entry of REMINDERS it wants. The wording still comes
// from reminderBody with everything else, so the six cannot drift apart.
//
// Returns whether it went. The caller records 'trial_started' only on a true,
// so a failure leaves the key absent — which is honest, and which nothing
// retries on purpose: see the note on the REMINDERS entry.
export async function sendTrialStarted(admin: any, provider: any): Promise<boolean> {
    const reminder = reminderByKey('trial_started');
    if (!reminder) return false;

    // No card link in this one — there is nothing to pay for six months.
    return sendReminder(admin, reminder, provider, null);
}

// ---------------------------------------------------------------------------
// A SUBSCRIPTION PAYMENT THAT FAILED
// ---------------------------------------------------------------------------
//
// Tradesperson Agreement 3.3: "If payment fails, we will tell you and may remove
// your listing until it is paid." Until 4 Oct 2026 the webhook only logged it,
// so a trade found out when their listing disappeared.
//
// ONCE PER INVOICE. Stripe sends invoice.payment_failed on every retry, and
// redelivers events; one failed month is one email. The send is claimed first,
// on the row, with the same guarded append the reminder cron uses
// (`not reminders_sent cs {key}`), so two deliveries racing cannot both send. A
// send that fails gives the claim back, so Stripe's redelivery tries again.
//
// The button is Stripe's own page for that invoice (hosted_invoice_url), where
// they can pay it or use another card. Our billing link is no use here: it
// refuses anyone who already holds a subscription.

export function paymentFailedKey(invoiceId: string): string {
    return 'payment_failed:' + String(invoiceId || '');
}

export function paymentFailedBody(provider: any, payUrl: string | null): string {
    const name = escapeHtml(String(provider.business_name || 'your business'));
    return emailLayout(
        p('Your £' + SUBSCRIPTION_MONTHLY + ' monthly payment for <strong>' + name + '</strong> didn’t go through.')
        + p('Stripe will try your card again over the next few days. If the payment can’t be collected, '
            + 'your listing comes off the directory until it’s paid. Jobs you’ve already accepted aren’t affected.')
        + (payUrl
            ? p('To sort it now, pay it or use a different card here:') + button(payUrl, 'Pay now')
            : p('If your card has changed, reply to this email and we’ll help.')),
        FOOT,
        undefined,
        NEUTRAL_SUBTITLE
    );
}

// Called from the Stripe webhook. Never throws — a failed email must not fail
// the webhook (Stripe would redeliver the whole event). Returns what happened.
export async function notifyPaymentFailed(
    admin: any,
    subscriptionId: string,
    invoice: { id?: string | null; hosted_invoice_url?: string | null },
): Promise<'sent' | 'already' | 'no_provider' | 'skipped' | 'failed'> {
    try {
        const invoiceId = String((invoice && invoice.id) || '');
        if (!subscriptionId || !invoiceId) return 'skipped';

        const { data: prov } = await admin
            .from('service_providers')
            .select('id, owner_id, business_name, contact_email, reminders_sent')
            .eq('stripe_subscription_id', subscriptionId)
            .maybeSingle();
        if (!prov) return 'no_provider';

        const to = await providerEmailRecipient(admin, prov);
        if (!to || isAutomatedTestAddress(to)) return 'skipped';

        const key = paymentFailedKey(invoiceId);
        const already: string[] = Array.isArray(prov.reminders_sent) ? prov.reminders_sent : [];
        if (already.indexOf(key) !== -1) return 'already';

        // Claim, guarded in the statement: a second delivery's update matches no row.
        const { data: claimed, error: claimError } = await admin
            .from('service_providers')
            .update({ reminders_sent: already.concat([key]), updated_at: new Date().toISOString() })
            .eq('id', prov.id)
            .not('reminders_sent', 'cs', '{' + key + '}')
            .select('id');
        if (claimError) throw claimError;
        if (!claimed || !claimed.length) return 'already';

        const payUrl = invoice.hosted_invoice_url ? String(invoice.hosted_invoice_url) : null;
        const ok = await sendEmail(to, 'Your Galloway Getaways payment didn’t go through — '
            + String(prov.business_name || ''), paymentFailedBody(prov, payUrl));

        if (!ok) {
            // Give the claim back so a redelivery tries again — only this key, read
            // fresh, so a reminder the cron appended meanwhile is not lost.
            const { data: fresh } = await admin
                .from('service_providers').select('reminders_sent').eq('id', prov.id).maybeSingle();
            const now: string[] = Array.isArray(fresh && fresh.reminders_sent) ? fresh.reminders_sent : [];
            await admin
                .from('service_providers')
                .update({ reminders_sent: now.filter((k) => k !== key), updated_at: new Date().toISOString() })
                .eq('id', prov.id);
            await logError('service-subscription-payment-failed-email', {
                provider: String(prov.id), invoice: invoiceId, error: 'the payment-failed email did not send',
            });
            return 'failed';
        }
        return 'sent';
    } catch (err: any) {
        await logError('service-subscription-payment-failed-email', {
            subscription: subscriptionId, error: String((err && err.message) || err),
        });
        return 'failed';
    }
}
