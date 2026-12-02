// The marketplace's data, in one place, so the grid page, a provider's listing
// page and the /api/services/experiences endpoint all show the same answer.
//
// Server-only: it is handed an admin (service-role) client and does the reads.
// Eligibility — approved (payouts set up or not), an assigned MCC, at least one
// priced item, and covering the cottage — with shape and, for a slot provider,
// the bookable sessions inside the stay folded in.

import { isLiveToGuests, mccForProvider, isFoodProvider, normaliseUnit } from '@/lib/serviceOrders';
import { guestCategory, knownDietaryOptions, knownExperienceAmenities } from '@/lib/serviceProviders';
import { shapeOf, generateSessions, sessionClosedToAll, minutesOfDay, type PartialBlock } from '@/lib/serviceSlots';
import { getImageUrl, firstName } from '@/lib/utils';
import { offeredTimes } from '@/lib/offeredTimes';
import { venueMapPoint } from '@/lib/venuePoint';
import { shiftDayKey, londonDayKey } from '@/lib/dayKey';
import { byDisplayOrder } from '@/lib/listingOrder';
import type { ProviderExtra } from '@/lib/providerExtras';

// Only a FIXED price is listed (9 Oct 2026). Ranges and price on enquiry were
// dropped; price_mode/price_max stay on the table but are no longer written, and
// any older row that isn't fixed is simply not listed (the loader filters it).

