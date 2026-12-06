import * as zod from "zod";

// Rules of the "Accordo Territoriale per il Comune di Napoli" (L. 431/1998,
// D.M. 16 gennaio 2017), signed 29 April 2025 and filed 24 July 2025, and the
// contract types Roomly supports. Shared by the backend (it blocks a rent that
// is out of range) and the frontend (it shows the range while the owner types).
//
//   Allegato A  city split into 7 areas by cadastral section + sheet (foglio)
//   Elenchi 1-5 "strade di pregio": higher rents; a few streets move to the next area
//   Allegato B  min/max rent per area, euro per m² per YEAR, plus increases
//   Allegato C  band (fascia) inside the area from 22 features; conventional surface
//
// Roomly only prepares or imports contracts in Napoli. The figures below were
// transcribed from the signed PDF published by Federproprietà Napoli: when the
// associations update them (ISTAT, from the third year) change them here.

// ===================== CONFIGURATION =====================

/** The only city where Roomly contracts are available (stanze.citta, Italian name). */
export const CONTRACT_CITY = "Napoli" as const;

/** Rent regime chosen by the owner on the listing. */
export const RENT_REGIMES = ["concordato", "libero"] as const;
export type RentRegime = (typeof RENT_REGIMES)[number];
export const RentRegimeSchema = zod.enum(RENT_REGIMES);

/**
 * Contract types stored in contratti.tipo. Derived by deriveContractType, never chosen by hand.
 *   transitorio_studenti   art. 5 c. 2-3 L. 431/98, concordato, 6-36 months
 *   transitorio_ordinario  art. 5 c. 1 L. 431/98, concordato, 1-18 months, documented need
 *   libero_4_4             art. 2 c. 1 L. 431/98, free rent, 4 years + 4 automatic
 */
export const CONTRACT_TYPES = ["transitorio_studenti", "transitorio_ordinario", "libero_4_4"] as const;
export type ContractType = (typeof CONTRACT_TYPES)[number];
export const ContractTypeSchema = zod.enum(CONTRACT_TYPES);

/** Duration limits per type, in months (art. 22 and art. 11 of the accordo). */
export const STUDENT_CONTRACT_MONTHS = { MIN: 6, MAX: 36 } as const;
export const ORDINARY_TRANSITORY_MONTHS = { MIN: 1, MAX: 18 } as const;
/** 4+4: first term after 4 years, renewed by law for 4 more (art. 2 c. 1 L. 431/98). */
export const FREE_CONTRACT_YEARS = 4 as const;
/** Tenant's notice to leave a 4+4 contract (months). */
export const FREE_CONTRACT_TENANT_NOTICE_MONTHS = 6 as const;
/** Owner's notice of non-renewal before the first term of a 4+4 (months, art. 3 L. 431/98). */
export const FREE_CONTRACT_OWNER_NOTICE_MONTHS = 6 as const;
/**
 * Reasons that let the owner deny the renewal at the first term (art. 3 c. 1
 * L. 431/1998, letters a–g). Labels live in the frontend translations.
 *   a  the home is needed for the owner, spouse, parents, children or relatives (2nd degree)
 *   b  owner is a company/body that needs it for its public, social or religious aims
 *   c  the tenant has another free and suitable home in the same comune
 *   d  the building is badly damaged and must be rebuilt, or its safety is at risk
 *   e  the building must be fully renovated or demolished (works incompatible with the tenant)
 *   f  the tenant does not live in the home continuously without a good reason
 *   g  the owner wants to sell and owns no other home besides their own
 */
export const ART3_REASONS = ["art3_a", "art3_b", "art3_c", "art3_d", "art3_e", "art3_f", "art3_g"] as const;
export type Art3Reason = (typeof ART3_REASONS)[number];

/** Tax facts shown to an owner who picks the free regime (confirmed explicitly). */
export const FREE_REGIME_FLAT_TAX_PCT = 21 as const;
export const CONCORDATO_FLAT_TAX_PCT = 10 as const;

/** Cadastral sections of Napoli (codice sezione urbana) and their names. */
export const NAPOLI_SECTIONS = {
  AVV: "Avvocata",
  BAR: "Barra",
  CHA: "Chiaiano",
  CHI: "Chiaia",
  MER: "Mercato",
  MON: "Montecalvario",
  PEN: "Pendino",
  PIA: "Pianura",
  PON: "Ponticelli",
  POR: "Porto",
  SCA: "San Carlo all'Arena",
  SEC: "Secondigliano",
  SFE: "San Ferdinando",
  SGO: "San Giovanni a Teduccio",
  SGU: "San Giuseppe",
  SLO: "San Lorenzo",
  SOC: "Soccavo",
  SPI: "San Pietro a Patierno",
  STE: "Stella",
  VIC: "Vicaria",
} as const;
export type NapoliSection = keyof typeof NAPOLI_SECTIONS;
export const NAPOLI_SECTION_CODES = Object.keys(NAPOLI_SECTIONS) as NapoliSection[];

