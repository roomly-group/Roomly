import { raw, Router, type IRouter, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { requireAppAccess, requireAuth } from "../middleware/auth";
import { readNearbyPlaces, refreshNearbyPlaces } from "../lib/nearby-places.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { releaseRoom } from "../lib/rooms.js";
import { isValidImage, reencodeAsJpeg, uploadImageType, type PhotoBox } from "../lib/image.js";
import { listingPhotoUploadLimiter } from "../middleware/rateLimit.js";
import { signedProfilePhotoUrl } from "../lib/profile-photo.js";
import {
  ROOM_PHOTO_BUCKET,
  createRoomPhotoSignedUrl,
  createRoomPhotoSignedUrls,
  getRoomPhotoPath,
} from "../lib/room-photos.js";
import { isUserVerified } from "../lib/verification.js";
import {
  SEARCH_RADIUS_KM,
  boundingBox,
  haversineKm,
  nearestUniversity,
  type UniversityPoint,
} from "../lib/geo.js";
import {
  type Listing,
  ListingInputBody,
  GetListingParams,
  ListListingsQueryParams,
  CreateListingResponse,
  GetListingResponse,
  ListListingsResponse,
  GetOwnerDashboardResponse,
  ROOM_PHOTO_MAX_COUNT,
  ROOM_PHOTO_MAX_SIZE_BYTES,
  API_ROUTE_PATHS,
  LISTINGS_PAGE_QUERY_PARAM,
  LISTINGS_PAGE_SIZE,
  ROOM_FEATURE_COLUMNS,
  emptyListingFeatureGroups,
  hasWifiIncluded,
  listingFeaturesToRoomColumns,
  roomColumnsToListingFeatures,
  type RoomFeatureColumns,
  GUARANTEE_ENABLED,
  effectiveDepositMode,
  type ListingDepositMode,
  type ListingVerificationStatus,
  SIGNED_CONTRACT_STATUSES,
} from "@workspace/api-zod";
import { errorForLog, logger } from "../lib/logger.js";

// ===================== CONFIGURATION =====================

/** Stored listing photos: only shrunk, never cropped, to at most this box (px). */
const ROOM_PHOTO_BOX: PhotoBox = { width: 2560, height: 2560, fit: "inside" };
/** Maximum university matches retrieved for zone resolution (records). */
const UNIVERSITY_MATCH_LIMIT = 10 as const;
/** Cache lifetime used for uploaded room photos (seconds, string required by storage API). */
const ROOM_PHOTO_CACHE_CONTROL_MAX_AGE_SECONDS = "31536000" as const;
/** Postgres check_violation: raised by the photo-limit trigger (migration 020) when a listing is full. */
const PHOTO_LIMIT_DB_ERROR_CODE = "23514" as const;
/** Coordinate change tolerance used when deciding whether to update a listing location (degrees). */
const COORDINATE_CHANGE_TOLERANCE_DEGREES = 0.000001 as const;
/** Most listings returned by one GET /api/listings (RMY-13: bounds response size and photo signing). */
const LISTINGS_RESULT_LIMIT = LISTINGS_PAGE_SIZE;
/**
 * Most `stanze` rows read from the DB by one search, newest first, before the
 * in-memory radius / furnished filters and the distance sort (RMY-13: no unbounded scan).
 */
const LISTINGS_SCAN_LIMIT = 1000 as const;
/**
 * Highest ?page accepted. The scan never yields more than LISTINGS_SCAN_LIMIT
 * rooms, so this last page is always empty or partial: the search page then
 * knows it reached the end, and never gets an error for asking one page too many.
 */
const LISTINGS_MAX_PAGE = Math.ceil(LISTINGS_SCAN_LIMIT / LISTINGS_RESULT_LIMIT);
/** Only plain non-negative whole numbers are a valid ?page (no "1e3", "-0", "0x1"). */
const LISTINGS_PAGE_PATTERN = /^\d{1,4}$/;

type RoomRow = {
  id: number;
  titolo: string | null;
  prezzo: number | string | null;
  descrizione?: string | null;
  attiva?: boolean | null;
  stato?: string | null;
  proprietario_id?: string | null;
  universita_id?: string | number | null;
  latitudine?: number | null;
  longitudine?: number | null;
  garanzia_modalita?: ListingDepositMode | null;
  verifica_stato?: ListingVerificationStatus | null;
  stanze_foto?: Array<{ url?: string | null; copertina?: boolean | null; ordine?: number | null }> | null;
  universita?: { nome?: string | null; latitudine?: number | null; longitudine?: number | null } | null;
  utenti?: { nome_utente?: string | null; nome?: string | null; cognome?: string | null; foto_profilo?: string | null } | null;
} & Partial<RoomFeatureColumns>; // tipologia_proprieta, taglio_appartamento, mobili_inclusi, spese_incluse, elettrodomestici, arredi, servizi...

const router: IRouter = Router();

/** A room's photos in display order (`ordine`), plus the index of its cover (flagged `copertina`, else the first). */
const orderedRoomPhotos = (row: RoomRow) => {
  const photos = [...(row.stanze_foto ?? [])].sort(
    (left, right) => (left.ordine ?? 0) - (right.ordine ?? 0),
  );
  const coverIndex = Math.max(0, photos.findIndex((photo) => photo.copertina));
  return { photos, coverIndex };
};

/**
 * Maps a `stanze` row to the API Listing.
 * `signedCovers` (storedUrl -> signed URL) lets list endpoints pre-sign every
 * card cover in one batch request; without it the cover is signed on its own.
 */
const mapRoomRowToListing = async (
  row: RoomRow,
  distanceKm?: number,
  includeGallery = false,
  signedCovers?: Map<string, string>,
): Promise<Listing> => {
  const ownerName = row.utenti?.nome_utente ??
    (row.utenti?.nome && row.utenti?.cognome ? `${row.utenti.nome} ${row.utenti.cognome}` : "Unknown");
  // Tipologia / taglio / furnished / pets / smokers / feature groups are read from the columns of `stanze`.
  const listingFeatures = roomColumnsToListingFeatures(row);
  const { photos, coverIndex } = orderedRoomPhotos(row);
  const coverPhoto = photos[coverIndex];
  const signedPhotoUrls = includeGallery
    ? await Promise.all(photos.map((photo) => photo.url ? createRoomPhotoSignedUrl(photo.url) : null))
    : [];
  const coverPhotoUrl = includeGallery
    ? signedPhotoUrls[coverIndex]
    : !coverPhoto?.url
      ? null
      : signedCovers
        ? signedCovers.get(coverPhoto.url) ?? null
        : await createRoomPhotoSignedUrl(coverPhoto.url);
  // The owner's profile photo, only on the listing page (cards don't show the owner).
  const ownerPhotoUrl = includeGallery ? await signedProfilePhotoUrl(row.utenti?.foto_profilo) : null;
  // "Identità verificata" on the listing page only for owners with an approved verification.
  const ownerVerified = includeGallery ? await isUserVerified(row.proprietario_id) : false;

  return {
    id: row.id,
    ...(includeGallery && row.proprietario_id ? { ownerId: row.proprietario_id } : {}),
    title: row.titolo ?? "",
    zone: row.universita?.nome ?? "",
    price: Number(row.prezzo ?? 0),
    owner: ownerName,
    ...(ownerPhotoUrl ? { ownerPhotoUrl } : {}),
    ...(includeGallery ? { ownerVerified } : {}),
    rating: 0,
    photos: photos.length,
    ...(coverPhotoUrl ? { coverPhotoUrl } : {}),
    ...(includeGallery ? { photoUrls: signedPhotoUrls.filter((url): url is string => Boolean(url)) } : {}),
    ...listingFeatures,
    wifi: hasWifiIncluded(listingFeatures.features),
    description: row.descrizione ?? "",
    available: Boolean(row.attiva) && row.stato === "disponibile",
    depositMode: effectiveDepositMode(row.garanzia_modalita),
    ...(row.verifica_stato ? { verificationStatus: row.verifica_stato } : {}),
    ...(distanceKm !== undefined ? { distanceKm } : {}),
  };
};

/** Decimals kept on a room's public coordinates: 3 ≈ 100 m, enough for a map without the exact door. */
const PUBLIC_COORDINATE_DECIMALS = 3 as const;
const roundCoordinate = (value: number) => Number(Number(value).toFixed(PUBLIC_COORDINATE_DECIMALS));

const ROOM_SELECT = `
  id,
  titolo,
  prezzo,
  descrizione,
  attiva,
  stato,
  ${ROOM_FEATURE_COLUMNS},
        garanzia_modalita,
        verifica_stato,
  universita_id,
  proprietario_id,
  latitudine,
  longitudine,
  universita:universita_id(nome),
  utenti:proprietario_id(nome_utente, nome, cognome, foto_profilo),
  stanze_foto(url, copertina, ordine)
`;

/**
 * GET /api/listings
 * Returns a list of listings (rooms) with optional filtering.
 */
router.get(API_ROUTE_PATHS.LISTINGS, requireAuth, requireAppAccess, async (req: Request, res: Response) => {
  try {
    const query = ListListingsQueryParams.parse(req.query);

    // ?page (0-based, RMY-13): which slice of LISTINGS_RESULT_LIMIT results to
    // return. Missing = first page, so callers that never page (home, listing
    // detail) get exactly what they got before.
    const rawPage = req.query[LISTINGS_PAGE_QUERY_PARAM];
    const page = rawPage === undefined ? 0 : typeof rawPage === "string" && LISTINGS_PAGE_PATTERN.test(rawPage) ? Number(rawPage) : NaN;
    if (!Number.isInteger(page) || page > LISTINGS_MAX_PAGE) {
      return res.status(400).json({ error: "Invalid page" });
    }

    let dbQuery = supabaseAdmin.from("stanze").select(ROOM_SELECT);

    // Ricerca per università: se conosciamo le sue coordinate mostriamo le
    // stanze entro SEARCH_RADIUS_KM ordinate per distanza (bounding box in SQL,
    // distanza reale in memoria), altrimenti ripieghiamo sul confronto per nome.
    let university: UniversityPoint | null = null;
    if (query.zone) {
      const { data: matches, error: uniError } = await supabaseAdmin
        .from("universita")
        .select("id, nome, latitudine, longitudine")
        .ilike("nome", `%${query.zone}%`)
        .limit(UNIVERSITY_MATCH_LIMIT);
      if (uniError) throw uniError;
      const wanted = query.zone.trim().toLowerCase();
      university =
        (matches ?? []).find((u) => u.nome?.toLowerCase() === wanted) ?? matches?.[0] ?? null;
    }

    const hasUniversityCoords =
      university?.latitudine != null && university?.longitudine != null;

    if (university && hasUniversityCoords) {
      const box = boundingBox(university.latitudine!, university.longitudine!, SEARCH_RADIUS_KM);
      // Stanze nel rettangolo OPPURE già associate a questa università
      // (annunci vecchi senza coordinate).
      dbQuery = dbQuery.or(
        `universita_id.eq.${university.id},and(latitudine.gte.${box.minLat},latitudine.lte.${box.maxLat},longitudine.gte.${box.minLon},longitudine.lte.${box.maxLon})`,
      );
    }

    if (query.maxPrice !== undefined) {
      dbQuery = dbQuery.lte("prezzo", query.maxPrice);
    }
    // `furnished` si ricava da `mobili_inclusi` (vedi room-features.ts), quindi si filtra
    // dopo la mappatura. Si confronta la stringa grezza perché z.coerce.boolean()
    // trasforma anche "false" in true.
    const furnishedOnly = String(req.query.furnished) === "true";
    // "Senza cauzione": rooms that accept the guarantee (only once the guarantee is live).
    if (GUARANTEE_ENABLED && String(req.query.noDeposit) === "true") {
      dbQuery = dbQuery.neq("garanzia_modalita", "solo_cauzione");
    }

    // RMY-13: bounded, deterministic scan (newest first) instead of reading every room.
    dbQuery = dbQuery
      .eq("attiva", true)
      .eq("stato", "disponibile")
      // Online only after Roomly's "visita di verifica".
      .eq("verifica_stato", "verificato")
      .order("created_at", { ascending: false })
      .range(0, LISTINGS_SCAN_LIMIT - 1);

    const { data, error } = await dbQuery;
    if (error) throw error;

    const rows = (data ?? []) as unknown as RoomRow[];

    // 1) Filter and order the raw rows first, WITHOUT signing any photo, so the
    //    signing work below only covers the rooms actually returned.
    type Candidate = { row: RoomRow; distance: number | null };
    let candidates: Candidate[];

    if (university && hasUniversityCoords) {
      const uni = university;
      // Entro il raggio, dalla più vicina alla più lontana; le stanze già
      // associate a questa università restano sempre (quelle senza coordinate
      // finiscono in fondo, ordinate per prezzo).
      candidates = rows
        .map((row) => {
          const hasCoords = row.latitudine != null && row.longitudine != null;
          const distance = hasCoords
            ? haversineKm(
                uni.latitudine!,
                uni.longitudine!,
                Number(row.latitudine),
                Number(row.longitudine),
              )
            : null;
          const linked = String(row.universita_id ?? "") === String(uni.id);
          return { row, distance, linked };
        })
        .filter(({ distance, linked }) => linked || (distance !== null && distance <= SEARCH_RADIUS_KM))
        .map(({ row, distance }) => ({ row, distance }));
      candidates.sort((a, b) => {
        if (a.distance === null && b.distance === null) return Number(a.row.prezzo ?? 0) - Number(b.row.prezzo ?? 0);
        if (a.distance === null) return 1;
        if (b.distance === null) return -1;
        return a.distance - b.distance;
      });
    } else {
      // Ripiego per nome: stessa regola di prima (zone = nome dell'università associata).
      const wantedZone = query.zone?.toLowerCase();
      candidates = rows
        .filter((row) => !wantedZone || (row.universita?.nome ?? "").toLowerCase().includes(wantedZone))
        .map((row) => ({ row, distance: null }));
    }

    if (furnishedOnly) {
      candidates = candidates.filter(({ row }) => roomColumnsToListingFeatures(row).furnished);
    }

    // 2) Take the requested page, then sign every card cover with ONE storage request.
    const pageStart = page * LISTINGS_RESULT_LIMIT;
    const pageRows = candidates.slice(pageStart, pageStart + LISTINGS_RESULT_LIMIT);
    const coverUrls = pageRows
      .map(({ row }) => {
        const { photos, coverIndex } = orderedRoomPhotos(row);
        return photos[coverIndex]?.url;
      })
      .filter((url): url is string => Boolean(url));
    const signedCovers = await createRoomPhotoSignedUrls(coverUrls);

    // 3) Map to the API shape (no further storage calls: covers come from the batch).
    const listings: Listing[] = await Promise.all(
      pageRows.map(async ({ row, distance }) => {
        const listing = await mapRoomRowToListing(
          row,
          distance !== null ? Math.round(distance * 10) / 10 : undefined,
          false,
          signedCovers,
        );
        // La distanza è calcolata dall'università cercata, quindi la card deve
        // mostrare quella (non l'università più vicina associata alla stanza).
        return university && hasUniversityCoords ? { ...listing, zone: university.nome } : listing;
      }),
    );

    return res.json(ListListingsResponse.parse(listings));
  } catch (error) {
    logger.error({ error: errorForLog(error) }, "Error fetching listings");
    return res.status(500).json({ error: "Internal server error" });
  }
});
/**
 * GET /api/listings/:id
 * Get a single listing by ID.
 */
router.get(API_ROUTE_PATHS.LISTING_BY_ID, requireAuth, requireAppAccess, async (req: Request, res: Response) => {
  try {
    const { id } = GetListingParams.parse({ id: Number(req.params.id) });

    const { data, error } = await supabaseAdmin
      .from("stanze")
      .select(`
        id,
        titolo,
        prezzo,
        descrizione,
        attiva,
        stato,
        ${ROOM_FEATURE_COLUMNS},
        garanzia_modalita,
        verifica_stato,
        universita_id,
        proprietario_id,
        latitudine,
        longitudine,
        universita:universita_id(nome, latitudine, longitudine),
        utenti:proprietario_id(nome_utente, nome, cognome, foto_profilo),
        stanze_foto(url, copertina, ordine)
      `)
      .eq("id", id)
      .eq("attiva", true)
      .eq("stato", "disponibile")
      .single();

    if (error) {
      if (error.code === "PGRST116") {
        // No rows returned
        return res.status(404).json({ error: "Listing not found" });
      }
      throw error;
    }

    // Until Roomly's «visita di verifica», only the owner can open the listing.
    if (!data || (data.verifica_stato !== "verificato" && data.proprietario_id !== (req as typeof req & { userId: string }).userId)) {
      return res.status(404).json({ error: "Listing not found" });
    }

    const row = data as RoomRow;
    const listing: Listing = await mapRoomRowToListing(row, undefined, true);
    // Map on the listing page: the room's position rounded to ~100 m (never the exact
    // address on a public page) and the coordinates of its university.
    if (row.latitudine != null && row.longitudine != null) {
      listing.location = { latitude: roundCoordinate(row.latitudine), longitude: roundCoordinate(row.longitudine) };
    }
    const nearbyPlaces = await readNearbyPlaces(row.id, row.latitudine, row.longitudine);
    if (nearbyPlaces) listing.nearbyPlaces = nearbyPlaces;
    if (row.universita?.nome && row.universita.latitudine != null && row.universita.longitudine != null) {
      listing.university = {
        name: row.universita.nome,
        latitude: row.universita.latitudine,
        longitude: row.universita.longitudine,
      };
    }

    return res.json(GetListingResponse.parse(listing));
  } catch (error) {
    logger.error({ error: errorForLog(error) }, "Error fetching listing by ID");
    return res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * POST /api/listings
 * Create a new listing (requires authentication).
 */
/**
 * Whether the user has owner status (utenti.owner = true): required to create
 * AND to edit listings (RMY-16). Throws on a database error.
 */
async function isOwnerAccount(userId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("utenti")
    .select("owner")
    .eq("id", userId)
    .maybeSingle();
  if (error) {
    logger.error({ error: errorForLog(error) }, "Failed to verify listing owner");
    throw error;
  }
  return data?.owner === true;
}

router.post(API_ROUTE_PATHS.LISTINGS, requireAuth, async (req: Request, res: Response) => {
  try {
    const authedReq = req as typeof req & { userId: string; userEmail?: string };
    if (!(await isOwnerAccount(authedReq.userId))) {
      return res.status(403).json({ error: "Only verified owners can create listings" });
    }

    // Shared with the edit route (RMY-16): lengths, price range, postcode, coordinates.
    const parsed = ListingInputBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Dati non validi", details: parsed.error.issues });
    }
    const input = parsed.data;
    // Assegniamo l'università più vicina (entro SEARCH_RADIUS_KM) in base alle
    // coordinate dell'indirizzo scelto. In ricerca la stanza comparirà comunque
    // per tutte le università nel raggio, non solo per questa.
    const hasCoords =
      input.latitude !== undefined &&
      input.longitude !== undefined &&
      !(input.latitude === 0 && input.longitude === 0);

    if (!hasCoords && !input.zone) {
      return res.status(400).json({ error: "Seleziona un indirizzo dai suggerimenti" });
    }

    let universitaId: string | number | null = null;
    let zoneName = input.zone ?? "";

    if (hasCoords) {
      const { data: universities, error: uniError } = await supabaseAdmin
        .from("universita")
        .select("id, nome, latitudine, longitudine");
      if (uniError) throw uniError;

      const match = nearestUniversity(
        input.latitude!,
        input.longitude!,
        (universities ?? []) as UniversityPoint[],
      );
      if (match) {
        universitaId = match.university.id;
        zoneName = match.university.nome;
      }
    }

    // Fallback: zona indicata per nome (client vecchi / indirizzo senza coordinate).
    if (universitaId === null && input.zone) {
      const { data: uniData, error: uniError } = await supabaseAdmin
        .from("universita")
        .select("id")
        .eq("nome", input.zone)
        .maybeSingle();
      if (uniError) throw uniError;
      if (uniData) universitaId = uniData.id;
    }

    // Tipologia / taglio / furnished / pets / smokers / feature groups -> columns of `stanze`
    // (tipologia_proprieta, taglio_appartamento, mobili_inclusi, animali_consentiti,
    // fumatori_consentiti, spese_incluse, elettrodomestici, arredi, servizi).
    // Values were validated by ListingInputBody; the layout is dropped unless it is an apartment.
    const featureColumns = listingFeaturesToRoomColumns({
      propertyType: input.propertyType ?? null,
      apartmentLayout: input.apartmentLayout ?? null,
      furnished: input.furnished ?? false,
      petsAllowed: input.petsAllowed ?? false,
      smokersAllowed: input.smokersAllowed ?? false,
      features: { ...emptyListingFeatureGroups(), ...input.features },
    });

    const newRoomRow = {
      titolo: input.title,
      descrizione: input.description,
      prezzo: input.price,
      citta: input.city ?? null,
      indirizzo: input.address ?? null,
      cap: input.postcode ?? null,
      latitudine: hasCoords ? input.latitude : null,
      longitudine: hasCoords ? input.longitude : null,
      universita_id: universitaId,
      proprietario_id: authedReq.userId,
      ...featureColumns,
      garanzia_modalita: effectiveDepositMode(input.depositMode),
      // Not public until Roomly's "visita di verifica" (admin marks it verificato).
      verifica_stato: "in_verifica",
      attiva: true,
      stato: "disponibile",
    };

    const { data: newListing, error: insertError } = await supabaseAdmin
      .from("stanze")
      .insert(newRoomRow)
      .select("id, titolo, prezzo, descrizione, attiva, stato")
      .single();

    if (insertError) {
      throw insertError;
    }

    if (!newListing) {
      throw new Error("Failed to create listing");
    }
    // Nearby places are looked up in the background and stored on the room.
    if (hasCoords) refreshNearbyPlaces(newListing.id, input.latitude!, input.longitude!);

    const createdFeatures = roomColumnsToListingFeatures(featureColumns);
    // We need to map the created listing to the Listing type for response
    // For simplicity, we'll return a basic Listing object (similar to above but with defaults)
    const listing: Listing = {
      id: newListing.id,
      title: newListing.titolo,
      zone: zoneName,
      price: Number(newListing.prezzo),
      owner: authedReq.userId, // TODO: get actual name
      rating: 0,
      photos: 0,
      ...createdFeatures,
      wifi: hasWifiIncluded(createdFeatures.features),
      description: newListing.descrizione ?? "",
      available: newListing.attiva && newListing.stato === "disponibile",
    };

    return res.status(201).json(CreateListingResponse.parse(listing));
  } catch (error) {
    logger.error({ error: errorForLog(error) }, "Error creating listing");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post(
  API_ROUTE_PATHS.OWNER_LISTING_PHOTOS,
  requireAuth,
  // Limiter runs before raw(): a blocked request is refused before its body is read (RMY-09).
  listingPhotoUploadLimiter,
  raw({ type: () => true, limit: ROOM_PHOTO_MAX_SIZE_BYTES }),
  async (req: Request, res: Response) => {
    let uploadedPath: string | null = null;
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: "Invalid listing ID" });
      }

      const contentType = uploadImageType(req.header("content-type"));
      if (!contentType) {
        return res.status(400).json({ error: "Only PNG and JPEG images are allowed" });
      }

      if (!Buffer.isBuffer(req.body) || req.body.length === 0 || req.body.length > ROOM_PHOTO_MAX_SIZE_BYTES) {
        return res.status(400).json({ error: "Image must be between 1 byte and 8 MB" });
      }
      if (!isValidImage(req.body, contentType)) {
        return res.status(400).json({ error: "Invalid image file" });
      }

      // Ownership and photo-count checks run BEFORE the expensive sharp
      // re-encode, so a user who does not own the listing (or whose listing is
      // already full) cannot make the server decode images for nothing (RMY-09).
      const authedReq = req as typeof req & { userId: string };
      const { data: listing, error: listingError } = await supabaseAdmin
        .from("stanze")
        .select("id")
        .eq("id", id)
        .eq("proprietario_id", authedReq.userId)
        .maybeSingle();

      if (listingError) throw listingError;
      if (!listing) return res.status(404).json({ error: "Listing not found" });

      const { data: existingPhotos, error: photosError } = await supabaseAdmin
        .from("stanze_foto")
        .select("ordine, copertina")
        .eq("stanza_id", id);

      if (photosError) throw photosError;
      if ((existingPhotos ?? []).length >= ROOM_PHOTO_MAX_COUNT) {
        return res.status(400).json({ error: `A listing can have at most ${ROOM_PHOTO_MAX_COUNT} photos` });
      }

      // Only freshly encoded pixels are stored, never the uploaded bytes (see reencodeAsJpeg).
      let photoBytes: Buffer;
      try {
        photoBytes = await reencodeAsJpeg(req.body, ROOM_PHOTO_BOX);
      } catch {
        return res.status(400).json({ error: "Invalid image file" });
      }

      uploadedPath = `${id}/${randomUUID()}.jpg`;
      const { error: uploadError } = await supabaseAdmin.storage
        .from(ROOM_PHOTO_BUCKET)
        .upload(uploadedPath, photoBytes, {
          contentType: "image/jpeg",
          cacheControl: ROOM_PHOTO_CACHE_CONTROL_MAX_AGE_SECONDS,
          upsert: false,
        });

      if (uploadError) throw uploadError;

      const photoOrder = Math.max(-1, ...(existingPhotos ?? []).map((photo) => photo.ordine ?? -1)) + 1;
      const isCover = !(existingPhotos ?? []).some((photo) => photo.copertina);
      const { data: photo, error: insertError } = await supabaseAdmin
        .from("stanze_foto")
        .insert({
          stanza_id: id,
          url: uploadedPath,
          copertina: isCover,
          ordine: photoOrder,
        })
        .select("id")
        .single();

      // The DB trigger (migration 020) refused it: a parallel upload filled the
      // listing first. Remove the stored file and answer like the count check above.
      if (insertError?.code === PHOTO_LIMIT_DB_ERROR_CODE) {
        await supabaseAdmin.storage.from(ROOM_PHOTO_BUCKET).remove([uploadedPath]);
        return res.status(400).json({ error: `A listing can have at most ${ROOM_PHOTO_MAX_COUNT} photos` });
      }
      if (insertError) throw insertError;

      return res.status(201).json({
        id: photo.id,
        url: await createRoomPhotoSignedUrl(uploadedPath),
        cover: isCover,
      });
    } catch (error) {
      if (uploadedPath) {
        await supabaseAdmin.storage.from(ROOM_PHOTO_BUCKET).remove([uploadedPath]);
      }
      logger.error({ error: errorForLog(error) }, "Error uploading room photo");
      return res.status(500).json({ error: "Unable to upload photo" });
    }
  },
);

router.delete(
  API_ROUTE_PATHS.OWNER_LISTING_PHOTO_BY_ID,
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      const photoId = Number(req.params.photoId);
      if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(photoId) || photoId <= 0) {
        return res.status(400).json({ error: "Invalid listing or photo ID" });
      }

      const authedReq = req as typeof req & { userId: string };
      const { data: listing, error: listingError } = await supabaseAdmin
        .from("stanze")
        .select("id")
        .eq("id", id)
        .eq("proprietario_id", authedReq.userId)
        .maybeSingle();

      if (listingError) throw listingError;
      if (!listing) return res.status(404).json({ error: "Listing not found" });

      const { data: photo, error: photoError } = await supabaseAdmin
        .from("stanze_foto")
        .select("id, url, copertina")
        .eq("id", photoId)
        .eq("stanza_id", id)
        .maybeSingle();

      if (photoError) throw photoError;
      if (!photo) return res.status(404).json({ error: "Photo not found" });

      const { error: deleteError } = await supabaseAdmin
        .from("stanze_foto")
        .delete()
        .eq("id", photoId)
        .eq("stanza_id", id);

      if (deleteError) throw deleteError;

      if (photo.copertina) {
        const { data: remainingPhotos, error: remainingPhotosError } = await supabaseAdmin
          .from("stanze_foto")
          .select("id")
          .eq("stanza_id", id)
          .order("ordine", { ascending: true })
          .limit(1);

        if (remainingPhotosError) {
          logger.warn({ error: errorForLog(remainingPhotosError) }, "Photo was deleted, but a replacement cover could not be selected");
        }
        if (remainingPhotos?.[0]) {
          const { error: updateCoverError } = await supabaseAdmin
            .from("stanze_foto")
            .update({ copertina: true })
            .eq("id", remainingPhotos[0].id);

          if (updateCoverError) {
            logger.warn({ error: errorForLog(updateCoverError) }, "Photo was deleted, but its replacement cover could not be updated");
          }
        }
      }

      const photoPath = getRoomPhotoPath(photo.url);
      if (photoPath) {
        const { error: storageError } = await supabaseAdmin.storage
          .from(ROOM_PHOTO_BUCKET)
          .remove([photoPath]);

        if (storageError) {
          logger.warn({ error: errorForLog(storageError) }, "Photo record was deleted, but its file could not be removed from storage");
        }
      }

      return res.json({ success: true });
    } catch (error) {
      logger.error({ error: errorForLog(error) }, "Error deleting listing photo");
      return res.status(500).json({ error: "Unable to delete photo" });
    }
  },
);