export interface MpItem {
    id: string; name: string; description: string | null; price: number; unit: string; image: string | null;
    // A per-person offering's price for one group to book the whole session (or
    // the whole booking) — one offering priced two ways. Null when it is sold per
    // person only, and always null on any other unit.
    groupPrice: number | null;
    // An hourly offering's fewest bookable hours (null = one).
    minHours: number | null;
    // The per-treatment length in minutes (massage: 30/45/60/90), or null for a
    // single-length category (sauna, a class), where the provider's slot length is
    // used. When any item carries one, the times a guest sees depend on the item.
    duration_minutes: number | null;
    // Per-item location for a 'both' provider: 'delivery' = travelled to the guest
    // (private, capped only by the cottage), 'collection' = at the provider's
    // place, null = inherit the provider's single answer.
    fulfilment: string | null;
    // Per-item seats and minimum (per-person items only). null = fall back to the
    // provider's slot_capacity / slot_min_people — the phased override. The panel
    // resolves these through seatConfig(), the SAME function the book route uses,
    // so the display and the enforcement never read a different number.
    capacity: number | null;
    minPeople: number | null;
    // Extra-guests pricing for a flat item: the base includes `includedGuests`
    // heads, and a larger party pays extraAdultFee / extraChildFee per extra head
    // up to maxParty. All null on an item without it (a plain flat price).
    includedGuests: number | null;
    extraAdultFee: number | null;
    extraChildFee: number | null;
    maxParty: number | null;
    // Made-to-order only: a CUSTOM item needs the provider to agree, so an order
    // containing one is held as a request; an order of only STANDARD items books
    // and charges instantly. Default false (standard).
    isCustom: boolean;
    // Per-item ingredient and allergen text, shown behind the menu's info icon.
    ingredients: string | null;
    allergens: string | null;
    // Made-to-order only: a free-text menu section ("Cakes", "Traybakes"), so a
    // long menu groups under sticky tabs. Null when the provider left it blank —
    // the item sits in an unnamed group and, if it's the only group, no tabs show.
    category: string | null;
}
// A booked session's interval on the provider's day, for greying overlapping
// starts client-side: the same rule the claim and the DB exclusion enforce. Also
// carries the seat state, so a mixed provider's shared CLASS (capacity > 1) reads
// its real seats-left rather than being treated as a full one-seat slot.
export interface MpBookedBlock {
    date: string; time: string; duration_minutes: number | null; turnaround_minutes: number | null;
    capacity: number; seats_taken: number; private: boolean;
}
export interface MpSession {
    date: string; time: string;
    // The established slot_sessions row for this time, or null if nobody has
    // booked it yet (a fresh time — open to any option). The panel reads
    // optionAvailability off this, per option, so a private hire and a shared
    // seat show their OWN availability rather than one shared "seats left".
    row: { capacity: number; seats_taken: number; private: boolean } | null;
}
// A DECLARED dated session — a provider-announced, capacity-bearing session with
// an identity (title), shown to the guest as a timetable entry. Its capacity/mode
// are the row's own; the panel reads seats-left off the same {capacity, seats_taken,
// private} shape MpSession.row uses.
export interface MpDeclaredSession {
    id: string;
    date: string; time: string;
    duration: number;
    capacity: number; seats_taken: number;
    private: boolean;
    title: string | null;
}
export interface MpProvider {
    id: string;
    // The listing's display name is the provider's Title (their Intro field).
    business_name: string;
    // The byline beneath their photo: the provider's FIRST name only, derived
    // live from their profile (honouring the show_full_name / preferred_name
    // switch). A surname must never reach a guest, so this is not provider_name
    // (a stored snapshot that could carry one). Empty when they have no shown name.
    byline: string;
    provider_name: string | null;
    based_line: string | null;
    headshot: string | null;
    category: string;
    // A food business (chef, baker, hamper, prepared meals) — the booking
    // panel asks these for allergies specifically.
    isFood: boolean;
    // What a food business can cater for, in their own words; null when they
    // haven't said, which the listing shows plainly rather than staying silent.
    dietary_note: string | null;
    // What the provider can cater for, as keys (DIETARY_OPTIONS), from
    // guest_details jsonb. Shown as chips; the note carries the caveats.
    dietary_options: string[];
    // The person's professional title ("Chef and restaurant owner"), from
    // guest_details jsonb. Shown as a credential in the "About {first name}"
    // block, beneath the listing name (which is business_name / the h1 now). The
    // listing page dedupes it against business_name so a provider who predates the
    // listing-title question — whose business_name is still their professional
    // title — doesn't show the same words as both the h1 and the credential.
    professional_title: string | null;
    // The person, in their own words — the credibility layer collected at sign-up
    // and, until now, never shown. All from guest_details jsonb; all guest-safe by
    // design (a qualification is; a surname is not, and none of these carry one).
    //   qualifications  — training/certificates ("required" for the safety four)
    //   recognition     — endorsements, a press mention (always optional)
    //   yearsExperience — the bare years number, as they typed it ("30")
    qualifications: string | null;
    recognition: string | null;
    yearsExperience: string | null;
    // The "Meet your host" block, the same treatment a cottage host gets (the
    // shared MeetYourHost card). ownerId is the provider's one owner (no co-hosts
    // on the provider side) — the page uses it to work out response rate/time.
    // verified = Stripe has them payout-ready (identity confirmed), which gates the
    // "verified host" line. Since approval alone makes a provider live (7 Oct
    // 2026), one still finishing Stripe reads false — no badge until it's true. hostBio
    // is the person's own words (owner profiles.host_bio), hostAvatar the raw photo
    // key (their headshot, else their profile avatar) the card resolves itself.
    // Tenure is "hosting since" + whole months, from when they became a provider
    // (service_providers.created_at).
    ownerId: string;
    verified: boolean;
    hostAvatar: string | null;
    hostBio: string | null;
    hostSinceYear: number | null;
    hostMonthsHosting: number | null;
    // The largest group a non-slot provider will take (guest_details.max_guests),
    // for a "Good to know" line. A slot sizes seats from slot_capacity instead, so
    // this is null there. Null when they never answered.
    maxGuests: number | null;
    // The provider's own gallery — the dedicated "show guests what it looks like"
    // photos step (service_providers.photos), which the listing leads on. These
    // are the hero shots; item images supplement them. Storage keys resolved to
    // URLs. Empty for a legacy row that predates the photos step.
    photos: string[];
    // The gallery as RAW storage keys (provider photos first, then item images,
    // deduped) — for the shared PhotoGallery, which resolves keys itself (so the
    // experience mosaic is the same component, and the same craft, as a cottage
    // listing's). `photos` above stays resolved for the card hero.
    galleryKeys: string[];
    // The provider's own walk-through of the experience, from guest_details jsonb.
    // Displayed on the experience page; null when they didn't write one.
    what_happens: string | null;
    // The ordered flow — arrival / during / finish — from guest_details.itinerary.
    // Each phase carries a title and the provider's detail; empty when unset.
    itinerary: Array<{ title: string; detail: string }>;
    // "Things to know", from guest_details — essential facts a guest needs before
    // booking. Null/absent when the provider hasn't set them.
    minAge: number | null;
    activityLevel: string | null;
    whatToBring: string | null;
    // Free-text visitor information (a dress code, a handicap requirement) shown
    // under Good to know. Null when unset.
    visitorInfo: string | null;
    // Optional practical facts a provider can add. Accessibility matters most —
    // a guest who needs it really needs it — so it leads. Null when unset.
    accessibility: string | null;
    parking: string | null;
    // What's included, as a sanitised list of amenity keys — drives the guest
    // listing's "What's included" section. Empty for a provider who ticked none.
    amenities: string[];
    // Non-refundable once booked — the "No refund" cancellation policy. The
    // window (cancellation_window_hours) still describes the refundable ones.
    noRefund: boolean;
    // Custom cancellation (guest_details.cancellation_custom): the window is the
    // provider's own number of days — the listing words it as Custom.
    cancellationCustom: boolean;
    description: string | null;
    shape: string;
    // The fulfilment direction: 'delivery' = the provider travels to the guest's
    // cottage (a travelling session, which needs a destination address),
    // 'collection'/null = come-to-me. Lets the panel ask a travelling session for
    // the stay it should come to.
    fulfilment: string | null;
    // Made-to-order (and any delivering provider): a flat delivery fee added once
    // to a delivery order. 0/null when they charge nothing or don't deliver.
    deliveryFee: number;
    // The lowest price across the provider's listed offerings.
    priceFrom: number;
    // A slot provider's per-person vs whole-slot reading comes off the item unit.
    items: MpItem[];
    // The provider's optional paid extras (per booking / per person).
    extras: ProviderExtra[];
    // Slots only: the next bookable sessions in the stay (future, seats left).
    sessions: MpSession[];
    declaredSessions: MpDeclaredSession[];
    // Per-person slots only: the smallest group a single booking may be
    // (slot_min_people). 1 = no minimum. The panel floors the picker at it; the
    // booking route enforces it for real. Meaningless when the unit doesn't
    // multiply (a whole-group flat price is one booking) — 1 there.
    minPeople: number;
    // Slots only: the whole-table size (slot_capacity), so the panel can size a
    // per-person option on a FRESH time (no row yet) via the shared helper. 0 when
    // not a slot or unset.
    slotCapacity: number;
    // A set-times provider that has opened at least one weekly hour or declared
    // one dated session. False only for a brand-new slot venue that has released
    // nothing yet — the card and booking panel then say "no dates released yet"
    // rather than the "none available just now" an opened-but-empty one gets.
    // Always true for a non-slot shape.
    everScheduled: boolean;
    // The per-treatment shape: true when any item carries its own duration, so the
    // panel generates the grid from the chosen treatment's length rather than one
    // provider number. False for sauna/class/tasting — the fixed-grid shape.
    perItemDurations: boolean;
    // The provider's reset gap, folded into the blocking interval (not the shown
    // duration). 0 for everyone who hasn't set one.
    turnaround: number;
    // The weekly template and blocked dates, so the panel can generate the chosen
    // treatment's grid client-side (the same generateSessions the server uses).
    slotAvailability: Array<{ day_of_week: number; open_time: string; close_time: string }>;
    slotBlocks: string[];
    // Partial blocks — ranges within a day the provider closed off. The panel
    // drops any start they cover, the same rule the database enforces.
    partialBlocks: PartialBlock[];
    // Every booked session's interval, so the panel greys any start that would
    // overlap one — the guest never sees, or picks, a time the claim would refuse.
    bookedBlocks: MpBookedBlock[];
    // Comes-to-you only: the dates the provider is already booked on. One booking
    // a day blocks the whole day, so the dialog greys and disables these dates.
    bookedDates: string[];
    // The provider's single session length (minutes), the fallback for an untimed
    // item. 0 when unset (a pure one-at-a-time provider) or not a slot.
    slotLength: number;
    cancellation_window_hours: number;
    // Made-to-order only: notice needed, in days — gates the earliest bookable date.
    lead_time_days: number;
    // How far ahead a standalone (bookingless) booking may reach, in days.
    horizonDays: number;
    // The times a request-shape provider offers (comes_to_you / made_to_order),
    // HH:MM, so the booking panel and the change-date sheet can present them and
    // the guest picks one. Empty for a slot (its times come from sessions) or a
    // provider who has named none.
    offeredTimes: string[];
    hero: string | null;
    // The regions this provider covers, in their own words — a line on the card.
    // Informational since coverage stopped filtering; empty for a provider who
    // predates the region picker.
    areas: string[];
    // A rough map coordinate — the coverage-area centre (town scale), shown as a
    // "roughly here" pin on a fixed venue's listing. Never the exact address.
    mapLat: number | null;
    mapLng: number | null;
    // The provider turned on "Show the precise location": the map shows the
    // venue point unjittered instead of the approximate area.
    mapPrecise: boolean;
    // The only honest trust signal we can show today: how many confirmed
    // bookings this provider has taken through the site. Zero reads as "New
    // here" on the card rather than as nothing — a stranger booking a chef into
    // their cottage deserves to know which it is. (There are no provider reviews
    // yet; when there are, they lead and this becomes the secondary line.)
    bookingsCount: number;
    // The admin "Arrange listings" order (lib/listingOrder); NULL until an admin
    // places it, which sorts it to the bottom of the grid.
    display_order: number | null;
}