/** Allegato A: sheets (fogli) of each section in each area. */
const AREA_SHEETS: Record<1 | 2 | 3 | 4 | 5 | 6 | 7, Partial<Record<NapoliSection, number[]>>> = {
  1: { CHA: [5], PIA: [1], SCA: [1] },
  2: {
    AVV: [1],
    CHA: [1, 2, 6, 8],
    PIA: [2, 3, 4, 5, 9],
    PON: [2, 3, 4, 5],
    SCA: [2, 3, 4],
    SEC: [1],
    SPI: [1, 2, 3, 5, 7],
  },
  3: {
    BAR: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
    CHA: [3, 4, 7, 9, 10, 11],
    CHI: [1, 2],
    PIA: [6, 7, 8, 11],
    PON: [1, 6, 7, 8, 9, 10, 11, 12, 16],
    SCA: [5, 6, 7, 8, 9, 10, 12, 14, 15, 24, 25],
    SEC: [2, 3, 4, 5, 6, 7, 8, 9, 10],
    SGO: [1, 2, 3, 4, 6, 7, 8, 9],
    SOC: [1, 2, 3],
    SPI: [6, 8, 9],
    VIC: [1],
  },
  4: {
    AVV: [2, 4, 7, 10, 11, 12],
    CHI: [3, 4, 5, 6, 20, 21, 22, 26, 39, 41],
    MER: [1, 2, 10, 11, 12],
    PIA: [10, 12, 13, 14],
    PON: [13, 14, 15, 17],
    SCA: [11, 13, 16, 19, 21, 22, 23],
    SGO: [5],
    SOC: [7, 8, 9],
    SPI: [4],
    STE: [2, 3, 4, 5, 6],
    VIC: [2, 3, 5, 6, 8, 10, 11, 12, 13],
  },
  5: {
    AVV: [3, 5, 6, 9],
    CHI: [7, 8, 9, 23, 27, 28],
    MER: [3, 4, 5, 6, 7, 8, 9],
    MON: [1, 2, 3, 4],
    PEN: [1, 2],
    POR: [1],
    SCA: [17, 18, 20],
    SGU: [1],
    SLO: [1, 2],
    SOC: [4, 5, 6],
    STE: [1],
    VIC: [4, 7, 9, 14, 15],
  },
  6: {
    AVV: [8, 13, 14, 15, 16],
    CHI: [12, 24, 31, 32, 33, 34],
    POR: [2, 3],
    SGU: [2],
  },
  7: {
    CHI: [10, 11, 13, 14, 15, 16, 17, 18, 19, 25, 29, 30, 35, 36, 37, 38, 40],
    SFE: [1, 2, 3, 4, 5],
  },
};

export type NapoliArea = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** Allegato B: rent per m² per YEAR, euro, minimum and maximum of each area. */
export const AREA_RENT_EUR_PER_SQM_YEAR: Record<NapoliArea, { min: number; max: number }> = {
  1: { min: 22, max: 47 },
  2: { min: 26, max: 69 },
  3: { min: 31, max: 81 },
  4: { min: 40, max: 90 },
  5: { min: 47, max: 113 },
  6: { min: 51, max: 135 },
  7: { min: 71, max: 169 },
};

/**
 * "Strade di pregio" (elenchi 1-5): street, section, sheets. `moved` lists the
 * sheets marked (*) in the accordo: on those the street belongs to the list's
 * area even though Allegato A puts the sheet in the area before it.
 */
