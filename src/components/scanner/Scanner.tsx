"use client";

/* eslint-disable @next/next/no-img-element -- Scryfall images are already sized JPGs on a CDN, and previews are object URLs */
import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Sheet } from "@/components/add/Sheet";
import { plural } from "@/components/add/text";
import { Icon } from "@/components/shell/icons";
import { Badge, Button, Skeleton } from "@/components/ui";
import { guideRect, type Quad } from "@/scanner/geometry";
import type { RGBAImage } from "@/scanner/image";
import { frontFace } from "@/lib/cards/normalize";
import { chooseFinish, finishReason } from "@/scanner/finish";
import { FoilWatcher } from "@/scanner/foil";
import { hammingHex } from "@/scanner/hash";
import { TowerTracker } from "@/scanner/tower";
import { formatMoney } from "@/lib/money";
import type { PriceView } from "@/lib/money";
import { afterAdded, cueFor, cueText, isValuable, NO_CUES, type ScanCues, VALUABLE_USD } from "@/lib/collection/scan-cues";
import type { MoveAnswer, PullAnswer } from "@/lib/collection/scan-owned";
import { cancelCollectionWrite, newWriteKey, queueCollectionWrites, sendOrQueue, sentAnswer, useCollectionOutbox, type NewCollectionWrite } from "@/lib/offline/collection-outbox";
import { dropReview, dropWaitingScan, keepReview, keptReviews, keepWaitingScan, waitingScans } from "@/lib/offline/scan-store";
import { addBody, addToCollection, ApiError, lookUpOwned, printingDetails, scanImage, sendInto, undoAdd, undoInto, warmScanner } from "./api";
import { cue as sound, unlockSound } from "./feedback";
import { cardJpeg, centreDrift, detectAnywhere, detectHeld, flattenCard, foilView, growQuad, grabFrame, photoForUpload, quadDrift, quickHash, goodFoilView, sceneChange, sceneThumb, sharpness, WORK_HEIGHT } from "./capture";
import { type DeviceProgress, DeviceScanner } from "./device";
import { PageScan } from "./PageScan";
import { PlacePicker } from "./PlacePicker";
import { prefetchScanData } from "./scan-data";
import { ReviewSheet } from "./ReviewSheet";
import { Segmented } from "./Segmented";
import { cameraHelp, CONDITIONS, deviceNote, entryLabel, FINISH_LABEL, FINISH_SETTING_LABEL, ownedLine, ownedUndoneText, placeName, removedText, reviewQuestion, settingsSummary, TILT_HINT } from "./text";
import {
  DEFAULT_SETTINGS,
  type Finish,
  type FinishSetting,
  type FoilVerdict,
  langLabel,
  ownedJob,
  type OwnedOutcome,
  type Printing,
  printingLabel,
  priceOf,
  type ReviewItem,
  type ScanDeck,
  type ScanResult,
  type ScanSettings,
  scanTarget,
  type SessionEntry,
} from "./types";
import { useCamera } from "./useCamera";

const SETTINGS_KEY = "scanner.settings.v1";
const SESSION_KEY = "scanner.session.v1";
/** Frames the card must sit still for before auto-capture (~0.6 s at 5 fps). */
const STEADY_FRAMES = 3;
const TICK_MS = 200;
/** Watching for foil (finish Auto) or a tower: look twice as often, so a tilt or a drop is caught in more views. */
const WATCH_TICK_MS = 100;
/** With recognition on the phone, look a little more often: the sooner a card is seen, the sooner it's read. */
const QUICK_TICK_MS = 150;
/** How long to wait for a tilt when the camera couldn't yet tell whether a card is foil. */
const FOIL_WAIT_MS = 2500;
/**
 * Reading on the phone: no waiting for the card to hold still. Each look takes the newest frame, and
 * a frame that doesn't settle the card costs a moment, not a trip to the server. After this many
 * looks, or this long, the sharpest frame goes to the server to be read in full.
 */
const QUICK_TRIES = 3;
const QUICK_MS = 1500;
/**
 * The server needs one good picture, as it always has: it's sent once the card is steady. A card
 * that never is (it's being tilted, say) but whose picture the phone knew goes after this long.
 */
const QUICK_GIVE_UP_MS = 3000;
/** A card that hasn't come to rest is looked at anyway after this many frames in view (about half a second). */
const ARRIVING_TICKS = 4;
/** While a card that's been dealt with still lies there, how often to look whether it's a new one. */
const RELOOK_MS = 400;
/** Looks at a card that has gone before it counts as taken away (about half a second)... */
const GONE_TICKS = 3;
/** ...and how much the whole view must have changed too (a card the edge finder merely lost is still there). */
const SCENE_CHANGED = 6;

/**
 * Where a capture came from: the foil views gathered for that card, its place in a tower pile,
 * the flattened card itself when it was read on the phone (for a preview, if it needs a check),
 * and which appearance of a card it belongs to (see Appearance).
 */
type CaptureContext = { watcher?: FoilWatcher; pile?: number; card?: RGBAImage; appearance?: number };

/**
 * One card lying in view, from when it's found until the view is empty again. A card is read once
 * per appearance: the edge finder and the picture both waver from frame to frame, so "this looks
 * different" alone must never read (and add) the same card twice. Within an appearance, another
 * read starts only when the picture clearly names a different card (a new card dealt on top).
 */
type Appearance = {
  id: number;
  /** Cards dealt with so far: read on the phone, or sent to the server. */
  dealt: number;
  /** Their names (front faces), as far as the picture or the answer gave one. */
  seen: Set<string>;
  /** Names already added or queued for a check: a second answer for one is dropped. */
  handled: Set<string>;
  /** A card went to the server with no name yet: nothing else is read until it's lifted away or the answer names it. */
  blind: boolean;
  /** Fingerprint and whole view when the last card was dealt with. */
  hash: string | null;
  scene: Float32Array | null;
};
const newAppearance = (id: number): Appearance => ({ id, dealt: 0, seen: new Set(), handled: new Set(), blind: false, hash: null, scene: null });

/** Looks at the card in view so far, on the phone. */
type Quick = {
  busy: boolean;
  tries: number;
  since: number;
  lastLook: number;
  /**
   * The frame most worth sending to the server: the one whose picture the phone matched best, or
   * else the sharpest one taken while the card was steady.
   */
  best: { card: RGBAImage; crisp: number; face?: string; fit: number } | null;
  /** Take the outline found as the frame inside the card's border on the next look (see growQuad). */
  grown: boolean;
  /** Frames the card has been in view, still arriving, before its first look. */
  arriving: number;
};
const idleQuick = (): Quick => ({ busy: false, tries: 0, since: 0, lastLook: 0, best: null, grown: false, arriving: 0 });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** For tuning on a real phone: set localStorage "scanner.debug" to log what each look at a card did. */
let debugging: boolean | undefined;
function debug(...what: unknown[]) {
  if (debugging === undefined) {
    try {
      debugging = process.env.NODE_ENV !== "production" || !!window.localStorage.getItem("scanner.debug");
    } catch {
      debugging = false;
    }
  }
  if (debugging) console.debug("[scanner]", ...what);
}

