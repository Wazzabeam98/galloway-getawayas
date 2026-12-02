// WHO AN EMAIL TO A PROVIDER ACTUALLY GOES TO.
//
// Every message we send a service or experience provider — an approval, a guest
// booking, a cancellation, a payout reminder — has historically gone to
// `service_providers.contact_email`. That field can be blank: a guest
// experience wizard can reach submit before the effect that seeds it from the
// account address has run, so the row is stored with contact_email ''. Route26
// was approved that way on 1 December 2026 and could be reached by nobody.
//
// The owner's account address is the one inbox we always know is real — it
// confirmed the sign-up — so it is the right fallback when contact_email is
// blank. This is the single place that rule lives, so every send site agrees
// and none of them has to remember to reach for auth.users itself.
//
// `admin` must be the service-role client (it reads auth.users via the admin
// API). The provider object must carry `owner_id` for the fallback to work —
// the select feeding it needs that column. Returns '' only when there is no
// contact_email AND no account email AND no owner, which is a provider that
// genuinely cannot be reached; callers treat that as a loud failure, never a
// silent success.

export async function providerEmailRecipient(
    admin: any,
    provider: { contact_email?: string | null; owner_id?: string | null } | null | undefined
): Promise<string> {
    const direct = String((provider && provider.contact_email) || '').trim();
    if (direct) return direct;

    const ownerId = provider && provider.owner_id;
    if (!ownerId) return '';

    try {
        const { data } = await admin.auth.admin.getUserById(ownerId);
        return String((data && data.user && data.user.email) || '').trim();
    } catch {
        return '';
    }
}