type PrestigeStreet = { street: string; section: NapoliSection; sheets: number[]; moved?: number[] };
const PRESTIGE_LISTS: { area: NapoliArea; increasePct: number; streets: PrestigeStreet[] }[] = [
  {
    area: 3,
    increasePct: 20,
    streets: [
      { street: "Corso Secondigliano", section: "SEC", sheets: [4, 5, 8, 9] },
      { street: "Corso Secondigliano", section: "SCA", sheets: [10] },
      { street: "Via A. Righi", section: "CHI", sheets: [1, 2] },
      { street: "Corso Italia", section: "SEC", sheets: [5, 6] },
      { street: "Via Cinthia", section: "SOC", sheets: [3] },
      { street: "Via Leonardo Bianchi", section: "CHA", sheets: [9, 11] },
    ],
  },
  {
    area: 4,
    increasePct: 25,
    streets: [
      { street: "Via Tarsia", section: "AVV", sheets: [11, 12] },
      { street: "Via Foria", section: "SCA", sheets: [21, 23] },
      { street: "Via Foria", section: "STE", sheets: [6] },
      { street: "Piazza Carlo III", section: "VIC", sheets: [10, 11] },
      { street: "Piazza Carlo III", section: "SCA", sheets: [21] },
      { street: "Via Foria", section: "VIC", sheets: [11, 12] },
      { street: "Corso Garibaldi", section: "VIC", sheets: [10] },
      { street: "Via Cesare Rosaroll", section: "VIC", sheets: [11, 12, 13] },
      { street: "Via Domenico Cirillo", section: "VIC", sheets: [12] },
      { street: "Via Duomo", section: "VIC", sheets: [12] },
      { street: "Via Tribunali", section: "VIC", sheets: [13] },
      { street: "Corso Malta", section: "VIC", sheets: [3] },
      { street: "Via Michelangelo da Caravaggio", section: "CHI", sheets: [41] },
      { street: "Via Salvator Rosa", section: "AVV", sheets: [10, 11, 12] },
      { street: "Via Diocleziano", section: "CHI", sheets: [21, 22] },
      { street: "Via Cinthia", section: "CHI", sheets: [4, 5, 41] },
      { street: "Via Cinthia", section: "SOC", sheets: [7] },
      { street: "Corso Vittorio Emanuele", section: "AVV", sheets: [11] },
      { street: "Via B. Guidetti", section: "CHI", sheets: [5] },
      { street: "Via G. Natta", section: "CHI", sheets: [5] },
      { street: "Viale M. Bakunin", section: "CHI", sheets: [5] },
      { street: "Via V. Tiberio", section: "CHI", sheets: [5] },
    ],
  },
  {
    area: 5,
    increasePct: 30,
    streets: [
      { street: "Corso Umberto I", section: "MER", sheets: [3, 7] },
      { street: "Corso Umberto I", section: "PEN", sheets: [1] },
      { street: "Via Toledo", section: "MON", sheets: [2, 4] },
      { street: "Via Toledo", section: "SGU", sheets: [1] },
      { street: "Via Toledo", section: "AVV", sheets: [], moved: [12] },
      { street: "Piazza Carità", section: "MON", sheets: [4] },
      { street: "Via Benedetto Croce", section: "SGU", sheets: [1] },
      { street: "Piazza Nicola Amore", section: "PEN", sheets: [1] },
      { street: "Via Duomo", section: "PEN", sheets: [1] },
      { street: "Via Duomo", section: "MER", sheets: [7] },
      { street: "Via Duomo", section: "SLO", sheets: [2] },
      { street: "Piazza Dante", section: "SGU", sheets: [1] },
      { street: "Piazza Dante", section: "SLO", sheets: [1] },
      { street: "Piazza Dante", section: "AVV", sheets: [], moved: [12] },
      { street: "Piazza Bellini", section: "SLO", sheets: [1] },
      { street: "Via Michelangelo da Caravaggio", section: "CHI", sheets: [9] },
      { street: "Viale Augusto", section: "CHI", sheets: [7, 8, 23] },
      { street: "Viale Colli Aminei", section: "SCA", sheets: [17, 18, 20] },
      { street: "Viale Colli Aminei", section: "STE", sheets: [1] },
      { street: "Viale Raffaello", section: "MON", sheets: [1] },
      { street: "Piazza Cavour", section: "SLO", sheets: [1] },
      { street: "Piazza Cavour", section: "STE", sheets: [], moved: [6] },
      { street: "Piazza Museo Nazionale", section: "SLO", sheets: [1] },
      { street: "Piazza Museo Nazionale", section: "STE", sheets: [], moved: [6] },
      { street: "Via dell'Epomeo", section: "SOC", sheets: [4, 5] },
      { street: "Via Salvator Rosa", section: "AVV", sheets: [9] },
      { street: "Via Diocleziano", section: "CHI", sheets: [7, 28] },
      { street: "Via Cinthia", section: "SOC", sheets: [4] },
      { street: "Corso Malta", section: "VIC", sheets: [4] },
      { street: "Corso Garibaldi", section: "VIC", sheets: [14] },
      { street: "Corso Garibaldi", section: "MER", sheets: [3, 7, 8] },
      { street: "Piazza Garibaldi", section: "VIC", sheets: [9, 14] },
      { street: "Piazza Garibaldi", section: "MER", sheets: [3] },
      { street: "Via Piave", section: "SOC", sheets: [6] },
      { street: "Via Giovanni Porzio (C.D.N.)", section: "VIC", sheets: [9, 15] },
      { street: "Via Tarsia", section: "MON", sheets: [2] },
      { street: "Via Rosaroll", section: "VIC", sheets: [14] },
      { street: "Via dei Tribunali", section: "SGU", sheets: [1] },
      { street: "Via dei Tribunali", section: "SLO", sheets: [1, 2] },
      { street: "Via dei Tribunali", section: "PEN", sheets: [1] },
      { street: "Corso Vittorio Emanuele", section: "MON", sheets: [1, 2, 3, 4] },
      { street: "Via Pessina", section: "SLO", sheets: [1] },
      { street: "Via Pessina", section: "AVV", sheets: [], moved: [12] },
      { street: "Via Mezzocannone", section: "SGU", sheets: [1] },
      { street: "Via Mezzocannone", section: "POR", sheets: [1] },
      { street: "Via Taddeo da Sessa", section: "VIC", sheets: [7] },
    ],
  },
  {
    area: 6,
    increasePct: 30,
    streets: [
      { street: "Piazza e Galleria Vanvitelli", section: "AVV", sheets: [15] },
      { street: "Via Cimarosa", section: "AVV", sheets: [14, 15] },
      { street: "Piazza Fuga", section: "AVV", sheets: [15] },
      { street: "Via L. Sanfelice", section: "AVV", sheets: [15] },
      { street: "Via G. Toma", section: "AVV", sheets: [15] },
      { street: "Via Morghen", section: "AVV", sheets: [15, 16] },
      { street: "Via A. Mancini", section: "AVV", sheets: [15] },
      { street: "Via F.P. Michetti", section: "AVV", sheets: [15] },
      { street: "Via G. Donizetti", section: "AVV", sheets: [15] },
      { street: "Via G. Puccini", section: "AVV", sheets: [15] },
      { street: "Via G. Bernini", section: "AVV", sheets: [15] },
      { street: "Via Enrico Alvino", section: "AVV", sheets: [15] },
      { street: "Via Merliani", section: "AVV", sheets: [15] },
      { street: "Via F. Solimena", section: "AVV", sheets: [15] },
      { street: "Via M. Stanzione", section: "AVV", sheets: [15] },
      { street: "Piazzetta Aniello Falcone", section: "AVV", sheets: [14] },
      { street: "Via Kagoshima", section: "AVV", sheets: [14] },
      { street: "Via Ugo Ricci", section: "AVV", sheets: [14] },
      { street: "Viale Michelangelo", section: "AVV", sheets: [15, 16] },
      { street: "Via Kerbaker", section: "AVV", sheets: [15] },
      { street: "Via F. Palizzi", section: "CHI", sheets: [12] },
      { street: "Via F. Palizzi", section: "AVV", sheets: [15] },
      { street: "Via Bonito", section: "AVV", sheets: [16] },
      { street: "Via Torrione S. Martino", section: "AVV", sheets: [15, 16] },
      { street: "Via Medina", section: "SGU", sheets: [2] },
      { street: "Via Medina", section: "POR", sheets: [2] },
      { street: "Via S. Giacomo", section: "SGU", sheets: [2] },
      { street: "Via Toledo", section: "SGU", sheets: [2] },
      { street: "Via Ponte di Tappia", section: "SGU", sheets: [2] },
      { street: "Piazza Municipio", section: "SGU", sheets: [2] },
      { street: "Piazza Municipio", section: "POR", sheets: [2, 3] },
      { street: "Via T. Caravita", section: "SGU", sheets: [2] },
      { street: "Piazza Fanzago (Bernini)", section: "AVV", sheets: [15] },
      { street: "Piazza degli Artisti", section: "AVV", sheets: [8, 15] },
      { street: "Piazza Medaglie d'Oro", section: "AVV", sheets: [8] },
      { street: "Viale Raffaello", section: "AVV", sheets: [16] },
      { street: "Corso Umberto I", section: "POR", sheets: [2] },
      { street: "Piazza Matteotti", section: "SGU", sheets: [2] },
      { street: "Corso Europa", section: "AVV", sheets: [13, 14] },
      { street: "Corso Europa", section: "CHI", sheets: [], moved: [9] },
      { street: "Piazza G. Bovio", section: "POR", sheets: [2] },
      { street: "Via Manzoni", section: "CHI", sheets: [], moved: [9] },
      { street: "Via G. Santacroce", section: "MON", sheets: [], moved: [1] },
      { street: "Via Piave", section: "CHI", sheets: [], moved: [9] },
      { street: "Via Piave", section: "AVV", sheets: [13] },
      { street: "Via Salvator Rosa", section: "AVV", sheets: [8, 16] },
      { street: "Via Tasso", section: "AVV", sheets: [14] },
      { street: "Corso Vittorio Emanuele", section: "AVV", sheets: [16] },
      { street: "Corso Vittorio Emanuele", section: "CHI", sheets: [12] },
      { street: "Piazza Carità", section: "SGU", sheets: [2] },
      { street: "Via Mezzocannone", section: "POR", sheets: [2] },
      { street: "Via Cotronei", section: "AVV", sheets: [15] },
      { street: "Via F. Cilea", section: "SOC", sheets: [], moved: [6] },
      { street: "Via F. Cilea", section: "AVV", sheets: [], moved: [13] },
    ],
  },
  {
    area: 7,
    increasePct: 30,
    streets: [
      { street: "Via Mergellina", section: "CHI", sheets: [18] },
      { street: "Via Caracciolo", section: "CHI", sheets: [14, 16, 18, 19] },
      { street: "Via Partenope", section: "SFE", sheets: [3, 4] },
      { street: "Via Nazario Sauro", section: "SFE", sheets: [4, 5] },
      { street: "Via Posillipo", section: "CHI", sheets: [25, 29, 30, 35, 36, 37] },
      { street: "Via Orazio", section: "CHI", sheets: [18, 25, 40] },
      { street: "Via Catullo", section: "CHI", sheets: [18, 25] },
      { street: "Via Nevio", section: "CHI", sheets: [25] },
      { street: "Via Pacuvio", section: "CHI", sheets: [40] },
      { street: "Via Scipione Capece", section: "CHI", sheets: [25] },
      { street: "Via Petrarca", section: "CHI", sheets: [25, 29, 30, 35, 36, 37], moved: [33] },
      { street: "Via Stazio", section: "CHI", sheets: [40] },
      { street: "Via Marechiaro", section: "CHI", sheets: [35] },
      { street: "Via F. Russo", section: "CHI", sheets: [36] },
      { street: "Piazza S. Di Giacomo", section: "CHI", sheets: [36] },
      { street: "Via S. Strato", section: "CHI", sheets: [35] },
      { street: "Via V. Padula", section: "CHI", sheets: [35], moved: [33] },
      { street: "Discesa Gaiola", section: "CHI", sheets: [35], moved: [34] },
      { street: "Via Morelli", section: "SFE", sheets: [3] },
      { street: "Piazza dei Martiri", section: "CHI", sheets: [16] },
      { street: "Piazza dei Martiri", section: "SFE", sheets: [3] },
      { street: "Via Calabritto", section: "CHI", sheets: [16] },
      { street: "Via Calabritto", section: "SFE", sheets: [3] },
      { street: "Via Filangieri", section: "CHI", sheets: [16, 17] },
      { street: "Via dei Mille", section: "CHI", sheets: [15, 16, 17] },
      { street: "Piazza Vittoria", section: "CHI", sheets: [16] },
      { street: "Piazza Vittoria", section: "SFE", sheets: [3] },
      { street: "Via Cesario Console", section: "SFE", sheets: [2, 3, 4] },
      { street: "Via Carducci", section: "CHI", sheets: [16] },
      { street: "Via S. Pasquale", section: "CHI", sheets: [15, 16] },
      { street: "Via Vittoria Colonna", section: "CHI", sheets: [15, 16] },
      { street: "Via Crispi", section: "CHI", sheets: [14, 15] },
      { street: "Via del Parco Margherita", section: "CHI", sheets: [15] },
      { street: "Parco Grifeo (via privata)", section: "CHI", sheets: [11] },
      { street: "Corso Vittorio Emanuele", section: "CHI", sheets: [10, 11, 13, 14, 15, 17, 19, 38] },
      { street: "Riviera di Chiaia", section: "CHI", sheets: [13, 14, 16, 19] },
      { street: "Via Manzoni", section: "CHI", sheets: [10, 25, 29, 35, 36, 37, 38, 40], moved: [24, 33] },
      { street: "Viale A. Gramsci", section: "CHI", sheets: [19] },
      { street: "Via A. Falcone", section: "AVV", sheets: [], moved: [14, 15] },
      { street: "Piazza S. Pasquale", section: "CHI", sheets: [16] },
      { street: "Via M. Schipa", section: "CHI", sheets: [13] },
      { street: "Via G. Santacroce", section: "AVV", sheets: [], moved: [16] },
      { street: "Via G. Serra", section: "SFE", sheets: [1, 3] },
      { street: "Via S. Lucia", section: "SFE", sheets: [3, 4] },
      { street: "Via S. Brigida", section: "SFE", sheets: [1] },
      { street: "Via S. Carlo", section: "SFE", sheets: [1] },
      { street: "Via C. Poerio", section: "CHI", sheets: [16] },
      { street: "Via Verdi", section: "SFE", sheets: [1] },
      { street: "Via Toledo", section: "SFE", sheets: [1] },
      { street: "Piazza Trieste e Trento", section: "SFE", sheets: [1] },
      { street: "Piazza Amedeo", section: "CHI", sheets: [15] },
      { street: "Parco Comola Ricci (via privata)", section: "CHI", sheets: [10, 38] },
      { street: "Largo Sermoneta", section: "CHI", sheets: [18, 25] },
      { street: "Piazza S. Luigi", section: "CHI", sheets: [30] },
      { street: "Piazza Sannazzaro", section: "CHI", sheets: [18, 19] },
      { street: "Via della Cavallerizza", section: "CHI", sheets: [16] },
      { street: "Via Chiatamone", section: "SFE", sheets: [3, 4] },
      { street: "Via Generale Giordano Orsini", section: "SFE", sheets: [4] },
      { street: "Via G. Martucci", section: "CHI", sheets: [15] },
      { street: "Via Bisignano", section: "CHI", sheets: [16] },
      { street: "Via Filippo Palizzi", section: "CHI", sheets: [11] },
      { street: "Parco Matarazzo (via privata)", section: "CHI", sheets: [10, 40] },
      { street: "Via Tasso", section: "CHI", sheets: [11, 38] },
      { street: "Piazza Municipio", section: "SFE", sheets: [1] },
      { street: "Viale Maria Cristina di Savoia", section: "CHI", sheets: [38] },
      { street: "Via Andrea d'Isernia", section: "CHI", sheets: [13, 14] },
      { street: "Via Giovenale", section: "CHI", sheets: [40] },
      { street: "Via Fedro", section: "CHI", sheets: [10] },
      { street: "Via Monte di Dio", section: "SFE", sheets: [3] },
      { street: "Piazzetta Aniello Falcone", section: "AVV", sheets: [], moved: [14] },
      { street: "Via Chiaia", section: "CHI", sheets: [17] },
      { street: "Via Chiaia", section: "SFE", sheets: [1, 3] },
      { street: "Via Arangio Ruiz", section: "CHI", sheets: [13] },
      { street: "Piazzetta Ascensione", section: "CHI", sheets: [14, 15, 16] },
      { street: "Via Ascensione", section: "CHI", sheets: [14, 15, 16] },
      { street: "Via Scarlatti", section: "AVV", sheets: [], moved: [14, 15] },
      { street: "Via Luca Giordano", section: "AVV", sheets: [], moved: [14, 15] },
    ],
  },
];