function loadSettings(): ScanSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function loadList<T>(key: string): T[] {
  try {
    const raw = window.sessionStorage.getItem(key);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function save(key: string, value: unknown, storage: () => Storage) {
  try {
    storage().setItem(key, JSON.stringify(value));
  } catch {
    // private mode or full storage: settings just won't stick
  }
}

const local = () => window.localStorage;
const sessionStore = () => window.sessionStorage;
let keySeq = 0;
const newKey = () => `${Date.now()}-${keySeq++}`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** What the last scan did, shown on the camera until the next one. */
type Status = { id: string; text: string; tone: "ok" | "danger"; undo?: () => void };
/** A scan that failed (no signal, server down, unreadable file). Kept so it can be sent again or removed. */
type Failed = { key: string; image: Blob; kind: "card" | "photo"; preview?: string; error: string; reached: boolean };

/**
 * Scan: the camera (or photos) on one side, what you've added this visit on the other. The camera
 * fills the phone between the shell's bars.
 */
export function Scanner({
  prices,
  decks = [],
  initialInto,
  initialLocation,
  places = [],
  cues,
}: {
  /** Price display (currency, hidden); none hides prices. */
  prices?: PriceView;
  /** Decks cards can be scanned into. */
  decks?: ScanDeck[];
  /** "deck:<id>" or "wants" from the address (a deck's "Scan cards into it"), which overrides the saved choice. */
  initialInto?: string;
  /** A box from the address (a box's "Scan cards into this box"): where scanned cards live. */
  initialLocation?: string;
  /** Boxes and binders you already have, offered when picking where scanned cards live. */
  places?: string[];
  /** Cards your decks are missing and the want list, for the cue on each scan (no request per card). */
  cues?: ScanCues;
}) {
  const { videoRef, state: camera, start, stop, torchSupported, torchOn, setTorch } = useCamera();
  const torchOnRef = useRef(torchOn);
  torchOnRef.current = torchOn;
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const workCanvas = useRef<HTMLCanvasElement | undefined>(undefined);
  /** The canvas full-size frames are drawn to, kept so each capture doesn't make a new one. */
  const fullCanvas = useRef<HTMLCanvasElement | undefined>(undefined);
  /** Recognition on this phone (see device.ts), once its data is here; until then the server reads every card. */
  const device = useRef<DeviceScanner | null>(null);
  const [deviceState, setDeviceState] = useState<DeviceProgress>();
  const fileRef = useRef<HTMLInputElement>(null);
  const ids = useId();

  const [ready, setReady] = useState(false);
  const [settings, setSettings] = useState<ScanSettings>(DEFAULT_SETTINGS);
  const [session, setSession] = useState<SessionEntry[]>([]);
  const [review, setReview] = useState<ReviewItem[]>([]);
  const [failed, setFailed] = useState<Failed[]>([]);
  const [busy, setBusy] = useState(0);
  const [status, setStatus] = useState<Status>();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pageOpen, setPageOpen] = useState(false);
  const [hint, setHint] = useState("Line the card up with the frame");
  /** Waiting for the user to tilt the card so the foil check can see the light move. */
  const [tilting, setTilting] = useState(false);

  // Live-loop state kept in refs so the loop doesn't restart on every render.
  /** `count`: frames in a row the outline held still; `calm`: frames in a row its middle did (see centreDrift). */
  const steady = useRef<{ quad: Quad | null; count: number; calm: number }>({ quad: null, count: 0, calm: 0 });
  const appearance = useRef<Appearance>(newAppearance(0));
  const quick = useRef<Quick>(idleQuick());
  /** Printings with their prices filled in by the server (the phone's own card list has none). */
  const details = useRef(new Map<string, Printing>());
  const inFlight = useRef(false);
  /** Views of the card in front of the camera, for the foil check. A new card gets a new watcher. */
  const foil = useRef(new FoilWatcher());
  const tower = useRef(new TowerTracker());
  /** Tower mode: the watcher of the landed card whose foil check is flashing the torch right now. */
  const flashFor = useRef<FoilWatcher | null>(null);
  /** Tower mode: what the tracker said last frame. */
  const lastAct = useRef<string>("empty");
  /** The collection save in progress, so saves go one after another. */
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  /** Tower mode: a card is on its way in (its foil views are being gathered). */
  const arriving = useRef(false);
  /** Frames in a row without a card (by hand): a tilted card often drops out for a frame or two. */
  const missing = useRef(0);
  /** The loop reads settings through this, so changing one doesn't restart the camera loop. */
  const settingsRef = useRef(settings);
  const outbox = useCollectionOutbox();
  const stillWaiting = new Set(outbox.queue.map((w) => w.key));
  // Memoised so the add callbacks (and the camera loop that uses them) don't change every render.
  const target = useMemo(() => scanTarget(settings.into, decks), [settings.into, decks]);
  /** Scanning cards you already own: what each scan does (null while adding). */
  const job = useMemo(() => ownedJob(settings, decks), [settings, decks]);
  /** The cues, kept up to date as copies are added this visit (see afterAdded). */
  const cuesRef = useRef<ScanCues>(cues ?? NO_CUES);
  // Browsers only play sound after a tap: unlock it on the first one.
  useEffect(() => {
    const on = () => unlockSound();
    window.addEventListener("pointerdown", on, { once: true });
    return () => window.removeEventListener("pointerdown", on);
  }, []);
  settingsRef.current = settings;
  const current = review[0];
  const reviewShown = reviewOpen && !!current;
  // Don't capture while a sheet covers the camera. Closing the review sheet lets scanning carry on;
  // the unsure cards wait in "to check".
  const paused = reviewShown || settingsOpen;

  // Restore sticky settings, this tab's list and anything still to check (so nothing is lost on Back).
  useEffect(() => {
    const saved = loadSettings();
    // A deck's or a box's "Scan cards into it" adds cards (a box's may also be the one cards move to).
    const fromLink = initialInto || (initialLocation !== undefined && !(saved.mode === "owned" && saved.owned === "move"));
    setSettings({
      ...saved,
      ...(initialInto ? { into: initialInto } : {}),
      ...(initialLocation !== undefined ? { location: initialLocation } : {}),
      ...(fromLink ? { mode: "add" as const } : {}),
    });
    setSession(loadList<SessionEntry>(SESSION_KEY));
    setReady(true);
  }, [initialInto, initialLocation]);
  useEffect(() => {
    if (ready) save(SETTINGS_KEY, settings, local);
  }, [ready, settings]);
  useEffect(() => {
    // Don't keep whole scan results in storage, they're only for "Fix".
    if (ready) save(SESSION_KEY, session.map((e) => ({ ...e, scan: undefined })), sessionStore);
  }, [ready, session]);

  // Cards to check are kept on this device with their pictures (IndexedDB), so closing the app
  // doesn't lose them: what's here now is written, what's gone is dropped.
  const keptReview = useRef(new Map<string, ReviewItem>());
  const reviewImages = useRef(new Map<string, Blob>());
  useEffect(() => {
    if (!ready) return;
    const now = review.filter((r) => !r.replaces);
    const keys = new Set(now.map((r) => r.key));
    for (const key of [...keptReview.current.keys()]) {
      if (keys.has(key)) continue;
      keptReview.current.delete(key);
      reviewImages.current.delete(key);
      void dropReview(key);
    }
    for (const r of now) {
      if (keptReview.current.get(r.key) === r) continue;
      keptReview.current.set(r.key, r);
      void (async () => {
        let image = reviewImages.current.get(r.key);
        if (!image && r.preview) image = await fetch(r.preview).then((x) => x.blob(), () => undefined);
        if (image) reviewImages.current.set(r.key, image);
        // Gone again while the picture was read: don't write it back.
        if (keptReview.current.get(r.key) !== r) return;
        void keepReview({ key: r.key, at: r.at ?? Date.now(), scan: r.scan, image, foil: r.foil, askFinish: r.askFinish, pile: r.pile });
      })();
    }
  }, [ready, review]);
  // And they come back when Scan is opened again.
  useEffect(() => {
    let live = true;
    void keptReviews().then((kept) => {
      if (!live || !kept.length) return;
      setReview((list) => {
        const fresh = kept.filter((k) => !list.some((r) => r.key === k.key));
        const back: ReviewItem[] = fresh.map((k) => {
          if (k.image) reviewImages.current.set(k.key, k.image);
          return { key: k.key, at: k.at, scan: k.scan, preview: k.image ? URL.createObjectURL(k.image) : undefined, foil: k.foil, askFinish: k.askFinish, pile: k.pile, earlier: true };
        });
        for (const r of back) keptReview.current.set(r.key, r);
        return [...back, ...list];
      });
    });
    return () => {
      live = false;
    };
  }, []);

  // Open the camera straight away when the browser already allows it (or already refuses it, so the
  // page can say why at once). Otherwise wait for "Start camera", so the permission prompt has a reason.
  useEffect(() => {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      start();
      return;
    }
    navigator.permissions?.query({ name: "camera" as PermissionName }).then(
      (p) => {
        if (p.state !== "prompt") start();
      },
      () => {},
    );
  }, [start]);

  // Once the camera runs: wake the server's reader (its first read is otherwise the slow one), and get
  // recognition going on this phone. Its data is fetched once and kept; until it's here, and for
  // cards it can't settle, the server reads them.
  const cameraLive = camera.status === "live";
  const deviceAsked = useRef(false);
  // The files for that start downloading as the page opens, before the camera is live (scan-data.ts).
  useEffect(() => void prefetchScanData("scan"), []);
  useEffect(() => {
    if (!cameraLive || deviceAsked.current) return;
    deviceAsked.current = true;
    warmScanner();
    let shown = -1;
    void DeviceScanner.start((p) => {
      // The download reports every chunk: only redraw when the percentage moves.
      const pct = p.stage === "fetching" ? Math.floor((100 * p.loaded) / Math.max(1, p.total)) : -1;
      if (p.stage === "fetching" && pct === shown) return;
      shown = pct;
      if (p.stage !== "fetching") debug("on this device:", p.stage, p.stage === "off" ? p.reason : "", `${Math.round(performance.now())}ms`);
      setDeviceState(p);
    }).then((d) => {
      if (gone.current) d?.stop();
      else device.current = d;
    });
  }, [cameraLive]);
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      device.current?.stop();
      device.current = null;
    };
  }, []);

  // Switching tower mode on starts a new pile: whatever is on top now gets read.
  useEffect(() => {
    tower.current = new TowerTracker();
  }, [settings.tower]);

  // Keep the torch as the settings say (it goes off whenever the camera restarts).
  // (Not while a foil check is flashing it.)
  useEffect(() => {
    if (camera.status === "live" && torchSupported && !flashFor.current && settings.torch !== torchOn) setTorch(settings.torch);
  }, [camera.status, settings.torch, setTorch, torchOn, torchSupported]);

  const say = useCallback((text: string, tone: Status["tone"] = "ok", undo?: () => void) => {
    const id = newKey();
    setStatus({ id, text, tone, undo });
    return id;
  }, []);

  // ---------------------------------------------------------------- adding

  /**
   * A card you already own (Scan, "Cards I own"): look it up, move a copy to the box, or pull it into
   * a deck. Nothing is added. Moves and pulls go through the collection outbox, so they wait on this
   * device when there's no connection.
   */
  const ownedEntry = useCallback(
    async (printing: Printing, finish: Finish, confidence: "exact" | "guessed", scan: ScanResult | undefined, lang: string, pile: number | undefined, quiet: boolean, cue?: SessionEntry["cue"]) => {
      const j = job!;
      const oracleId = printing.oracleId;
      const save = saving.current.then(async (): Promise<{ owned: OwnedOutcome; itemId: number; waitKeys?: string[] }> => {
        if (!oracleId) throw new ApiError("that card can't be looked up");
        if (j.kind === "move" && !j.location) throw new ApiError("pick the box to move cards to in Scan settings first");
        if (j.kind === "look") {
          try {
            return { owned: { kind: "look", answer: await lookUpOwned(oracleId, printing.scryfallId) }, itemId: 0 };
          } catch (e) {
            if (e instanceof ApiError) throw e;
            return { owned: { kind: "look", answer: null }, itemId: 0 };
          }
        }
        const sent =
          j.kind === "move"
            ? await sendOrQueue({ label: `Move ${printing.name} to ${j.location || "no box"}`, url: "/api/scan/owned", method: "POST", body: { action: "move", oracleId, printingId: printing.scryfallId, finish, lang, location: j.location } })
            : await sendOrQueue({ label: `${printing.name} into ${j.name}`, url: "/api/scan/owned", method: "POST", body: { action: "pull", oracleId, deckId: j.deckId } });
        if (sent.queued) {
          const owned: OwnedOutcome =
            j.kind === "move"
              ? { kind: "move", to: j.location, from: null, destId: null, exact: true, inDeck: false, already: false }
              : { kind: "pull", deckId: j.deckId, deck: j.name, cardId: null, held: true, from: null, idea: false };
          return { owned, itemId: 0, waitKeys: [sent.key] };
        }
        if (!sent.ok) throw new ApiError((sent.answer as { error?: string } | undefined)?.error ?? "that didn't save");
        if (j.kind === "move") {
          const m = sent.answer as MoveAnswer;
          const owned: OwnedOutcome = m.already
            ? { kind: "move", to: m.location, from: null, destId: null, exact: true, inDeck: false, already: true }
            : { kind: "move", to: m.to.location, from: m.from.location, destId: m.to.itemId, exact: m.exact, inDeck: m.inDeck, already: false };
          return { owned, itemId: m.already ? 0 : m.to.itemId };
        }
        const r = sent.answer as PullAnswer;
        return { owned: { kind: "pull", deckId: j.deckId, deck: r.deck, cardId: r.cardId, held: r.held, from: r.from, idea: r.status === "idea" }, itemId: 0 };
      });
      saving.current = save.catch(() => undefined);
      const { owned, itemId, waitKeys } = await save;
      const entry: SessionEntry = {
        key: newKey(),
        itemId,
        printing: details.current.get(printing.scryfallId) ?? printing,
        finish,
        lang,
        condition: settings.condition,
        location: j.kind === "move" ? j.location : "",
        confidence,
        addedAt: Date.now(),
        scan,
        pile,
        owned,
        ...(cue ? { cue } : {}),
        ...(waitKeys ? { waitKeys } : {}),
      };
      setSession((s) => [entry, ...s]);
      if (!quiet && settingsRef.current.sound) sound(cue ? "wanted" : "added");
      return entry;
    },
    [job, settings.condition],
  );

  const addEntry = useCallback(
    async (printing: Printing, finish: Finish, confidence: "exact" | "guessed", scan?: ScanResult, lang = printing.lang, pile?: number, quiet = false) => {
      // What decks and the want list make of it, said on its line. A copy added fills one gap, so the
      // next copy of the same card only says what's still true.
      const cue = cueFor(cuesRef.current, printing.oracleId, job?.kind === "pull" ? job.deckId : !job && target.kind === "deck" ? target.deckId : undefined);
      if (job) return ownedEntry(printing, finish, confidence, scan, lang, pile, quiet, cue);
      if (target.kind !== "wants") cuesRef.current = afterAdded(cuesRef.current, printing.oracleId, target.kind === "deck" ? target.deckId : undefined);
      // One save at a time: in a tower, cards land faster than they're read, and the database takes one write at a time.
      // The want list takes the card instead of the collection; a deck takes it as well as the collection.
      const save = saving.current.then(async (): Promise<{ itemId: number; into?: SessionEntry["into"]; waitKeys?: string[]; wanted?: number }> => {
        const oracleId = printing.oracleId;
        const opts = { printing, finish, lang, condition: settings.condition, location: settings.location, confidence };
        // Each step's key goes with it when it's sent now and when it's kept to send later, so a step
        // the server did but couldn't answer isn't done twice.
        const addKey = newWriteKey();
        const intoKey = newWriteKey();
        try {
          if (target.kind === "wants" && oracleId) {
            const r = await sendInto({ kind: "wants", oracleId }, intoKey);
            return { itemId: 0, into: { kind: "wants", previous: r.previous ?? 0 } };
          }
          const { itemId, wanted } = await addToCollection(opts, addKey);
          if (target.kind !== "deck" || !oracleId) return { itemId, wanted };
          try {
            const r = await sendInto({ kind: "deck", deckId: target.deckId, oracleId }, intoKey);
            return { itemId, into: { kind: "deck", deckId: target.deckId, deck: r.deck ?? target.name, cardId: r.cardId ?? null } };
          } catch (e) {
            if (e instanceof ApiError) throw e;
            // The copy is in; the deck step waits on this device.
            queueCollectionWrites([{ key: intoKey, label: `${printing.name} into ${target.name}`, url: "/api/scan/into", method: "POST", body: { kind: "deck", deckId: target.deckId, oracleId } }]);
            return { itemId, into: { kind: "deck", deckId: target.deckId, deck: target.name, cardId: null } };
          }
        } catch (e) {
          if (e instanceof ApiError || !oracleId) throw e;
          // No connection: keep the add (and its deck or want-list step) on this device, to go when it's back.
          const label = entryLabel(printing, finish, lang);
          const writes: NewCollectionWrite[] =
            target.kind === "wants"
              ? [{ key: intoKey, label: `Want ${printing.name}`, url: "/api/scan/into", method: "POST", body: { kind: "wants", oracleId } }]
              : [
                  { key: addKey, label: `Add ${label}`, url: "/api/collection/items", method: "POST", body: addBody(opts) },
                  ...(target.kind === "deck" ? [{ key: intoKey, label: `${printing.name} into ${target.name}`, url: "/api/scan/into", method: "POST" as const, body: { kind: "deck", deckId: target.deckId, oracleId } }] : []),
                ];
          const waitKeys = queueCollectionWrites(writes);
          const into: SessionEntry["into"] =
            target.kind === "wants" ? { kind: "wants", previous: 0 } : target.kind === "deck" ? { kind: "deck", deckId: target.deckId, deck: target.name, cardId: null } : undefined;
          return { itemId: 0, into, waitKeys };
        }
      });
      saving.current = save.catch(() => undefined);
      const { itemId, into, waitKeys, wanted } = await save;
      const entry: SessionEntry = {
        key: newKey(),
        itemId,
        printing: details.current.get(printing.scryfallId) ?? printing,
        finish,
        lang,
        condition: settings.condition,
        location: settings.location,
        confidence,
        addedAt: Date.now(),
        scan,
        pile,
        into,
        ...(cue ? { cue } : {}),
        ...(waitKeys ? { waitKeys } : {}),
        ...(wanted ? { wanted } : {}),
      };
      setSession((s) => [entry, ...s]);
      if (!quiet && settingsRef.current.sound) sound(cue ? "wanted" : "added");
      return entry;
    },
    [job, ownedEntry, settings.condition, settings.location, target],
  );

  const removeEntry = useCallback(async (entry: SessionEntry) => {
    if (entry.owned) {
      await undoOwned(entry, entry.owned);
      return setSession((s) => s.filter((e) => e.key !== entry.key));
    }
    const into = entry.into;
    const keys = entry.waitKeys;
    if (keys?.length) {
      // Kept on this device: still waiting, so just drop it; or sent since, so undo what the server did.
      if (cancelCollectionWrite(keys[0])) return setSession((s) => s.filter((e) => e.key !== entry.key));
      if (keys[1]) cancelCollectionWrite(keys[1]);
      const first = sentAnswer(keys[0]) as { added?: { itemId: number }[]; previous?: number } | undefined;
      if (!first) throw new Error("it went through before this visit, so change it in your collection instead");
      if (into?.kind === "wants") {
        if (entry.printing.oracleId) await undoInto({ kind: "wants", oracleId: entry.printing.oracleId, previous: first.previous ?? 0 });
      } else {
        const second = keys[1] ? (sentAnswer(keys[1]) as { cardId?: number | null } | undefined) : undefined;
        if (into?.kind === "deck" && second?.cardId) await undoInto({ kind: "deck", deckId: into.deckId, cardId: second.cardId });
        const itemId = first.added?.[0]?.itemId;
        if (itemId) await undoAdd(itemId, 1, (first as { wanted?: { quantity: number }[] }).wanted?.[0]?.quantity);
      }
      return setSession((s) => s.filter((e) => e.key !== entry.key));
    }
    if (into?.kind === "wants") {
      if (entry.printing.oracleId) await undoInto({ kind: "wants", oracleId: entry.printing.oracleId, previous: into.previous });
    } else {
      if (into?.kind === "deck" && into.cardId) await undoInto({ kind: "deck", deckId: into.deckId, cardId: into.cardId });
      await undoAdd(entry.itemId, 1, entry.wanted);
    }
    setSession((s) => s.filter((e) => e.key !== entry.key));
  }, []);

  const undoable = useCallback(
    /** `pending`: the "Saving…" note this replaces. If a later card's note is showing by now, that one stays. */
    (entry: SessionEntry, verb = "Saved", note?: string, pending?: string) => {
      const which = entry.pile ? `card ${entry.pile}, ` : "";
      const o = entry.owned;
      if (entry.waitKeys) verb = "No connection, so kept on this device:";
      // What decks and the want list make of it, and a valuable card's price, when known by now.
      const worth = priceOf(entry.printing, entry.finish);
      const shown = prices && !prices.hide && isValuable(worth) ? formatMoney(worth, prices) : null;
      // The add took it off the want list: say that once, not "on your want list" as well.
      if (entry.wanted) note = note ? `${note}; off your want list` : "off your want list";
      const extra = [cueText(entry.wanted && entry.cue ? { ...entry.cue, wanted: false } : entry.cue), shown].filter(Boolean).join(" · ");
      const text = o
        ? `${entry.waitKeys ? `${verb} ` : ""}${which ? `Card ${entry.pile}, ` : ""}${entry.printing.name}: ${ownedLine(o)}${extra ? ` · ${extra}` : ""}`
        : `${verb} ${which}${entryLabel(entry.printing, entry.finish, entry.lang)}${note ? ` (${note})` : ""}${extra ? ` · ${extra}` : ""}`;
      // A look-up, or a move that found every copy already there, has nothing to undo.
      const nothing = o && (o.kind === "look" || (o.kind === "move" && o.already));
      const undo = nothing
        ? undefined
        : () => {
            removeEntry(entry).then(
              () => say(o ? ownedUndoneText(entry.printing.name, o) : removedText(entry.printing.name, entry.into)),
              (e) => say(`Couldn't undo: ${message(e)}`, "danger"),
            );
          };
      if (pending) setStatus((cur) => (cur?.id === pending ? { ...cur, text, undo } : cur));
      else say(text, "ok", undo);
    },
    [prices, removeEntry, say],
  );

  /** Prices and the rest for printings named by the phone's own card list, which has none. */
  const fillIn = useCallback(async (scan: ScanResult) => {
    const ids = [...new Set([scan.best, ...scan.candidates.slice(0, 24)].flatMap((c) => (c ? [c.printing.scryfallId] : [])))].filter((id) => !details.current.has(id));
    if (!ids.length) return;
    const found = await printingDetails(ids);
    if (!found.length) return;
    for (const p of found) details.current.set(p.scryfallId, p);
    const full = (p: Printing) => details.current.get(p.scryfallId) ?? p;
    const fullScan = (sc: ScanResult): ScanResult => ({
      ...sc,
      best: sc.best && { ...sc.best, printing: full(sc.best.printing) },
      candidates: sc.candidates.map((c) => ({ ...c, printing: full(c.printing) })),
    });
    setSession((list) => list.map((e) => (details.current.has(e.printing.scryfallId) ? { ...e, printing: full(e.printing), scan: e.scan && fullScan(e.scan) } : e)));
    setReview((list) => list.map((r) => (r.scan.best && details.current.has(r.scan.best.printing.scryfallId) ? { ...r, scan: fullScan(r.scan) } : r)));
  }, []);

  /**
   * The foil check's answer for a card. When it can't tell yet and the card is
   * in the hand, ask for a tilt and keep watching for a moment. (A card lying
   * in a tower can't be tilted: no wait there.)
   */
  const judgeFoil = useCallback(
    async (watcher: FoilWatcher, ctx: CaptureContext): Promise<FoilVerdict> => {
      const verdict = watcher.evidence().verdict;
      if (verdict !== "unsure") return verdict;
      if (ctx.pile !== undefined) return flashCheck(watcher, ctx.pile);
      return tiltCheck(watcher);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the helpers below only use refs and stable setters
    [torchSupported],
  );

  /**
   * Tower: the card lies flat and can't be tilted, so move the light instead.
   * Switch the torch over for a moment while the camera keeps watching the
   * card: foil's shine changes colour, ink just gets brighter. Only while that
   * card is still the one on top.
   */
  async function flashCheck(watcher: FoilWatcher, pile: number): Promise<FoilVerdict> {
    const onTop = () => tower.current.count === pile && lastAct.current === "settled";
    if (!torchSupported || !onTop() || flashFor.current) return "unsure";
    flashFor.current = watcher;
    const was = torchOnRef.current;
    try {
      await setTorch(!was);
      await sleep(700);
      await setTorch(was);
      await sleep(400);
    } finally {
      flashFor.current = null;
    }
    return onTop() ? watcher.evidence().verdict : "unsure";
  }

  async function tiltCheck(watcher: FoilWatcher): Promise<FoilVerdict> {
    let verdict: FoilVerdict = "unsure";
    setTilting(true);
    try {
      const until = Date.now() + FOIL_WAIT_MS;
      let seen = watcher.added;
      while (Date.now() < until && verdict === "unsure") {
        await sleep(250);
        if (watcher.added === seen) continue;
        seen = watcher.added;
        verdict = watcher.evidence().verdict;
      }
    } finally {
      setTilting(false);
    }
    return verdict;
  }

  /**
   * Decide what to do with a fresh scan: add it, or queue it for the user. A sure match is
   * announced at once and saved behind, so the camera is free for the next card straight away.
   */
  const handleResult = useCallback(
    async (scan: ScanResult, preview?: string, ctx: CaptureContext = {}) => {
      const best = scan.best?.printing;
      // One card per appearance: a second answer for a card already dealt with is dropped.
      const a = appearance.current;
      if (ctx.appearance === a.id) {
        const face = best ? frontFace(best.name) : undefined;
        if (face && a.handled.has(face)) {
          if (preview) URL.revokeObjectURL(preview);
          return;
        }
        if (face) {
          a.handled.add(face);
          a.seen.add(face);
          a.blind = false;
        }
      }
      // Auto: when the printing comes in more than one finish, see what the camera made of it.
      const madeIn = best ? (["nonfoil", "foil", "etched"] as const).filter((f) => best.finishes.includes(f)) : [];
      const seen = settings.finish === "auto" && ctx.watcher && madeIn.length > 1 ? await judgeFoil(ctx.watcher, ctx) : undefined;
      // For tuning the foil check on real footage (dev builds only).
      if (seen && process.env.NODE_ENV !== "production") console.debug("[scanner] foil check", best?.name, ctx.watcher?.evidence());
      // A printing made in only one finish settles it; then what the camera saw; then the Foil setting.
      const choice = best ? chooseFinish(best, settings.finish, seen) : undefined;
      const queue = async () => {
        // Sure of the card, its printing and language: only the finish is open.
        const askFinish = scan.status === "matched" && !!scan.lang && !!choice && !choice.sure;
        // Read on the phone: there's no uploaded picture to show yet, so make one now.
        const shown = preview ?? (ctx.card ? await cardJpeg(ctx.card).then((c) => c.preview, () => undefined) : undefined);
        setReview((r) => [...r, { key: newKey(), scan, preview: shown, foil: seen, askFinish, pile: ctx.pile, at: Date.now() }]);
        if (settings.sound) sound("check");
        if (settings.tower) {
          // Cards keep dropping: don't stop for a sheet. Say which card it was, so it can be found in the pile.
          say(`Card ${ctx.pile ?? ""} needs a check. Carry on, and check it when you're done.`.replace("Card  ", "A card "), "danger");
        } else if (!settingsOpen) setReviewOpen(true);
      };
      // A card whose promo or List copy looks the same: the regular printing (picked first) goes in,
      // unless Scan settings say to ask. Any other doubt about the printing always asks.
      const lookAlike = scan.status === "uncertain" && (scan.ask === "list" || scan.ask === "promo") && !settings.askTwins;
      // "matched" already implies the card's language is known (scan.lang).
      if (settings.autoAdd && (scan.status === "matched" || lookAlike) && best && choice?.sure && scan.lang) {
        // A rising pair when a deck or the want list is waiting for it (a lookup in a map: no wait).
        if (settings.sound) sound(cueFor(cuesRef.current, best.oracleId, target.kind === "deck" ? target.deckId : undefined) ? "wanted" : "added");
        const which = ctx.pile ? `card ${ctx.pile}, ` : "";
        const pending = say(`${!job ? "Saving" : job.kind === "look" ? "Looking up" : job.kind === "move" ? "Moving" : "Pulling"} ${which}${entryLabel(best, choice.finish, scan.lang)}…`);
        const note = choice.source === "camera" || choice.finish !== settings.finish ? finishReason(choice) : undefined;
        void addEntry(best, choice.finish, "exact", scan, scan.lang, ctx.pile, true).then(
          (entry) => {
            undoable(entry, "Saved", note, pending);
            if (preview) URL.revokeObjectURL(preview);
          },
          (e) => {
            // A card you don't own can't be moved or pulled: checking it again wouldn't help.
            if (job && e instanceof ApiError) return void say(`${best.name}: ${message(e)}.`, "danger");
            say(`Couldn't ${!job ? "add" : job.kind === "look" ? "look it up" : job.kind === "move" ? "move it" : "pull it"}: ${message(e)}. It's waiting below to check.`, "danger");
            return queue();
          },
        );
        return;
      }
      await queue();
    },
    [addEntry, job, judgeFoil, say, settings.askTwins, settings.autoAdd, settings.finish, settings.sound, settings.tower, settingsOpen, target, undoable],
  );

  const runScan = useCallback(
    async (image: Blob, kind: "card" | "photo", preview?: string, ctx?: CaptureContext) => {
      setBusy((b) => b + 1);
      try {
        const scan = await scanImage(image, kind);
        await handleResult(scan, preview, ctx);
      } catch (e) {
        // Keep the picture, so it can be sent again (or removed) instead of vanishing. One that never
        // reached the app is kept on the device too, and read as soon as the connection is back.
        const reached = e instanceof ApiError;
        const key = newKey();
        if (!reached) void keepWaitingScan({ key, image, kind, at: Date.now() });
        setFailed((f) => [...f, { key, image, kind, preview, error: reached ? message(e) : "Read as soon as you’re back online.", reached }]);
        const what = kind === "photo" ? "photo" : "scan";
        say(reached ? `Couldn't read that ${what}: ${message(e)}. It's kept below.` : `No connection: that ${what} is kept on this device and read when you're back online.`, "danger");
      } finally {
        setBusy((b) => b - 1);
      }
    },
    [handleResult, say],
  );

  const retry = useCallback(
    (f: Failed) => {
      setFailed((list) => list.filter((x) => x.key !== f.key));
      void dropWaitingScan(f.key);
      runScan(f.image, f.kind, f.preview);
    },
    [runScan],
  );

  // Scans kept on this device from an earlier visit come back to the list, and every scan waiting for
  // a connection is read as soon as it's back.
  const retryRef = useRef(retry);
  retryRef.current = retry;
  const failedRef = useRef(failed);
  failedRef.current = failed;
  useEffect(() => {
    let live = true;
    void waitingScans().then((kept) => {
      if (!live || !kept.length) return;
      setFailed((list) => [
        ...list,
        ...kept
          .filter((k) => !list.some((f) => f.key === k.key))
          .map((k) => ({ key: k.key, image: k.image, kind: k.kind, preview: URL.createObjectURL(k.image), error: "Read as soon as you’re back online.", reached: false })),
      ]);
      if (navigator.onLine) window.setTimeout(() => failedRef.current.filter((f) => !f.reached).forEach((f) => retryRef.current(f)), 500);
    });
    const onOnline = () => failedRef.current.filter((f) => !f.reached).forEach((f) => retryRef.current(f));
    window.addEventListener("online", onOnline);
    return () => {
      live = false;
      window.removeEventListener("online", onOnline);
    };
  }, []);

  const dropFailed = useCallback((f: Failed) => {
    void dropWaitingScan(f.key);
    setFailed((list) => list.filter((x) => x.key !== f.key));
    if (f.preview) URL.revokeObjectURL(f.preview);
  }, []);

  // ------------------------------------------------------------ live loop

  /** A flattened card the phone couldn't settle goes to the server, to be read in full. */
  const sendCard = useCallback(
    async (card: RGBAImage, ctx?: CaptureContext) => {
      const { jpeg, preview } = await cardJpeg(card);
      await runScan(jpeg, "card", preview, ctx);
    },
    [runScan],
  );

  /** Recognition on this phone stopped working (its worker died, say): the server reads cards from here on. */
  const dropDevice = useCallback((e: unknown) => {
    console.warn("Scanner: recognising on this device stopped:", e);
    device.current?.stop();
    device.current = null;
    setDeviceState({ stage: "off", reason: message(e) });
  }, []);

  /**
   * Reads the card in `quad` once: on the phone if it settles it there, otherwise by the server.
   * (The shutter, a card landing in a tower, and the steady-card capture while the phone's own
   * recognition isn't there.)
   */
  const capture = useCallback(
    async (quad: Quad, workScale: number, ctx?: CaptureContext) => {
      const video = videoRef.current;
      if (!video) return;
      // By hand, one card at a time. In a tower the next card can land while one is still being read.
      if (ctx?.pile === undefined) {
        if (inFlight.current) return;
        inFlight.current = true;
      }
      try {
        const { card, canvas } = flattenCard(video, quad, workScale, fullCanvas.current);
        fullCanvas.current = canvas;
        if (navigator.vibrate) navigator.vibrate(30);
        const dev = device.current;
        if (dev) {
          const out = await dev.identify(card, undefined, { early: true, readTitle: true }).catch((e) => (dropDevice(e), null));
          if (out?.result) {
            void fillIn(out.result);
            await handleResult(out.result, undefined, { ...ctx, card });
            return;
          }
        }
        await sendCard(card, ctx);
      } finally {
        if (ctx?.pile === undefined) inFlight.current = false;
      }
    },
    [dropDevice, fillIn, handleResult, sendCard, videoRef],
  );

  /**
   * One look at a hand-held card, on the phone. Settles it when the picture and the collector line
   * agree; otherwise the next tick looks again with a newer frame, and after a few looks the
   * sharpest frame goes to the server.
   */
  const look = useCallback(
    async (quad: Quad, workScale: number, hash: string, scene: Float32Array, watcher?: FoilWatcher) => {
      const video = videoRef.current;
      const dev = device.current;
      if (!video || !dev) return;
      const q = quick.current;
      const a = appearance.current;
      q.busy = true;
      q.lastLook = performance.now();
      try {
        if (!q.tries) q.since = q.lastLook;
        const steadyNow = steady.current.calm >= 2;
        const grown = q.grown;
        const { card, canvas } = flattenCard(video, grown ? growQuad(quad) : quad, workScale, fullCanvas.current);
        fullCanvas.current = canvas;
        if (!a.dealt && !q.tries) setHint("Reading…");
        // After the first card of an appearance, only a picture that clearly names another card is read.
        // The first look at a card reads its collector line alongside the picture, and the first two
        // looks at a steady card whose picture isn't sure read its title too (not more: it takes a
        // while, and the server reads it in full).
        const out = await dev.identify(card, (art) => a.dealt > 0 && !(art?.sure && !a.seen.has(art.names[0].face)), {
          early: !a.dealt && !q.tries,
          readTitle: !a.dealt && q.tries < 2 && steadyNow,
        });
        const here = appearance.current === a;
        debug("look", q.tries + 1, out.why ?? "settled", out.result?.best?.printing.name ?? out.art?.name ?? "", JSON.stringify(out.timingsMs), `${Math.round(performance.now() - q.lastLook)}ms`, steadyNow ? "steady" : "moving", grown ? "wider" : "", out.art?.similarity ?? "");
        const mark = () => {
          a.dealt++;
          a.hash = hash;
          a.scene = scene;
          quick.current = idleQuick();
          if (navigator.vibrate) navigator.vibrate(30);
        };
        if (out.why === "stopped") {
          // Still the card that's been dealt with: remember this view of it, so the next ticks skip it cheaply.
          if (here) {
            a.hash = hash;
            setHint("Next card");
          }
          return;
        }
        if (out.result) {
          // Read, even if the card has been whisked away since.
          const face = frontFace(out.result.best!.printing.name);
          if (here && a.handled.has(face)) return;
          a.seen.add(face);
          a.handled.add(face);
          mark();
          if (here) setHint("Next card");
          void fillIn(out.result);
          void handleResult(out.result, undefined, { watcher, card });
          return;
        }
        // Not settled, and the card is gone: it got no "read" buzz, so it'll be shown again.
        if (!here) return;
        q.tries++;
        // A frame worth the server's while: the phone knew its picture, or the card was steady (a
        // moving card's edges are often found wrong, and then the server would read nonsense).
        const face = out.art?.sure ? frontFace(out.art.name) : undefined;
        if (face || (steadyNow && !grown)) {
          const crisp = sharpness(card);
          const fit = face ? (out.art?.similarity ?? 0) : 0;
          // A frame whose picture was known beats one that was only steady. Between two known
          // ones, the better match (it is the better cut-out of the card); else the sharper.
          const better = !q.best || (!!face !== !!q.best.face ? !!face : face ? fit > q.best.fit : crisp > q.best.crisp);
          if (better) q.best = { card, crisp, face, fit };
        }
        const waited = q.lastLook - q.since;
        // The picture knows the card, but not the edition. On a dark table the outline found is
        // often the frame inside a black border, which cuts the bottom lines off: look once more
        // taking it as that, and go by whichever cut-out the picture matched better.
        // (Only after a look at a card that lay still: a blurred frame fails whatever the cut-out.)
        const wider = (out.why === "unread" || out.why === "old-frame") && !!face && steadyNow;
        if (wider) q.grown = !grown;
        // The edition needs a full read (the card is from before collector lines, or showed
        // nothing like one either way of cutting it out): no point in looking a third time.
        const noLine = out.why === "old-frame" || (out.why === "unread" && !!out.blank);
        const needsFull = out.why === "disagrees" || (noLine && q.tries >= 2);
        const tired = needsFull || q.tries >= QUICK_TRIES || waited > QUICK_MS;
        if (q.best && tired && (steadyNow || (q.best.face && waited > QUICK_GIVE_UP_MS))) {
          const best = q.best;
          if (best.face) a.seen.add(best.face);
          else a.blind = true;
          mark();
          setHint("Reading…");
          debug("to the server", best.face ?? "(picture unsure)", `after ${Math.round(waited)}ms`);
          void sendCard(best.card, { watcher, appearance: a.id });
        } else if (tired) setHint("Hold still");
      } catch (e) {
        dropDevice(e);
      } finally {
        q.busy = false;
      }
    },
    [dropDevice, fillIn, handleResult, sendCard, videoRef],
  );

  useEffect(() => {
    if (camera.status !== "live") return;
    const video = videoRef.current!;
    const colors = overlayColors(overlayRef.current);
    let stopped = false;
    const tick = () => {
      if (stopped) return;
      const overlay = overlayRef.current;
      const { finish: finishSetting, tower: towerMode } = settingsRef.current;
      const watching = finishSetting === "auto";
      if (video.videoWidth && overlay) {
        const workScale = Math.min(1, WORK_HEIGHT / video.videoHeight);
        const { img, canvas } = grabFrame(video, workScale, workCanvas.current);
        workCanvas.current = canvas;

        if (towerMode) {
          // Tower: no guide. Find the top card wherever it is and read each one that lands.
          const det = paused ? null : detectAnywhere(img, tower.current.lastQuad);
          const quad = det?.quad ?? null;
          drawOverlay(overlay, img.width, img.height, null, quad, false, colors);
          if (!paused) {
            const act = tower.current.update({ quad, hash: quad ? quickHash(img, quad) : null });
            // A new card on its way: start its own set of foil views (the slide and drop are the tilt).
            if (act === "arriving" && foil.current.added && !arriving.current) foil.current = new FoilWatcher();
            arriving.current = act === "arriving" || act === "settling";
            lastAct.current = act;
            const flashing = act === "settled" && flashFor.current;
            if (quad && goodFoilView(quad, img.width, img.height)) {
              if (flashing) flashFor.current!.add(foilView(img, quad));
              else if (watching && act !== "settled" && act !== "empty") foil.current.add(foilView(img, quad));
            }
            if (act === "capture" && quad) {
              const pile = tower.current.count;
              setHint(`Reading card ${pile}…`);
              capture(quad, workScale, { watcher: watching ? foil.current : undefined, pile });
              foil.current = new FoilWatcher();
            } else if (act === "empty") setHint("Drop a card into the tower");
            else if (act === "settled") setHint(`Ready for card ${tower.current.count + 1}`);
          } else setHint("Paused");
        } else {
          const guide = guideRect(img.width, img.height);
          const det = detectHeld(img, guide, steady.current.quad);
          const q = quick.current;
          const a = appearance.current;
          const reading = inFlight.current || (q.busy && !a.dealt);
          drawOverlay(overlay, img.width, img.height, guide, det.usedGuide ? null : det.quad, reading, colors);

          if (det.usedGuide) {
            steady.current = { quad: null, count: 0, calm: 0 };
            missing.current++;
            // Gone, not just lost for a frame or two while it's tilted: the view has to have changed as well.
            // Then the same card may be scanned again next time, and the next card gets fresh foil views.
            const away = missing.current >= GONE_TICKS && (!a.scene || sceneChange(sceneThumb(img), a.scene) > SCENE_CHANGED);
            if (away && (a.dealt || q.tries)) {
              appearance.current = newAppearance(a.id + 1);
              quick.current = idleQuick();
            }
            if (missing.current >= GONE_TICKS + 2 && foil.current.added) foil.current = new FoilWatcher();
            if (!reading) setHint(a.dealt && !away ? "Next card" : "Line the card up with the frame");
          } else {
            missing.current = 0;
            if (watching && goodFoilView(det.quad, img.width, img.height)) foil.current.add(foilView(img, det.quad));
            const prev = steady.current.quad;
            // Hand tremor moves a held card a few pixels; that much still gives a sharp picture.
            const still = prev && quadDrift(prev, det.quad, guide.width) < 0.03;
            const calm = prev && centreDrift(prev, det.quad, guide.width) < 0.02;
            steady.current = { quad: det.quad, count: still ? steady.current.count + 1 : 1, calm: calm ? steady.current.calm + 1 : 1 };
            if (paused) {
              if (!reading) setHint("Paused");
            } else if (device.current) {
              // On the phone: look at once, and again with each newer frame until the card is settled.
              if (!q.busy && !inFlight.current) {
                const h = quickHash(img, det.quad);
                if (a.dealt && ((a.hash && hammingHex(h, a.hash) <= 10) || a.blind || performance.now() - q.lastLook < RELOOK_MS)) setHint("Next card");
                // A card just put down is still a blur for a frame or two, and a look at a blur is
                // a look wasted: the first one waits until the card has come to rest (or, for one
                // that keeps moving, a few frames).
                else if (!q.tries && steady.current.calm < 2 && ++q.arriving < ARRIVING_TICKS) setHint("Reading…");
                else look(det.quad, workScale, h, sceneThumb(img), watching ? foil.current : undefined);
              }
            } else {
              // The server reads it: wait for a steady card, so the one picture sent is a sharp one.
              // Same ~0.6 s of stillness whatever the tick rate.
              const needed = watching ? STEADY_FRAMES * 2 : STEADY_FRAMES;
              if (!inFlight.current && steady.current.count >= needed) {
                const h = quickHash(img, det.quad);
                if (a.dealt && (a.blind || (a.hash && hammingHex(h, a.hash) <= 10))) {
                  setHint("Next card");
                } else {
                  a.dealt++;
                  a.hash = h;
                  a.scene = sceneThumb(img);
                  setHint("Reading…");
                  // The fingerprint wavers with the light: if this turns out to be a card already added
                  // since it was put down, the answer is dropped (see handleResult).
                  capture(det.quad, workScale, { watcher: watching ? foil.current : undefined, appearance: a.id });
                }
              } else if (!inFlight.current) {
                setHint("Hold still");
              }
            }
          }
        }
      }
      timer = window.setTimeout(tick, watching || settingsRef.current.tower ? WATCH_TICK_MS : device.current ? QUICK_TICK_MS : TICK_MS);
    };
    let timer = window.setTimeout(tick, TICK_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [camera.status, capture, look, paused, videoRef]);

  /** Shutter button: scan whatever is in the frame now, even if it isn't steady. */
  const shutter = useCallback(() => {
    const video = videoRef.current;
    if (!video?.videoWidth) return;
    const workScale = Math.min(1, WORK_HEIGHT / video.videoHeight);
    const { img } = grabFrame(video, workScale, workCanvas.current);
    const det = (settingsRef.current.tower && detectAnywhere(img, tower.current.lastQuad)) || detectHeld(img, guideRect(img.width, img.height));
    // Asked for by hand, so it's read whatever was read before; the loop then leaves this card alone.
    const a = appearance.current;
    a.dealt++;
    a.blind = true;
    a.hash = quickHash(img, det.quad);
    a.scene = sceneThumb(img);
    quick.current = idleQuick();
    capture(det.quad, workScale, { watcher: settingsRef.current.finish === "auto" ? foil.current : undefined });
  }, [capture, videoRef]);

  // ------------------------------------------------------------ photos

  const onFiles = useCallback(
    async (files: FileList | null) => {
      if (!files) return;
      for (const f of Array.from(files)) {
        if (f.type && !f.type.startsWith("image/")) {
          say(`“${f.name}” isn't a photo. Choose a picture of a card.`, "danger");
          continue;
        }
        await runScan(await photoForUpload(f), "photo", URL.createObjectURL(f));
      }
      if (fileRef.current) fileRef.current.value = "";
    },
    [runScan, say],
  );
  const choosePhotos = useCallback(() => fileRef.current?.click(), []);

  // ------------------------------------------------------------ review

  const finishReview = useCallback(() => {
    setReview((r) => {
      if (r[0]?.preview) URL.revokeObjectURL(r[0].preview);
      return r.slice(1);
    });
  }, []);

  const onReviewAdd = useCallback(
    async (printing: Printing, finish: Finish, lang: string) => {
      const item = review[0];
      if (!item) return;
      // The user saw and confirmed the printing; it's only a guess if the finish doesn't exist for it.
      const confidence = printing.finishes.includes(finish) ? "exact" : "guessed";
      // Add the corrected card first, so a failed add never leaves the old one removed with nothing in its place.
      const entry = await addEntry(printing, finish, confidence, item.scan, lang);
      if (item.replaces) await removeEntry(item.replaces);
      undoable(entry, item.replaces ? "Changed to" : "Saved");
      finishReview();
    },
    [addEntry, finishReview, removeEntry, review, undoable],
  );

  const fixEntry = useCallback((entry: SessionEntry) => {
    const scan: ScanResult = entry.scan ?? {
      status: "uncertain",
      best: { printing: entry.printing, score: 1, collectorScore: 0 },
      candidates: [{ printing: entry.printing, score: 1, collectorScore: 0 }],
      read: { nameText: entry.printing.name, nameConfidence: 100, collectorText: "", collector: {}, nameMatches: [], upsideDown: false },
      timingsMs: {},
    };
    setReview((r) => [{ key: newKey(), scan: { ...scan, lang: entry.lang ?? scan.lang, best: { printing: entry.printing, score: 1, collectorScore: 0 } }, replaces: entry }, ...r]);
    setReviewOpen(true);
  }, []);

  const closeReview = useCallback(() => {
    setReviewOpen(false);
    // Cancelling a fix drops it: the card is already saved as it was.
    setReview((r) => (r[0]?.replaces ? r.slice(1) : r));
  }, []);

  /** Clear every card waiting to check (Undo brings them back). */
  const clearReview = useCallback(() => {
    const gone = review.filter((r) => !r.replaces);
    if (!gone.length) return;
    setReview((r) => r.filter((x) => x.replaces));
    setReviewOpen(false);
    say(`Cleared ${plural(gone.length, "card", "cards")} to check`, "ok", () => setReview((r) => [...gone, ...r.filter((x) => !gone.some((g) => g.key === x.key))]));
  }, [review, say]);

  // A valuable card gets its own sound once its price is known (the phone's card list has no prices,
  // so for most cards that's when the save or the price lookup that already follows each scan is back).
  const cuedValuable = useRef(new Set<string>());
  useEffect(() => {
    if (!prices || prices.hide || !settings.sound) return;
    const now = Date.now();
    for (const e of session) {
      if (now - e.addedAt > 15_000 || cuedValuable.current.has(e.key) || !isValuable(priceOf(e.printing, e.finish))) continue;
      cuedValuable.current.add(e.key);
      sound("valuable");
    }
  }, [prices, session, settings.sound]);

  // ------------------------------------------------------------ render

  const live = camera.status === "live";
  const total = session.length;
  // The visit's running value, in the app's currency (null when prices are hidden or unknown).
  const worth = (e: SessionEntry) => priceOf(e.printing, e.finish);
  // Only cards added count towards the visit's value: one you already owned isn't new.
  const added = session.filter((e) => !e.owned);
  const value = prices && added.some((e) => worth(e) != null) ? formatMoney(added.reduce((n, e) => n + (worth(e) ?? 0), 0), prices) : null;
  const toCheck = review.filter((r) => !r.replaces).length;
  const fromEarlier = toCheck > 0 && review.every((r) => r.replaces || r.earlier);
  const valuable = (e: SessionEntry) => (prices && !prices.hide && isValuable(worth(e)) ? formatMoney(worth(e), prices) : null);
  const video = camera.status === "live" && camera.width && camera.height ? { w: camera.width, h: camera.height } : null;
  const help = camera.status === "unavailable" ? cameraHelp(camera.problem) : null;
  const showVisit = () => document.getElementById(`${ids}-visit`)?.scrollIntoView({ behavior: "smooth", block: "start" });

  // CSS sizes the box from the video's shape (see "Scan" in globals.css).
  const viewStyle: React.CSSProperties | undefined = video
    ? ({ "--scan-ratio": `${video.w} / ${video.h}`, "--scan-ratio-n": video.w / video.h } as React.CSSProperties)
    : undefined;
  const pill = live
    ? "border-white/15 bg-black/55 text-white backdrop-blur-sm"
    : "border-line bg-background/80 text-foreground";

  return (
    <div className="grid gap-6 min-[900px]:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] min-[900px]:items-start">
      {/* ------------------------------------------------ camera, or photos */}
      <section
        aria-label="Camera"
        className="scan-stage flex min-w-0 flex-col gap-3"
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes("Files")) e.preventDefault();
        }}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          onFiles(e.dataTransfer.files);
        }}
      >
        <div
          className={`scan-view relative mx-auto flex w-full flex-col overflow-hidden rounded-2xl ${live || camera.status === "starting" ? "bg-black" : "border border-line bg-panel"}`}
          style={viewStyle}
        >
          <video ref={videoRef} playsInline muted className="absolute inset-0 h-full w-full object-contain" />
          <canvas ref={overlayRef} className={`pointer-events-none absolute inset-0 h-full w-full object-contain ${live ? "" : "hidden"}`} />

          {/* What happens when the camera isn't running. In the page's flow, so the box grows to fit it where it can. */}
          {!live && (
            <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-16 pb-20 text-center">
              <div className="my-auto flex flex-col items-center gap-4">
                {camera.status === "starting" ? (
                  <>
                    <Skeleton className="h-40 w-28 rounded-xl opacity-40" />
                    <p className="text-sm text-white/80">Starting the camera…</p>
                  </>
                ) : help ? (
                  <>
                    <span className="grid h-12 w-12 place-items-center rounded-full bg-warn-bg text-warn">
                      <Glyph name="camera-off" />
                    </span>
                    <div className="max-w-sm space-y-1">
                      <h2 className="text-lg font-semibold">{help.title}</h2>
                      <p className="text-sm text-muted">{help.body}</p>
                      {camera.status === "unavailable" && camera.reason && <p className="text-xs text-muted">({camera.reason})</p>}
                    </div>
                    <div className="flex w-full max-w-xs flex-col gap-2">
                      <Button className="min-h-12 w-full text-base" onClick={choosePhotos}>
                        <Glyph name="photo" /> Scan from photos
                      </Button>
                      <div className="grid grid-cols-2 gap-2">
                        <Link
                          href="/collection/add"
                          className={`inline-flex min-h-12 items-center justify-center rounded-md border border-line bg-panel px-3 text-sm font-medium hover:bg-background ${help.retry ? "" : "col-span-2"}`}
                        >
                          Type a name
                        </Link>
                        {help.retry && (
                          <Button variant="secondary" className="min-h-12" onClick={start}>
                            Try again
                          </Button>
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <span className="grid h-12 w-12 place-items-center rounded-full border border-line text-accent">
                      <Glyph name="camera" />
                    </span>
                    <p className="max-w-xs text-sm text-muted">
                      Hold a card under the camera. It scans by itself once the card is steady in the frame.
                      <span className="hidden min-[900px]:inline"> Or drop photos of cards here.</span>
                    </p>
                    <Button className="min-h-12 px-6 text-base" onClick={start}>
                      Start camera
                    </Button>
                  </>
                )}
              </div>
            </div>
          )}

          {/* Sticky choices for this pile of cards, on the camera where the thumb is. */}
          <div className="absolute inset-x-2 top-2 flex items-start justify-between gap-2">
            <div className="flex shrink-0 gap-2">
              {/* Foil pill: off → on → Auto (the camera looks for foil) → off. */}
              <button
                type="button"
                aria-label={`Finish: ${FINISH_SETTING_LABEL[settings.finish]}. Tap to change.`}
                onClick={() => setSettings((s) => ({ ...s, finish: nextFinish(s.finish) }))}
                className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border px-4 text-sm font-medium ${pill} ${settings.finish !== "nonfoil" ? "ring-2 ring-accent" : ""}`}
              >
                <span aria-hidden="true">{settings.finish === "auto" ? "◐" : settings.finish !== "nonfoil" ? "✦" : "○"}</span>
                {settings.finish === "etched" ? "Etched" : settings.finish === "auto" ? "Foil: auto" : "Foil"}
              </button>
              {live && torchSupported && (
                <button
                  type="button"
                  aria-pressed={torchOn}
                  onClick={() => setSettings((s) => ({ ...s, torch: !torchOn }))}
                  className={`inline-flex min-h-11 shrink-0 items-center rounded-full border px-4 text-sm font-medium ${pill} ${torchOn ? "ring-2 ring-accent" : ""}`}
                >
                  Torch
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              aria-haspopup="dialog"
              aria-label={`Scan settings: ${FINISH_SETTING_LABEL[settings.finish]}, ${settingsSummary(settings, target, job)}`}
              className={`inline-flex min-h-11 min-w-0 items-center gap-1.5 rounded-full border px-3 text-sm font-medium ${pill}`}
            >
              <Icon name="settings" className="h-[18px]! w-[18px]! shrink-0" />
              <span className="truncate">{settingsSummary(settings, target, job)}</span>
            </button>
          </div>

          {live && (
            <p className="pointer-events-none absolute inset-x-0 top-16 text-center text-sm font-semibold text-white [text-shadow:0_1px_3px_rgb(0_0_0/0.8)]">
              {tilting ? TILT_HINT : hint}
            </p>
          )}

          {/* The last scan: saved (with Undo), or what went wrong. Always in the same place. */}
          <div role="status" aria-live="polite" className="absolute inset-x-2 bottom-2 flex justify-center">
            {!live && busy > 0 ? (
              <p className="flex min-h-11 items-center gap-2 rounded-xl border border-line bg-panel px-4 text-sm font-medium shadow-xl">
                <span className="h-2 w-2 animate-pulse rounded-full bg-accent" aria-hidden="true" />
                Reading your photo…
              </p>
            ) : (
              status && (
                <p
                  key={status.id}
                  className={`flex min-h-11 max-w-full items-center gap-2 rounded-xl border bg-panel py-1 pl-3 text-sm font-medium shadow-xl transition-[translate,opacity] duration-200 starting:translate-y-2 starting:opacity-0 ${
                    status.undo ? "pr-1" : "pr-4"
                  } ${status.tone === "ok" ? "border-ok/30 text-foreground" : "border-danger/40 text-danger"}`}
                >
                  <span aria-hidden="true" className={status.tone === "ok" ? "text-ok" : "text-danger"}>
                    {status.tone === "ok" ? "✓" : "!"}
                  </span>
                  <span className="min-w-0 flex-1 line-clamp-2">{status.text}</span>
                  {status.undo && (
                    <button
                      type="button"
                      className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-lg px-3 font-semibold text-accent hover:bg-background"
                      onClick={() => {
                        const u = status.undo!;
                        setStatus(undefined);
                        u();
                      }}
                    >
                      <Glyph name="undo" className="h-4 w-4" /> Undo
                    </button>
                  )}
                </p>
              )
            )}
          </div>
        </div>

        {/* Thumb row: photos · shutter · what's waiting. */}
        {camera.status !== "unavailable" && (
          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
            <button
              type="button"
              onClick={choosePhotos}
              className="inline-flex min-h-12 items-center gap-2 justify-self-start rounded-xl border border-line bg-panel px-3 text-left text-sm leading-tight font-medium hover:bg-background"
            >
              <Glyph name="photo" className="shrink-0 text-muted" />
              Scan from photos
            </button>
            <button
              type="button"
              aria-label="Scan now"
              disabled={!live}
              onClick={shutter}
              className="grid h-[72px] w-[72px] place-items-center rounded-full border-4 border-foreground/85 disabled:cursor-not-allowed disabled:border-line"
            >
              {/* The screen's one gradient while the camera runs; a sheet on top has its own. */}
              <span className={`h-[52px] w-[52px] rounded-full ${live && !paused ? "bg-accent" : "bg-skeleton"} ${busy > 0 ? "animate-pulse" : ""}`} />
            </button>
            {toCheck > 0 && !reviewShown ? (
              <button
                type="button"
                onClick={() => setReviewOpen(true)}
                className="inline-flex min-h-12 items-center gap-2 justify-self-end rounded-xl border border-warn/40 bg-warn-bg px-3 text-sm font-semibold text-warn"
              >
                {toCheck} to check
              </button>
            ) : total > 0 ? (
              <button
                type="button"
                onClick={showVisit}
                className="inline-flex min-h-12 items-center gap-1 justify-self-end rounded-xl px-3 text-sm font-medium text-muted hover:text-foreground min-[900px]:hidden"
              >
                {plural(total, "card", "cards")}
                <span aria-hidden="true">↓</span>
              </button>
            ) : (
              <span />
            )}
          </div>
        )}
        {!job && settings.pages && (
          <button type="button" onClick={() => setPageOpen(true)} className="inline-flex min-h-11 items-center text-sm font-medium text-muted hover:text-foreground">
            Scan a binder page
          </button>
        )}
        <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={(e) => onFiles(e.target.files)} />
      </section>

      {/* ------------------------------------------------ this visit */}
      <section aria-labelledby={`${ids}-visit`} className="min-w-0 scroll-mt-32 space-y-2 min-[900px]:sticky min-[900px]:top-32">
        <div className="flex items-baseline justify-between gap-2">
          <h2 id={`${ids}-visit`} className="scroll-mt-32 text-sm font-semibold text-muted">
            {session.some((e) => e.owned) || job ? "Scanned this visit" : "Added this visit"}
          </h2>
          {total > 0 && (
            <span className="text-sm text-muted tabular-nums">
              <span className="hidden min-[900px]:inline">{plural(total, "card", "cards")}</span>
              {value && (
                <>
                  <span className="hidden min-[900px]:inline"> · </span>
                  <span className="font-semibold text-foreground">{value}</span>
                </>
              )}
            </span>
          )}
        </div>

        {toCheck > 0 && (
          <div className="flex items-center gap-3 rounded-xl border border-warn/40 bg-warn-bg py-1 pr-1 pl-3">
            <span className="min-w-0 flex-1 text-sm font-medium text-warn">
              {plural(toCheck, "card needs", "cards need")} you to check {toCheck === 1 ? "it" : "them"}
              {fromEarlier && <span className="font-normal"> (from last time)</span>}
            </span>
            <button type="button" className="inline-flex min-h-11 shrink-0 items-center px-2 text-sm text-muted hover:text-foreground" onClick={clearReview}>
              Clear
            </button>
            <Button variant="secondary" className="min-h-11 shrink-0" onClick={() => setReviewOpen(true)}>
              Check
            </Button>
          </div>
        )}

        {failed.map((f) => (
          <div key={f.key} className="flex items-center gap-3 rounded-xl border border-danger/40 bg-danger-bg py-1 pr-1 pl-2">
            {f.preview ? <img src={f.preview} alt="" className="h-14 w-10 shrink-0 rounded-[4px] object-cover" /> : <span className="h-14 w-10 shrink-0" />}
            <span className="min-w-0 flex-1 text-sm text-danger">
              <span className="block font-medium">{f.reached ? "Couldn't read this" : "Waiting for a connection"}</span>
              <span className="block truncate text-xs">{f.error}</span>
            </span>
            <Button variant="secondary" className="min-h-11 shrink-0" onClick={() => retry(f)}>
              Try again
            </Button>
            <button type="button" className="inline-flex min-h-11 shrink-0 items-center px-2 text-sm text-muted hover:text-foreground" onClick={() => dropFailed(f)}>
              Remove
            </button>
          </div>
        ))}

        {session.length > 0 || busy > 0 ? (
          <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">
            {busy > 0 && (
              <li className="flex items-center gap-3 px-3 py-2" aria-label="Reading a card">
                <Skeleton className="h-14 w-10 shrink-0" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-1/2" />
                  <Skeleton className="h-3 w-1/3" />
                </div>
              </li>
            )}
            {session.map((e) => (
              <li key={e.key} className="flex items-center gap-3 py-2 pr-1 pl-3">
                {e.printing.imageSmall ? (
                  <img src={e.printing.imageSmall} alt="" className="h-14 w-10 shrink-0 rounded-[4px] bg-skeleton object-cover" />
                ) : (
                  <span className="h-14 w-10 shrink-0 rounded-[4px] bg-skeleton" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">
                    {e.pile && <span className="text-muted tabular-nums">#{e.pile} </span>}
                    {e.printing.name}
                  </p>
                  {e.owned ? (
                    // A card you own: what the scan found or did, on a line of its own (it can run to two).
                    <>
                      <p className="truncate text-sm text-muted">
                        {prices && worth(e) != null && <span className="font-medium text-foreground tabular-nums">{formatMoney(worth(e), prices)} · </span>}
                        {printingLabel(e.printing)}
                      </p>
                      <p className="line-clamp-2 text-sm text-muted">{ownedLine(e.owned)}</p>
                    </>
                  ) : (
                    <p className="truncate text-sm text-muted">
                      {prices && worth(e) != null && <span className="font-medium text-foreground tabular-nums">{formatMoney(worth(e), prices)} · </span>}
                      {printingLabel(e.printing)}
                      {e.lang && e.lang !== "en" && ` · ${langLabel(e.lang)}`}
                      {e.finish !== "nonfoil" && ` · ${FINISH_LABEL[e.finish]}`}
                      {e.location && e.into?.kind !== "wants" && ` · ${e.location}`}
                      {e.into?.kind === "deck" && ` · into ${e.into.deck}`}
                      {e.into?.kind === "wants" && " · want list"}
                    </p>
                  )}
                  {(e.cue || valuable(e)) && (
                    <span className="mt-0.5 flex flex-wrap gap-1">
                      {e.cue && <Badge tone="accent">{cueText(e.cue)}</Badge>}
                      {valuable(e) && <Badge tone="accent">Worth {valuable(e)}</Badge>}
                    </span>
                  )}
                  {e.waitKeys?.some((k) => stillWaiting.has(k)) && <span className="mt-0.5 inline-block rounded bg-warn-bg px-1.5 py-0.5 text-xs font-medium text-warn">Waiting to send</span>}
                  {e.confidence === "guessed" && <span className="mt-0.5 inline-block rounded bg-warn-bg px-1.5 py-0.5 text-xs font-medium text-warn">Printing guessed</span>}
                </div>
                <button
                  type="button"
                  className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center px-2 text-sm font-medium text-accent"
                  onClick={() => fixEntry(e)}
                >
                  Fix
                </button>
                <button
                  type="button"
                  className="inline-flex min-h-11 shrink-0 items-center px-2 text-sm text-muted hover:text-foreground"
                  onClick={() =>
                    removeEntry(e).then(
                      () => say(e.owned ? ownedUndoneText(e.printing.name, e.owned) : removedText(e.printing.name, e.into)),
                      (err) => say(`Couldn't ${e.owned ? "undo" : "remove"}: ${message(err)}`, "danger"),
                    )
                  }
                >
                  {e.owned && (e.owned.kind === "pull" || (e.owned.kind === "move" && !e.owned.already)) ? "Undo" : "Remove"}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="rounded-xl border border-dashed border-line p-4 text-sm text-muted">Each card you scan shows here once it&apos;s saved.</p>
        )}

        {session.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-x-3">
            {job?.kind === "move" ? (
              <Link href={job.location ? `/collection?loc=${encodeURIComponent(job.location)}` : "/collection"} className="inline-flex min-h-11 items-center text-sm font-medium text-accent">
                See {job.location || "your collection"}
              </Link>
            ) : job?.kind === "pull" ? (
              <Link href={`/decks/${job.deckId}/cards`} className="inline-flex min-h-11 items-center text-sm font-medium text-accent">
                See {job.name}
              </Link>
            ) : job ? (
              <span />
            ) : target.kind === "wants" ? (
              <Link href="/collection/wants" className="inline-flex min-h-11 items-center text-sm font-medium text-accent">
                See the want list
              </Link>
            ) : target.kind === "deck" ? (
              <Link href={`/decks/${target.deckId}/cards`} className="inline-flex min-h-11 items-center text-sm font-medium text-accent">
                See {target.name}
              </Link>
            ) : (
              // Just this session's cards (from a little before its first, for a clock a minute out), so the bulk actions apply to them.
              <Link href={`/collection?scanned=${encodeURIComponent(new Date(Math.min(...session.map((e) => e.addedAt)) - 120_000).toISOString())}&sort=added`} className="inline-flex min-h-11 items-center text-sm font-medium text-accent">
                See them in your collection
              </Link>
            )}
            <button type="button" className="inline-flex min-h-11 items-center text-sm text-muted hover:text-foreground" onClick={() => setSession([])}>
              Clear this list
            </button>
          </div>
        )}
      </section>

      {/* ------------------------------------------------ sheets */}
      <Sheet open={reviewShown} onClose={closeReview} title={current ? reviewQuestion(current) : ""}>
        {current && (
          <ReviewSheet
            key={current.key}
            item={current}
            settings={settings}
            onAdd={onReviewAdd}
            onSkip={finishReview}
            queued={review.length - 1}
            verb={!job || current.replaces ? undefined : job.kind === "look" ? "Look up" : job.kind === "move" ? "Move" : "Pull"}
          />
        )}
      </Sheet>

      <PageScan
        open={pageOpen}
        onClose={() => setPageOpen(false)}
        settings={settings}
        where={settingsSummary(settings, target)}
        add={(p, finish, confidence, scan, lang) => addEntry(p, finish, confidence, scan, lang, undefined, true)}
        remove={removeEntry}
        say={say}
      />

      <Sheet open={settingsOpen} onClose={() => setSettingsOpen(false)} title="Scan settings">
        <div className="space-y-4">
          <p className="-mt-1 text-sm text-muted">These stay set for every card you scan, until you change them.</p>
          <Segmented
            name={`${ids}-mode`}
            labelledBy={`${ids}-mode-label`}
            value={settings.mode ?? "add"}
            onChange={(m) => setSettings((s) => ({ ...s, mode: m === "owned" ? "owned" : "add" }))}
            options={[
              { value: "add", label: "New cards" },
              { value: "owned", label: "Cards I own" },
            ]}
          />
          <span id={`${ids}-mode-label`} className="sr-only">
            What you&apos;re scanning
          </span>
          {job ? (
            <label className="block space-y-1">
              <span className="block text-sm font-medium text-muted">With each card</span>
              <select
                className="h-12 w-full min-w-0 rounded-lg border border-line bg-background px-3 text-base text-foreground"
                value={job.kind === "pull" ? `deck:${job.deckId}` : job.kind}
                onChange={(e) => setSettings((s) => ({ ...s, owned: e.target.value }))}
              >
                <option value="look">Look it up: where your copies are</option>
                <option value="move">Move it to a box or binder</option>
                {decks.length > 0 && (
                  <optgroup label="Pull it into a deck">
                    {decks.map((d) => (
                      <option key={d.id} value={`deck:${d.id}`}>
                        {d.name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
              <span className="block text-sm text-muted">
                {job.kind === "look"
                  ? "Nothing changes: each card shows how many you have, where they are and which decks use them."
                  : job.kind === "move"
                    ? "One of your copies moves to the box below, for sorting cards into boxes. Nothing is added."
                    : `Each card joins ${job.name} with one of your copies, for pulling a deck from your boxes. Nothing is added.`}
              </span>
            </label>
          ) : (
          <label className="block space-y-1">
            <span className="block text-sm font-medium text-muted">Scan into</span>
            <select
              className="h-12 w-full min-w-0 rounded-lg border border-line bg-background px-3 text-base text-foreground"
              value={target.kind === "deck" ? `deck:${target.deckId}` : target.kind}
              onChange={(e) => setSettings((s) => ({ ...s, into: e.target.value }))}
            >
              <option value="collection">Your collection</option>
              {decks.length > 0 && (
                <optgroup label="Your collection and a deck">
                  {decks.map((d) => (
                    <option key={d.id} value={`deck:${d.id}`}>
                      {d.name}
                    </option>
                  ))}
                </optgroup>
              )}
              <option value="wants">The want list (cards you don&apos;t own)</option>
            </select>
            {target.kind === "deck" && <span className="block text-sm text-muted">Each card joins your collection and {target.name}, so you can scan a deck in from the table.</span>}
            {target.kind === "wants" && <span className="block text-sm text-muted">For a friend&apos;s binder or a shop&apos;s case: cards go on your want list, not into your collection.</span>}
          </label>
          )}
          <div className="space-y-1">
            <p id={`${ids}-finish`} className="text-sm font-medium text-muted">
              Finish
            </p>
            <Segmented
              name={`${ids}-finish`}
              labelledBy={`${ids}-finish`}
              value={settings.finish}
              onChange={(f) => setSettings((s) => ({ ...s, finish: f as FinishSetting }))}
              options={(["nonfoil", "foil", "etched", "auto"] as FinishSetting[]).map((f) => ({ value: f, label: FINISH_SETTING_LABEL[f] }))}
            />
            {settings.finish === "auto" && (
              <p className="text-sm text-muted">
                The camera watches for foil&apos;s rainbow shine as the card moves. Tilt each card a little under a light. If it can&apos;t tell, it asks. Still being tuned: check the first few.
              </p>
            )}
          </div>
          {!job && (
            <div className="space-y-1">
              <p id={`${ids}-condition`} className="text-sm font-medium text-muted">
                Condition
              </p>
              <Segmented
                name={`${ids}-condition`}
                labelledBy={`${ids}-condition`}
                value={settings.condition}
                onChange={(c) => setSettings((s) => ({ ...s, condition: c }))}
                options={CONDITIONS.map((c) => ({ value: c, label: c }))}
              />
            </div>
          )}
          {(!job || job.kind === "move") && (
            <PlacePicker
              label={job ? "Move them to" : "Where they'll live"}
              noneLabel={job ? "Choose a box or binder" : "No place yet"}
              value={settings.location}
              places={places}
              onChange={(location) => setSettings((s) => ({ ...s, location }))}
            />
          )}
          <label className="flex min-h-12 cursor-pointer items-start gap-3 rounded-lg border border-line bg-background p-3">
            <input
              type="checkbox"
              className="mt-0.5 h-5 w-5 shrink-0 accent-accent"
              checked={settings.autoAdd}
              onChange={(e) => setSettings((s) => ({ ...s, autoAdd: e.target.checked }))}
            />
            <span className="text-sm">
              <span className="block font-medium">{job ? "Go ahead with sure matches" : "Add sure matches straight away"}</span>
              <span className="block text-muted">{job ? "Each one says what it did, with Undo." : "Each one says it saved, with Undo."} Unsure ones always ask.</span>
            </span>
          </label>
          <label className="flex min-h-12 cursor-pointer items-start gap-3 rounded-lg border border-line bg-background p-3">
            <input
              type="checkbox"
              className="mt-0.5 h-5 w-5 shrink-0 accent-accent"
              checked={!!settings.askTwins}
              onChange={(e) => setSettings((s) => ({ ...s, askTwins: e.target.checked }))}
            />
            <span className="text-sm">
              <span className="block font-medium">Ask about promo and List copies</span>
              <span className="block text-muted">Some cards have a promo or List copy that looks the same apart from a small stamp. Off, the regular printing goes in.</span>
            </span>
          </label>
          <label className="flex min-h-12 cursor-pointer items-start gap-3 rounded-lg border border-line bg-background p-3">
            <input
              type="checkbox"
              className="mt-0.5 h-5 w-5 shrink-0 accent-accent"
              checked={settings.tower}
              onChange={(e) => setSettings((s) => ({ ...s, tower: e.target.checked }))}
            />
            <span className="text-sm">
              <span className="block font-medium">Scanning tower</span>
              <span className="block text-muted">
                The phone looks down a tower and cards drop onto a pile. Each card is read when it lands and numbered, so one that needs a check can be found in the pile.
              </span>
            </span>
          </label>
          <label className="flex min-h-12 cursor-pointer items-start gap-3 rounded-lg border border-line bg-background p-3">
            <input
              type="checkbox"
              className="mt-0.5 h-5 w-5 shrink-0 accent-accent"
              checked={settings.sound}
              onChange={(e) => {
                unlockSound();
                setSettings((s) => ({ ...s, sound: e.target.checked }));
              }}
            />
            <span className="text-sm">
              <span className="block font-medium">Sound and buzz for each card</span>
              <span className="block text-muted">
                One chime when a card is saved, two lower ones when it needs a check, so you can scan without looking. A rising pair when a deck or your want list needs the card
                {prices && !prices.hide ? `, and three rising notes for one worth ${formatMoney(VALUABLE_USD, prices)} or more.` : "."}
              </span>
            </span>
          </label>
          {!job && (
            <label className="flex min-h-12 cursor-pointer items-start gap-3 rounded-lg border border-line bg-background p-3">
              <input
                type="checkbox"
                className="mt-0.5 h-5 w-5 shrink-0 accent-accent"
                checked={!!settings.pages}
                onChange={(e) => setSettings((s) => ({ ...s, pages: e.target.checked }))}
              />
              <span className="text-sm">
                <span className="block font-medium">Binder pages</span>
                <span className="block text-muted">
                  Scan a whole page of a binder in one photo, then check the cards before they&apos;re added. Still being tested on real binders.
                </span>
              </span>
            </label>
          )}
          {settings.tower && live && !torchSupported && (
            <p className="text-sm text-muted">This browser can&apos;t switch the phone&apos;s torch, so use room light.</p>
          )}
          {deviceNote(deviceState) && <p className="text-sm text-muted">{deviceNote(deviceState)}</p>}
          <div className={`grid gap-2 ${live ? "grid-cols-2" : ""}`}>
            {live && (
              <Button variant="secondary" className="min-h-12" onClick={stop}>
                Stop camera
              </Button>
            )}
            <Button variant="secondary" className="min-h-12" onClick={() => setSettingsOpen(false)}>
              Done
            </Button>
          </div>
        </div>
      </Sheet>
    </div>
  );
}

/** Undo for a card you own: the copy goes back to its box, or comes out of the deck it was pulled into. */
async function undoOwned(entry: SessionEntry, o: OwnedOutcome): Promise<void> {
  if (o.kind === "look" || (o.kind === "move" && o.already)) return;
  let back = o.kind === "move" ? { destId: o.destId, from: o.from } : null;
  let cardId = o.kind === "pull" ? o.cardId : null;
  const key = entry.waitKeys?.[0];
  if (key) {
    // Still waiting on this device: just don't send it. Sent since: undo what the server did.
    if (cancelCollectionWrite(key)) return;
    const answer = sentAnswer(key);
    if (!answer) throw new Error("it went through before this visit, so change it in your collection instead");
    if (o.kind === "move") {
      const m = answer as MoveAnswer;
      if (m.already) return;
      back = { destId: m.to.itemId, from: m.from.location };
    } else cardId = (answer as PullAnswer).cardId;
  }
  if (back?.destId != null && back.from !== null) {
    const r = await sendOrQueue({ label: `Put ${entry.printing.name} back in ${placeName(back.from)}`, url: `/api/collection/items/${back.destId}`, method: "PATCH", body: { location: back.from, moveQuantity: 1 } });
    if (!r.queued && !r.ok) throw new ApiError((r.answer as { error?: string } | undefined)?.error ?? "that didn't save");
  }
  if (o.kind === "pull" && cardId) await undoInto({ kind: "deck", deckId: o.deckId, cardId });
}

/** The Foil pill's next setting: off → on → Auto → off (Etched, set in the sheet, goes back to off). */
function nextFinish(f: FinishSetting): FinishSetting {
  return f === "nonfoil" ? "foil" : f === "foil" ? "auto" : "nonfoil";
}

/* --------------------------------------------------------------- drawing */

type OverlayColors = { guide: string; found: string; reading: string; guideWidth: number };

/** The guide and found-card outline, in the theme's colours. */
function overlayColors(c: HTMLCanvasElement | null): OverlayColors {
  const css = c ? getComputedStyle(c) : null;
  const v = (name: string, fallback: string) => css?.getPropertyValue(name).trim() || fallback;
  return { guide: v("--accent-text", "#f0abfc"), found: v("--ok", "#4ade80"), reading: v("--warn", "#fbbf24"), guideWidth: 3 };
}

function drawOverlay(
  c: HTMLCanvasElement,
  w: number,
  h: number,
  guide: { x: number; y: number; width: number; height: number } | null,
  quad: Quad | null,
  reading: boolean,
  colors: OverlayColors,
) {
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  const ctx = c.getContext("2d")!;
  ctx.clearRect(0, 0, w, h);
  // Dim outside the guide (tower mode has no guide: the card can be anywhere).
  if (guide) {
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.fillRect(0, 0, w, h);
    const r = guide.width * 0.045;
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    roundRect(ctx, guide.x, guide.y, guide.width, guide.height, r);
    ctx.fill();
    ctx.restore();
    ctx.lineWidth = colors.guideWidth;
    ctx.strokeStyle = colors.guide;
    roundRect(ctx, guide.x, guide.y, guide.width, guide.height, r);
    ctx.stroke();
  }
  if (quad) {
    ctx.lineWidth = 3;
    ctx.strokeStyle = reading ? colors.reading : colors.found;
    ctx.beginPath();
    quad.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.closePath();
    ctx.stroke();
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* --------------------------------------------------------------- icons */

const GLYPHS = {
  camera: (
    <>
      <path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2.2l1.6-2.2h5.4L16.3 7h2.2A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z" />
      <circle cx="12" cy="13" r="3.4" />
    </>
  ),
  "camera-off": (
    <>
      <path d="M9.3 4.8h5.4L16.3 7h2.2A1.5 1.5 0 0 1 20 8.5v8.2M18.2 19H5.5A1.5 1.5 0 0 1 4 17.5v-9A1.5 1.5 0 0 1 5.5 7h1.3" />
      <path d="M9.8 10.7a3.4 3.4 0 0 0 4.6 4.8M3.5 3.5l17 17" />
    </>
  ),
  photo: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="m20.5 15.5-4.8-4.8L6 19" />
    </>
  ),
  undo: (
    <>
      <path d="M9 14 4.5 9.5 9 5" />
      <path d="M4.5 9.5H15a4.5 4.5 0 0 1 0 9h-3" />
    </>
  ),
} as const;

function Glyph({ name, className = "" }: { name: keyof typeof GLYPHS; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`h-5 w-5 ${className}`}
    >
      {GLYPHS[name]}
    </svg>
  );
}