export interface Marketplace {
    open: boolean;
    stay: { check_in: string; check_out: string; guests: number; adults: number | null; children: number | null } | null;
    listing: { id: string; title: string | null; location: string | null } | null;
    providers: MpProvider[];
}

// The cottage party — its total, and the adults/children split when the booking
// recorded one, so the experience picker can prefill from it.
function staySpan(b: any) {
    return {
        check_in: b.check_in, check_out: b.check_out,
        guests: Math.max(1, Number(b.guests) || 1),
        adults: b.adults != null ? Number(b.adults) : null,
        children: b.children != null ? Number(b.children) : null,
    };
}

// A guest_details value that a provider typed in a free-text field — trimmed, or
// null when they left it blank (an empty string reads as "present" to the page
// and would render an empty heading). Numbers (years, entered as text) are
// stringified so "30" and 30 both survive.
function strOrNull(v: any): string | null {
    if (v == null) return null;
    const s = String(v).trim();
    return s.length ? s : null;
}
// A positive integer from a text field (max_guests), or null. 0/blank/garbage → null.
function intOrNull(v: any): number | null {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n > 0 ? n : null;
}

// A provider's tenure for the "Meet your host" card, from when they became a
// provider (service_providers.created_at) — the same shape the cottage derives
// from the host profile's created_at: the join YEAR for "Hosting since", and the
// whole elapsed months (a partial final month shaved off) for the "N months / N
// years hosting" stat. The card floors the months at 1, so a brand-new provider
// never reads "0 months".
function providerTenure(createdAt: any): { sinceYear: number | null; monthsHosting: number | null } {
    if (!createdAt) return { sinceYear: null, monthsHosting: null };
    const d = new Date(createdAt);
    if (isNaN(d.getTime())) return { sinceYear: null, monthsHosting: null };
    const now = new Date();
    let m = (now.getFullYear() - d.getFullYear()) * 12 + (now.getMonth() - d.getMonth());
    if (now.getDate() < d.getDate()) m -= 1;
    return { sinceYear: d.getFullYear(), monthsHosting: Math.max(0, m) };
}

// yyyy-mm-dd of the last night (check_out is the morning they leave).
function lastNightKey(checkOut: string): string {
    return shiftDayKey(String(checkOut).slice(0, 10), -1);
}

/**
 * The eligible providers for a booking (the guest's own), each with its shape,
 * menu and — for a slot — the bookable sessions inside the stay. `open` is the
 * launch flag; when it is false, providers is empty.
 */
export async function loadMarketplace(
    admin: any,
    userId: string,
    bookingId: string,
    open: boolean
): Promise<Marketplace> {
    if (!open) return { open: false, stay: null, listing: null, providers: [] };

    const { data: booking } = await admin
        .from('bookings')
        .select('id, guest_id, listing_id, check_in, check_out, guests, adults, children')
        .eq('id', bookingId)
        .maybeSingle();
    if (!booking || booking.guest_id !== userId) return { open: true, stay: null, listing: null, providers: [] };

    const { data: listing } = await admin
        .from('listings').select('id, title, location, latitude, longitude').eq('id', booking.listing_id).maybeSingle();
    if (!listing) return { open: true, stay: staySpan(booking), listing: null, providers: [] };

    const providers = await shapeProviders(admin, booking.check_in.slice(0, 10), lastNightKey(booking.check_out));
    return { open: true, stay: staySpan(booking), listing: { id: listing.id, title: listing.title, location: listing.location }, providers };
}