/**
 * Allegato C, parte prima: the 22 features. The band (fascia) depends on how
 * many the home has. Element 21 (Wi-Fi) counts only for transitory and student
 * contracts, which are the only concordato types Roomly supports.
 */
export const CONCORDATO_FEATURES = [
  "ascensore",
  "doppi_servizi",
  "cortile_spazi_comuni",
  "balcone_terrazzo_cantina",
  "riscaldamento",
  "area_verde_pertinenza",
  "condizionamento",
  "portierato",
  "ristrutturato_10_anni",
  "allarme",
  "attico",
  "videocitofono",
  "antenna_centralizzata",
  "manutenzione_ottima",
  "porta_blindata",
  "doppi_vetri",
  "classe_energetica_a_d",
  "posto_auto",
  "cucina_abitabile",
  "barriere_architettoniche",
  "wifi",
  "risparmio_energetico",
] as const;
export type ConcordatoFeature = (typeof CONCORDATO_FEATURES)[number];

/** Band (fascia) from the number of features: ≤3 → 1ª, 4 → 2ª, 5 → 3ª, ≥6 → 4ª; share of the min–max range. */
const BANDS: { minFeatures: number; from: number; to: number }[] = [
  { minFeatures: 6, from: 0.76, to: 1 },
  { minFeatures: 5, from: 0.51, to: 0.75 },
  { minFeatures: 4, from: 0.26, to: 0.5 },
  { minFeatures: 0, from: 0.01, to: 0.25 },
];

