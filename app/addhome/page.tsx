'use client';

export const dynamic = 'force-dynamic';

import { TownNudgeNote } from '@/components/listing-editor/LocationCards';
import ContactNote from '@/components/listing-editor/ContactNote';
import { Accessibility as AccessibilityIcon } from 'lucide-react';
import { ACCESSIBILITY_AMENITIES } from '@/lib/listingFilters';
import { formatGBP } from '@/lib/formatMoney';
import { useEffect, useRef, useState } from 'react';
import { createClientComponentClient } from '@supabase/auth-helpers-nextjs';
import { useRouter, useSearchParams } from 'next/navigation';
import Logo from '@/components/base/Logo';
import { HomeIcon, ChevronLeftIcon, Trees, Waves, Compass, Building2, Sparkles, Minus, Plus, Check, Snowflake, Package, Refrigerator, Thermometer, Droplet, UtensilsCrossed, Tv, RotateCw, Wifi, Coffee, Wind, Shirt, Zap, Baby, Briefcase, Car, Dumbbell, Bath, ThermometerSun, ThermometerSnowflake, ShowerHead, Flame, Armchair, Umbrella, Anchor, Feather, Users, Gem, MapPin, Maximize2, KeyRound, Lock, DoorOpen, Hash, Copy } from 'lucide-react';
import EmailFirstStep from '@/components/auth/EmailFirstStep';
import { requireName } from '@/components/auth/FinishSignUpGate';
import RecruitFaq from '@/components/business/RecruitFaq';
import AgreementTick from '@/components/legal/AgreementTick';
import { agreementProblem, versionForTick } from '@/lib/agreements';
import PropertyTypePicker from '@/components/PropertyTypePicker';
import { addressLineLabel, isSiteType } from '@/lib/propertyTypes';
import Env from '@/config/Env';
import { compressImage, readImageDimensions } from '@/lib/compressImage';
import { tinyImageProblem, GALLERY_CROP_ASPECT, CARD_CROP_ASPECT } from '@/lib/photoRules';
import { isZipFile, extractImagesFromZip } from '@/lib/photoZip';
import { generateRandomNumber, getImageUrl, timeInputValue } from '@/lib/utils';
import { toast } from 'react-toastify';
import { DEFAULT_COMMISSION_PERCENT, feeAmount, netOfFee } from '@/lib/fees';
import { listingLocation, splitLocation, DEFAULT_REGION } from '@/lib/places';
import { buildStreetAddress, tidyPostcode } from '@/lib/address';
import { plural } from '@/lib/plural';
import { YesNo } from '@/components/listing-editor/ArrivalCards';
import PoolDetails from '@/components/listing-editor/PoolDetails';
import { cleanPoolAccess, cleanPoolSetting, cleanPoolDetails, hasPool, type PoolAccess, type PoolSetting } from '@/lib/poolDetails';
import {
    PETS_AMENITY, MAX_PETS_CAP, DEFAULT_MAX_PETS, withPetsAmenity, withAlarmAmenities, clampMaxPets,
    guestSafetyProblem, SAFETY_DETAILS_MAX, type GuestSafety,
} from '@/lib/listingSafety';
import {
    problemAtStep as ruleAtStep,
    firstPublishProblem as firstProblemIn,
    fromRow as listingFromRow,
    NEW_LISTING_MIN_PHOTOS,
} from '@/lib/listingRules';

// Record a photo the wizard rejected or could not read, so we can see whether
// hosts are being blocked at the photos step. Best-effort to /api/errors/report
// (the client-safe writer to error_log, rate-limited) — never blocks the host.
function logPhotoIssue(reason: string, file: File, size: { width: number; height: number } | null, err?: unknown) {
    try {
        const detail = {
            reason,
            size: ((size && size.width) || 0) + '×' + ((size && size.height) || 0),
            type: file.type || 'unknown',
            name: file.name,
            bytes: file.size,
            userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
            error: err ? String((err as any)?.message || err).slice(0, 300) : undefined,
        };
        fetch('/api/errors/report', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                message: 'addhome: photo ' + reason.split(':')[0] + ' at the photos step',
                detail: JSON.stringify(detail),
                path: 'addhome/photos',
            }),
            keepalive: true,
        }).catch(() => { /* a logger that fails must not surface */ });
    } catch { /* never block the host on logging */ }
}