// The CEILING on how far ahead a bookingless browse looks — the most any
// provider is allowed to open. Each provider caps its own window below this with
// its booking horizon (guest_details.booking_horizon_days); a stay bounds the
// against-a-cottage path tighter still. Kept generous so a provider can choose a
// long horizon; generateSessions only walks up to each provider's own cap, so
// the ceiling costs nothing for providers who set less.
const PUBLIC_HORIZON_DAYS = 365;
// What a provider's horizon defaults to when they haven't set one — the season
// ahead the standalone browse always showed.
const DEFAULT_BOOKING_HORIZON_DAYS = 90;

/**
 * The bookingless (public / standalone) marketplace: everyone can browse without
 * a stay. Same eligibility and the same provider shaping as the against-a-stay
 * path (shapeProviders), so a listing reads identically whichever way it was
 * reached; only the date range differs — from today to a horizon, not a stay
 * window — and there is no stay/listing/guest attached. Identity, the date, the
 * head count and (for a travelling shape) the address are supplied at checkout,
 * behind a sign-in, rather than taken from a booking.
 */
export async function loadPublicMarketplace(
    admin: any,
    open: boolean,
    horizonDays: number = PUBLIC_HORIZON_DAYS
): Promise<Marketplace> {
    if (!open) return { open: false, stay: null, listing: null, providers: [] };
    const fromKey = londonDayKey(new Date());
    const toKey = shiftDayKey(fromKey, Math.max(1, horizonDays));
    // showUnscheduled: the public browse keeps a set-times provider that has
    // opened no times yet (it shows a "no dates released" calendar, nothing to
    // book). The against-a-stay path below does not pass it.
    const providers = await shapeProviders(admin, fromKey, toKey, undefined, true);
    return { open: true, stay: null, listing: null, providers };
}

/**
 * Fetch every eligible guest provider and shape it for the marketplace over the
 * date window [fromKey, toKey] — the ONLY thing that differs between the
 * against-a-stay and the standalone paths. Booking-free: it knows nothing about a
 * stay, a listing or a guest, so the two callers can't drift apart on
 * eligibility, pricing, seat availability or privacy.
 */