/** Allegato C, parte seconda: share of each surface counted in the conventional surface. */
export const SURFACE_WEIGHTS = {
  utile: 1,
  box: 0.6,
  balconi: 0.25,
  posto_coperto_pertinenziale: 0.5,
  posto_scoperto_comune: 0.4,
  posto_scoperto_pertinenziale: 0.4,
  scoperta_esclusiva: 0.2,
  soppalco_veranda: 0.6,
  posto_coperto_comune: 0.4,
  altezza_sotto_240: 0.4,
  cantine: 0.3,
} as const;
export type SurfaceKind = keyof typeof SURFACE_WEIGHTS;
export const SURFACE_KINDS = Object.keys(SURFACE_WEIGHTS) as SurfaceKind[];

/** Increases of Allegato B, in percent (all "fino a", agreed by the parties). */
export const CONCORDATO_INCREASES_PCT = {
  /** Fully furnished with the inventory attached (student contracts). */
  ARREDATO_STUDENTI: 15,
  /** Transitorio ordinario, and the same when fully furnished. */
  TRANSITORIO_ORDINARIO: 20,
  TRANSITORIO_ORDINARIO_ARREDATO: 25,
  AMPIA_VEDUTA: 10,
  RISPARMIO_ENERGETICO: 10,
  GIARDINO: 30,
  /** Small homes: +1% per m² under 80 (35 m² → 44%), at most 50%. */
  SMALL_HOME_MAX: 50,
  /** All increases together never go above +100%. */
  TOTAL_MAX: 100,
} as const;
/** Homes below this conventional surface get the small-home increase (m²). */
export const SMALL_HOME_SQM = 80 as const;
/** Lowest rent allowed: the band minimum reduced by 30% (riduzioni "fino al 30%"). */
export const CONCORDATO_MAX_REDUCTION_PCT = 30 as const;