// Conversations and messages live in ./chat.ts

router.get(API_ROUTE_PATHS.OWNER_DASHBOARD, requireAuth, async (req: Request, res: Response) => {
  // This endpoint also uses mock data; we'll leave it as is for now.
  // TODO: Implement with real data.

  // We would need to fetch the owner's listings from the database.
  // For now, we return mock data.
  return res.json(GetOwnerDashboardResponse.parse({
    activeListings: 0,
    pendingRequests: 0,
    activeChats: 0,
    monthlyEarnings: 0,
    averageRating: 0,
  }));
});

// GET /api/owner/listings
// Get listings for the current owner
router.get(API_ROUTE_PATHS.OWNER_LISTINGS, requireAuth, async (req: Request, res: Response) => {
  try {
    const authedReq = req as typeof req & { userId: string };

    let dbQuery = supabaseAdmin
      .from("stanze")
      .select(`
        id,
        titolo,
        prezzo,
        descrizione,
        attiva,
        stato,
        ${ROOM_FEATURE_COLUMNS},
        garanzia_modalita,
        verifica_stato,
        universita_id,
        proprietario_id,
        universita:universita_id(nome),
        utenti:proprietario_id(nome_utente, nome, cognome, foto_profilo),
        stanze_foto(url, copertina, ordine)
      `);

    dbQuery = dbQuery.eq("proprietario_id", authedReq.userId);

    const { data, error } = await dbQuery;

    if (error) throw error;

    const rows = ((data ?? []) as RoomRow[]);
    const listings: Listing[] = await Promise.all(rows.map((row) => mapRoomRowToListing(row)));

    return res.json(listings);
  } catch (error) {
    logger.error({ error: errorForLog(error) }, "Error fetching owner listings");
    return res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/owner/listings/:id
// Get a single listing for the current owner (for editing).
router.get(API_ROUTE_PATHS.OWNER_LISTING_BY_ID, requireAuth, async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: "Invalid listing ID" });
    }

    const authedReq = req as typeof req & { userId: string };

    const { data, error } = await supabaseAdmin
      .from("stanze")
      .select(`
        id,
        titolo,
        descrizione,
        prezzo,
        indirizzo,
        citta,
        cap,
        latitudine,
        longitudine,
        ${ROOM_FEATURE_COLUMNS},
        garanzia_modalita,
        verifica_stato,
        stanze_foto(id, url, copertina, ordine)
      `)
      .eq("id", id)
      .eq("proprietario_id", authedReq.userId)
      .single();

    if (error) {
      if (error.code === "PGRST116") {
        // No rows returned
        return res.status(404).json({ error: "Listing not found" });
      }
      throw error;
    }

    if (!data) {
      return res.status(404).json({ error: "Listing not found" });
    }

    // Tipologia / taglio / furnished / pets / smokers / feature groups are read from the columns of `stanze`.
    const listingFeatures = roomColumnsToListingFeatures(data as Partial<RoomFeatureColumns>);

    const response = {
      id: data.id,
      title: data.titolo ?? "",
      description: data.descrizione ?? "",
      price: Number(data.prezzo ?? 0),
      address: data.indirizzo ?? "",
      city: data.citta ?? "",
      postcode: data.cap ?? "",
      latitude: data.latitudine ?? 0,
      longitude: data.longitudine ?? 0,
      ...listingFeatures,
      depositMode: effectiveDepositMode(data.garanzia_modalita as ListingDepositMode | null),
      verificationStatus: data.verifica_stato,
      photos: await Promise.all(
        [...(data.stanze_foto ?? [])]
          .sort((left, right) => (left.ordine ?? 0) - (right.ordine ?? 0))
          .map(async (photo) => ({
            id: photo.id,
            url: await createRoomPhotoSignedUrl(photo.url),
            cover: photo.copertina ?? false,
          })),
      ),
    };

    return res.json(response);
  } catch (error) {
    logger.error({ error: errorForLog(error) }, "Error fetching listing for owner");
    return res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/listings/:id/release
  // Release a room (set stato to disponibile)
  router.post(API_ROUTE_PATHS.LISTING_RELEASE, requireAuth, async (req: Request, res: Response) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: "Invalid listing ID" });
      }

      const authedReq = req as typeof req & { userId: string };

      const { data: listing, error: listingError } = await supabaseAdmin
        .from("stanze")
        .select("id, proprietario_id")
        .eq("id", id)
        .maybeSingle();

      if (listingError) throw listingError;
      if (!listing) return res.status(404).json({ error: "Listing not found" });
      if (listing.proprietario_id !== authedReq.userId) {
        return res.status(403).json({ error: "Not authorized" });
      }

      // A signed contract still in progress must be ended first (from the
      // contract page), otherwise the room could be rented twice.
      const { count: signedCount, error: signedError } = await supabaseAdmin
        .from("contratti")
        .select("id", { count: "exact", head: true })
        .eq("stanza_id", id)
        .in("stato", [...SIGNED_CONTRACT_STATUSES]);
      if (signedError) throw signedError;
      if ((signedCount ?? 0) > 0) {
        return res.status(409).json({ error: "Room has a signed contract", code: "has_signed_contract" });
      }

      const rpcError = await releaseRoom(id, authedReq.userId);
      if (rpcError) {
        // Error codes raised by public.libera_stanza.
        if (rpcError.code === "RM001") return res.status(403).json({ error: "Not authorized" });
        if (rpcError.code === "RM005") return res.status(404).json({ error: "Listing not found" });
        if (rpcError.code === "RM006") {
          return res.status(409).json({ error: "Room is not accepted", code: "not_accepted" });
        }
        logger.error({ error: errorForLog(rpcError) }, "Error releasing room");
        return res.status(500).json({ error: "Internal server error" });
      }

      return res.json({ success: true });
    } catch (error) {
      logger.error({ error: errorForLog(error) }, "Error releasing room");
      return res.status(500).json({ error: "Internal server error" });
    }
  });