export default function AddHome() {
    const [loading, setLoading] = useState(true);
    const [session, setSession] = useState<any>(null);
    const [userName, setUserName] = useState('');
    // The flow opens straight on the wizard's first step ("Which of these best
    // describes your place?"). There used to be a landing screen before it — a
    // postcode/street lookup and an import-from-Airbnb box — but the address is
    // collected properly at step 3 (and coordinates are geocoded from the
    // postcode server-side on save), so the landing screen only sat in the way.
    const [showListingForm, setShowListingForm] = useState(true);
    
    // Listing form state
    const [title, setTitle] = useState('');
    const [price, setPrice] = useState('');
    // The nightly price field, so a blocked publish can take the host to it.
    const priceInputRef = useRef<HTMLInputElement | null>(null);
    // The Host Agreement box on the final step, highlighted when publish is
    // pressed without it ticked.
    const agreementRef = useRef<HTMLDivElement | null>(null);
    const [agreementError, setAgreementError] = useState(false);
    const [city, setCity] = useState('');
    const [description, setDescription] = useState('');
    const [homeCategories, setHomeCategories] = useState<string[]>([]);
    // Each photo is uploaded the moment it is added (as on Airbnb) and held here
    // by its storage path, so a saved draft carries its photos and a resumed
    // draft shows them again. They used to live only as File objects in memory,
    // uploaded at publish — so any resume came back with none.
    const [photos, setPhotos] = useState<{ path: string; url: string }[]>([]);
    const [coverIndex, setCoverIndex] = useState(0);
    const [submitting, setSubmitting] = useState(false);
    const [formError, setFormError] = useState('');
    // The host terms. `termsOnRecord` is whether this host has already agreed to
    // the current version (asked of the server — the record is not browser-
    // readable); null until known. The agree box shows only when they haven't.
    const [termsOnRecord, setTermsOnRecord] = useState<boolean | null>(null);
    const [termsTicked, setTermsTicked] = useState(false);
    // Autosave: 'idle' until the first save, then saving / saved / error.
    const [autosave, setAutosave] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

    // Airbnb-style wizard state
    const [step, setStep] = useState(1);
    const TOTAL_STEPS = 11;
    // The address step. Next greys here until the street, town and a valid
    // postcode are all in — the same "Next is dark only when the step is done"
    // the photos and price steps use, so a postcode can't be skipped past.
    const ADDRESS_STEP = 3;
    // The photos step. Next greys here until the promised five are added.
    const PHOTOS_STEP = 6;
    // Safety details, just before the price (Airbnb's order).
    const SAFETY_STEP = 9;
    // Price sits on its own step before the final review (Airbnb's order).
    // Next greys here until a price above £0 is entered. The price rule in
    // lib/listingRules stays keyed to step 10, so nothing about the publish
    // rules changes.
    const PRICE_STEP = 10;
    const [propertyType, setPropertyType] = useState('');
    const [privacyType, setPrivacyType] = useState('Entire place');
    const [guests, setGuests] = useState(1);
    const [bedrooms, setBedrooms] = useState(1);
    const [beds, setBeds] = useState(1);
    const [bathrooms, setBathrooms] = useState(1);
    const [amenities, setAmenities] = useState<string[]>([]);
    // "Do you allow pets?" and the Safety details step. Pets and the two alarms
    // are stored as amenities (folded in below); the maximum and the safety
    // answers go where the editor's House rules and Guest safety cards put them.
    const [petsAllowed, setPetsAllowed] = useState(false);
    const [maxPets, setMaxPets] = useState(DEFAULT_MAX_PETS);
    const [safety, setSafety] = useState<GuestSafety>({});
    const allAmenities = withAlarmAmenities(withPetsAmenity(amenities, petsAllowed), safety);
    // The pool's two answers, asked once Pool is ticked (lib/poolDetails).
    const [poolAccess, setPoolAccess] = useState<PoolAccess | null>(null);
    const [poolSetting, setPoolSetting] = useState<PoolSetting | null>(null);
    const [checkInMethod, setCheckInMethod] = useState('');
    // Seeded with the old silent defaults, but now visible and changeable
    // before the listing is created rather than assumed afterwards.
    const [checkInTime, setCheckInTime] = useState('15:00');
    const [checkInEndTime, setCheckInEndTime] = useState('');
    const [checkOutTime, setCheckOutTime] = useState('11:00');
    const [latitude, setLatitude] = useState<number | null>(null);
    const [longitude, setLongitude] = useState<number | null>(null);
    const [selectedHighlights, setSelectedHighlights] = useState<string[]>([]);
    // Nothing is pre-ticked on the discounts step — the host chooses each one.
    // (Was on by default; Liam asked for a clean slate, 6 Nov 2026.)
    const [newListingPromo, setNewListingPromo] = useState(false);
    const [lastMinuteDiscount, setLastMinuteDiscount] = useState(false);
    const [weeklyDiscount, setWeeklyDiscount] = useState(false);
    const [monthlyDiscount, setMonthlyDiscount] = useState(false);

    const AMENITY_CATEGORIES: { category: string; items: { name: string; icon: any; note?: string }[] }[] = [
        {
            category: 'Basics',
            items: [
                { name: 'Air conditioning', icon: Snowflake },
                { name: 'Essentials', icon: Package, note: 'Towels, bed sheets, soap and toilet paper' },
                { name: 'Fridge', icon: Refrigerator },
                { name: 'Heating', icon: Thermometer },
                { name: 'Hot water', icon: Droplet },
                { name: 'Kitchen', icon: UtensilsCrossed },
                { name: 'TV', icon: Tv },
                { name: 'Tumble dryer', icon: Wind },
                { name: 'Washing machine', icon: RotateCw },
                { name: 'Wifi', icon: Wifi },
            ],
        },
        {
            category: 'Popular',
            items: [
                { name: 'Coffee maker', icon: Coffee },
                { name: 'Cooking basics', icon: Package, note: 'Pots and pans, oil, salt and pepper' },
                { name: 'Hairdryer', icon: Wind },
                { name: 'Hangers', icon: Shirt },
                { name: 'Iron', icon: Zap },
                { name: 'Shampoo', icon: Droplet },
            ],
        },
        {
            category: 'Features',
            items: [
                { name: 'Cold plunge', icon: ThermometerSnowflake },
                { name: 'Cot', icon: Baby },
                { name: 'Dedicated workspace', icon: Briefcase },
                { name: 'EV charger', icon: Zap },
                { name: 'Free parking on premises', icon: Car },
                { name: 'Free street parking', icon: Car },
                { name: 'Gym', icon: Dumbbell },
                { name: 'Hot tub', icon: Bath },
                { name: 'Indoor fireplace', icon: Flame },
                { name: 'Outdoor furniture', icon: Armchair },
                { name: 'Outdoor shower', icon: ShowerHead },
                { name: 'Pool', icon: Waves },
                { name: 'Sauna', icon: ThermometerSun },
            ],
        },
        {
            category: 'Location',
            items: [
                { name: 'Beach access', icon: Umbrella },
                { name: 'Waterfront', icon: Anchor },
            ],
        },
        {
            // Airbnb's step-free features — what the "Accessibility features"
            // filter on the home page searches (lib/listingFilters).
            category: 'Accessibility',
            items: ACCESSIBILITY_AMENITIES.map((name) => ({ name, icon: AccessibilityIcon })),
        },
        // Pets are asked below the tiles ("Do you allow pets?"), and the smoke
        // and carbon monoxide alarms on the Safety details step — saved where
        // the editor's House rules and Guest safety cards save them.
    ];

    // How guests get in. The method is public; the actual codes and key
    // locations belong in the check-in message, not on the listing.
    const CHECKIN_METHODS: { label: string; icon: any; note: string }[] = [
        { label: 'Lockbox', icon: KeyRound, note: 'Guests collect a key from a lockbox at the property.' },
        { label: 'Smart lock', icon: Lock, note: 'Guests let themselves in with a code on a smart lock.' },
        { label: 'Keypad', icon: Hash, note: 'A keypad on the door with a code you provide.' },
        { label: 'Host greets you', icon: Users, note: "You'll meet guests at the property to hand over keys." },
        { label: 'Keys collected nearby', icon: MapPin, note: 'Guests pick keys up from a nearby address.' },
        { label: 'Building staff', icon: DoorOpen, note: 'A concierge or building staff let guests in.' },
    ];

    const HIGHLIGHTS: { label: string; icon: any; phrase: string }[] = [
        { label: 'Peaceful', icon: Feather, phrase: 'a peaceful retreat' },
        { label: 'Unique', icon: Sparkles, phrase: 'a truly unique stay' },
        { label: 'Family-friendly', icon: Users, phrase: 'perfect for families' },
        { label: 'Stylish', icon: Gem, phrase: 'a stylish space' },
        { label: 'Central', icon: MapPin, phrase: 'in a central location' },
        { label: 'Spacious', icon: Maximize2, phrase: 'with plenty of space' },
    ];

    // Hosts absorb this fee — guests always pay exactly the nightly rate the
    // host sets, with no extra charge added at checkout.
    const HOST_FEE_PERCENT = DEFAULT_COMMISSION_PERCENT;


    // The address, collected on step 3 of the wizard. `flat` and `propertyName`
    // are no longer given their own boxes (they were only on the removed landing
    // modal) but are kept here so buildStreetAddress on save keeps its shape — a
    // host who has a flat or a house name folds it into the street line.
    const [flat, setFlat] = useState('');
    const [propertyName] = useState('');
    const [street, setStreet] = useState('');
    const [postcode, setPostcode] = useState('');

    // There used to be a `locality` box as well as the Region box on step 3,
    // both holding the county. Picking a search result filled both, so the
    // county appeared twice. One field now — `state` — shown on both screens.

    const router = useRouter();
    const searchParams = useSearchParams();
    const supabase = createClientComponentClient();
    const [draftId, setDraftId] = useState<string | null>(null);
    const [savingDraft, setSavingDraft] = useState(false);
    // Set when this draft was copied from an existing listing (?copied=<title>),
    // so the wizard can say so and the host only changes what's different.
    const copiedFrom = searchParams?.get('copied') || null;
    // The host's own listings, offered on the first step as "copy an existing
    // one" — so someone with a row of near-identical places doesn't re-enter
    // everything. Loaded once, below.
    const [myListings, setMyListings] = useState<{ id: string; title: string }[]>([]);
    const [copying, setCopying] = useState(false);

    // An account with no first and last name is asked for them before anything
    // else in this wizard (components/auth/FinishSignUpGate) — never as a step
    // of the wizard itself. A no-op for a named account.
    const signedInId = session?.user?.id || null;
    useEffect(() => {
        if (signedInId) requireName();
    }, [signedInId]);

    useEffect(() => {
        const checkUser = async () => {
            const { data: { session } } = await supabase.auth.getSession();
            setSession(session);
            if (session?.user) {
                setUserName(session.user.user_metadata?.name || session.user.email?.split('@')[0] || 'Host');
                // The host's own listings, newest first, to offer "copy an
                // existing one" on the first step. Titled ones first so the list
                // reads well; a blank-titled draft still copies fine.
                const { data: mine } = await supabase
                    .from('listings')
                    .select('id, title, created_at')
                    .eq('host_id', session.user.id)
                    .order('created_at', { ascending: false })
                    .limit(20);
                setMyListings((mine || []).map((l: any) => ({ id: l.id, title: (l.title || '').trim() })));
            }

            const resumeId = searchParams?.get('draft');
            if (resumeId && session?.user) {
                const { data: draft } = await supabase
                    // listing_private: the owner's view — the sensitive columns
                    // (street_address, coords, ical_token, commission_rate) are
                    // revoked from the base table for the browser role and only
                    // returned here, for your own listings.
                    .from('listing_private')
                    .select('*')
                    .eq('id', resumeId)
                    .eq('host_id', session.user.id)
                    .single();

                if (draft) {
                    setDraftId(draft.id);
                    setTitle(draft.title || '');
                    setDescription(draft.description || '');
                    setPrice(draft.price_per_night ? String(draft.price_per_night) : '');
                    setPropertyType(draft.property_type || '');
                    setPrivacyType(draft.privacy_type || 'Entire place');
                    setCheckInMethod(draft.check_in_method || '');
                    setCheckInTime(timeInputValue(draft.check_in_time) || '15:00');
                    setCheckInEndTime(timeInputValue(draft.check_in_end_time));
                    setCheckOutTime(timeInputValue(draft.check_out_time) || '11:00');
                    setLatitude(draft.latitude ?? null);
                    setLongitude(draft.longitude ?? null);
                    setGuests(draft.max_guests || 1);
                    setBedrooms(draft.bedrooms ?? 1);
                    setBeds(draft.beds ?? 1);
                    setBathrooms(draft.bathrooms ?? 1);
                    {
                        const saved: string[] = draft.amenities || [];
                        const ALARMS: Record<string, string> = { 'Smoke alarm': 'smoke_alarm', 'Carbon monoxide alarm': 'co_alarm' };
                        setAmenities(saved.filter((a) => a !== PETS_AMENITY && !ALARMS[a]));
                        setPetsAllowed(saved.indexOf(PETS_AMENITY) !== -1);
                        setMaxPets(clampMaxPets(draft.max_pets));
                        const gs: GuestSafety = {};
                        const stored = (draft.guest_safety || {}) as GuestSafety;
                        for (const k of ['smoke_alarm', 'co_alarm', 'security_camera']) if (stored[k]) gs[k] = stored[k];
                        for (const [name, key] of Object.entries(ALARMS)) if (saved.indexOf(name) !== -1) gs[key] = { yes: true };
                        setSafety(gs);
                        setPoolAccess(cleanPoolAccess(draft.pool_access));
                        setPoolSetting(cleanPoolSetting(draft.pool_setting));
                    }
                    // This used to be setCity(location.split(',')[0]) and
                    // setState(location) — the whole string into the region
                    // box. Saving the draft again then folded the entire
                    // address back into itself, one comma at a time.
                    const place = splitLocation(draft.location);
                    setCity(place.town);
                    setStreet(draft.street_address || '');
                    setPostcode(draft.postcode || '');
                    setNewListingPromo(draft.new_listing_promo ?? true);
                    setLastMinuteDiscount(draft.last_minute_discount ?? false);
                    setWeeklyDiscount(draft.weekly_discount ?? false);
                    setMonthlyDiscount(draft.monthly_discount ?? false);
                    // The photos, saved cover-first — so the cover is index 0.
                    setPhotos(((draft.images || []) as string[]).filter(Boolean).map((path) => ({ path, url: getImageUrl(path) })));
                    setCoverIndex(0);
                    // The step they were on, so they pick up where they left off.
                    // On the same device that is remembered in localStorage. On
                    // ANOTHER device (or after clearing the browser) there is no
                    // local step, so derive it from what they have already saved
                    // — the first step still missing something required — rather
                    // than dropping them back at step 1. Short of the five photos
                    // the wizard asks for, that is the photos step.
                    let derived = firstProblemIn(listingFromRow(draft))?.step ?? TOTAL_STEPS;
                    const photoCount = ((draft.images || []) as string[]).filter(Boolean).length;
                    if (photoCount < NEW_LISTING_MIN_PHOTOS && derived > PHOTOS_STEP) derived = PHOTOS_STEP;
                    let resumeStep = derived;
                    try {
                        const saved = Number(window.localStorage.getItem('gg.addhome.step.' + draft.id));
                        if (saved >= 1 && saved <= TOTAL_STEPS) resumeStep = saved;
                    } catch { /* storage unavailable — use the derived step */ }
                    setStep(Math.min(Math.max(resumeStep, 1), TOTAL_STEPS));
                    setShowListingForm(true);
                }
            }

            setLoading(false);
        };

        checkUser();
    }, [supabase]);

    // Whether this host has already agreed to the current Host Agreement — the
    // listing-review tick shows only when this is false. Keyed on the session so
    // it is (re)fetched the moment they sign in, including a FRESH host who makes
    // their account on the sign-up screens above without a page reload. The fetch
    // used to live in the mount-only checkUser above, where it ran while still
    // signed out, saw no session, and left termsOnRecord null — so the Host
    // Agreement tick never rendered and Publish was walled ("Please agree to the
    // Host Agreement") with no tick on screen to satisfy it.
    useEffect(() => {
        if (!session?.user) return;
        let cancelled = false;
        fetch('/api/host/terms')
            .then((r) => r.json())
            .then((b) => { if (!cancelled) setTermsOnRecord(!!(b && b.agreed)); })
            .catch(() => { if (!cancelled) setTermsOnRecord(false); });
        return () => { cancelled = true; };
    }, [session]);

    // The listing's content in the shape of a listings row — ONE builder for the
    // draft save, the autosave and the submit, so they can never save different
    // things. Photos go cover-first. Never a status: a browser may create a draft
    // but may not change a status (20260829020000); the server does that.
    const draftFields = () => ({
        title: title.trim(),
        description,
        location: listingLocation(city),
        street_address: buildStreetAddress(flat, propertyName, street) || null,
        postcode: postcode.trim() ? tidyPostcode(postcode) : null,
        price_per_night: price ? Number(price) : 0,
        max_guests: guests,
        images: photos.length
            ? [photos[coverIndex] || photos[0], ...photos.filter((_, i) => i !== coverIndex)].filter(Boolean).map((p) => p.path)
            : [],
        property_type: propertyType,
        privacy_type: privacyType,
        bedrooms,
        beds,
        bathrooms,
        amenities: allAmenities,
        check_in_method: checkInMethod || null,
        check_in_time: checkInTime || '15:00',
        check_in_end_time: checkInEndTime || null,
        check_out_time: checkOutTime || '11:00',
        latitude,
        longitude,
        new_listing_promo: newListingPromo,
        last_minute_discount: lastMinuteDiscount,
        weekly_discount: weeklyDiscount,
        monthly_discount: monthlyDiscount,
    });

    // Write the draft: create it the first time, update it after. The update is
    // held to rows still in 'draft', so a listing already submitted for review is
    // never overwritten from an old tab. Returns the draft id, or null on failure.
    const draftIdRef = useRef<string | null>(null);
    draftIdRef.current = draftId;
    // One write at a time. Without this, a slow first save (the INSERT) still
    // in flight when the next autosave fires would insert a second draft.
    const writeLock = useRef<Promise<unknown>>(Promise.resolve());
    const writeDraft = (): Promise<string | null> => {
        const run = writeLock.current.then(() => writeDraftNow(), () => writeDraftNow());
        writeLock.current = run;
        return run;
    };
    // The pets maximum, the safety answers and the pool's two answers aren't
    // columns the browser may write; they go through /api/listings/save, as the
    // editor's cards do.
    const saveExtras = async (id: string): Promise<string | null> => {
        try {
            const res = await fetch('/api/listings/save', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ listingId: id, patch: { amenities: allAmenities, max_pets: petsAllowed ? maxPets : null, guest_safety: safety, ...cleanPoolDetails(allAmenities, poolAccess, poolSetting) } }),
            });
            const body = await res.json().catch(() => ({}));
            return body && body.ok ? null : (body && body.error) || 'Could not save the pets and safety details.';
        } catch { return 'Could not save the pets and safety details.'; }
    };
    const writeDraftNow = async (): Promise<string | null> => {
        const uid = session?.user?.id;
        if (!uid) return null;
        const fields = draftFields();
        if (draftIdRef.current) {
            const { error } = await supabase.from('listings').update(fields).eq('id', draftIdRef.current).eq('status', 'draft');
            if (error) return null;
            await saveExtras(draftIdRef.current);
            return draftIdRef.current;
        }
        const { data, error } = await supabase.from('listings').insert({ host_id: uid, status: 'draft', ...fields }).select('id').single();
        if (error || !data?.id) return null;
        draftIdRef.current = data.id;
        setDraftId(data.id);
        await saveExtras(data.id);
        // Put the draft in the address bar, so a refresh or a reopened tab
        // resumes this draft rather than starting a blank one.
        router.replace('/addhome?draft=' + encodeURIComponent(data.id), { scroll: false });
        return data.id;
    };

    const saveDraft = async () => {
        setSavingDraft(true);
        const id = await writeDraft();
        setSavingDraft(false);
        if (!id) {
            toast.error('We couldn\u2019t save your progress. Check your connection and try again.', { theme: 'colored' });
            return;
        }
        toast.success('Saved — you can finish this listing later from your dashboard.', { theme: 'colored' });
        router.push('/dashboard');
    };

    // Copy one of the host's own listings into a new draft and open it here —
    // the same path the dashboard "Duplicate" button takes (/api/listings/
    // duplicate makes an ordinary draft; we reload the wizard onto it).
    const duplicateFrom = async (sourceId: string) => {
        if (copying) return;
        setCopying(true);
        try {
            const res = await fetch('/api/listings/duplicate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ listingId: sourceId }),
            });
            const data = await res.json().catch(() => ({}));
            if (!data || !data.ok || !data.draftId) {
                toast.error((data && data.error) || 'Could not copy that listing.', { theme: 'colored' });
                setCopying(false);
                return;
            }
            const copied = data.sourceTitle || '';
            window.location.href = '/addhome?draft=' + encodeURIComponent(data.draftId) + '&copied=' + encodeURIComponent(copied || '1');
        } catch {
            toast.error('Something went wrong.', { theme: 'colored' });
            setCopying(false);
        }
    };

    // AUTOSAVE. A second and a half after the host stops changing anything, the
    // draft is written — so closing the tab, a flat battery or a refresh loses
    // nothing. Starts once they've picked a property type (before that there is
    // nothing worth a row). The step is remembered in this browser so a resume
    // lands where they were.
    const snapshot = JSON.stringify(draftFields());
    const dirty = useRef(false);
    useEffect(() => {
        if (!session?.user || !showListingForm || !propertyType || submitting) return;
        dirty.current = true;
        const t = setTimeout(async () => {
            setAutosave('saving');
            const id = await writeDraft();
            dirty.current = false;
            setAutosave(id ? 'saved' : 'error');
        }, 1500);
        return () => clearTimeout(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [snapshot, session, showListingForm, submitting]);

    useEffect(() => {
        if (!draftId) return;
        try { window.localStorage.setItem('gg.addhome.step.' + draftId, String(step)); } catch { /* ignore */ }
    }, [draftId, step]);

    // Every Next and Back opens the new step scrolled to the top of the page.
    useEffect(() => { try { window.scrollTo({ top: 0, behavior: 'auto' }); } catch { /* ignore */ } }, [step]);

    // Make the browser/phone Back gesture step back through the wizard instead
    // of leaving it in one jump. We keep one spare history entry on top; a Back
    // press pops it, we step back a page and push the spare again, so the depth
    // never grows. On the first step there is nothing before it, so Back leaves
    // for the dashboard — the same place the in-wizard Back button sends step 1.
    // It always reads the live step, so it coexists with Next/Back (which only
    // move the step, not history). Resume lands on a step with the spare in
    // place, so Back works there too.
    const stepRef = useRef(step);
    stepRef.current = step;
    useEffect(() => {
        const onPop = () => {
            if (stepRef.current > 1) {
                const next = stepRef.current - 1;
                setStep(next);
                setFormError('');
                setAgreementError(false);
                // Keep a spare only while still mid-wizard, so the next Back
                // steps again. Arriving at the first step we leave no spare, so
                // one more Back leaves the wizard on its own — we never fire a
                // navigation inside popstate (the App Router drops those).
                if (next > 1) window.history.pushState({ ggWizardStep: true }, '');
            }
        };
        window.history.pushState({ ggWizardStep: true }, '');
        window.addEventListener('popstate', onPop);
        return () => window.removeEventListener('popstate', onPop);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Warn before leaving only while a change is genuinely unsaved.
    useEffect(() => {
        const warn = (e: BeforeUnloadEvent) => {
            if (dirty.current || autosave === 'saving' || processingPhotosRef.current) {
                e.preventDefault();
                e.returnValue = '';
            }
        };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [autosave]);

    const processingPhotosRef = useRef(false);
    const [processingPhotos, setProcessingPhotos] = useState(false);

    const handlePhotosChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = Array.from(e.target.files || []);
        e.target.value = '';
        if (!files.length) return;

        // Photos straight off a phone are far too big to upload, and iPhones
        // often hand over HEIC. Shrinking and re-encoding here means the
        // guest never sees a size error.
        setProcessingPhotos(true);
        processingPhotosRef.current = true;
        setFormError('');

        // Each photo is shrunk, then uploaded straight away, so it is saved with
        // the draft from this moment on.
        // iPhones hand over HEIC, which only Safari/iOS can decode — Chrome,
        // Firefox and Android can't, so compressImage throws on them. Name that
        // plainly instead of the generic "couldn't be read".
        const isHeic = (f: File) => /\.(heic|heif)$/i.test(f.name) || /(heic|heif)/i.test(f.type);

        // A HOST PICKED A ZIP OF PHOTOS. Open it here and feed the images inside
        // through the same pipeline as everything else; the archive itself is
        // never uploaded. A zip we can't open, or one with no photos in it, gets
        // a plain message that says what to do instead — the old path just said
        // "couldn't be read" (a real host hit exactly this, 14 Nov 2026). See
        // lib/photoZip.
        let zipMessage = '';
        const toProcess: File[] = [];
        for (const file of files) {
            if (!isZipFile(file)) { toProcess.push(file); continue; }
            const { files: fromZip, problem } = await extractImagesFromZip(file);
            toProcess.push(...fromZip);
            if (!fromZip.length) {
                zipMessage = problem === 'no-images'
                    ? '“' + file.name + '” didn’t contain any photos we could read. Add your photos as JPEGs or PNGs.'
                    : 'We couldn’t open “' + file.name + '”. Unzip it on your device and add the photos — you can select them all at once.';
                logPhotoIssue('zip could not be used: ' + (problem || 'unknown'), file, null);
            }
        }

        let tooSmall = 0;
        let heicUnreadable = 0;
        for (const file of toProcess) {
            // Refuse a photo that is too small to look sharp before it is
            // compressed or uploaded (lib/photoRules). The floor is now the
            // lenient one \u2014 only genuinely tiny images are blocked. A size we
            // can't read (0 \u00d7 0) is let through rather than blocked on a
            // reader quirk, but it is logged so we can see read failures.
            const size = await readImageDimensions(file);
            if (size.width && size.height) {
                const problem = tinyImageProblem(size.width, size.height);
                if (problem) {
                    tooSmall += 1;
                    setFormError(problem);
                    logPhotoIssue('rejected: too small', file, size);
                    continue;
                }
            } else {
                // Could not read the dimensions \u2014 the host is not blocked, but
                // this is exactly the "stuck at the photos step" signal to catch.
                logPhotoIssue('could not read dimensions', file, size);
            }
            let ready: File;
            try {
                ready = await compressImage(file);
            } catch (err) {
                // A HEIC that reached here is one this browser can't decode (on
                // an iPhone it would have converted fine). Say so, rather than
                // the blank "couldn't be read".
                if (isHeic(file)) heicUnreadable += 1;
                else setFormError('One of those photos couldn\u2019t be read. Try a different one.');
                logPhotoIssue(isHeic(file) ? 'could not read: HEIC not decodable in this browser' : 'could not read: compress failed', file, size, err);
                continue;
            }
            const path = Date.now() + '_' + generateRandomNumber();
            const { data: up, error: upErr } = await supabase.storage.from(Env.S3_BUCKET).upload(path, ready);
            if (upErr || !up?.path) {
                // Storage speaks in routes and buckets ("Route POST:/object/… not
                // found"); the host needs to know only that this one didn't go.
                console.error('[addhome] photo upload failed', upErr);
                setFormError('A photo didn\u2019t upload. Check your connection and add it again.');
                continue;
            }
            const saved = up.path;
            setPhotos((prev) => [...prev, { path: saved, url: getImageUrl(saved) }]);
        }

        // One combined line when several were too small, rather than flashing
        // each in turn — the single-photo case keeps its exact message above,
        // which names the sizes. No fixed pixel count here: it must not contradict
        // tinyImageProblem's actual floor (it used to claim 1024 × 683, which is
        // not the floor the wizard enforces).
        if (tooSmall > 1) {
            setFormError(tooSmall + ' of those images were too small to use and weren’t added — add larger photos (the original, not a thumbnail copy).');
        }

        // HEIC takes precedence in the message, because the fix is different:
        // not a different photo, but a different device or format.
        if (heicUnreadable > 0) {
            setFormError(heicUnreadable === 1
                ? 'That looks like an iPhone photo (HEIC) this browser can’t open. Add it from your phone, or save it as a JPEG first.'
                : heicUnreadable + ' of those are iPhone photos (HEIC) this browser can’t open. Add them from your phone, or save them as JPEG first.');
        }

        // A whole archive that opened to nothing is the most surprising outcome,
        // and the clearest thing to act on, so it has the last word.
        if (zipMessage) setFormError(zipMessage);

        setProcessingPhotos(false);
        processingPhotosRef.current = false;
    };

    const removePhoto = (index: number) => {
        setPhotos((prev) => prev.filter((_, i) => i !== index));
        setCoverIndex((prev) => {
            if (index === prev) return 0;
            if (index < prev) return prev - 1;
            return prev;
        });
    };

    const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
    const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

    const reorderPhotos = (fromIndex: number, toIndex: number) => {
        if (fromIndex === toIndex) return;
        setPhotos((prev) => {
            const next = [...prev];
            const [moved] = next.splice(fromIndex, 1);
            next.splice(toIndex, 0, moved);
            return next;
        });
        // Keep the cover photo pointing at the same actual photo after reordering.
        setCoverIndex((prev) => {
            if (prev === fromIndex) return toIndex;
            if (fromIndex < prev && toIndex >= prev) return prev - 1;
            if (fromIndex > prev && toIndex <= prev) return prev + 1;
            return prev;
        });
    };

    // This form's state, in the shape lib/listingRules.ts reads. Built in one
    // place so the step gating and the Publish button cannot end up asking
    // slightly different questions of it — which is how the two copies of
    // these rules drifted apart in the first place.
    //
    // Saving a draft is held to none of it — a half-finished draft is the point
    // of Save & finish later. This is only what a listing needs to go live.
    const asListing = () => ({
        propertyType: propertyType,
        flat: flat,
        propertyName: propertyName,
        street: street,
        city: city,
        region: DEFAULT_REGION,
        postcode: postcode,
        photoCount: photos.length,
        title: title,
        description: description,
        price: price,
        amenities: allAmenities,
        checkInMethod: checkInMethod,
    });

    // What is still missing at a given step, or null if that step is done.
    const problemAtStep = (n: number): string | null => ruleAtStep(asListing(), n);

    // The first thing missing anywhere, with the step it belongs to.
    const firstPublishProblem = (): { step: number; message: string } | null =>
        firstProblemIn(asListing());

    const handleListingSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setFormError('');

        const problem = firstPublishProblem();
        if (problem) {
            setFormError(problem.message);
            setStep(problem.step);
            return;
        }

        // A new listing needs at least five photos to go live (the Airbnb bar).
        // The server enforces it too; this is the friendlier, in-flow version so a
        // host isn't bounced by the API. Step 6 is the photos step.
        if (photos.length < NEW_LISTING_MIN_PHOTOS) {
            setFormError(`Please add at least ${NEW_LISTING_MIN_PHOTOS} photos of your place before publishing — you have ${photos.length}.`);
            setStep(6);
            return;
        }

        // The terms, before anything is submitted — the same rule the server
        // enforces (lib/hostTerms). Only asked of a host with no current
        // agreement on record. Publish stays clickable: instead of grey-ing
        // the button, pressing it with the box unticked highlights the box and
        // says what to do, the way Airbnb surfaces a missed agreement.
        if (termsOnRecord !== true) {
            const termsMsg = agreementProblem('host', null, versionForTick('host', termsTicked));
            if (termsMsg) {
                setFormError('Tick the Host Agreement to publish.');
                setAgreementError(true);
                requestAnimationFrame(() => agreementRef.current?.scrollIntoView({ block: 'center' }));
                return;
            }
        }

        setSubmitting(true);

        try {
            const user = await supabase.auth.getUser();
            if (!user.data.user) {
                const msg = 'You need to be signed in to publish a listing.';
                toast.error(msg, { theme: 'colored' });
                setFormError(msg);
                return;
            }

            // Photos are already uploaded (each one as it was added), so the
            // content is written as it stands — WITHOUT a status. Publishing is
            // not something the browser may do (20260829020000); the row is
            // saved as a draft and handed to /api/listings/publish, the one place
            // allowed to submit it. A draft that fails to submit is still saved.
            const fields = draftFields();

            // Let any autosave still in flight land first, so this write is
            // the last word and the draft id is settled.
            await writeLock.current.catch(() => null);
            const currentDraftId = draftIdRef.current;
            const { data: saved, error: listingErr } = currentDraftId
                ? await supabase.from('listings').update(fields).eq('id', currentDraftId).select('id').single()
                : await supabase.from('listings').insert({ host_id: user.data.user.id, ...fields }).select('id').single();

            if (listingErr) {
                toast.error(listingErr.message, { theme: 'colored' });
                setFormError(`Could not save listing: ${listingErr.message}`);
                return;
            }

            const listingId = saved?.id || currentDraftId;

            const extrasProblem = await saveExtras(listingId);
            if (extrasProblem) {
                toast.error(extrasProblem, { theme: 'colored' });
                setFormError(extrasProblem);
                return;
            }

            const publishRes = await fetch('/api/listings/publish', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ listingId, termsVersion: termsOnRecord === true ? undefined : versionForTick('host', termsTicked) }),
            });
            const publishBody = await publishRes.json().catch(() => ({}));

            if (!publishRes.ok || !publishBody.ok) {
                const msg = (publishBody && publishBody.error)
                    || 'Your listing was saved as a draft but could not be published. Please try again.';
                // The server has no agreement on record (or the terms changed
                // since this page loaded): show the agree box.
                // No first and last name on the account: ask for it, then they
                // press publish again.
                if (publishBody && publishBody.needsName) {
                    const named = await requireName();
                    setFormError(named ? 'Thanks — now press publish again.' : msg);
                    return;
                }
                if (publishBody && publishBody.needsTerms) {
                    setTermsOnRecord(false);
                    setTermsTicked(false);
                    setFormError(msg);
                    return;
                }
                // Contact details caught on the server: send the host to the
                // title/description step with the message (a backstop — the
                // publish gate above usually catches it first).
                if (publishBody && publishBody.contactField) {
                    setStep(7);
                    setFormError(msg);
                    return;
                }
                toast.error(msg, { theme: 'colored' });
                setFormError(msg);
                return;
            }

            router.push('/dashboard?success=Home added successfully!');
        } catch (err: any) {
            const msg = err?.message || 'Something went wrong publishing your listing. Please try again.';
            toast.error(msg, { theme: 'colored' });
            setFormError(msg);
        } finally {
            setSubmitting(false);
        }
    };

    if (loading) {
        return (
            <div className="flex flex-col items-center justify-center min-h-[80vh] space-y-4">
                <Logo />
                <p className="text-lg font-medium text-slate-600 animate-pulse">
                    Please wait while we load Galloway Getaways for you...
                </p>
            </div>
        );
    }

    if (!session) {
        // The shared first step every sign-up now opens on: email, a 6-digit
        // code, signed in. It replaced a narrow "Create account / Log in" card
        // asking for a name and a password twice. The name is asked inside the
        // step only when the account has none; a password still works for an
        // account that has one.
        return (
            <EmailFirstStep
                eyebrow="List your place"
                intro="Sign in or create your free host account. You only pay a commission when you get a booking."
                exitHref="/business"
                // No Guest Terms during the host sign-up — the only agreement
                // here is the Host Agreement, ticked on the final step. Guest
                // Terms are agreed at a first booking, like every other guest.
                collectGuestTerms={false}
                below={<RecruitFaq audience="host" />}
                onSignedIn={(s) => {
                    // A ?draft= link loads its draft only for a signed-in owner,
                    // on load — so reload to open it now that they are one.
                    if (searchParams?.get('draft')) {
                        window.location.reload();
                        return;
                    }
                    setSession(s);
                    setUserName(s.user.user_metadata?.name || s.user.email?.split('@')[0] || 'Host');
                }}
            />
        );
    }

    if (showListingForm) {
        const goBack = () => {
            setFormError('');
            // Back on the first step leaves the flow. There is no longer a
            // landing screen behind it, so this returns to the dashboard.
            if (step > 1) setStep(step - 1);
            else router.push('/dashboard');
        };

        const goNext = () => {
            setFormError('');
            const problem = step === SAFETY_STEP ? guestSafetyProblem(safety) : problemAtStep(step);
            if (problem) {
                setFormError(problem);
                return;
            }
            setStep(step + 1);
        };

        const toggleAmenity = (name: string) => {
            setAmenities((prev) =>
                prev.includes(name) ? prev.filter((a) => a !== name) : [...prev, name]
            );
        };

        const Counter = ({ label, value, onChange, min = 0 }: { label: string; value: number; onChange: (v: number) => void; min?: number }) => (
            <div className="flex items-center justify-between py-4 border-b">
                <span className="font-medium text-slate-800">{label}</span>
                <div className="flex items-center space-x-4">
                    <button
                        type="button"
                        onClick={() => onChange(Math.max(min, value - 1))}
                        className="w-8 h-8 rounded-full border flex items-center justify-center text-slate-600 hover:border-slate-900 disabled:opacity-30"
                        disabled={value <= min}
                    >
                        <Minus className="w-4 h-4" />
                    </button>
                    <span className="w-6 text-center">{value}</span>
                    <button
                        type="button"
                        onClick={() => onChange(value + 1)}
                        className="w-8 h-8 rounded-full border flex items-center justify-center text-slate-600 hover:border-slate-900"
                    >
                        <Plus className="w-4 h-4" />
                    </button>
                </div>
            </div>
        );

        return (
            <div className="max-w-3xl mx-auto px-6 py-10 w-full">
                {/* On a phone, Back sits top-left in a bar that stays put as the
                    page scrolls, as on Airbnb; Next stays at the foot. Two hosts
                    missed Back at the bottom left. From sm up Back stays at the
                    foot beside Next, so it is only ever in one place. */}
                <div className="sm:hidden sticky top-0 z-30 -mx-6 -mt-10 mb-6 flex h-14 items-center border-b border-slate-100 bg-white px-3">
                    <button
                        type="button"
                        onClick={goBack}
                        className="inline-flex items-center gap-1 rounded-full px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-100 transition"
                    >
                        <ChevronLeftIcon className="w-5 h-5" /> Back
                    </button>
                    {/* Save sits top-right on a phone, Airbnb's "Save & exit",
                        and leaves the brand row below so it is in one place. */}
                    <button
                        onClick={saveDraft}
                        disabled={savingDraft}
                        className="ml-auto px-3 text-sm font-semibold underline text-slate-600 hover:text-black disabled:opacity-50"
                    >
                        {savingDraft ? 'Saving...' : 'Save & finish later'}
                    </button>
                </div>
                <div className="flex justify-between items-center mb-6">
                    <h1 className="text-2xl font-extrabold text-emerald-800">Galloway Getaways</h1>
                    <div className="flex items-center gap-4">
                        {/* Autosave status, quiet, as on Airbnb. */}
                        {autosave !== 'idle' && (
                            <span className={'hidden sm:inline text-xs ' + (autosave === 'error' ? 'text-rose-600' : 'text-slate-400')} aria-live="polite">
                                {autosave === 'saving' ? 'Saving\u2026' : autosave === 'saved' ? 'Saved' : 'Not saved \u2014 check your connection'}
                            </span>
                        )}
                        <button
                            onClick={saveDraft}
                            disabled={savingDraft}
                            className="hidden sm:inline text-sm font-semibold underline text-slate-600 hover:text-black disabled:opacity-50"
                        >
                            {savingDraft ? 'Saving...' : 'Save & finish later'}
                        </button>
                        <button
                            onClick={() => router.push('/dashboard')}
                            className="text-sm font-semibold underline text-slate-600 hover:text-black"
                        >
                            Back to dashboard
                        </button>
                    </div>
                </div>

                {/* Back at the top-left on desktop, to match the hotel wizard
                    (a phone has the sticky Back bar above). Next stays at the
                    foot, bottom-right. */}
                <button
                    type="button"
                    onClick={goBack}
                    className="hidden sm:inline-flex items-center gap-1 mb-4 text-sm font-semibold text-slate-700 hover:text-black"
                >
                    <ChevronLeftIcon className="w-4 h-4" /> Back
                </button>

                {/* Progress bar */}
                <div className="flex space-x-1 mb-10">
                    {Array.from({ length: TOTAL_STEPS }).map((_, i) => (
                        <div
                            key={i}
                            className={`h-1.5 flex-1 rounded-full ${i < step ? 'bg-emerald-700' : 'bg-slate-200'}`}
                        />
                    ))}
                </div>

                {/* Copied from an existing listing: say so, so the host knows
                    everything but the title, photos and price came across. */}
                {copiedFrom && (
                    <div className="mb-8 rounded-2xl border border-emerald-200 bg-emerald-50 p-4">
                        <p className="font-semibold text-emerald-900">
                            Copied{copiedFrom !== '1' ? ` from “${copiedFrom}”` : ' from your listing'}.
                        </p>
                        <p className="mt-1 text-sm text-emerald-900/80">
                            Everything carried across except the title, photos and price — just change what’s different for this place.
                        </p>
                    </div>
                )}

                {/* Step 1: Property type */}
                {step === 1 && (
                    <div>
                        {/* Start from an existing listing — for a host with a row
                            of near-identical places (pods, cabins). A fresh start
                            only: hidden once they're resuming or already copying. */}
                        {!draftId && !copiedFrom && myListings.length > 0 && (
                            <div className="mb-8 rounded-2xl border border-slate-200 bg-slate-50 p-5">
                                <h3 className="font-bold text-slate-900">Have a place like this already?</h3>
                                <p className="mt-1 mb-3 text-sm text-slate-600">
                                    Copy one of your listings and we’ll carry over everything but the title, photos and price.
                                </p>
                                <div className="flex flex-wrap gap-2">
                                    {myListings.map((l) => (
                                        <button key={l.id} type="button" disabled={copying} onClick={() => duplicateFrom(l.id)}
                                            className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 bg-white px-3.5 py-2 text-sm font-semibold text-slate-700 hover:border-slate-400 disabled:opacity-50">
                                            <Copy className="h-3.5 w-3.5" /> {l.title || 'Untitled listing'}
                                        </button>
                                    ))}
                                </div>
                                <p className="mt-3 text-xs text-slate-400">Or start fresh below.</p>
                            </div>
                        )}
                        <h2 className="text-3xl font-extrabold text-slate-900 mb-2">Which of these best describes your place?</h2>
                        <p className="text-slate-600 mb-8">Pick the closest match — you can fine-tune details later.</p>
                        <PropertyTypePicker
                            value={propertyType}
                            onChange={(name) => {
                                setPropertyType(name);
                                setHomeCategories([name]);
                            }}
                        />
                    </div>
                )}

                {/* Step 2: Privacy type */}
                {step === 2 && (
                    <div>
                        <h2 className="text-3xl font-extrabold text-slate-900 mb-2">What will guests have?</h2>
                        <p className="text-slate-600 mb-8">Choose how much of the place guests get.</p>
                        <div className="space-y-4">
                            {['Entire place', 'A private room', 'A shared room'].map((option) => (
                                <button
                                    key={option}
                                    type="button"
                                    onClick={() => setPrivacyType(option)}
                                    className={`w-full p-5 rounded-2xl border-2 text-left transition flex items-center justify-between ${privacyType === option ? 'border-slate-900 bg-slate-50' : 'border-slate-200 hover:border-slate-400'}`}
                                >
                                    <span className="font-semibold text-slate-900">{option}</span>
                                    {privacyType === option && <Check className="w-5 h-5 text-slate-900" />}
                                </button>
                            ))}
                        </div>
                    </div>
                )}

                {/* Step 3: Location */}
                {step === 3 && (
                    <div>
                        <h2 className="text-3xl font-extrabold text-slate-900 mb-2">Your location</h2>
                        {/* The address is typed here — there is no lookup on this
                            flow any more (the postcode/street search landing screen
                            was cut in #122 when the wizard moved to open on the
                            property-type step; coordinates are geocoded from the
                            postcode server-side on save). So the copy asks for the
                            address rather than claiming to have "found" it. */}
                        <p className="text-slate-600 mb-8">
                            Where is your place? Guests only ever see the town and region.
                        </p>
                        <div className="space-y-4">
                            {/* A boat, van, tent, yurt or pod has no flat or floor —
                                its pitch, berth or site name is the line below. */}
                            {!isSiteType(propertyType) && (
                            <div>
                                <label className="text-xs text-slate-500 font-semibold uppercase">Flat, floor or building <span className="normal-case text-slate-400 font-normal">(if applicable)</span></label>
                                <input type="text" value={flat} onChange={(e) => setFlat(e.target.value)} placeholder="e.g. Flat 2, or The Old Coach House" className="w-full p-3 border rounded-xl mt-1" />
                            </div>
                            )}
                            <div>
                                {/* A boat, campervan, tent, yurt or pod has no street: the
                                    pitch, berth or site name fills this line instead, and
                                    with the postcode that is the whole address. */}
                                <label className="text-xs text-slate-500 font-semibold uppercase">{addressLineLabel(propertyType).label}</label>
                                <input type="text" value={street} onChange={(e) => setStreet(e.target.value)} placeholder={addressLineLabel(propertyType).placeholder} className="w-full p-3 border rounded-xl mt-1" />
                                {addressLineLabel(propertyType).hint && (
                                    <p className="mt-1 text-xs text-slate-500">{addressLineLabel(propertyType).hint}</p>
                                )}
                            </div>
                            <div>
                                <label className="text-xs text-slate-500 font-semibold uppercase">Town / city</label>
                                <input type="text" value={city} onChange={(e) => setCity(e.target.value)} className="w-full p-3 border rounded-xl mt-1" required />
                                {/* The post town is not always the nearest town — see lib/townNudge. */}
                                <TownNudgeNote town={city} postcode={postcode} onUse={setCity} />
                            </div>
                            {/* No Country box: every listing is in the UK. Nothing stored
                                it, and the listing page states GB itself. */}
                            <div>
                                <label className="text-xs text-slate-500 font-semibold uppercase">Postcode</label>
                                <input type="text" value={postcode} onChange={(e) => setPostcode(e.target.value)} className="w-full p-3 border rounded-xl mt-1" required />
                            </div>
                        </div>
                    </div>
                )}

                {/* Step 4: Capacity */}
                {step === 4 && (
                    <div>
                        <h2 className="text-3xl font-extrabold text-slate-900 mb-2">Share some basics about your place</h2>
                        <p className="text-slate-600 mb-8">You'll add more details later. For now, let's cover the essentials.</p>
                        <div>
                            <Counter label="Guests" value={guests} onChange={setGuests} min={1} />
                            <Counter label="Bedrooms" value={bedrooms} onChange={setBedrooms} min={0} />
                            <Counter label="Beds" value={beds} onChange={setBeds} min={1} />
                            <Counter label="Bathrooms" value={bathrooms} onChange={setBathrooms} min={0.5} />
                        </div>

                        <div className="mt-10 pt-8 border-t">
                            <h3 className="text-xl font-bold text-slate-900 mb-1">How will guests get in?</h3>
                            <p className="text-slate-600 text-sm mb-5">
                                Guests see this before they book. You&apos;ll send the actual codes and key
                                details privately once a booking is confirmed.
                            </p>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                {CHECKIN_METHODS.map(({ label, icon: Icon, note }) => {
                                    const selected = checkInMethod === label;
                                    return (
                                        <button
                                            key={label}
                                            type="button"
                                            onClick={() => setCheckInMethod(selected ? '' : label)}
                                            className={`text-left border-2 rounded-2xl p-4 transition ${selected ? 'border-slate-900 bg-slate-50' : 'border-slate-200 hover:border-slate-400'}`}
                                        >
                                            <Icon className="w-5 h-5 text-slate-700 mb-2" />
                                            <div className="font-semibold text-slate-900 text-sm">{label}</div>
                                            <div className="text-xs text-slate-500 mt-0.5">{note}</div>
                                        </button>
                                    );
                                })}
                            </div>

                            <h3 className="text-xl font-bold text-slate-900 mt-10 mb-1">When can they arrive?</h3>
                            <p className="text-slate-600 text-sm mb-5">
                                Guests see these on your listing and in their booking confirmation. You
                                can change them later.
                            </p>
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 max-w-lg">
                                <div>
                                    <label className="text-xs text-slate-500">Check-in from</label>
                                    <input
                                        type="time"
                                        value={checkInTime}
                                        onChange={(e) => setCheckInTime(e.target.value)}
                                        className="w-full p-2.5 border rounded-lg text-sm mt-1"
                                    />
                                </div>
                                <div>
                                    <label className="text-xs text-slate-500">Check-in until</label>
                                    <input
                                        type="time"
                                        value={checkInEndTime}
                                        onChange={(e) => setCheckInEndTime(e.target.value)}
                                        className="w-full p-2.5 border rounded-lg text-sm mt-1"
                                    />
                                    <p className="text-xs text-slate-400 mt-1">Optional.</p>
                                </div>
                                <div>
                                    <label className="text-xs text-slate-500">Checkout by</label>
                                    <input
                                        type="time"
                                        value={checkOutTime}
                                        onChange={(e) => setCheckOutTime(e.target.value)}
                                        className="w-full p-2.5 border rounded-lg text-sm mt-1"
                                    />
                                </div>
                            </div>
                        </div>
                    </div>
                )}

                {/* Step 5: Amenities */}
                {step === 5 && (
                    <div>
                        <h2 className="text-3xl font-extrabold text-slate-900 mb-2">Tell guests what your place offers</h2>
                        <p className="text-slate-600 mb-2">Select all the amenities you provide.</p>
                        <p className="text-sm text-slate-400 mb-8">{allAmenities.length} selected</p>

                        <div className="space-y-8">
                            {AMENITY_CATEGORIES.map(({ category, items }) => (
                                <div key={category}>
                                    <h3 className="font-bold text-slate-900 mb-3">{category}</h3>
                                    <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                                        {items.map(({ name, icon: Icon, note }) => {
                                            const selected = amenities.includes(name);
                                            return (
                                                <button
                                                    key={name}
                                                    type="button"
                                                    onClick={() => toggleAmenity(name)}
                                                    className={`p-4 rounded-2xl border-2 text-left transition relative ${selected ? 'border-slate-900 bg-slate-50' : 'border-slate-200 hover:border-slate-400'}`}
                                                >
                                                    <Icon className="w-5 h-5 mb-3 text-slate-700" />
                                                    <div className="text-sm font-semibold text-slate-900">{name}</div>
                                                    {note && <div className="text-xs text-slate-400 mt-0.5">{note}</div>}
                                                    {selected && <Check className="w-4 h-4 text-slate-900 absolute top-4 right-4" />}
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>
                            ))}
                        </div>

                        {/* The pool's two answers, once Pool is ticked — saved
                            through /api/listings/save with the pets and safety. */}
                        {hasPool(amenities) && (
                            <div className="mt-8">
                                <PoolDetails access={poolAccess} setting={poolSetting}
                                    onChange={(a, st) => { setPoolAccess(a); setPoolSetting(st); }} />
                            </div>
                        )}

                        {/* Pets — saved where the editor's House rules card saves them. */}
                        <div className="mt-10 border-t pt-8">
                            <div className="flex items-center justify-between gap-4">
                                <h3 className="font-bold text-slate-900">Do you allow pets?</h3>
                                <YesNo label="Do you allow pets?" value={petsAllowed} onChange={(v) => { setPetsAllowed(v); if (v && !petsAllowed) setMaxPets(DEFAULT_MAX_PETS); }} />
                            </div>
                            {petsAllowed && (
                                <div className="mt-4 flex items-center justify-between">
                                    <span className="text-slate-700">Maximum number of pets</span>
                                    <div className="flex items-center space-x-4">
                                        <button type="button" aria-label="Fewer pets" disabled={maxPets <= 1} onClick={() => setMaxPets(maxPets - 1)}
                                            className="w-8 h-8 rounded-full border flex items-center justify-center text-slate-600 hover:border-slate-900 disabled:opacity-30"><Minus className="w-4 h-4" /></button>
                                        <span className="w-6 text-center" aria-live="polite">{maxPets}</span>
                                        <button type="button" aria-label="More pets" disabled={maxPets >= MAX_PETS_CAP} onClick={() => setMaxPets(maxPets + 1)}
                                            className="w-8 h-8 rounded-full border flex items-center justify-center text-slate-600 hover:border-slate-900 disabled:opacity-30"><Plus className="w-4 h-4" /></button>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                )}

                {/* Step 6: Photos */}
                {step === 6 && (
                    <div>
                        <h2 className="text-3xl font-extrabold text-slate-900 mb-2">Add photos of your place</h2>
                        <p className="text-sm text-slate-500 mb-8">Add at least {NEW_LISTING_MIN_PHOTOS}. They’re shown cropped to fill, as below — drag to reorder, and star your cover (it leads your listing and your search card).</p>

                        {photos.length > 0 && (
                            <div className="grid grid-cols-2 md:grid-cols-3 gap-4 mb-4">
                                {photos.map((photo, i) => (
                                    <div
                                        key={photo.path}
                                        draggable
                                        onDragStart={() => setDraggedIndex(i)}
                                        onDragEnter={() => {
                                            if (draggedIndex !== null && draggedIndex !== i) setDragOverIndex(i);
                                        }}
                                        onDragOver={(e) => e.preventDefault()}
                                        onDrop={() => {
                                            if (draggedIndex !== null) reorderPhotos(draggedIndex, i);
                                            setDraggedIndex(null);
                                            setDragOverIndex(null);
                                        }}
                                        onDragEnd={() => {
                                            setDraggedIndex(null);
                                            setDragOverIndex(null);
                                        }}
                                        style={{ aspectRatio: GALLERY_CROP_ASPECT }}
                                        className={`relative rounded-2xl overflow-hidden border-2 group cursor-grab active:cursor-grabbing transition ${
                                            i === coverIndex ? 'border-emerald-700' : 'border-slate-200'
                                        } ${dragOverIndex === i ? 'ring-2 ring-slate-900 scale-95' : ''} ${
                                            draggedIndex === i ? 'opacity-40' : ''
                                        }`}
                                    >
                                        <img
                                            src={photo.url}
                                            alt={`Photo ${i + 1}`}
                                            className="w-full h-full object-cover pointer-events-none"
                                        />
                                        <div className="absolute top-2 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-full bg-black/40 text-white text-xs opacity-0 group-hover:opacity-100 transition flex items-center gap-1">
                                            <span>⠿</span> Drag to reorder
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() => setCoverIndex(i)}
                                            title={i === coverIndex ? 'Cover photo' : 'Make cover photo'}
                                            className={`absolute bottom-2 left-2 w-8 h-8 rounded-full flex items-center justify-center text-sm shadow ${i === coverIndex ? 'bg-emerald-700 text-white' : 'bg-white/90 text-slate-600 opacity-0 group-hover:opacity-100 transition'}`}
                                        >
                                            ★
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => removePhoto(i)}
                                            title="Remove photo"
                                            className="absolute bottom-2 right-2 w-8 h-8 rounded-full bg-white/90 text-slate-600 flex items-center justify-center text-sm shadow opacity-0 group-hover:opacity-100 transition"
                                        >
                                            ×
                                        </button>
                                        {i === coverIndex && (
                                            <span className="absolute top-2 left-2 text-xs font-semibold bg-emerald-700 text-white px-2 py-0.5 rounded-full">
                                                Cover photo
                                            </span>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}

                        {/* The search-result card shows the COVER photo only, and
                            crops it squarer than the gallery — so the host sees
                            that one crop too, for the cover alone. */}
                        {photos.length > 0 && photos[coverIndex] && (
                            <div className="mb-4 flex items-center gap-3">
                                <div
                                    className="w-24 flex-none rounded-xl overflow-hidden border border-slate-200 bg-slate-100"
                                    style={{ aspectRatio: CARD_CROP_ASPECT }}
                                >
                                    <img src={photos[coverIndex].url} alt="Search card preview" className="w-full h-full object-cover" />
                                </div>
                                <p className="text-xs text-slate-400">How your cover looks on a search result card.</p>
                            </div>
                        )}

                        <label className="h-32 rounded-2xl border-2 border-dashed border-slate-300 hover:border-slate-400 flex flex-col items-center justify-center cursor-pointer text-slate-500 text-sm">
                            <span className="font-semibold mb-1">+ Add photos</span>
                            <span>{processingPhotos ? 'Uploading your photos\u2026' : 'Straight from your phone, or a .zip of photos'}</span>
                            <input
                                type="file"
                                accept="image/*,.zip,application/zip,application/x-zip-compressed"
                                multiple
                                onChange={handlePhotosChange}
                                className="hidden"
                            />
                        </label>
                    </div>
                )}

                {/* Step 7: Title & description */}
                {step === 7 && (
                    <div className="space-y-6">
                        <div>
                            <h2 className="text-3xl font-extrabold text-slate-900 mb-2">Give your place a title</h2>
                            <input
                                type="text"
                                value={title}
                                onChange={(e) => setTitle(e.target.value)}
                                placeholder="e.g. Cosy coastal retreat near the harbour"
                                // A title is a headline, not a paragraph. Left
                                // uncapped it becomes a wall of text in the page
                                // <h1> and browser tab; 80 is roomy for a real one.
                                maxLength={80}
                                className="w-full p-4 border rounded-xl text-lg"
                            />
                            <ContactNote text={title} label="title" />
                        </div>
                        <div>
                            <h2 className="text-2xl font-extrabold text-slate-900 mb-2">Next, let's describe your house</h2>
                            <p className="text-slate-600 text-sm mb-4">Choose up to 2 highlights — we'll suggest a line for your description.</p>
                            <div className="flex flex-wrap gap-3 mb-4">
                                {HIGHLIGHTS.map(({ label, icon: Icon }) => {
                                    const selected = selectedHighlights.includes(label);
                                    return (
                                        <button
                                            key={label}
                                            type="button"
                                            onClick={() => {
                                                if (selected) {
                                                    setSelectedHighlights(selectedHighlights.filter((h) => h !== label));
                                                } else if (selectedHighlights.length < 2) {
                                                    setSelectedHighlights([...selectedHighlights, label]);
                                                }
                                            }}
                                            className={`flex items-center px-4 py-2.5 rounded-full border-2 text-sm font-semibold transition ${selected ? 'border-slate-900 bg-slate-50' : 'border-slate-200 hover:border-slate-400'}`}
                                        >
                                            <Icon className="w-4 h-4 mr-2" /> {label}
                                        </button>
                                    );
                                })}
                            </div>
                            {selectedHighlights.length > 0 && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        const phrases = HIGHLIGHTS.filter((h) => selectedHighlights.includes(h.label)).map((h) => h.phrase);
                                        const suggestion = `This is ${phrases.join(' and ')}.`;
                                        setDescription((prev) => (prev ? `${prev}\n\n${suggestion}` : suggestion));
                                    }}
                                    className="text-sm font-semibold text-emerald-700 hover:text-emerald-800 mb-4"
                                >
                                    + Add this to my description
                                </button>
                            )}
                            <textarea
                                value={description}
                                onChange={(e) => setDescription(e.target.value)}
                                rows={5}
                                placeholder="What makes your place special?"
                                className="w-full p-4 border rounded-xl"
                            />
                            <ContactNote text={description} label="description" />
                        </div>
                    </div>
                )}

                {/* Step 8: Discounts */}
                {step === 8 && (
                    <div>
                        <h2 className="text-3xl font-extrabold text-slate-900 mb-2">Add discounts</h2>
                        <p className="text-slate-600 mb-8">Help your place stand out to get booked faster and earn your first reviews.</p>
                        <div className="space-y-4">
                            {[
                                { key: 'newListingPromo', percent: '20%', title: 'New listing promotion', note: 'Applies automatically to your first 3 bookings', value: newListingPromo, set: setNewListingPromo },
                                { key: 'lastMinuteDiscount', percent: '5%', title: 'Last-minute discount', note: 'For stays booked 14 days or less before arrival', value: lastMinuteDiscount, set: setLastMinuteDiscount },
                                { key: 'weeklyDiscount', percent: '10%', title: 'Weekly discount', note: 'For stays of 7 nights or more', value: weeklyDiscount, set: setWeeklyDiscount },
                                { key: 'monthlyDiscount', percent: '20%', title: 'Monthly discount', note: 'For stays of 28 nights or more', value: monthlyDiscount, set: setMonthlyDiscount },
                            ].map((d) => (
                                <button
                                    key={d.key}
                                    type="button"
                                    onClick={() => d.set(!d.value)}
                                    className={`w-full flex items-center justify-between p-5 rounded-2xl border-2 text-left transition ${d.value ? 'border-slate-900 bg-slate-50' : 'border-slate-200 hover:border-slate-400'}`}
                                >
                                    <div className="flex items-center">
                                        <span className="text-lg font-bold text-slate-900 w-14">{d.percent}</span>
                                        <div>
                                            <div className="font-semibold text-slate-900">{d.title}</div>
                                            <div className="text-sm text-slate-500">{d.note}</div>
                                        </div>
                                    </div>
                                    <div className={`w-6 h-6 rounded-md flex items-center justify-center flex-shrink-0 ml-4 ${d.value ? 'bg-slate-900' : 'border-2 border-slate-300'}`}>
                                        {d.value && <Check className="w-4 h-4 text-white" />}
                                    </div>
                                </button>
                            ))}
                        </div>
                        <p className="text-xs text-slate-400 mt-4">Only one discount is applied per stay.</p>
                    </div>
                )}

                {/* Step 9: Safety details — saved where the editor's Guest safety card saves them. */}
                {step === SAFETY_STEP && (
                    <div>
                        <h2 className="text-3xl font-extrabold text-slate-900 mb-2">Share safety details</h2>
                        <p className="text-slate-600 mb-8">Does your place have any of these?</p>
                        <div className="divide-y border-y">
                            {([
                                { key: 'smoke_alarm', label: 'Smoke alarm' },
                                { key: 'co_alarm', label: 'Carbon monoxide alarm' },
                                { key: 'security_camera', label: 'Exterior security camera' },
                            ]).map((item) => {
                                const a = safety[item.key];
                                return (
                                    <div key={item.key} className="py-4">
                                        <div className="flex items-center justify-between gap-4">
                                            <span className="text-slate-900">{item.label}</span>
                                            <YesNo label={item.label} value={a ? a.yes : null}
                                                onChange={(v) => { setFormError(''); setSafety({ ...safety, [item.key]: { ...(a || {}), yes: v } }); }} />
                                        </div>
                                        {item.key === 'security_camera' && a?.yes && (
                                            <div className="mt-3">
                                                <label htmlFor="camera-where" className="block text-sm font-semibold text-slate-700 mb-1">Where is it?</label>
                                                <input id="camera-where" type="text" maxLength={SAFETY_DETAILS_MAX} value={a.details || ''}
                                                    onChange={(e) => setSafety({ ...safety, security_camera: { yes: true, details: e.target.value } })}
                                                    placeholder="e.g. Above the front door, facing the drive"
                                                    className="w-full p-3 border rounded-xl" />
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}

                {/* Step 10: Price + review */}
                {/* Step 10: Price — on its own screen, before the review (Airbnb's
                    order). Next greys until a price above £0 is entered; the helper
                    line under the field says so. The price rule itself is unchanged. */}
                {step === PRICE_STEP && (
                    <div>
                        <h2 className="text-3xl font-extrabold text-slate-900 mb-2">Now, set your price</h2>
                        <p className="text-slate-600 mb-6">You can change this anytime.</p>
                        <div className="flex items-center border-2 rounded-2xl px-5 py-4 mb-2 max-w-xs">
                            <span className="text-3xl font-black text-slate-900 mr-2">£</span>
                            <input
                                ref={priceInputRef}
                                type="number"
                                value={price}
                                onChange={(e) => setPrice(e.target.value)}
                                placeholder="0"
                                className="text-3xl font-black text-slate-900 outline-none w-full"
                            />
                            <span className="text-slate-500 ml-2">/ night</span>
                        </div>

                        {!(Number(price) > 0) && (
                            <p className="text-sm font-medium text-slate-500 mb-6">Enter a nightly price to continue.</p>
                        )}

                        {Number(price) > 0 && (
                            <div className="bg-slate-50 rounded-2xl border p-5 mb-4 max-w-xs text-sm">
                                <div className="flex justify-between text-slate-600 mb-2">
                                    <span>Guest pays</span>
                                    <span className="font-medium text-slate-900">{formatGBP(price)} / night</span>
                                </div>
                                <div className="flex justify-between text-slate-600 mb-2">
                                    <span>Host fee ({HOST_FEE_PERCENT}%)</span>
                                    <span className="font-medium text-slate-900">
                                        − {formatGBP(feeAmount(Number(price), HOST_FEE_PERCENT))}
                                    </span>
                                </div>
                                <div className="flex justify-between pt-2 border-t border-slate-200">
                                    <span className="font-semibold text-slate-900">You receive</span>
                                    <span className="font-bold text-emerald-700">
                                        {formatGBP(netOfFee(Number(price), HOST_FEE_PERCENT))} / night
                                    </span>
                                </div>
                                <p className="text-xs text-slate-400 mt-3">
                                    Guests are never charged extra — this {HOST_FEE_PERCENT}% covers payment processing and platform costs, deducted from your payout.
                                </p>
                            </div>
                        )}
                    </div>
                )}

                {/* Step 11: Review + Host Agreement + Publish. The price is now set
                    on its own step, so this screen only confirms and publishes. */}
                {step === TOTAL_STEPS && (
                    <form onSubmit={handleListingSubmit}>
                        <h2 className="text-3xl font-extrabold text-slate-900 mb-2">Review and publish</h2>
                        <p className="text-slate-600 mb-6">A last look before it goes to us to check over.</p>

                        <div className="bg-slate-50 rounded-2xl border p-6 mb-6">
                            <h3 className="font-bold text-slate-900 mb-3">Review your listing</h3>
                            <ul className="text-sm text-slate-600 space-y-1">
                                <li><span className="font-medium text-slate-800">Type:</span> {propertyType || '—'} · {privacyType}</li>
                                <li><span className="font-medium text-slate-800">Location:</span> {listingLocation(city) || '—'}</li>
                                <li><span className="font-medium text-slate-800">Guests:</span> {plural(guests, 'guest')} · {plural(bedrooms, 'bedroom')} · {plural(beds, 'bed')} · {plural(bathrooms, 'bathroom')}</li>
                                <li><span className="font-medium text-slate-800">Amenities:</span> {amenities.length ? amenities.join(', ') : 'None selected'}</li>
                                <li><span className="font-medium text-slate-800">Title:</span> {title || '—'}</li>
                                <li><span className="font-medium text-slate-800">Price:</span> {Number(price) > 0 ? `${formatGBP(price)} / night` : '—'}</li>
                                <li><span className="font-medium text-slate-800">Discounts:</span> {[
                                    newListingPromo && 'New listing 20%',
                                    lastMinuteDiscount && 'Last-minute 5%',
                                    weeklyDiscount && 'Weekly 10%',
                                    monthlyDiscount && 'Monthly 20%',
                                ].filter(Boolean).join(', ') || 'None selected'}</li>
                            </ul>
                        </div>

                        {formError && <p className="text-red-600 text-sm mb-4">{formError}</p>}

                        {/* THE HOST TERMS. Shown only to a host with no agreement to
                            the current version on record. Ticking it and publishing
                            records the version and time against them (server-side,
                            in /api/listings/publish). The underlined link opens the
                            full Host Agreement (/terms/hosts). */}
                        {termsOnRecord === false && (
                            <div
                                ref={agreementRef}
                                className={'mb-4 rounded-xl transition ' + (agreementError ? 'ring-2 ring-red-400 ring-offset-2 p-2 -m-2' : '')}
                            >
                                <AgreementTick
                                    doc="host"
                                    checked={termsTicked}
                                    onChange={(v) => { setTermsTicked(v); setFormError(''); setAgreementError(false); }}
                                />
                            </div>
                        )}

                        <button
                            type="submit"
                            // Stays clickable: pressing it without the Host Agreement
                            // ticked highlights the box and says what to do, rather
                            // than sitting greyed with no explanation.
                            disabled={submitting}
                            className="w-full py-4 bg-emerald-700 text-white font-bold rounded-xl hover:bg-emerald-800 transition disabled:opacity-60 disabled:cursor-not-allowed"
                        >
                            {submitting ? 'Publishing...' : 'Publish listing'}
                        </button>
                    </form>
                )}

                {formError && step !== TOTAL_STEPS && <p className="text-red-600 text-sm mt-6">{formError}</p>}

                {/* Nav buttons (all steps except the last, which has its own submit
                    button above). Back is at the top-left now, so the foot holds
                    only Next, bottom-right. */}
                {step !== TOTAL_STEPS && (
                    <div className="flex items-center gap-3 mt-10 pt-6 border-t">
                        {/* The photos step promises "at least 5", so Next greys until
                            there are five — the warning says what's short, bottom-left,
                            the same greyed-Next pattern the provider sign-up uses. The
                            server refuses fewer on publish regardless (lib/listingRules
                            NEW_LISTING_MIN_PHOTOS), and an already-live listing with
                            fewer is grandfathered — this gate is only the new wizard. */}
                        {step === PHOTOS_STEP && photos.length < NEW_LISTING_MIN_PHOTOS && (
                            <p className="text-sm font-medium text-amber-700 pr-1">
                                Add at least {NEW_LISTING_MIN_PHOTOS} photos — you have {photos.length}.
                            </p>
                        )}
                        <div className="flex-1" />
                        {(() => {
                            // Next greys on the photos step until there are five, and
                            // on the price step until a price above £0 is entered.
                            const nextBlocked =
                                (step === ADDRESS_STEP && problemAtStep(ADDRESS_STEP) != null)
                                || (step === PHOTOS_STEP && photos.length < NEW_LISTING_MIN_PHOTOS)
                                || (step === PRICE_STEP && !(Number(price) > 0));
                            return (
                                <button
                                    type="button"
                                    onClick={goNext}
                                    disabled={nextBlocked}
                                    className={'px-8 py-3 font-bold rounded-xl transition '
                                        + (nextBlocked
                                            ? 'bg-slate-200 text-slate-400 cursor-not-allowed'
                                            : 'bg-slate-900 hover:bg-black text-white')}
                                >
                                    Next
                                </button>
                            );
                        })()}
                    </div>
                )}
                {/* The first screen is where a new host is still deciding, so the
                    questions they ask sit under it — not on the later steps. */}
                {step === 1 && <RecruitFaq audience="host" className="mt-16 pb-8" />}
            </div>
        );
    }

    // Unreachable for a signed-in host: the wizard above always renders. Kept
    // as a typed fallback so every code path returns.
    return null;
}