// ===================== SCHEMAS =====================

const Sqm = zod.number().finite().min(0).max(2000);

/** Data the owner gives on a Napoli concordato listing (stanze.dati_concordato, jsonb). */
export const ConcordatoListingData = zod.object({
  section: zod.enum(NAPOLI_SECTION_CODES as [NapoliSection, ...NapoliSection[]]),
  sheet: zod.number().int().min(1).max(200),
  /** One of prestigeStreetsFor(section, sheet), or null when the home is not on a listed street. */
  prestigeStreet: zod.string().trim().max(120).nullable(),
  surfaces: zod.object({
    utile: Sqm.refine((value) => value > 0),
    box: Sqm.optional(),
    balconi: Sqm.optional(),
    posto_coperto_pertinenziale: Sqm.optional(),
    posto_scoperto_comune: Sqm.optional(),
    posto_scoperto_pertinenziale: Sqm.optional(),
    scoperta_esclusiva: Sqm.optional(),
    soppalco_veranda: Sqm.optional(),
    posto_coperto_comune: Sqm.optional(),
    altezza_sotto_240: Sqm.optional(),
    cantine: Sqm.optional(),
  }),
  features: zod.array(zod.enum(CONCORDATO_FEATURES)).max(CONCORDATO_FEATURES.length),
  /** Energy class A documented by an APE issued after 1/1/2013: always the 4th band. */
  classAAfter2013: zod.boolean(),
  fullyFurnished: zod.boolean(),
  wideView: zod.boolean(),
  energySaving: zod.boolean(),
  garden: zod.boolean(),
  /** Renting one room: its m², the shared m² and how many rooms share them. Null = the whole home. */
  portion: zod
    .object({
      roomSqm: Sqm.refine((value) => value > 0),
      sharedSqm: Sqm,
      roomsSharing: zod.number().int().min(1).max(20),
    })
    .nullable(),
});
export type ConcordatoListingData = zod.infer<typeof ConcordatoListingData>;

// ===================== RULES =====================

/** Area of a cadastral section + sheet (Allegato A), or null when the sheet is not listed. */
export function areaOf(section: NapoliSection, sheet: number): NapoliArea | null {
  for (const [area, sections] of Object.entries(AREA_SHEETS)) {
    if (sections[section]?.includes(sheet)) return Number(area) as NapoliArea;
  }
  return null;
}

/** The listed streets that lie on this section + sheet (for the owner's picker). */
export function prestigeStreetsFor(section: NapoliSection, sheet: number): string[] {
  const names = new Set<string>();
  for (const list of PRESTIGE_LISTS) {
    for (const entry of list.streets) {
      if (entry.section === section && (entry.sheets.includes(sheet) || entry.moved?.includes(sheet))) names.add(entry.street);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b, "it"));
}