async function shapeProviders(admin: any, fromKey: string, toKey: string, pausedId?: string, showUnscheduled = false, previewOwnerId?: string, liveId?: string): Promise<MpProvider[]> {
    // liveId: shape just that ONE live provider, with every live gate exactly as
    // for the whole marketplace — for its own page and its live availability
    // (loadLiveProvider), without shaping every other provider to pick one out.
    // previewOwnerId: shape that ONE provider (pausedId is its id) for its OWNER
    // to preview before approval — any status but approved, owner-matched in the
    // query, and none of the live-to-guests gates (an MCC is only assigned at
    // review). Only loadOwnerPreviewProvider passes it.
    // pausedId: shape that ONE provider, and only if the single thing keeping it
    // off the marketplace is a take-down — its own pause, or ours
    // (admin_hidden_at) — for loadPausedProvider. Every other gate — approved,
    // an MCC — still applies exactly as for a live one.
    //
    // showUnscheduled: the standalone browse keeps a set-times provider that has
    // released no times — the same way a published cottage with no open nights
    // stays on the site rather than vanishing (isListingBookable: visibility is
    // approval, availability is the calendar, and the two are independent). Its
    // card and page show a "no dates released yet" calendar and offer nothing to
    // book. The against-a-stay path leaves it false: a trip page is asking "what
    // can I book for THESE nights", so a provider with nothing bookable in the
    // window is still dropped there, exactly as before.
    let query = admin
        .from('service_providers')
        .select('id, owner_id, business_name, provider_name, based_line, headshot, photos, trade, custom_label, stripe_mcc, description, status, stripe_payouts_enabled, owner_paused, admin_hidden_at, shape, slot_length_minutes, slot_turnaround_minutes, slot_capacity, slot_min_people, cancellation_window_hours, lead_time_days, dietary_note, guest_details, fulfilment, delivery_fee, created_at, venue_lat, venue_lng, show_precise_location, display_order')
        .eq('audience', 'guest');
    if (previewOwnerId) {
        query = query.eq('id', pausedId).eq('owner_id', previewOwnerId).neq('status', 'approved');
    } else {
        query = query.eq('status', 'approved');
        query = pausedId
            ? query.eq('id', pausedId).or('owner_paused.eq.true,admin_hidden_at.not.is.null')
            : query.eq('owner_paused', false).is('admin_hidden_at', null);
        if (liveId && !pausedId) query = query.eq('id', liveId);
    }
    const { data: rows } = await query;

    const ids = (rows || []).map((r: any) => r.id);
    if (!ids.length) return [];

    // The byline (first name) comes from the owner's profile, live, so it tracks
    // the name and the show_full_name switch rather than a stored snapshot.
    const ownerIds = Array.from(new Set((rows || []).map((r: any) => r.owner_id).filter(Boolean)));
    const { data: ownerProfiles } = ownerIds.length
        ? await admin.from('profiles').select('id, full_name, first_name, last_name, preferred_name, show_full_name, avatar_url, host_bio').in('id', ownerIds)
        : { data: [] as any[] };
    const profileById: Record<string, any> = {};
    for (const pr of ownerProfiles || []) profileById[pr.id] = pr;

    const [{ data: areas }, { data: itemRows }, { data: avail }, { data: blocks }, { data: sessRows }, { data: orderRows }, { data: extraRows }] = await Promise.all([
        admin.from('service_areas').select('provider_id, label, centre_lat, centre_lng').in('provider_id', ids),
        admin.from('service_provider_items').select('id, provider_id, name, description, price, group_price, min_hours, unit, image, sort_order, created_at, duration_minutes, fulfilment, capacity, min_people, included_guests, extra_adult_fee, extra_child_fee, max_party, is_custom, ingredients, allergens, category')
            // Listed only with a real, fixed price — an older range or
            // price-on-enquiry row is not shown (the modes were dropped).
            .in('provider_id', ids).eq('active', true).gt('price', 0).eq('price_mode', 'fixed')
            .order('sort_order', { ascending: true }).order('created_at', { ascending: true }),
        admin.from('slot_availability').select('provider_id, day_of_week, open_time, close_time').in('provider_id', ids),
        admin.from('slot_blocks').select('provider_id, blocked_date').in('provider_id', ids),
        admin.from('slot_sessions').select('id, provider_id, session_date, session_time, capacity, seats_taken, private, duration_minutes, turnaround_minutes, blocked, declared, title').in('provider_id', ids),
        // Bookings taken. 'confirmed' feeds the trust count (a held request that
        // was never answered, or one cancelled or refunded, is not a completed
        // booking). Both 'authorised' and 'confirmed' feed the booked-DATES set: a
        // comes-to-you provider takes one booking a day, so a live request or a
        // confirmed order on a date blocks that whole day in the booking dialog —
        // greyed and unpickable, not a clash reported only after Send.
        admin.from('service_orders').select('provider_id, status, service_date').in('provider_id', ids).in('status', ['authorised', 'confirmed']),
        // The provider's optional paid extras (comes-to-you only reads them, but
        // harmless to carry for all) — shown as tickable add-ons in the booking
        // dialog and priced server-side at order time.
        admin.from('provider_extras').select('id, provider_id, label, description, price, unit, vat_treatment, active, sort_order, photo, max_qty')
            .in('provider_id', ids).eq('active', true)
            .order('sort_order', { ascending: true }).order('created_at', { ascending: true }),
    ]);

    const by = <T,>(list: any[], key: string) => {
        const m: Record<string, T[]> = {};
        for (const r of list || []) (m[r[key]] = m[r[key]] || []).push(r);
        return m;
    };
    const areasBy = by<any>(areas, 'provider_id');
    const itemsBy = by<any>(itemRows, 'provider_id');
    const bookingsCountBy: Record<string, number> = {};
    // The dates a provider is already booked on (any live/confirmed order), so a
    // comes-to-you provider's whole day is blocked. Past dates are harmless — the
    // panel only ever intersects this with future days.
    const bookedDatesBy: Record<string, Set<string>> = {};
    for (const o of orderRows || []) {
        if (o.status === 'confirmed') bookingsCountBy[o.provider_id] = (bookingsCountBy[o.provider_id] || 0) + 1;
        const d = String(o.service_date || '').slice(0, 10);
        if (d) (bookedDatesBy[o.provider_id] = bookedDatesBy[o.provider_id] || new Set<string>()).add(d);
    }
    const availBy = by<any>(avail, 'provider_id');
    const blocksBy = by<any>(blocks, 'provider_id');
    const sessBy = by<any>(sessRows, 'provider_id');
    const extrasBy = by<any>(extraRows, 'provider_id');

    const nowMs = Date.now();

    const providers: MpProvider[] = [];
    for (const p of rows || []) {
        if (!previewOwnerId && !(isLiveToGuests(pausedId ? { ...p, owner_paused: false, admin_hidden_at: null } : p) && mccForProvider(p))) continue;
        const items = (itemsBy[p.id] || []).map((it: any) => ({
            id: it.id, name: it.name, description: it.description, price: Number(it.price),
            groupPrice: normaliseUnit(it.unit) === 'person' && Number(it.group_price) > 0 ? Number(it.group_price) : null,
            minHours: normaliseUnit(it.unit) === 'hour' && Number(it.min_hours) > 0 ? Number(it.min_hours) : null,
            // A made-to-order menu is per item, whatever an older row stored
            // (the cart charges qty × price either way) — so a cake never reads
            // "£18 / group".
            unit: shapeOf(p) === 'made_to_order' ? 'item' : normaliseUnit(it.unit), image: it.image ? getImageUrl(it.image) : null,
            duration_minutes: it.duration_minutes == null ? null : Number(it.duration_minutes),
            fulfilment: it.fulfilment || null,
            capacity: it.capacity == null ? null : Number(it.capacity),
            minPeople: it.min_people == null ? null : Number(it.min_people),
            includedGuests: it.included_guests == null ? null : Number(it.included_guests),
            extraAdultFee: it.extra_adult_fee == null ? null : Number(it.extra_adult_fee),
            extraChildFee: it.extra_child_fee == null ? null : Number(it.extra_child_fee),
            maxParty: it.max_party == null ? null : Number(it.max_party),
            isCustom: !!it.is_custom,
            ingredients: it.ingredients || null,
            allergens: it.allergens || null,
            category: (it.category ? String(it.category) : '').trim() || null,
        }));
        if (!items.length) continue;
        const perItemDurations = items.some((it: MpItem) => it.duration_minutes != null && it.duration_minutes > 0);
        const turnaround = Math.max(0, Number(p.slot_turnaround_minutes) || 0);

        const shape = shapeOf(p);
        let sessions: MpSession[] = [];
        let declaredSessions: MpDeclaredSession[] = [];
        let providerPartialBlocks: PartialBlock[] = [];
        // Non-slot shapes don't have a release-dates notion — they're always
        // "scheduled" as far as the empty-state wording is concerned.
        let everScheduled = true;
        if (shape === 'slot') {
            // The pinned seat row for a (date,time), if anyone has booked it. A
            // fresh time has none and is open to any option. Whichever option
            // established a time also pinned its capacity and mode, so the row is
            // read as-is — not recomputed from one item's unit, which was the old
            // bug (it sized every time by items[0] and ignored the mode).
            const rowByKey: Record<string, { capacity: number; seats_taken: number; private: boolean }> = {};
            for (const s of sessBy[p.id] || []) {
                // session_time comes back from the time column as "HH:MM:SS";
                // generateSessions keys are "HH:MM", so normalise or the row never
                // matches its generated time and a booked slot reads as empty.
                rowByKey[s.session_date + ' ' + String(s.session_time).slice(0, 5)] = {
                    capacity: Number(s.capacity), seats_taken: Number(s.seats_taken), private: Boolean(s.private),
                };
            }
            // Partial blocks: the provider's blocked rows become [start,end) ranges
            // the grid skips, so a closed-off part of a day never shows a start.
            // A DECLARED dated session (declared) reserves its interval the same way
            // for the OPEN-HOURS grid — a private hour can't be offered on top of a
            // declared session (the database refuses it either way; this stops it
            // ever being shown). The declared session itself becomes bookable
            // through its own timetable lane, not here. Its interval includes the
            // frozen reset gap, matching what the DB's block_minutes reserves.
            providerPartialBlocks = (sessBy[p.id] || [])
                .filter((s: any) => s.blocked || s.declared)
                .map((s: any) => {
                    const startMin = minutesOfDay(String(s.session_time).slice(0, 5));
                    const span = (Number(s.duration_minutes) || 0) + (s.declared ? (Number(s.turnaround_minutes) || 0) : 0);
                    return { date: s.session_date, startMin, endMin: startMin + span };
                });
            const closedItems = items.map((it: MpItem) => ({ unit: it.unit, capacity: it.capacity, min_people: it.minPeople }));
            // The provider's own booking horizon caps how far ahead its sessions
            // are generated — never past the window it was handed (a stay, or the
            // browse ceiling), never past its own horizon. So a provider open only
            // 30 days out stops there even on the season-long standalone browse.
            const horizon = Math.max(1, Math.min(
                PUBLIC_HORIZON_DAYS,
                intOrNull(p.guest_details && p.guest_details.booking_horizon_days) ?? DEFAULT_BOOKING_HORIZON_DAYS,
            ));
            const provHorizonKey = shiftDayKey(fromKey, horizon);
            const provToKey = provHorizonKey < toKey ? provHorizonKey : toKey;
            sessions = generateSessions(
                (availBy[p.id] || []).map((a: any) => ({ day_of_week: a.day_of_week, open_time: a.open_time, close_time: a.close_time })),
                (blocksBy[p.id] || []).map((b: any) => b.blocked_date),
                // A start every session length PLUS the gap between sessions, each
                // needing only the session itself to fit before closing — the same
                // grid the booking route accepts (slots/book: step = duration +
                // turnaround, fit = duration). Stepping by the length alone showed
                // 11:00, 12:30, 14:00, 15:30 for a 90-minute session with a 30-minute
                // gap, three of which the server then refused.
                (Number(p.slot_length_minutes) || 60) + turnaround, fromKey, provToKey,
                Number(p.slot_length_minutes) || 60, providerPartialBlocks,
            )
                .filter((s) => new Date(s.date + 'T' + s.time + ':00Z').getTime() > nowMs)
                .map((s) => ({ date: s.date, time: s.time, row: rowByKey[s.date + ' ' + s.time] || null }))
                // Drop a time only when it is closed to EVERY option this provider
                // offers (a private hire taken, or a shared table too full for its
                // minimum). A time still bookable by SOME option stays — the panel
                // greys the options it isn't bookable by, per the shared helper.
                .filter((s) => !sessionClosedToAll(s.row, closedItems, p));

            // The DECLARED dated sessions — the timetable lane. Same window
            // (provToKey), future-time and closed-to-all filters as the open-hours
            // grid, so a full declared session drops just like a full open slot. The
            // panel reads seats-left per option from the same `row` shape the grid
            // uses; its capacity/seats/mode are the row's own.
            declaredSessions = (sessBy[p.id] || [])
                .filter((s: any) => s.declared)
                .filter((s: any) => s.session_date >= fromKey && s.session_date <= provToKey)
                .filter((s: any) => new Date(s.session_date + 'T' + String(s.session_time).slice(0, 5) + ':00Z').getTime() > nowMs)
                .filter((s: any) => !sessionClosedToAll(
                    { capacity: Number(s.capacity), seats_taken: Number(s.seats_taken), private: Boolean(s.private) }, closedItems, p))
                .map((s: any) => ({
                    id: s.id,
                    date: s.session_date,
                    time: String(s.session_time).slice(0, 5),
                    duration: Number(s.duration_minutes) || (Number(p.slot_length_minutes) || 60),
                    capacity: Number(s.capacity),
                    seats_taken: Number(s.seats_taken),
                    private: Boolean(s.private),
                    title: s.title || null,
                }))
                .sort((a: any, b: any) => (a.date + a.time < b.date + b.time ? -1 : 1));

            // Has the provider opened ANY times at all — a weekly template, or a
            // declared dated session (past or future, booked or not)? This is the
            // difference between "no dates released yet" (never opened: a brand-new
            // set-times venue like a sauna) and "no dates available just now"
            // (opened, but nothing bookable in this window). The card and panel read
            // it to word the empty state truthfully.
            everScheduled = (availBy[p.id] || []).length > 0
                || (sessBy[p.id] || []).some((s: any) => s.declared);

            // Dropped only on the against-a-stay path, where a provider with nothing
            // bookable in the stay window is noise. On the standalone browse
            // (showUnscheduled) it stays — visible but with nothing to book — the way
            // a published cottage with no open nights stays on the site.
            if (!showUnscheduled && !sessions.length && !declaredSessions.length) continue;
        }

        const tenure = providerTenure(p.created_at);
        // The provider's own gallery photos, resolved. Used for the card image
        // and as the hero fallback below.
        const galleryPhotos = Array.isArray(p.photos) ? p.photos.filter(Boolean).map((k: string) => getImageUrl(k)) : [];
        providers.push({
            id: p.id,
            business_name: p.business_name,
            byline: firstName(profileById[p.owner_id] || null, ''),
            provider_name: p.provider_name,
            based_line: p.based_line,
            headshot: p.headshot ? getImageUrl(p.headshot) : null,
            category: guestCategory(p),
            isFood: isFoodProvider(p),
            dietary_note: p.dietary_note || null,
            dietary_options: knownDietaryOptions((p.guest_details && Array.isArray(p.guest_details.dietary_options)) ? p.guest_details.dietary_options : []),
            professional_title: (p.guest_details && p.guest_details.professional_title) || null,
            qualifications: (p.guest_details && strOrNull(p.guest_details.qualifications)) || null,
            recognition: (p.guest_details && strOrNull(p.guest_details.recognition)) || null,
            yearsExperience: (p.guest_details && strOrNull(p.guest_details.years_experience)) || null,
            ownerId: p.owner_id,
            verified: p.stripe_payouts_enabled === true,
            // Raw storage key (the headshot they chose, else their profile avatar);
            // MeetYourHost resolves it. Never the already-resolved `headshot` URL —
            // getImageUrl is not idempotent.
            hostAvatar: p.headshot || (profileById[p.owner_id] && profileById[p.owner_id].avatar_url) || null,
            hostBio: (profileById[p.owner_id] && strOrNull(profileById[p.owner_id].host_bio)) || null,
            hostSinceYear: tenure.sinceYear,
            hostMonthsHosting: tenure.monthsHosting,
            maxGuests: shape === 'slot' ? null : intOrNull(p.guest_details && p.guest_details.max_guests),
            photos: galleryPhotos,
            galleryKeys: Array.from(new Set([
                ...(Array.isArray(p.photos) ? p.photos.filter(Boolean) : []),
                ...(itemsBy[p.id] || []).map((it: any) => it.image).filter(Boolean),
            ])) as string[],
            what_happens: (p.guest_details && p.guest_details.what_to_expect) || null,
            // Kept by POSITION (first three, empties preserved) so the generic /
            // real step headings map to the right slot; the renderer drops empties.
            itinerary: (p.guest_details && Array.isArray(p.guest_details.itinerary))
                ? p.guest_details.itinerary
                    .slice(0, 3)
                    .map((s: any) => ({ title: String(s?.title || '').trim(), detail: String(s?.detail || '').trim() }))
                : [],
            minAge: intOrNull(p.guest_details && p.guest_details.min_age),
            activityLevel: (p.guest_details && strOrNull(p.guest_details.activity_level)) || null,
            whatToBring: (p.guest_details && strOrNull(p.guest_details.what_to_bring)) || null,
            visitorInfo: (p.guest_details && strOrNull(p.guest_details.visitor_info)) || null,
            accessibility: (p.guest_details && strOrNull(p.guest_details.accessibility)) || null,
            parking: (p.guest_details && strOrNull(p.guest_details.parking)) || null,
            amenities: knownExperienceAmenities(p.guest_details && p.guest_details.amenities),
            noRefund: !!(p.guest_details && p.guest_details.no_refund),
            cancellationCustom: !!(p.guest_details && p.guest_details.cancellation_custom),
            description: p.description,
            shape,
            fulfilment: p.fulfilment || null,
            deliveryFee: Number(p.delivery_fee) || 0,
            priceFrom: Math.min(...items.map((i: MpItem) => i.price)),
            items,
            // The provider's optional paid extras (per booking / per person),
            // shown as tickable add-ons in the comes-to-you booking dialog.
            extras: (extrasBy[p.id] || []).map((e: any) => ({
                id: e.id, label: e.label, description: e.description,
                price: Number(e.price), unit: e.unit === 'person' ? 'person' : 'booking',
                vat_treatment: e.vat_treatment === 'zero' ? 'zero' : 'standard',
                active: e.active !== false, sort_order: e.sort_order,
                photo: e.photo || null, max_qty: e.max_qty == null ? null : Number(e.max_qty),
            })),
            sessions,
            declaredSessions,
            // The per-person minimum for the whole slot (the helper applies it only
            // to a per-person option, so it is safe to pass for a 'both' provider
            // whose items[0] happens to be the flat one).
            minPeople: shape === 'slot' ? Math.max(1, Number(p.slot_min_people) || 1) : 1,
            slotCapacity: shape === 'slot' ? Math.max(0, Number(p.slot_capacity) || 0) : 0,
            // Whether this set-times provider has ever opened any times (see above).
            // The card and panel use it with the (empty) session list to tell "no
            // dates released yet" apart from "none available just now".
            everScheduled,
            perItemDurations: shape === 'slot' ? perItemDurations : false,
            turnaround: shape === 'slot' ? turnaround : 0,
            // Opening hours + day-off blocks are carried for a slot AND for a
            // comes-to-you provider: the chef's booking box generates its start
            // times from these same weekly hours (the one place a provider sets the
            // hours they work), so a request shape gets the full calendar too.
            slotAvailability: (shape === 'slot' || shape === 'comes_to_you')
                ? (availBy[p.id] || []).map((a: any) => ({ day_of_week: a.day_of_week, open_time: a.open_time, close_time: a.close_time }))
                : [],
            // Whole-day blocks are carried for a slot, a comes-to-you AND a
            // made-to-order provider: the food basket greys a blocked day in its
            // date picker exactly as the other shapes do, and the order route
            // refuses one server-side (app/api/services/order). A block is a day
            // the provider cannot fulfil, whatever the shape.
            slotBlocks: (shape === 'slot' || shape === 'comes_to_you' || shape === 'made_to_order') ? (blocksBy[p.id] || []).map((b: any) => b.blocked_date) : [],
            // Dates a comes-to-you provider is already booked on (one booking a day),
            // so the booking dialog greys and disables them. Slots handle a booked
            // TIME through bookedBlocks instead, so this stays empty for them.
            bookedDates: shape === 'comes_to_you' ? Array.from(bookedDatesBy[p.id] || []) : [],
            partialBlocks: providerPartialBlocks,
            bookedBlocks: shape === 'slot'
                ? (sessBy[p.id] || [])
                    .filter((s: any) => Number(s.seats_taken) > 0)
                    .map((s: any) => ({
                        date: s.session_date,
                        time: String(s.session_time).slice(0, 5),
                        duration_minutes: s.duration_minutes == null ? null : Number(s.duration_minutes),
                        turnaround_minutes: s.turnaround_minutes == null ? null : Number(s.turnaround_minutes),
                        capacity: Number(s.capacity), seats_taken: Number(s.seats_taken), private: Boolean(s.private),
                    }))
                : [],
            // The one provider session length, for the panel to fall an UNTIMED
            // item (a shared class) back onto — a mixed provider's classes use it
            // while its 1:1s carry their own. 0 for a pure one-at-a-time provider
            // (massage stores none) and for non-slots.
            slotLength: shape === 'slot' ? Math.max(0, Number(p.slot_length_minutes) || 0) : 0,
            cancellation_window_hours: Number(p.cancellation_window_hours) || 48,
            lead_time_days: Number(p.lead_time_days) || 0,
            horizonDays: Math.max(1, Math.min(365, Number(p.guest_details && p.guest_details.booking_horizon_days) || 90)),
            offeredTimes: offeredTimes(p.guest_details),
            // The card image: an item's own photo first (a dish, a class in
            // action), then the provider's gallery. A provider who uploaded
            // gallery photos but no per-item image — Route26 — had a null hero
            // and was dropped from the home shelf (which shows photo'd cards
            // only) and shown a bare placeholder on browse, though it had real
            // photos all along. The gallery is a real photo, so it counts.
            hero: (items.find((i: MpItem) => i.image) || {}).image || galleryPhotos[0] || null,
            areas: (areasBy[p.id] || []).map((a: any) => a.label).filter(Boolean),
            // The venue's own point (lib/venuePoint.ts), never a 0,0 region row.
            mapLat: venueMapPoint(p, areasBy[p.id])?.lat ?? null,
            mapLng: venueMapPoint(p, areasBy[p.id])?.lng ?? null,
            mapPrecise: (p as any).show_precise_location === true,
            bookingsCount: bookingsCountBy[p.id] || 0,
            // The admin "Arrange listings" order; NULL until an admin places it,
            // which sorts it to the bottom (lib/listingOrder).
            display_order: (p as any).display_order == null ? null : Number((p as any).display_order),
        });
    }

    // The admin "Arrange listings" order first (lib/listingOrder): placed
    // providers in the order the admin set, then the ones never placed. Within
    // that un-placed group, the gentle order it always had — the ones with a
    // photo first (the shop window sells on them), then by name, so the grid
    // never opens on a wall of placeholders.
    providers.sort(byDisplayOrder((a, b) => {
        const ah = a.hero ? 0 : 1, bh = b.hero ? 0 : 1;
        return ah !== bh ? ah - bh : a.business_name.localeCompare(b.business_name);
    }));

    return providers;
}

