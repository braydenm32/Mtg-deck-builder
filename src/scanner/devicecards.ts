/**
 * What the picture index's printings are, small enough to keep on the phone:
 * for each row of scanner-data/art-index.bin, the card, set, collector number,
 * release date and finishes (scanner-data/art-cards.bin, made by
 * scripts/scanner/build-device-cards.mts from the card database).
 *
 * With it the phone can settle a scan by itself: the picture names the card,
 * the collector line names the printing, and both are checked here with no
 * trip to the server (identify.ts, identifyQuick). Prices aren't in it; the
 * page asks the server for those afterwards.
 *
 * File: "MTGC", u32 header length, JSON header, padding to 4 bytes, then
 *   u32 card[count]      index into header.cards (0xffffffff: not in the card database)
 *   u16 set[count]       index into header.sets
 *   u16 released[count]  days since 1990-01-01 (0: unknown)
 *   u8  flags[count]     bit 0 nonfoil, 1 foil, 2 etched, 3 promo set, 4-6 rarity, 7 the only printing
 *                        with its artwork (lists made before 20 Dec 2026 never set it)
 *   u8  rank[count]      variant rank (0 = a regular printing)
 *   u8  lang[count]      index into header.langs
 *
 * Plain TypeScript with no imports from the server, so it runs in the browser and in Node.
 */
import { frontFace, normCollectorNumber, normName, normSetCode } from '../lib/cards/normalize';
import type { CardLookup, Printing } from './lookup';

export interface DeviceCardsHeader {
  version: 1;
  count: number;
  builtAt: string;
  /** `builtAt` of the picture index these rows describe: the two files only work as a pair. */
  index: string;
  /** [oracle id, card name] */
  cards: [string, string][];
  /** [set code, set name] */
  sets: [string, string][];
  langs: string[];
  /** Collector numbers of every row, joined with "\n". */
  numbers: string;
  /** Rows whose printing is named differently from its card (reversible cards: "X // X"). */
  names: Record<string, string>;
}

/** One printing as the build script hands it over (null: the index has a row the database doesn't know). */
export interface DeviceCardRow {
  oracleId: string;
  /** The card's name (from the cards table). */
  cardName: string;
  /** The printing's own name. */
  name: string;
  set: string;
  setName: string;
  collectorNumber: string;
  lang: string;
  rarity: string;
  finishes: string[];
  releasedAt: string | null;
  variantRank: number;
  promo: boolean;
  /** No other printing in the card database has this artwork (by illustration id). */
  uniqueArt?: boolean;
}

const RARITIES = ['common', 'uncommon', 'rare', 'mythic', 'special', 'bonus'];
const FINISHES = ['nonfoil', 'foil', 'etched'];
const EPOCH = Date.UTC(1990, 0, 1);
const DAY = 86_400_000;
const NO_CARD = 0xffffffff;

function days(date: string | null): number {
  const t = date ? Date.parse(`${date.slice(0, 10)}T00:00:00Z`) : NaN;
  return Number.isFinite(t) ? Math.min(65535, Math.max(1, Math.round((t - EPOCH) / DAY))) : 0;
}

function dateOf(d: number): string | undefined {
  return d ? new Date(EPOCH + d * DAY).toISOString().slice(0, 10) : undefined;
}

/** Writes the file. `rows` are in the picture index's row order. */
export function encodeDeviceCards(rows: (DeviceCardRow | null)[], index: string, builtAt = new Date().toISOString()): Uint8Array {
  const count = rows.length;
  const cards: [string, string][] = [];
  const cardAt = new Map<string, number>();
  const sets: [string, string][] = [];
  const setAt = new Map<string, number>();
  const langs: string[] = [];
  const names: Record<string, string> = {};
  const card = new Uint32Array(count);
  const set = new Uint16Array(count);
  const released = new Uint16Array(count);
  const flags = new Uint8Array(count);
  const rank = new Uint8Array(count);
  const lang = new Uint8Array(count);
  const numbers: string[] = [];
  rows.forEach((r, i) => {
    if (!r) {
      card[i] = NO_CARD;
      numbers.push('');
      return;
    }
    let c = cardAt.get(r.oracleId);
    if (c === undefined) {
      c = cards.push([r.oracleId, r.cardName]) - 1;
      cardAt.set(r.oracleId, c);
    }
    card[i] = c;
    if (r.name !== r.cardName) names[i] = r.name;
    let s = setAt.get(r.set);
    if (s === undefined) {
      s = sets.push([r.set, r.setName]) - 1;
      setAt.set(r.set, s);
    }
    set[i] = s;
    released[i] = days(r.releasedAt);
    let f = 0;
    FINISHES.forEach((name, bit) => {
      if (r.finishes.includes(name)) f |= 1 << bit;
    });
    if (r.promo) f |= 8;
    f |= Math.max(0, RARITIES.indexOf(r.rarity)) << 4;
    if (r.uniqueArt) f |= 128;
    flags[i] = f;
    rank[i] = Math.min(255, Math.max(0, r.variantRank));
    let l = langs.indexOf(r.lang);
    if (l === -1) l = langs.push(r.lang) - 1;
    lang[i] = l;
    numbers.push(r.collectorNumber.replace(/\n/g, ' '));
  });
  const header: DeviceCardsHeader = { version: 1, count, builtAt, index, cards, sets, langs, numbers: numbers.join('\n'), names };
  const head = new TextEncoder().encode(JSON.stringify(header));
  let at = 8 + head.length;
  at += (4 - (at % 4)) % 4;
  const out = new Uint8Array(at + count * (4 + 2 + 2 + 1 + 1 + 1));
  out.set([77, 84, 71, 67]); // "MTGC"
  new DataView(out.buffer).setUint32(4, head.length, true);
  out.set(head, 8);
  for (const part of [card, set, released, flags, rank, lang]) {
    out.set(new Uint8Array(part.buffer), at);
    at += part.byteLength;
  }
  return out;
}