/** Area and prestige increase of a home, applying the streets moved to the next area. */
function placeOf(data: Pick<ConcordatoListingData, "section" | "sheet" | "prestigeStreet">) {
  const baseArea = areaOf(data.section, data.sheet);
  let area = baseArea;
  let prestigePct = 0;
  if (data.prestigeStreet) {
    for (const list of PRESTIGE_LISTS) {
      const entry = list.streets.find(
        (street) =>
          street.street === data.prestigeStreet &&
          street.section === data.section &&
          (street.sheets.includes(data.sheet) || street.moved?.includes(data.sheet)),
      );
      if (entry) {
        if (entry.moved?.includes(data.sheet)) area = list.area;
        prestigePct = Math.max(prestigePct, list.increasePct);
      }
    }
  }
  return { area, prestigePct };
}

/** Conventional surface (m²) from the surfaces the owner entered. */
export function conventionalSurface(surfaces: Partial<Record<SurfaceKind, number>>): number {
  const total = SURFACE_KINDS.reduce((sum, kind) => sum + (surfaces[kind] ?? 0) * SURFACE_WEIGHTS[kind], 0);
  return Math.round(total * 100) / 100;
}

/** Small-home increase: 79 − m² (35 m² → 44%), between 0 and 50%. */
const smallHomePct = (sqm: number) =>
  sqm >= SMALL_HOME_SQM ? 0 : Math.min(CONCORDATO_INCREASES_PCT.SMALL_HOME_MAX, Math.max(0, SMALL_HOME_SQM - 1 - Math.floor(sqm)));

const round2 = (value: number) => Math.round(value * 100) / 100;

export type ConcordatoRange = {
  area: NapoliArea;
  band: 1 | 2 | 3 | 4;
  featureCount: number;
  conventionalSqm: number;
  /** Share of the home rented (1 = the whole home). */
  share: number;
  increasePct: number;
  /** Lowest and highest monthly rent allowed, euro. */
  monthlyMin: number;
  monthlyMax: number;
};

export type ConcordatoRangeError = "sheet_unknown" | "surface_missing";

/**
 * Monthly rent range allowed by the accordo for this home and contract type.
 * Max: top of the band × (1 + increases, capped at +100%). Min: bottom of the band − 30%.
 */
export function concordatoRentRange(
  data: ConcordatoListingData,
  type: Exclude<ContractType, "libero_4_4">,
): { ok: true; range: ConcordatoRange } | { ok: false; error: ConcordatoRangeError } {
  const { area, prestigePct } = placeOf(data);
  if (!area) return { ok: false, error: "sheet_unknown" };
  const conventionalSqm = conventionalSurface(data.surfaces);
  if (conventionalSqm <= 0) return { ok: false, error: "surface_missing" };

  const featureCount = new Set(data.features).size;
  const bandIndex = data.classAAfter2013 ? 0 : BANDS.findIndex((band) => featureCount >= band.minFeatures);
  const band = BANDS[bandIndex];
  const { min, max } = AREA_RENT_EUR_PER_SQM_YEAR[area];
  const bandLow = min + band.from * (max - min);
  const bandHigh = min + band.to * (max - min);

  const furnishedPct =
    type === "transitorio_ordinario"
      ? data.fullyFurnished
        ? CONCORDATO_INCREASES_PCT.TRANSITORIO_ORDINARIO_ARREDATO
        : CONCORDATO_INCREASES_PCT.TRANSITORIO_ORDINARIO
      : data.fullyFurnished
        ? CONCORDATO_INCREASES_PCT.ARREDATO_STUDENTI
        : 0;
  const increasePct = Math.min(
    CONCORDATO_INCREASES_PCT.TOTAL_MAX,
    furnishedPct +
      prestigePct +
      smallHomePct(conventionalSqm) +
      (data.wideView ? CONCORDATO_INCREASES_PCT.AMPIA_VEDUTA : 0) +
      (data.energySaving ? CONCORDATO_INCREASES_PCT.RISPARMIO_ENERGETICO : 0) +
      (data.garden ? CONCORDATO_INCREASES_PCT.GIARDINO : 0),
  );

  // A room: the home's rent split by its m² plus its part of the shared m² (art. 13 and 24).
  const share = data.portion
    ? Math.min(1, (data.portion.roomSqm + data.portion.sharedSqm / data.portion.roomsSharing) / conventionalSqm)
    : 1;
  const yearlyToMonthly = (eurPerSqm: number) => (eurPerSqm * conventionalSqm * share) / 12;

  return {
    ok: true,
    range: {
      area,
      band: (BANDS.length - bandIndex) as 1 | 2 | 3 | 4,
      featureCount,
      conventionalSqm,
      share: round2(share),
      increasePct,
      monthlyMin: round2(yearlyToMonthly(bandLow * (1 - CONCORDATO_MAX_REDUCTION_PCT / 100))),
      monthlyMax: round2(yearlyToMonthly(bandHigh * (1 + increasePct / 100))),
    },
  };
}

// ===================== CONTRACT TYPE =====================