/**
 * A provider that is TAKEN DOWN — paused by its owner (owner_paused) or by an
 * admin (admin_hidden_at) — shaped like a live one, for the direct link only: the page still opens, with the booking panel replaced
 * by "not taking bookings" — the same treatment as a hidden cottage. Null for
 * anything else (not approved, not paused, launch flag off),
 * so those still fall back to browse. Never used to sell: every order route
 * gates on isLiveToGuests, which a paused provider fails.
 */
export async function loadPausedProvider(admin: any, providerId: string, open: boolean): Promise<MpProvider | null> {
    if (!open) return null;
    const fromKey = londonDayKey(new Date());
    const providers = await shapeProviders(admin, fromKey, shiftDayKey(fromKey, 1), providerId);
    return providers[0] || null;
}

/**
 * The owner's own experience, BEFORE approval, shaped exactly as the live page
 * would show it — for the owner-only preview on /experiences/browse/[id]. Null
 * unless `ownerId` owns it and it is not yet approved (an approved provider is
 * either live or taken down, and both have their own page). Not behind the
 * marketplace switch: the owner is looking at their own page, nobody else is.
 */
export async function loadOwnerPreviewProvider(admin: any, providerId: string, ownerId: string | null | undefined): Promise<MpProvider | null> {
    if (!ownerId || !providerId) return null;
    const fromKey = londonDayKey(new Date());
    const providers = await shapeProviders(admin, fromKey, shiftDayKey(fromKey, PUBLIC_HORIZON_DAYS), providerId, true, ownerId);
    return providers[0] || null;
}

/**
 * One LIVE provider, shaped exactly as the public marketplace shapes it (same
 * window, same gates, unscheduled kept) — or null when it isn't live to guests
 * (pending, paused, taken down, payouts off, launch flag off). The public
 * experience page and its live-availability route read this rather than the
 * whole marketplace.
 */
export async function loadLiveProvider(admin: any, providerId: string, open: boolean): Promise<MpProvider | null> {
    if (!open || !providerId) return null;
    const fromKey = londonDayKey(new Date());
    const providers = await shapeProviders(admin, fromKey, shiftDayKey(fromKey, PUBLIC_HORIZON_DAYS), undefined, true, undefined, providerId);
    return providers[0] || null;
}

/** One provider from a marketplace load, or null. */
export function pickProvider(mp: Marketplace, providerId: string): MpProvider | null {
    return mp.providers.find((p) => p.id === providerId) || null;
}