function hexId(bytes: Uint8Array, at: number): string {
  let s = '';
  for (let i = 0; i < 16; i++) {
    s += bytes[at + i].toString(16).padStart(2, '0');
    if (i === 3 || i === 5 || i === 7 || i === 9) s += '-';
  }
  return s;
}

function idBytes(id: string): Uint8Array | null {
  const h = id.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(h)) return null;
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function compareIds(a: Uint8Array, ai: number, b: Uint8Array, bi: number): number {
  for (let i = 0; i < 16; i++) {
    const d = a[ai + i] - b[bi + i];
    if (d) return d;
  }
  return 0;
}

/** Scryfall's image address for a printing's front, by id (the same picture the card database links to). */
export function scryfallImage(id: string, size: 'small' | 'normal'): string {
  return `https://cards.scryfall.io/${size}/front/${id[0]}/${id[1]}/${id}.jpg`;
}

/** The first set with the collector line this scanner reads (Magic 2015, the 2015 frame). */
export const COLLECTOR_LINE_SINCE = '2014-07-18';

/**
 * The phone's card lookup: the same questions the server answers from the card database
 * (src/scanner/server.ts, LocalCardLookup), answered from the file.
 */
export class DeviceCards implements CardLookup {
  readonly header: DeviceCardsHeader;
  private readonly card: Uint32Array;
  private readonly set: Uint16Array;
  private readonly released: Uint16Array;
  private readonly flags: Uint8Array;
  private readonly rank: Uint8Array;
  private readonly lang: Uint8Array;
  private readonly numbers: string[];
  /** Scryfall ids by row (16 bytes each), from the picture index, which keeps its rows in id order. */
  private readonly ids: Uint8Array;
  private readonly sorted: boolean;
  private rowOf?: Map<string, number>;
  private byCard?: Map<number, number[]>;
  private bySet?: Map<string, number[]>;
  private byName?: Map<string, number[]>;
  private byFront?: Map<string, number[]>;

  /** `ids`: the picture index's Scryfall ids, row by row (`artIndexIds` in artindex.ts). */
  constructor(buffer: ArrayBuffer | Uint8Array, ids: Uint8Array) {
    const src = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (String.fromCharCode(...src.subarray(0, 4)) !== 'MTGC') throw new Error('Not a card list file');
    const len = new DataView(src.buffer, src.byteOffset, src.byteLength).getUint32(4, true);
    this.header = JSON.parse(new TextDecoder().decode(src.subarray(8, 8 + len))) as DeviceCardsHeader;
    const n = this.header.count;
    let at = 8 + len;
    at += (4 - (at % 4)) % 4;
    if (src.length < at + n * 11) throw new Error('Card list file is cut short');
    // Copies into aligned arrays (the file's buffer may start anywhere).
    const take = <T extends Uint32Array | Uint16Array | Uint8Array>(out: T): T => {
      new Uint8Array(out.buffer).set(src.subarray(at, at + out.byteLength));
      at += out.byteLength;
      return out;
    };
    this.card = take(new Uint32Array(n));
    this.set = take(new Uint16Array(n));
    this.released = take(new Uint16Array(n));
    this.flags = take(new Uint8Array(n));
    this.rank = take(new Uint8Array(n));
    this.lang = take(new Uint8Array(n));
    this.numbers = this.header.numbers.split('\n');
    if (this.numbers.length !== n) throw new Error('Card list file is damaged');
    if (ids.length !== n * 16) throw new Error('The card list and the picture index are not a pair');
    this.ids = ids;
    let sorted = true;
    for (let r = 1; r < n && sorted; r++) sorted = compareIds(ids, (r - 1) * 16, ids, r * 16) < 0;
    this.sorted = sorted;
  }

  get size(): number {
    return this.header.count;
  }

  /** The Scryfall id of a row. */
  id(row: number): string {
    return hexId(this.ids, row * 16);
  }