/** Adds whole months to a YYYY-MM-DD date (UTC, day clamped to the month's end). */
export function addMonthsIso(isoDate: string, months: number): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.toISOString().slice(0, 10);
}

/** End date of a 4+4 contract's first term: start + 4 years − 1 day. */
export function freeContractFirstTerm(startDate: string): string {
  const end = new Date(`${addMonthsIso(startDate, FREE_CONTRACT_YEARS * 12)}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() - 1);
  return end.toISOString().slice(0, 10);
}

/** End date of a 4+4 contract's second term (after the automatic renewal): start + 8 years − 1 day. */
export function freeContractSecondTerm(startDate: string): string {
  return freeContractFirstTerm(addMonthsIso(startDate, FREE_CONTRACT_YEARS * 12));
}

/** Last day the owner may send the notice of non-renewal: first term − 6 months. */
export function ownerNoticeDeadline(firstTerm: string): string {
  return addMonthsIso(firstTerm, -FREE_CONTRACT_OWNER_NOTICE_MONTHS);
}

/** Day a 4+4 tenancy ends after the tenant's withdrawal: communication + 6 months (never after the current term). */
export function withdrawalEndDate(communicatedOn: string, currentTerm: string): string {
  const end = addMonthsIso(communicatedOn, FREE_CONTRACT_TENANT_NOTICE_MONTHS);
  return end < currentTerm ? end : currentTerm;
}

/** The end date to show: the real end after a withdrawal or notice, otherwise the current term. */
export const effectiveEndDate = (row: { endDate: string; effectiveEnd: string | null }) => row.effectiveEnd ?? row.endDate;

/**
 * Length of a contract in months, as [whole months, months counting a started one].
 * 1 Sep → 31 Aug is [12, 12]; 1 Sep → 10 Sep next year is [12, 13].
 */
export function contractMonths(startDate: string, endDate: string): { whole: number; started: number } {
  const dayAfterEnd = new Date(`${endDate}T00:00:00Z`);
  dayAfterEnd.setUTCDate(dayAfterEnd.getUTCDate() + 1);
  const after = dayAfterEnd.toISOString().slice(0, 10);
  let whole = 0;
  while (addMonthsIso(startDate, whole + 1) <= after) whole += 1;
  return { whole, started: addMonthsIso(startDate, whole) < after ? whole + 1 : whole };
}

export type ContractTypeError = "city_not_supported" | "concordato_not_allowed";

/**
 * The contract type follows from the rules the team agreed, never from a manual pick:
 *   outside Napoli                                         → not available
 *   libero                                                 → 4+4 (dates fixed)
 *   concordato, 6–36 months, student enrolled and resident outside Napoli → transitorio studenti
 *   concordato, 1–18 months, documented need (art. 15)     → transitorio ordinario
 *   any other concordato                                   → not allowed
 */
export function deriveContractType(input: {
  city: string | null | undefined;
  regime: RentRegime;
  startDate: string;
  endDate: string;
  studentOutsideNapoli: boolean;
  documentedNeed: boolean;
}): { ok: true; type: ContractType } | { ok: false; error: ContractTypeError } {
  if ((input.city ?? "").trim() !== CONTRACT_CITY) return { ok: false, error: "city_not_supported" };
  if (input.regime === "libero") return { ok: true, type: "libero_4_4" };
  const { whole, started } = contractMonths(input.startDate, input.endDate);
  if (input.studentOutsideNapoli && whole >= STUDENT_CONTRACT_MONTHS.MIN && started <= STUDENT_CONTRACT_MONTHS.MAX) {
    return { ok: true, type: "transitorio_studenti" };
  }
  if (input.documentedNeed && whole >= ORDINARY_TRANSITORY_MONTHS.MIN && started <= ORDINARY_TRANSITORY_MONTHS.MAX) {
    return { ok: true, type: "transitorio_ordinario" };
  }
  return { ok: false, error: "concordato_not_allowed" };
}

/** Art. 15 of the accordo: needs that allow a transitorio ordinario, of the owner or of the tenant. */
export const ORDINARY_NEEDS = {
  proprietario: [
    "trasferimento_lavoro",
    "matrimonio",
    "rientro_estero",
    "abitazione_figli_studio",
    "motivi_studio",
    "cessazione_lavoro_alloggio_servizio",
    "altro_evento_certo",
  ],
  conduttore: [
    "lavoro_a_termine_altro_comune",
    "trasferimento_lavoro",
    "trasferimento_temporaneo_sede",
    "cure_assistenza_familiari",
    "acquisto_abitazione_18_mesi",
    "ristrutturazione_abitazione",
    "campagna_elettorale",
    "altro_evento_certo",
  ],
} as const;
export const ORDINARY_NEED_PARTIES = ["proprietario", "conduttore"] as const;
export type OrdinaryNeedParty = (typeof ORDINARY_NEED_PARTIES)[number];
export const OrdinaryNeedSchema = zod
  .object({
    party: zod.enum(ORDINARY_NEED_PARTIES),
    reason: zod.string().trim().min(1).max(60),
    /** Free text of the need as written in the contract. */
    detail: zod.string().trim().max(500).optional(),
  })
  .refine((need) => (ORDINARY_NEEDS[need.party] as readonly string[]).includes(need.reason), { message: "reason" });
export type OrdinaryNeed = zod.infer<typeof OrdinaryNeedSchema>;