// PUT /api/owner/listings/:id
// Update a listing for the current owner.
router.put(API_ROUTE_PATHS.OWNER_LISTING_BY_ID, requireAuth, async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: "Invalid listing ID" });
    }

    const authedReq = req as typeof req & { userId: string };

    // Same rule as creating (RMY-16): an account that lost owner status can no longer edit.
    if (!(await isOwnerAccount(authedReq.userId))) {
      return res.status(403).json({ error: "Only verified owners can edit listings" });
    }

    // Same schema as POST (RMY-16): lengths, price range, postcode, numeric
    // coordinates, and only values of the database enums for the features.
    const parsed = ListingInputBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Dati non validi", details: parsed.error.issues });
    }
    const {
      title,
      description,
      price,
      propertyType,
      apartmentLayout,
      furnished,
      petsAllowed,
      smokersAllowed,
      features,
      address,
      city,
      postcode,
      latitude,
      longitude,
      depositMode,
    } = parsed.data;

    // Load current row to verify ownership and get the current feature columns
    const { data: currentRow, error: fetchError } = await supabaseAdmin
      .from("stanze")
      .select(`id, ${ROOM_FEATURE_COLUMNS},
        garanzia_modalita,
        verifica_stato, indirizzo, citta, cap, latitudine, longitudine`)
      .eq("id", id)
      .eq("proprietario_id", authedReq.userId)
      .single();

    if (fetchError) {
      if (fetchError.code === "PGRST116") {
        return res.status(404).json({ error: "Listing not found" });
      }
      throw fetchError;
    }

    if (!currentRow) {
      return res.status(404).json({ error: "Listing not found" });
    }

    // Tipologia / taglio / furnished / pets / smokers / feature groups -> columns of `stanze`.
    // Fields missing from the body keep their current value; `servizi` values not
    // managed by the form are kept as they are.
    const currentFeatureColumns = currentRow as Partial<RoomFeatureColumns>;
    const currentFeatures = roomColumnsToListingFeatures(currentFeatureColumns);
    const featureColumns = listingFeaturesToRoomColumns(
      {
        propertyType: propertyType !== undefined ? propertyType : currentFeatures.propertyType,
        apartmentLayout: apartmentLayout !== undefined ? apartmentLayout : currentFeatures.apartmentLayout,
        furnished: furnished ?? currentFeatures.furnished,
        petsAllowed: petsAllowed ?? currentFeatures.petsAllowed,
        smokersAllowed: smokersAllowed ?? currentFeatures.smokersAllowed,
        features: features ?? currentFeatures.features,
      },
      currentFeatureColumns.servizi,
    );

    // Build update object (title and description are already trimmed by the schema)
    const updateData: Record<string, unknown> & { latitudine?: number; longitudine?: number } = {
      titolo: title,
      descrizione: description,
      prezzo: price,
      ...featureColumns,
      ...(depositMode !== undefined ? { garanzia_modalita: effectiveDepositMode(depositMode) } : {}),
      updated_at: new Date().toISOString(),
    };

    // Check if coordinates need updating
    const hasCoords =
      latitude !== undefined &&
      longitude !== undefined &&
      !(latitude === 0 && longitude === 0);

    if (hasCoords && latitude !== undefined && longitude !== undefined) {
      const latDiff =
        Math.abs(Number(currentRow.latitudine || 0) - latitude) > COORDINATE_CHANGE_TOLERANCE_DEGREES;
      const lngDiff =
        Math.abs(Number(currentRow.longitudine || 0) - longitude) > COORDINATE_CHANGE_TOLERANCE_DEGREES;
      if (latDiff || lngDiff) {
        // Update address-related fields and recompute university
        updateData.indirizzo = address ?? null;
        updateData.citta = city ?? null;
        updateData.cap = postcode ?? null;
        updateData.latitudine = latitude;
        updateData.longitudine = longitude;
        // Roomly checked the old address: the new one needs a new "visita di verifica".
        updateData.verifica_stato = "in_verifica";
        updateData.verificato_at = null;

        // Find nearest university (same logic as POST route)
        const { data: universities, error: uniError } = await supabaseAdmin
          .from("universita")
          .select("id, nome, latitudine, longitudine");
        if (!uniError && universities) {
          const match = nearestUniversity(
            latitude,
            longitude,
            (universities as unknown as UniversityPoint[]),
          );
          // Nessuna università nel raggio: si scollega quella vecchia, altrimenti
          // la stanza continuerebbe a comparire nelle ricerche di quella zona.
          updateData.universita_id = match ? match.university.id : null;
        }
      }
    }

    // Perform update
    const { error: updateError } = await supabaseAdmin
      .from("stanze")
      .update(updateData)
      .eq("id", id)
      .eq("proprietario_id", authedReq.userId);

    if (updateError) {
      logger.error({ error: errorForLog(updateError) }, "Error updating listing");
      return res.status(500).json({ error: "Internal server error" });
    }
    // The room moved: its nearby places are recomputed in the background.
    if (updateData.latitudine !== undefined && updateData.longitudine !== undefined) {
      refreshNearbyPlaces(id, updateData.latitudine, updateData.longitudine);
    }

    return res.json({ id });
  } catch (error) {
    logger.error({ error: errorForLog(error) }, "Error updating listing for owner");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.delete(API_ROUTE_PATHS.OWNER_LISTING_BY_ID, requireAuth, async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: "Invalid listing ID" });
    }

    const authedReq = req as typeof req & { userId: string };
    const { data: listing, error: listingError } = await supabaseAdmin
      .from("stanze")
      .select("id")
      .eq("id", id)
      .eq("proprietario_id", authedReq.userId)
      .maybeSingle();

    if (listingError) throw listingError;
    if (!listing) return res.status(404).json({ error: "Listing not found" });

    // Contracts are kept for the owner's records (and the accountant): a room
    // with any contract cannot be deleted. Checked first, so nothing else
    // (photos, chats) is removed when the delete is refused.
    const { count: contractCount, error: contractsError } = await supabaseAdmin
      .from("contratti")
      .select("id", { count: "exact", head: true })
      .eq("stanza_id", id);
    if (contractsError) throw contractsError;
    if ((contractCount ?? 0) > 0) {
      return res.status(409).json({ error: "Listing has contracts", code: "has_contracts" });
    }

    const { data: photos, error: photosError } = await supabaseAdmin
      .from("stanze_foto")
      .select("url")
      .eq("stanza_id", id);

    if (photosError) throw photosError;

    const { data: conversations, error: conversationsError } = await supabaseAdmin
      .from("conversazioni")
      .select("id")
      .eq("stanza_id", id);

    if (conversationsError) throw conversationsError;

    const conversationIds = (conversations ?? []).map((conversation) => conversation.id);
    if (conversationIds.length > 0) {
      const { error: messagesError } = await supabaseAdmin
        .from("messaggi")
        .delete()
        .in("conversazione_id", conversationIds);

      if (messagesError) throw messagesError;

      const { error: participantsError } = await supabaseAdmin
        .from("conversazioni_utenti")
        .delete()
        .in("conversazione_id", conversationIds);

      if (participantsError) throw participantsError;

      const { error: conversationsDeleteError } = await supabaseAdmin
        .from("conversazioni")
        .delete()
        .in("id", conversationIds);

      if (conversationsDeleteError) throw conversationsDeleteError;
    }

    const { error: photosDeleteError } = await supabaseAdmin
      .from("stanze_foto")
      .delete()
      .eq("stanza_id", id);

    if (photosDeleteError) throw photosDeleteError;

    const { data: deletedListing, error: deleteError } = await supabaseAdmin
      .from("stanze")
      .delete()
      .eq("id", id)
      .eq("proprietario_id", authedReq.userId)
      .select("id")
      .maybeSingle();

    if (deleteError) throw deleteError;
    if (!deletedListing) return res.status(404).json({ error: "Listing not found" });

    const photoPaths = [...new Set(
      (photos ?? [])
        .map((photo) => getRoomPhotoPath(photo.url))
        .filter((path): path is string => path !== null),
    )];

    if (photoPaths.length > 0) {
      const { error: storageError } = await supabaseAdmin.storage
        .from(ROOM_PHOTO_BUCKET)
        .remove(photoPaths);

      if (storageError) {
        logger.warn({ error: errorForLog(storageError) }, "Listing was deleted, but its photos could not be removed from storage");
      }
    }

    return res.json({ success: true });
  } catch (error) {
    logger.error({ error: errorForLog(error) }, "Error deleting owner listing");
    return res.status(500).json({ error: "Internal server error" });
  }
});

export default router;