  /** The row of a Scryfall id, or -1. */
  row(id: string): number {
    if (!this.sorted) {
      if (!this.rowOf) {
        this.rowOf = new Map();
        for (let r = 0; r < this.size; r++) this.rowOf.set(this.id(r), r);
      }
      return this.rowOf.get(id) ?? -1;
    }
    const key = idBytes(id);
    if (!key) return -1;
    let lo = 0;
    let hi = this.size - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const c = compareIds(this.ids, mid * 16, key, 0);
      if (c === 0) return mid;
      if (c < 0) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  /** The card's name for a row, without needing its id (null: not in the card database). */
  nameAt(row: number): string | null {
    const c = this.card[row];
    return c === undefined || c === NO_CARD ? null : (this.header.names[row] ?? this.header.cards[c][1]);
  }

  /** A row as a printing (null: the card database didn't know it when the list was made). */
  printing(row: number): Printing | null {
    const c = this.card[row];
    if (c === undefined || c === NO_CARD) return null;
    const id = this.id(row);
    const [oracleId, cardName] = this.header.cards[c];
    const [set, setName] = this.header.sets[this.set[row]];
    const f = this.flags[row];
    return {
      scryfallId: id,
      oracleId,
      name: this.header.names[row] ?? cardName,
      set,
      setName,
      collectorNumber: this.numbers[row],
      lang: this.header.langs[this.lang[row]] ?? 'en',
      releasedAt: dateOf(this.released[row]),
      rarity: RARITIES[(f >> 4) & 7],
      finishes: FINISHES.filter((_, bit) => f & (1 << bit)),
      variantRank: this.rank[row],
      promo: !!(f & 8),
      uniqueArt: !!(f & 128),
      imageSmall: scryfallImage(id, 'small'),
      imageNormal: scryfallImage(id, 'normal'),
    };
  }

  private rowsOfCard(): Map<number, number[]> {
    if (!this.byCard) {
      this.byCard = new Map();
      for (let r = 0; r < this.card.length; r++) {
        const c = this.card[r];
        if (c === NO_CARD) continue;
        const list = this.byCard.get(c);
        if (list) list.push(r);
        else this.byCard.set(c, [r]);
      }
    }
    return this.byCard;
  }

  private cardsNamed(name: string): number[] {
    if (!this.byName || !this.byFront) {
      this.byName = new Map();
      this.byFront = new Map();
      const add = (m: Map<string, number[]>, k: string, c: number) => {
        const list = m.get(k);
        if (list) list.push(c);
        else m.set(k, [c]);
      };
      this.header.cards.forEach(([, cardName], c) => {
        add(this.byName!, normName(cardName), c);
        add(this.byFront!, normName(frontFace(cardName)), c);
      });
    }
    // The same three ways the card database matches a name (src/lib/cards/lookup.ts, cardsByName).
    const n = normName(name);
    const front = normName(frontFace(name));
    if (!n && !name.includes('_')) return [];
    return [...new Set([...(this.byName.get(n) ?? []), ...(this.byFront.get(n) ?? []), ...(this.byFront.get(front) ?? [])])];
  }

  /** Every printing of a card, regular printings first, then newest. */
  async printingsByName(name: string, opts: { lang?: string } = {}): Promise<Printing[]> {
    const rows = this.rowsNamed(name);
    const all = rows.map((r) => this.printing(r)).filter((p): p is Printing => !!p);
    const lang = opts.lang ?? 'en';
    const inLang = all.filter((p) => p.lang === lang);
    return inLang.length ? inLang : all;
  }

  /** Rows of every printing of a card name, regular printings first, then newest. */
  rowsNamed(name: string): number[] {
    const byCard = this.rowsOfCard();
    const rows = this.cardsNamed(name).flatMap((c) => byCard.get(c) ?? []);
    return rows.sort((a, b) => this.rank[a] - this.rank[b] || this.released[b] - this.released[a]);
  }

  async byIds(ids: string[]): Promise<Printing[]> {
    const out: Printing[] = [];
    for (const id of ids) {
      const row = this.row(id);
      const p = row < 0 ? null : this.printing(row);
      if (p) out.push(p);
    }
    return out;
  }

  async bySetAndNumber(set: string, collectorNumber: string, lang?: string): Promise<Printing | null> {
    const code = normSetCode(set);
    const num = normCollectorNumber(collectorNumber);
    if (!code || !num) return null;
    if (!this.bySet) {
      this.bySet = new Map();
      const codes = this.header.sets.map(([c]) => c);
      for (let r = 0; r < this.card.length; r++) {
        if (this.card[r] === NO_CARD) continue;
        const c = codes[this.set[r]];
        const list = this.bySet.get(c);
        if (list) list.push(r);
        else this.bySet.set(c, [r]);
      }
    }
    const rows = (this.bySet.get(code) ?? []).filter((r) => this.numbers[r] === num);
    const langOf = (r: number) => this.header.langs[this.lang[r]];
    const row = rows.find((r) => langOf(r) === (lang ?? 'en')) ?? rows.find((r) => langOf(r) === 'en') ?? rows[0];
    return row === undefined ? null : this.printing(row);
  }

  /** Release dates (YYYY-MM-DD) of rows, for telling an older frame without the whole printing. */
  releasedAt(row: number): string | undefined {
    return dateOf(this.released[row]);
  }
}
