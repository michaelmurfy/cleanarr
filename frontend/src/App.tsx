import { CSSProperties, FormEvent, InputHTMLAttributes, MouseEvent, ReactNode, RefObject, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, onAuthChange, AuthStatus, IgnoredItem, LogItem, MatchDecision, MediaItem, Person, ServiceTest, ReviewMatch, SyncStatus, UnmatchedItem, WhitelistItem } from "./api";
import { Brand } from "./Logo";

const PAGES = ["library", "unmatched", "users", "whitelist", "logs", "settings"] as const;

type Page = (typeof PAGES)[number];

const NAV_ITEMS: { id: Page; label: string }[] = [
  { id: "library", label: "Library" },
  { id: "unmatched", label: "Unmatched" },
  { id: "users", label: "Users" },
  { id: "whitelist", label: "Whitelist" },
  { id: "logs", label: "Logs" },
  { id: "settings", label: "Settings" },
];

// The bottom bar on a phone is icon-first, so each tab needs a glyph as well as a word.
function NavIcon({ page }: { page: Page }) {
  const shared = {
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.7,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  if (page === "library") {
    return (
      <svg className="nav-icon" {...shared}>
        <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
        <path d="M8 4.5v15M16 4.5v15M3 9.5h5M3 14.5h5M16 9.5h5M16 14.5h5" />
      </svg>
    );
  }
  if (page === "unmatched") {
    return (
      <svg className="nav-icon" {...shared}>
        <path d="M12 4.2 2.9 19.8h18.2z" />
        <path d="M12 10v4.2M12 17.2h.01" />
      </svg>
    );
  }
  if (page === "users") {
    return (
      <svg className="nav-icon" {...shared}>
        <path d="M15.5 19.5V18a3.5 3.5 0 0 0-3.5-3.5H7A3.5 3.5 0 0 0 3.5 18v1.5" />
        <circle cx="9.5" cy="7.5" r="3.3" />
        <path d="M20.5 19.5V18a3.5 3.5 0 0 0-2.6-3.4M15.4 4.4a3.3 3.3 0 0 1 0 6.2" />
      </svg>
    );
  }
  if (page === "whitelist") {
    return (
      <svg className="nav-icon" {...shared}>
        <path d="M12 3.2 19.2 6v5.5c0 4.3-2.9 7.5-7.2 9.3-4.3-1.8-7.2-5-7.2-9.3V6z" />
        <path d="m8.9 11.9 2.2 2.2 4-4.3" />
      </svg>
    );
  }
  if (page === "logs") {
    return (
      <svg className="nav-icon" {...shared}>
        <path d="M4 6.5h16M4 12h16M4 17.5h10" />
      </svg>
    );
  }
  return (
    <svg className="nav-icon" {...shared}>
      <path d="M4 7h7M15 7h5M4 17h5M13 17h7M4 12h13M21 12h-1" />
      <circle cx="13" cy="7" r="2" />
      <circle cx="11" cy="17" r="2" />
      <circle cx="19" cy="12" r="2" />
    </svg>
  );
}

function isPage(value: string): value is Page {
  return (PAGES as readonly string[]).includes(value);
}

// The backend serves index.html for any unknown path, so /users survives a refresh.
function pageFromLocation(): Page {
  const slug = window.location.pathname.replace(/^\/+|\/+$/g, "");
  return isPage(slug) ? slug : "library";
}

const FILTERS_KEY = "cleanarr.library";

// Sent from their own form state below, so the service-settings loop must not resend
// the values loaded from the API over the top of them.
const APP_SETTING_KEYS = [
  "sync_schedule_enabled",
  "sync_interval_hours",
  "auto_delete_enabled",
  "auto_delete_max_per_run",
  "auto_delete_stale_days",
];

type Filters = {
  q: string;
  mediaType: string;
  watched: string;
  sort: string;
  reverse: boolean;
  staleDays: string;
  maxRating: string;
  requester: string;
  hideUnprocessed: boolean;
  page: number;
  pageSize: string;
};

const defaultFilters: Filters = {
  q: "",
  mediaType: "",
  watched: "",
  sort: "oldest",
  reverse: false,
  staleDays: "365",
  maxRating: "",
  requester: "",
  hideUnprocessed: true,
  page: 1,
  pageSize: "50",
};

function loadFilters(): Filters {
  try {
    const raw = sessionStorage.getItem(FILTERS_KEY);
    return raw ? { ...defaultFilters, ...JSON.parse(raw) } : defaultFilters;
  } catch {
    return defaultFilters;
  }
}

function scrollResultsTop() {
  // .page scrolls on wide screens, the document on phones.
  document.querySelector(".shell > .page")?.scrollTo?.(0, 0);
  if (window.scrollY) window.scrollTo(0, 0);
}

/* ---------- Motion ----------
   CSS animates what arrives. These cover what CSS cannot see: a marker moving between
   two tabs, an element React has already removed, and rows changing place. */
const LEAVE_MS = 150; // --leave in styles.css
const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";

function stillMotion() {
  return !window.matchMedia || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/* Slides the active tab's ::after mark over from the tab that had it. */
function useSlidingMark<T extends HTMLElement>(active: string) {
  const ref = useRef<T>(null);
  const last = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const now = ref.current?.querySelector(".active, .on") ?? null;
    const was = last.current;
    last.current = now;
    if (!now || !was?.isConnected || was === now || stillMotion()) return;
    const from = was.getBoundingClientRect();
    const to = now.getBoundingClientRect();
    if (!from.width || !to.width) return;
    now.animate(
      // Tabs wrap onto two rows on a phone; a diagonal slide reads as a glitch there.
      Math.abs(from.top - to.top) < 1
        ? { transform: [`translateX(${from.left - to.left}px) scaleX(${from.width / to.width})`, "none"] }
        : { opacity: [0, 1] },
      { duration: 200, easing: EASE, pseudoElement: "::after" },
    );
  }, [active]);
  return ref;
}

/* Plays the entry animation backwards once React has removed the element. What is on
   screen by then is an inert leftover: it holds no focus and takes no clicks. */
function useLeave<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    parent.querySelectorAll(":scope > .leaving").forEach((old) => old.remove());
    return () => queueMicrotask(() => {
      if (el.isConnected || !parent.isConnected || stillMotion()) return;
      el.inert = true;
      el.classList.add("leaving");
      parent.append(el);
      window.setTimeout(() => el.remove(), LEAVE_MS);
    });
  }, []);
  return ref;
}

/* Content that opens and closes in place. Must be the last child of its parent. */
function Fold({ className = "", children }: { className?: string; children: ReactNode }) {
  const ref = useLeave<HTMLDivElement>();
  return <div ref={ref} className={`fold ${className}`.trim()}><div>{children}</div></div>;
}

/* Applies a list update so rows slide to their new places. With `keep`, rows missing
   from it fade out first. Rows are matched by element, so they need stable keys. */
async function swapRows(list: HTMLElement | null, update: () => void, keep?: Set<number>, isCurrent = () => true) {
  if (!list || stillMotion()) return update();
  const gone = keep
    ? Array.from(list.children).filter((row): row is HTMLElement =>
        row instanceof HTMLElement && Boolean(row.dataset.id) && !keep.has(Number(row.dataset.id)))
    : [];
  if (gone.length) {
    const fades = gone.map((row) => {
      row.inert = true;
      return row.animate({ opacity: 0, transform: "translateX(-16px)" }, { duration: LEAVE_MS, easing: "ease-in", fill: "forwards" });
    });
    // A timer, not `finished`: a background tab pauses animations and must still get its data.
    await new Promise((resolve) => window.setTimeout(resolve, LEAVE_MS));
    if (!isCurrent()) {
      fades.forEach((fade) => fade.cancel());
      gone.forEach((row) => { row.inert = false; });
      return;
    }
  }
  const before = new Map(Array.from(list.children, (row) => [row, row.getBoundingClientRect().top]));
  flushSync(update);
  const moves = Array.from(list.children, (row) => {
    const top = row.getBoundingClientRect().top;
    return { row, top, by: before.has(row) ? before.get(row)! - top : null };
  });
  for (const { row, top, by } of moves) {
    if (top > window.innerHeight || by === 0) continue;
    row.animate(
      by === null
        // Not from zero: when every row is new, that would blink the list away.
        ? { opacity: [0.3, 1] }
        // A long haul would only blur past, so far-off rows cover the last stretch.
        : { transform: [`translateY(${Math.max(-240, Math.min(240, by))}px)`, "none"] },
      { duration: 200, easing: EASE },
    );
  }
}

function num(value: number | null | undefined) {
  return (value ?? 0).toLocaleString();
}

function bytes(value: number) {
  if (!value) return "–";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let i = 0;
  while (size >= 1024 && i < units.length - 1) {
    size /= 1024;
    i += 1;
  }
  return `${size.toFixed(size >= 10 || i < 2 ? 0 : 1)} ${units[i]}`;
}

function when(ts: number | null) {
  if (!ts) return "Never";
  const diff = Date.now() / 1000 - ts;
  if (diff < 3600) return "Just now";
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)}d ago`;
  if (diff < 86400 * 365) return `${Math.floor(diff / 30 / 86400)}mo ago`;
  const years = Math.floor(diff / 365 / 86400);
  return `${years}y ago`;
}

function whenFull(ts: number | null) {
  return ts ? new Date(ts * 1000).toLocaleString() : "Never watched";
}

function whenSync(ts: number | null | undefined) {
  if (!ts) return "";
  const diff = Date.now() / 1000 - ts;
  if (diff < 60) return "Just now";
  if (diff < 3600) {
    const mins = Math.max(1, Math.floor(diff / 60));
    return `${mins}m ago`;
  }
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d ago`;
  return new Date(ts * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function SyncMeter({ sync }: { sync: SyncStatus }) {
  const running = sync.status === "running";
  const failed = sync.status === "error";
  const finishedAt = sync.finished_at ?? null;
  const ago = whenSync(finishedAt);
  const exact = finishedAt ? new Date(finishedAt * 1000).toLocaleString() : "";
  const progress = running && sync.percent != null ? Math.max(0, Math.min(100, sync.percent)) : null;
  const counted = running && sync.total ? `${sync.current || 0} / ${sync.total}` : "";

  let label = sync.message || "Synced";
  let meta = ago || "Up to date";
  if (running) {
    label = sync.step || sync.message || "Syncing";
    meta = progress != null ? `${progress}%${counted ? ` · ${counted}` : ""}` : counted || "In progress";
  } else if (failed) {
    label = "Sync failed";
    meta = ago || "See logs";
  } else if (!finishedAt && !sync.message) {
    label = "Not synced yet";
    meta = "Run Sync now";
  }

  const tip = [running ? sync.message : failed ? sync.message : sync.message, exact, counted]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      className={`sync-meter${running ? " live" : ""}${failed ? " fail" : ""}`}
      title={tip || label}
      role="status"
      aria-live="polite"
    >
      <span className="sync-meter-mark" aria-hidden="true">
        {running ? <span className="spinner" /> : <span className={`sync-dot${failed ? " bad" : finishedAt ? "" : " idle"}`} />}
      </span>
      <span className="sync-meter-text">
        <span className="sync-meter-label">{label}</span>
        <span className="sync-meter-meta">{meta}</span>
      </span>
      <span className="sync-meter-bar" aria-hidden="true">
        <i
          className={running && progress == null ? "indet" : ""}
          style={progress != null ? { transform: `scaleX(${Math.max(progress, 4) / 100})` } : undefined}
        />
      </span>
    </div>
  );
}

function ClearableField({
  value,
  onValue,
  className = "",
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> & {
  value: string;
  onValue: (next: string) => void;
  className?: string;
}) {
  const filled = Boolean(value);
  const input = useRef<HTMLInputElement>(null);
  const search = props.type === "search";

  // Each page has at most one search box, so "/" always means the one on screen.
  useEffect(() => {
    if (!search) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
      const typing = "input:not([type=checkbox]), textarea, select, [contenteditable]";
      if ((event.target as Element).closest(typing) || document.querySelector(":is(.modal-back, .filter-panel):not(.leaving)")) return;
      event.preventDefault();
      input.current?.focus();
      input.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [search]);

  return (
    <div className={`clearable ${className}`.trim()}>
      <input
        {...(search ? { title: 'Press "/" to search, Escape to clear', "aria-keyshortcuts": "/" } : {})}
        {...props}
        ref={input}
        value={value}
        onChange={(e) => onValue(e.target.value)}
        onKeyDown={(e) => {
          props.onKeyDown?.(e);
          // Search filters as you type, so the keyboard's Search key only needs to put the keyboard away.
          if (e.key === "Enter" && search) e.currentTarget.blur();
          if (e.key === "Escape" && search && !e.nativeEvent.isComposing) {
            // Ours, not the browser's: it would clear the box a second way.
            e.preventDefault();
            if (value) onValue("");
            else e.currentTarget.blur();
          }
        }}
      />
      {/* Not `disabled` when empty: the global button:disabled rule would override its hidden state. */}
      <button
        type="button"
        className={`clear-field-btn${filled ? " show" : ""}`}
        tabIndex={filled ? 0 : -1}
        aria-label="Clear"
        aria-hidden={!filled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onValue("");
          input.current?.focus();
        }}
      >
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r="9" />
          <path d="M7 7l6 6M13 7l-6 6" fill="none" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}

/* Each sort with its label in the natural direction and reversed. */
const SORT_OPTIONS: [string, string, string][] = [
  ["oldest", "Oldest watch first", "Newest watch first"],
  ["requests", "Never watched first", "Watched first"],
  ["last_watched", "Recently watched", "Least recently watched"],
  ["rating", "Lowest rating", "Highest rating"],
  ["plays", "Most played", "Least played"],
  ["size", "Largest", "Smallest"],
  ["title", "Title A to Z", "Title Z to A"],
  ["requested", "Requester A to Z", "Requester Z to A"],
];

function SortControl({
  sort,
  reverse,
  onChange,
  className = "",
}: {
  sort: string;
  reverse: boolean;
  onChange: (next: { sort?: string; reverse?: boolean }) => void;
  className?: string;
}) {
  const option = SORT_OPTIONS.find(([key]) => key === sort) ?? SORT_OPTIONS[0];
  const flipped = option[reverse ? 1 : 2];
  return (
    <div className={`sort-control ${className}`}>
      <select value={sort} onChange={(e) => onChange({ sort: e.target.value })} aria-label="Sort by">
        {SORT_OPTIONS.map(([key, natural, reversed]) => <option key={key} value={key}>{reverse ? reversed : natural}</option>)}
      </select>
      <button
        type="button"
        className={`sort-direction${reverse ? " reversed" : ""}`}
        aria-pressed={reverse}
        aria-label={`Reverse sort: ${flipped.toLowerCase()}`}
        title={`Switch to ${flipped.toLowerCase()}`}
        onClick={() => onChange({ reverse: !reverse })}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path className="arrow-down" d="M5 2.5v10M2.5 10l2.5 2.5L7.5 10" />
          <path className="arrow-up" d="M11 13.5v-10M8.5 6L11 3.5 13.5 6" />
        </svg>
      </button>
    </div>
  );
}

function FilterIcon() {
  return (
    <svg className="inline-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 4h11M4.5 8h7M6.5 12h3" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

/* Everything that narrows the library, in one place. A dropdown panel under
   the button on desktop; a bottom sheet with a backdrop on phones. */
function FilterPanel({
  filters,
  patch,
  count,
  onReset,
  onClose,
}: {
  filters: Filters;
  patch: (partial: Partial<Filters>) => void;
  count: number;
  onReset: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const backdrop = useLeave<HTMLDivElement>();
  const panel = useLeave<HTMLDivElement>();
  const typeMark = useSlidingMark<HTMLDivElement>(filters.mediaType);
  const types: [string, string][] = [["", "All"], ["movie", "Movies"], ["tv", "TV"]];
  return (
    <>
      <div ref={backdrop} className="filter-backdrop" onClick={onClose} />
      <div ref={panel} className="filter-panel" role="dialog" aria-label="Filters">
        <div className="filter-panel-head">
          <strong>Filters</strong>
          <button type="button" className="linkish" disabled={!count} onClick={onReset}>Reset</button>
        </div>
        <div className="filter-field">
          <span>Type</span>
          <div ref={typeMark} className="segmented" role="group" aria-label="Type">
            {types.map(([value, label]) => (
              <button key={label} type="button" aria-pressed={filters.mediaType === value} className={filters.mediaType === value ? "on" : ""} onClick={() => patch({ mediaType: value })}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <label className="filter-field">
          <span>Watch state</span>
          <select value={filters.watched} onChange={(e) => patch({ watched: e.target.value })}>
            <option value="">Any</option>
            <option value="never">Never watched</option>
            <option value="stale">Stale / unwatched</option>
            <option value="watched">Watched</option>
            <option value="requested">Requested</option>
            <option value="protected">Protected</option>
          </select>
        </label>
        <div className="filter-pair">
          <label className="filter-field">
            <span>Stale after</span>
            <select value={filters.staleDays} onChange={(e) => patch({ staleDays: e.target.value })}>
              <option value="90">90 days</option>
              <option value="180">6 months</option>
              <option value="365">1 year</option>
              <option value="730">2 years</option>
            </select>
          </label>
          <label className="filter-field">
            <span>Rating</span>
            <select value={filters.maxRating} onChange={(e) => patch({ maxRating: e.target.value, ...(e.target.value ? { sort: "rating", reverse: false } : {}) })}>
              <option value="">Any</option>
              <option value="5">5 or below</option>
              <option value="6">6 or below</option>
              <option value="7">7 or below</option>
            </select>
          </label>
        </div>
        <div className="filter-field mobile-only-block">
          <span>Sort by</span>
          <SortControl sort={filters.sort} reverse={filters.reverse} onChange={patch} />
        </div>
        <label className="filter-switch">
          <span>
            <strong>Hide pending requests</strong>
          </span>
          <span className="toggle">
            <input type="checkbox" checked={filters.hideUnprocessed} onChange={(e) => patch({ hideUnprocessed: e.target.checked })} />
            <span className="toggle-track" />
          </span>
        </label>
        <button type="button" className="primary filter-done" onClick={onClose}>Done</button>
      </div>
    </>
  );
}

function ConfirmDialog({
  title,
  action,
  busyLabel,
  busy,
  tone = "danger",
  onCancel,
  onConfirm,
  children,
}: {
  title: string;
  action: string;
  busyLabel: string;
  busy: boolean;
  tone?: "danger" | "primary";
  onCancel: () => void;
  onConfirm: () => void;
  children: ReactNode;
}) {
  const back = useLeave<HTMLDivElement>();
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  // Start on Cancel, the choice that does no harm, and hand focus back on the way out.
  useEffect(() => {
    const opener = document.activeElement;
    cancel.current?.focus({ preventScroll: true });
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onCancel();
      if (event.key !== "Tab") return;
      const buttons = Array.from(back.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []);
      const at = buttons.indexOf(document.activeElement as HTMLElement);
      event.preventDefault();
      buttons[(at + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  return (
    <div ref={back} className="modal-back" onClick={() => !busy && onCancel()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={busy} onClick={(e) => e.stopPropagation()}>
        <h2 id={titleId}>{title}</h2>
        {children}
        <div className="modal-actions">
          <button ref={cancel} type="button" className="ghost" disabled={busy} onClick={onCancel}>Cancel</button>
          <button type="button" className={tone} disabled={busy} onClick={onConfirm}>
            {busy ? <><span className="spinner" aria-hidden="true" /> {busyLabel}</> : action}
          </button>
        </div>
      </div>
    </div>
  );
}

function BulkBar({ children }: { children: ReactNode }) {
  const ref = useLeave<HTMLDivElement>();
  return <div ref={ref} className="bulk">{children}</div>;
}

function parseStamp(value: string | number | null | undefined): number | null {
  if (value == null || value === "") return null;
  if (typeof value === "number") return value > 1_000_000_000_000 ? Math.floor(value / 1000) : value;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return n > 1_000_000_000_000 ? Math.floor(n / 1000) : n;
  }
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

function availabilityLabel(value?: string | null) {
  if (value === "requested") return "Requested";
  if (value === "partial") return "Partial";
  return "";
}

function Requester({ name, at }: { name?: string | null; at?: string | number | null }) {
  if (!name) return <span className="muted">–</span>;
  const ts = parseStamp(at);
  return (
    <div className="requester">
      <div className="requester-name">{name}</div>
      {ts ? (
        <div className="requester-when" title={new Date(ts * 1000).toLocaleString()}>
          {when(ts)}
        </div>
      ) : null}
    </div>
  );
}

// Seerr's own view of a title, so the row says why it is listed instead of just "unmatched".
const SEERR_STATE_CHIPS: Record<string, { label: string; tone: string }> = {
  available: { label: "Seerr says available", tone: "warn" },
  orphan: { label: "Dead Radarr/Sonarr link", tone: "warn" },
  requested: { label: "Never arrived", tone: "partial" },
  deleted: { label: "Deleted in Seerr", tone: "pending" },
  absent: { label: "Not in Seerr", tone: "partial" },
};

function stateChip(item: UnmatchedItem) {
  const known = item.seerr_state ? SEERR_STATE_CHIPS[item.seerr_state] : undefined;
  if (known) return known;
  return item.kind === "no_seerr"
    ? SEERR_STATE_CHIPS.absent
    : item.kind === "seerr_deleted"
      ? SEERR_STATE_CHIPS.deleted
      : { label: "Not in library", tone: "warn" };
}

function isInteractive(event: MouseEvent) {
  return Boolean((event.target as HTMLElement).closest("a, button, input, label"));
}

const SERVICE_META: Record<string, { label: string; short: string }> = {
  radarr: { label: "Radarr", short: "Radarr" },
  radarr_4k: { label: "Radarr 4K", short: "4K" },
  sonarr: { label: "Sonarr", short: "Sonarr" },
  seerr: { label: "Seerr", short: "Seerr" },
  tautulli: { label: "Tautulli", short: "Tautulli" },
  tracearr: { label: "Tracearr", short: "Tracearr" },
  jellystat: { label: "Jellystat", short: "Jellystat" },
};

function ServiceLinks({ links }: { links?: Record<string, string> }) {
  const entries = Object.entries(SERVICE_META).filter(([key]) => links?.[key]);
  if (!entries.length) return <span className="muted links-empty">–</span>;
  return (
    <div className="service-links" role="list">
      {entries.map(([key, meta]) => (
        <a
          key={key}
          role="listitem"
          className="service-pill"
          href={links?.[key]}
          target="_blank"
          rel="noreferrer"
          title={`Open in ${meta.label}`}
          aria-label={`Open in ${meta.label}`}
        >
          {meta.short}
        </a>
      ))}
    </div>
  );
}

export function App() {
  const [user, setUser] = useState<string | null>(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [ssoError] = useState(() => new URLSearchParams(window.location.search).get("sso_error") || "");
  const [booting, setBooting] = useState(true);
  useKeyboardAware();

  useEffect(() => {
    if (ssoError) {
      const url = new URL(window.location.href);
      url.searchParams.delete("sso_error");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    api.authStatus()
      .then(async (status) => {
        setAuthStatus(status);
        setSetupRequired(status.setup_required);
        if (status.setup_required) {
          setUser(null);
          return;
        }
        try {
          const me = await api.me();
          setUser(me.username);
        } catch {
          setUser(null);
        }
      })
      .catch(() => setUser(null))
      .finally(() => setBooting(false));
  }, []);

  useEffect(() => onAuthChange((signedIn) => {
    if (!signedIn) setUser(null);
  }), []);

  if (booting) {
    return (
      <div className="boot" aria-busy="true" />
    );
  }
  if (setupRequired) {
    return (
      <Setup
        onDone={(name) => {
          setSetupRequired(false);
          setUser(name);
        }}
      />
    );
  }
  if (!user) return <Login status={authStatus} ssoError={ssoError} onDone={setUser} />;
  return <Shell user={user} onLogout={() => setUser(null)} />;
}

function Setup({ onDone }: { onDone: (user: string) => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (password !== confirm) {
      setError("Passwords do not match");
      return;
    }
    try {
      const result = await api.setup(username, password);
      onDone(result.username);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create account");
    }
  }

  return (
    <div className="login">
      <form className="login-card" onSubmit={submit}>
        <Brand />
        <h1>Create admin account</h1>
        <div className="stack">
          <label>Username
            <input
              name="username"
              value={username}
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              required
              onChange={(e) => setUsername(e.target.value)}
            />
          </label>
          <label>Password
            <input
              type="password"
              name="password"
              value={password}
              autoComplete="new-password"
              minLength={8}
              required
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <label>Confirm password
            <input
              type="password"
              name="confirm"
              value={confirm}
              autoComplete="new-password"
              minLength={8}
              required
              onChange={(e) => setConfirm(e.target.value)}
            />
          </label>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" type="submit">Create account</button>
      </form>
    </div>
  );
}

const SSO_ERRORS: Record<string, string> = {
  cancelled: "Sign-in was cancelled.",
  state: "That sign-in expired or was started in another tab. Try again.",
  denied: "Your account is not allowed to use Cleanarr.",
  token: "The sign-in could not be verified. Check the client ID and issuer.",
  exchange: "The provider turned the sign-in down. Check the client ID and secret.",
  provider: "Could not reach the sign-in provider. Check the issuer URL.",
  disabled: "Single sign-on is not set up.",
};

function KeyIcon() {
  return (
    <svg className="inline-icon" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="5.5" cy="8" r="3" fill="none" stroke="currentColor" strokeWidth="1.7" />
      <path d="M8.5 8h6M12 8v2.5M14.5 8v1.8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

function Login({ status, ssoError, onDone }: { status: AuthStatus | null; ssoError: string; onDone: (user: string) => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState(ssoError ? SSO_ERRORS[ssoError] || "Single sign-on failed." : "");
  const [redirecting, setRedirecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const sso = status?.sso.enabled ? status.sso : null;
  const passwordLogin = status?.password_login ?? true;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      const result = await api.login(username, password);
      onDone(result.username);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <form className="login-card" onSubmit={submit}>
        <Brand />
        <h1>Sign in</h1>
        {sso && (
          <a
            className={`sso-button${redirecting ? " busy" : ""}`}
            href="/api/auth/oidc/login"
            onClick={() => setRedirecting(true)}
          >
            {redirecting ? <span className="spinner" aria-hidden="true" /> : <KeyIcon />}
            <span>Sign in with {sso.label}</span>
          </a>
        )}
        {sso && passwordLogin && <div className="login-divider"><span>or use your password</span></div>}
        {passwordLogin && (
          <div className="stack">
            <label>Username
              <input
                name="username"
                value={username}
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoFocus={!sso}
                onChange={(e) => setUsername(e.target.value)}
              />
            </label>
            <label>Password
              <input
                type="password"
                name="password"
                value={password}
                autoComplete="current-password"
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
          </div>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        {passwordLogin && <button className={sso ? "ghost login-submit" : "primary"} type="submit" disabled={busy}>Continue</button>}
      </form>
    </div>
  );
}

const TEXT_FIELD = 'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable="true"]';

/* On a touch device the on-screen keyboard shrinks the visual viewport but not
   the layout one, so bars pinned to the bottom ride up over the field being
   typed into (iOS) or sit on top of it (Android). While a text field has focus
   the html element gets .keyboard-open, which hides those bars; the focused
   field is scrolled clear of the keyboard; and when typing ends, the page
   shift iOS leaves behind is undone. */
function useKeyboardAware() {
  useEffect(() => {
    const coarse = window.matchMedia?.("(pointer: coarse)");
    const root = document.documentElement;
    const vv = window.visualViewport;
    let closeTimer = 0;
    let revealTimer = 0;
    let sawKeyboard = false;

    const isField = (el: Element | null): el is HTMLElement =>
      el instanceof HTMLElement && el.matches(TEXT_FIELD) && !(el as HTMLInputElement).disabled;

    const setOpen = (open: boolean) => root.classList.toggle("keyboard-open", open);

    const reveal = (el: HTMLElement) => {
      window.clearTimeout(revealTimer);
      // Wait for the keyboard to finish sliding up before measuring what it covers.
      revealTimer = window.setTimeout(() => {
        if (document.activeElement !== el) return;
        const rect = el.getBoundingClientRect();
        const visibleBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
        if (rect.bottom > visibleBottom - 16 || rect.top < 8) {
          el.scrollIntoView({ block: "center", behavior: "smooth" });
        }
      }, 320);
    };

    const onFocusIn = (event: FocusEvent) => {
      if (!coarse?.matches || !isField(event.target as Element)) return;
      window.clearTimeout(closeTimer);
      setOpen(true);
      reveal(event.target as HTMLElement);
    };

    const onFocusOut = () => {
      if (!coarse?.matches) return;
      window.clearTimeout(closeTimer);
      // Moving between fields fires focusout then focusin; wait so the bars do not flicker.
      closeTimer = window.setTimeout(() => {
        if (isField(document.activeElement)) return;
        setOpen(false);
        sawKeyboard = false;
        // Only undo the keyboard's shove on a page that cannot scroll itself, or the reader loses their place.
        const doc = document.documentElement;
        if ((window.scrollY || doc.scrollTop) && doc.scrollHeight <= window.innerHeight) window.scrollTo(0, 0);
      }, 120);
    };

    // Android can hide the keyboard (back gesture) without blurring the field.
    const onViewport = () => {
      if (!vv || !coarse?.matches) return;
      const keyboardUp = window.innerHeight - vv.height > 120;
      if (keyboardUp) {
        sawKeyboard = true;
        if (isField(document.activeElement)) {
          setOpen(true);
          reveal(document.activeElement);
        }
      } else if (sawKeyboard) {
        sawKeyboard = false;
        setOpen(false);
      }
    };

    // Safari sends no focusout when a focused field is removed (the sign-in form), which left the bars hidden.
    const removed = new MutationObserver(() => {
      if (!root.classList.contains("keyboard-open") || isField(document.activeElement)) return;
      setOpen(false);
      sawKeyboard = false;
    });
    removed.observe(document.body, { childList: true, subtree: true });

    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    vv?.addEventListener("resize", onViewport);
    return () => {
      removed.disconnect();
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      vv?.removeEventListener("resize", onViewport);
      window.clearTimeout(closeTimer);
      window.clearTimeout(revealTimer);
      setOpen(false);
    };
  }, []);
}

function Shell({ user, onLogout }: { user: string; onLogout: () => void }) {
  // `move` is which way the tab strip went, so the new page comes in from that side.
  const [{ page, move }, setNav] = useState<{ page: Page; move: "none" | "forward" | "back" }>(
    () => ({ page: pageFromLocation(), move: "none" }),
  );
  const show = useCallback((next: Page, still = false) => setNav((current) => current.page === next ? current : {
    page: next,
    move: still ? "none" : PAGES.indexOf(next) > PAGES.indexOf(current.page) ? "forward" : "back",
  }), []);
  // On phones the document scrolls, so a new tab would otherwise open part-way down.
  useLayoutEffect(() => { if (window.scrollY) window.scrollTo(0, 0); }, [page]);
  const navTop = useSlidingMark<HTMLElement>(page);
  const navBottom = useSlidingMark<HTMLElement>(page);
  const [sync, setSync] = useState<SyncStatus>({ status: "idle", message: "" });
  const [unmatchedCount, setUnmatchedCount] = useState(0);
  const [unmatchedLoaded, setUnmatchedLoaded] = useState(false);
  const prevSync = useRef(sync.status);

  // replace: for redirects, so Back does not bounce straight back to the page we left.
  const go = useCallback((next: Page, replace = false) => {
    show(next);
    if (pageFromLocation() === next) return;
    const url = `/${next}`;
    if (replace) window.history.replaceState(null, "", url);
    else window.history.pushState(null, "", url);
  }, [show]);

  useEffect(() => {
    const slug = window.location.pathname.replace(/^\/+|\/+$/g, "");
    if (slug && !isPage(slug)) window.history.replaceState(null, "", "/library");
    // Safari's edge swipe has already animated the page across by the time this fires.
    const onPop = (event: PopStateEvent) => show(pageFromLocation(), event.hasUAVisualTransition);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [show]);

  function refreshUnmatched() {
    api.unmatched({ page_size: "1" }).then((data) => {
      setUnmatchedCount(data.stats.actionable ?? data.stats.count ?? 0);
      setUnmatchedLoaded(true);
    }).catch(() => undefined);
  }

  useEffect(() => {
    api.syncStatus().then(setSync).catch(() => undefined);
    refreshUnmatched();
  }, []);

  useEffect(() => {
    // Wait for the first count, or a direct link to /unmatched bounces before it loads.
    if (unmatchedLoaded && !unmatchedCount && page === "unmatched") go("library", true);
  }, [unmatchedLoaded, unmatchedCount, page, go]);

  useEffect(() => {
    if (sync.status !== "running") return;
    const timer = setInterval(() => {
      api.syncStatus().then(setSync).catch(() => undefined);
    }, 800);
    return () => clearInterval(timer);
  }, [sync.status]);

  useEffect(() => {
    if (prevSync.current === "running" && sync.status !== "running") refreshUnmatched();
    prevSync.current = sync.status;
  }, [sync.status]);

  const navItems = NAV_ITEMS.filter((item) => item.id !== "unmatched" || unmatchedCount > 0);

  return (
    <div className="shell" data-move={move}>
      <header className="topbar">
        <div className="topbar-main">
          <Brand compact />
          <nav ref={navTop} className="nav nav-top" aria-label="Primary">
            {navItems.map((item) => (
              <button
                key={item.id}
                className={`${item.id === "unmatched" ? "alert " : ""}${page === item.id ? "active" : ""}`}
                aria-current={page === item.id ? "page" : undefined}
                onClick={() => go(item.id)}
              >
                {item.label}
                {item.id === "unmatched" ? <span className="nav-count">{unmatchedCount}</span> : null}
              </button>
            ))}
          </nav>
        </div>
        <div className="topbar-aside">
          <div className="topbar-sync">
            <div className="sync-meter-desktop">
              <SyncMeter sync={sync} />
            </div>
            <button
              className="primary sync-button"
              disabled={sync.status === "running"}
              onClick={async () => { setSync(await api.sync()); }}
            >
              {sync.status === "running" ? "Syncing…" : "Sync now"}
            </button>
          </div>
          <div className="topbar-account">
            <span className="muted account-name">{user}</span>
            <button className="ghost" onClick={async () => { await api.logout(); onLogout(); }}>Sign out</button>
          </div>
        </div>
      </header>
      <div className="sync-strip" aria-live="polite">
        <SyncMeter sync={sync} />
      </div>
      {page === "library" && <Library sync={sync} setSync={setSync} unmatchedCount={unmatchedCount} onOpenUnmatched={() => go("unmatched")} onUnmatchedCount={setUnmatchedCount} />}
      {page === "unmatched" && unmatchedCount > 0 && (
        <Unmatched sync={sync} setSync={setSync} onUnmatchedCount={(count) => {
          setUnmatchedCount(count);
          if (!count) go("library", true);
        }} />
      )}
      {page === "users" && <Users
        onOpenLibrary={(q) => {
          sessionStorage.setItem(FILTERS_KEY, JSON.stringify({ ...defaultFilters, q }));
          go("library");
        }}
        onOpenRequests={(name) => {
          sessionStorage.setItem(FILTERS_KEY, JSON.stringify({
            ...defaultFilters,
            requester: name,
            sort: "requests",
            hideUnprocessed: true,
          }));
          go("library");
        }}
      />}
      {page === "whitelist" && (
        <Whitelist
          onOpenLibrary={(q) => {
            sessionStorage.setItem(FILTERS_KEY, JSON.stringify({ ...defaultFilters, q }));
            go("library");
          }}
        />
      )}
      {page === "logs" && <Logs sync={sync} />}
      {page === "settings" && <Settings />}
      <nav ref={navBottom} className="nav-bottom" aria-label="Primary">
        {navItems.map((item) => (
          <button
            key={item.id}
            className={`${item.id === "unmatched" ? "alert " : ""}${page === item.id ? "active" : ""}`}
            aria-current={page === item.id ? "page" : undefined}
            onClick={() => go(item.id)}
          >
            <span className="nav-bottom-icon">
              <NavIcon page={item.id} />
              {item.id === "unmatched" ? <span className="nav-bubble">{unmatchedCount > 99 ? "99+" : unmatchedCount}</span> : null}
            </span>
            <span className="nav-bottom-label">{item.label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}

// Placeholder cards shaped like real rows, so first load reads as "arriving" rather than a line of text.
function SkeletonRows({ columns, count = 6, plain = false }: { columns: number; count?: number; plain?: boolean }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <tr className="skeleton-row" key={i} aria-hidden="true">
          {plain ? null : <td className="tick-cell" data-label=""><span className="sk sk-tick" /></td>}
          <td data-label="Title">
            <div className="title-cell">
              {plain ? null : <span className="sk sk-poster" />}
              <div className="sk-lines">
                <span className="sk sk-line" style={{ width: `${58 - (i % 3) * 9}%` }} />
                <span className="sk sk-chip" />
                <span className="sk sk-line sk-thin" style={{ width: `${74 - (i % 2) * 14}%` }} />
              </div>
            </div>
          </td>
          {Array.from({ length: columns - (plain ? 1 : 2) }, (_, col) => (
            <td className="sk-cell" key={col}>
              <span className="sk sk-line sk-thin" style={{ width: `${[46, 62, 30, 70, 54, 40, 58][(col + i) % 7]}%` }} />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

// Call before a request; the returned check is false once a newer one has started,
// so a slow response cannot overwrite a fresher one.
function useLatest() {
  const latest = useRef(0);
  return useCallback(() => {
    const mine = ++latest.current;
    return () => mine === latest.current;
  }, []);
}

// Skeleton rows show until the first successful load, not on later reloads.
function useFirstLoad() {
  const [loaded, setLoaded] = useState(false);
  const markLoaded = useCallback(() => setLoaded(true), []);
  return { loaded, markLoaded };
}

function Library({
  sync,
  setSync,
  unmatchedCount,
  onOpenUnmatched,
  onUnmatchedCount,
}: {
  sync: SyncStatus;
  setSync: (value: SyncStatus) => void;
  unmatchedCount: number;
  onOpenUnmatched: () => void;
  onUnmatchedCount: (count: number) => void;
}) {
  const [filters, setFilters] = useState<Filters>(loadFilters);
  const [qInput, setQInput] = useState(filters.q);
  const [items, setItems] = useState<MediaItem[]>([]);
  const [stats, setStats] = useState<Record<string, number>>({});
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [error, setError] = useState("");
  const [pending, setPending] = useState<null | { blacklist: boolean }>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const { loaded, markLoaded } = useFirstLoad();
  const prevSync = useRef(sync.status);
  const begin = useLatest();
  // Reloads after an action must use the filters as they are then, not as they were at the click.
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const rows = useRef<HTMLTableSectionElement>(null);
  const statsMark = useSlidingMark<HTMLDivElement>(`${filters.watched}|${filters.maxRating}`);
  // The search the listed rows answer; the box itself may already be ahead of it.
  const [shownQ, setShownQ] = useState(filters.q);

  useEffect(() => {
    sessionStorage.setItem(FILTERS_KEY, JSON.stringify(filters));
  }, [filters]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setFilters((current) => current.q === qInput ? current : { ...current, q: qInput, page: 1 });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [qInput]);

  // "remove" after an action, "move" when the view changed; typing in search never animates.
  async function load(motion?: "move" | "remove") {
    const next = filtersRef.current;
    const isCurrent = begin();
    setLoading(true);
    try {
      const data = await api.library({
        q: next.q,
        media_type: next.mediaType,
        watched: next.watched,
        sort: next.sort,
        reverse: next.reverse ? "true" : "",
        page: String(next.page),
        page_size: next.pageSize,
        stale_days: next.staleDays,
        max_rating: next.maxRating,
        requester: next.requester,
        hide_unprocessed: next.hideUnprocessed ? "true" : "false",
      });
      if (!isCurrent()) return;
      const pages = data.stats.pages || 1;
      if (next.page > pages) {
        setFilters((current) => ({ ...current, page: pages }));
        return;
      }
      const update = () => {
        setItems(data.items);
        setStats(data.stats);
        setShownQ(next.q);
        setSync(data.sync);
        onUnmatchedCount(data.stats.unmatched || 0);
        markLoaded();
      };
      if (!motion) return update();
      await swapRows(rows.current, update, motion === "remove" ? new Set(data.items.map((item) => item.id)) : undefined, isCurrent);
    } catch (err) {
      if (isCurrent()) throw err;
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }

  useEffect(() => {
    load(filters.q === shownQ ? "move" : undefined).catch((err) => setError(err.message));
  }, [filters.q, filters.mediaType, filters.watched, filters.sort, filters.reverse, filters.page, filters.pageSize, filters.staleDays, filters.maxRating, filters.requester, filters.hideUnprocessed]);

  useEffect(() => {
    setSelected(new Set());
  }, [filters.q, filters.mediaType, filters.watched, filters.sort, filters.reverse, filters.page, filters.pageSize, filters.staleDays, filters.maxRating, filters.requester, filters.hideUnprocessed]);

  useEffect(() => {
    if (prevSync.current === "running" && sync.status !== "running") {
      // Sync wipe-and-inserts rows with new ids; keep a stale selection and confirm deletes nothing.
      setSelected(new Set());
      load().catch(() => undefined);
    }
    prevSync.current = sync.status;
  }, [sync.status]);

  const selectedItems = useMemo(() => items.filter((item) => selected.has(item.id)), [items, selected]);
  const selectedSize = selectedItems.reduce((sum, item) => sum + (item.size_bytes || 0), 0);

  function patch(partial: Partial<Filters>) {
    setFilters((current) => ({ ...current, ...partial, page: partial.page ?? 1 }));
  }

  const [panelOpen, setPanelOpen] = useState(false);
  const closePanel = useCallback(() => setPanelOpen(false), []);
  const filterCount = [
    filters.mediaType !== defaultFilters.mediaType,
    filters.watched !== defaultFilters.watched,
    filters.maxRating !== defaultFilters.maxRating,
    filters.staleDays !== defaultFilters.staleDays,
    filters.hideUnprocessed !== defaultFilters.hideUnprocessed,
  ].filter(Boolean).length;

  function resetFilters() {
    patch({
      mediaType: defaultFilters.mediaType,
      watched: defaultFilters.watched,
      maxRating: defaultFilters.maxRating,
      staleDays: defaultFilters.staleDays,
      hideUnprocessed: defaultFilters.hideUnprocessed,
    });
  }

  function clearSearch() {
    setQInput("");
    patch({ q: "" });
  }

  function toggle(id: number) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function confirm() {
    if (!pending) return;
    setBusy(true);
    setError("");
    try {
      const payload = selectedItems.map((item) => ({
        media_type: item.media_type,
        tmdb_id: item.tmdb_id,
        tvdb_id: item.tvdb_id,
        title: item.title,
      }));
      const result = await api.cleanup(payload, pending.blacklist);
      // A title can be deleted and still not banned, which is just as much something to say.
      const problems = result.results.filter((row) => !row.ok || row.ban_error);
      if (problems.length) {
        setError(problems.map((row) => `${row.title}: ${row.ok ? `deleted but not banned. ${row.ban_error}` : row.error}`).join(" · "));
      }
      setSelected(new Set());
      setPending(null);
      await load("remove");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Cleanup failed");
    } finally {
      setBusy(false);
    }
  }

  async function keep(item: MediaItem) {
    setError("");
    try {
      await api.addWhitelist({
        match_type: item.tmdb_id ? "id" : "title",
        media_type: item.media_type,
        tmdb_id: item.tmdb_id || 0,
        pattern: item.title,
        note: "Kept from library",
      });
      await load("remove");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not whitelist");
    }
  }

  async function unprotect(item: MediaItem) {
    if (!item.whitelist_id) return;
    // A title rule can cover a whole franchise, so name the rule being removed.
    if (!window.confirm(`Remove the whitelist rule protecting “${item.title}”?\n\nRule: ${item.whitelist_reason}\n\nEvery title this rule covers becomes deletable again.`)) return;
    setError("");
    try {
      await api.removeWhitelist(item.whitelist_id);
      await load("remove");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove whitelist rule");
    }
  }

  const pages = stats.pages || 1;
  const maxSize = Math.max(1, ...items.map((item) => item.size_bytes || 0));

  return (
    <div className={`page library-page${loaded ? "" : " is-loading"}`}>
      <h2>Library</h2>
      <div ref={statsMark} className="stats">
        <button className={`stat ${!filters.watched && !filters.maxRating ? "active" : ""}`} onClick={() => patch({ watched: "", maxRating: "" })}>
          <span>Matching titles</span><b>{num(stats.count)}</b>
        </button>
        <button className={`stat ${filters.watched === "never" ? "active" : ""}`} onClick={() => patch(filters.watched === "never" ? { watched: "" } : { watched: "never", sort: "size", reverse: false })}>
          <span>Never watched</span><b>{num(stats.never_watched)}</b>
        </button>
        <button className={`stat ${filters.watched === "stale" ? "active" : ""}`} onClick={() => patch(filters.watched === "stale" ? { watched: "" } : { watched: "stale", sort: "oldest", reverse: false })}>
          <span>Stale / unwatched</span><b>{num(stats.stale)}</b>
        </button>
        <button className={`stat ${filters.watched === "requested" ? "active" : ""}`} onClick={() => patch(filters.watched === "requested" ? { watched: "" } : { watched: "requested", maxRating: "", sort: "title", reverse: false })}>
          <span>Requested</span><b>{num(stats.requested)}</b>
        </button>
        <button className={`stat ${filters.watched === "protected" ? "active" : ""}`} onClick={() => patch(filters.watched === "protected" ? { watched: "" } : { watched: "protected", maxRating: "", sort: "title", reverse: false })}>
          <span>Protected</span><b>{num(stats.whitelisted)}</b>
        </button>
        {unmatchedCount > 0 && (
          <button className="stat warn" onClick={onOpenUnmatched}>
            <span>Unmatched</span><b>{num(unmatchedCount)}</b>
          </button>
        )}
      </div>
      <div className="library-toolbar">
        <ClearableField
          type="search"
          placeholder="Search titles and people"
          value={qInput}
          onValue={setQInput}
          enterKeyHint="search"
        />
        <SortControl className="toolbar-sort" sort={filters.sort} reverse={filters.reverse} onChange={patch} />
        <div className="filter-menu">
          <button
            type="button"
            className={`ghost filter-toggle${filterCount ? " has-filters" : ""}${panelOpen ? " open" : ""}`}
            aria-expanded={panelOpen}
            aria-haspopup="dialog"
            onClick={() => setPanelOpen((open) => !open)}
          >
            <FilterIcon /> <span className="filter-toggle-label">Filters</span>
            {filterCount ? <span className="filter-count">{filterCount}</span> : null}
          </button>
          {panelOpen && (
            <FilterPanel filters={filters} patch={patch} count={filterCount} onReset={resetFilters} onClose={closePanel} />
          )}
        </div>
      </div>
      {filters.requester ? (
        <div className="active-filters">
          <button type="button" className="filter-pill" aria-label={`Remove requester filter ${filters.requester}`} onClick={() => patch({ requester: "", sort: "oldest", reverse: false })}>
            Requested by {filters.requester}
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
          </button>
        </div>
      ) : null}
      {error && <p className="error" role="alert">{error}</p>}
      <div className={`table-wrap${loading && loaded ? " refreshing" : ""}`} aria-busy={loading}>
        <table>
          <thead>
            <tr>
              <th className="tick-cell">
                <input
                  className="tick"
                  type="checkbox"
                  aria-label="Select every title on this page"
                  checked={items.length > 0 && items.every((item) => item.whitelisted || selected.has(item.id)) && items.some((item) => !item.whitelisted)}
                  onChange={(e) => setSelected(e.target.checked ? new Set(items.filter((item) => !item.whitelisted).map((item) => item.id)) : new Set())}
                />
              </th>
              <th>Title</th>
              <th className="col-rating">Rating</th>
              <th className="col-watched">Last watched</th>
              <th className="col-plays">Plays</th>
              <th className="col-watchers">Watchers</th>
              <th className="col-requested">Requested by</th>
              <th className="col-size">Size</th>
              <th className="col-links">Links</th>
            </tr>
          </thead>
          <tbody ref={rows}>
            {items.map((item) => (
              <tr
                key={item.id}
                data-id={item.id}
                className={`${item.whitelisted ? "is-protected" : "clickable"} ${selected.has(item.id) ? "selected" : ""}`}
                onClick={(event) => {
                  if (item.whitelisted || isInteractive(event)) return;
                  toggle(item.id);
                }}
              >
                <td className="tick-cell" data-label="">
                  <input className="tick" type="checkbox" aria-label={`Select ${item.title}`} disabled={item.whitelisted} checked={selected.has(item.id)} onChange={() => toggle(item.id)} />
                </td>
                <td data-label="Title">
                  <div className="title-cell">
                    {item.art_url ? <img className="poster" src={item.art_url} alt="" /> : <div className="poster placeholder">No art</div>}
                    <div className="title-copy">
                      <div className="title-line">
                        <strong>{item.title}</strong>
                        {item.year ? <span className="muted title-year">({item.year})</span> : null}
                      </div>
                      <div className="title-meta">
                        <span className="type-chip">{item.media_type === "movie" ? "Movie" : "TV"}</span>
                        {availabilityLabel(item.availability) ? <span className={`chip ${item.availability === "requested" ? "" : "partial"}`}>{availabilityLabel(item.availability)}</span> : null}
                        {item.whitelisted ? <span className="chip ok" title={item.whitelist_reason}>Whitelisted</span> : null}
                      </div>
                      <MatchNote requester={item.match_requester} watchers={item.match_watchers} />
                      <div className="card-stats" aria-hidden="true">
                        <span>{item.rating != null ? `${Number(item.rating).toFixed(1)}/10` : "No rating"}</span>
                        <span>{item.availability === "requested" ? "Not downloaded" : when(item.last_watched_at)}</span>
                        <span>{item.play_count} play{item.play_count === 1 ? "" : "s"}</span>
                        <span>{bytes(item.size_bytes)}</span>
                      </div>
                    </div>
                  </div>
                </td>
                <td className="rating col-rating" data-label="Rating" title={item.rating_source ? `${item.rating_source} · ${item.rating_votes} votes` : "No rating"}>
                  <span className="cell-value">{item.rating != null ? <><strong>{Number(item.rating).toFixed(1)}</strong> <span className="muted">/10</span></> : "–"}</span>
                </td>
                <td className="col-watched" data-label="Last watched" title={item.availability === "requested" ? "Requested, not downloaded yet" : whenFull(item.last_watched_at)}>
                  <span className="cell-value">{item.availability === "requested" ? "–" : when(item.last_watched_at)}</span>
                </td>
                <td className="col-plays" data-label="Plays"><span className="cell-value">{item.play_count}</span></td>
                <td
                  className={`watchers col-watchers${item.watchers.length ? "" : " cell-empty"}`}
                  data-label="Watchers"
                  title={item.watchers.map((watcher) => `${watcher.user} ×${watcher.plays}`).join(", ")}
                >
                  <span className="cell-value">
                    {item.watchers.length
                      ? `${item.watchers.slice(0, 2).map((watcher) => `${watcher.user} ×${watcher.plays}`).join(", ")}${item.watchers.length > 2 ? ` +${item.watchers.length - 2}` : ""}`
                      : "–"}
                  </span>
                </td>
                <td className={`col-requested${item.requested_by ? "" : " cell-empty"}`} data-label="Requested by"><span className="cell-value"><Requester name={item.requested_by} at={item.requested_at} /></span></td>
                <td className="col-size" data-label="Size" style={{ "--share": (item.size_bytes || 0) / maxSize } as CSSProperties}><span className="cell-value">{bytes(item.size_bytes)}</span></td>
                <td className="col-links" data-label="Links">
                  <div className="row-actions">
                    <ServiceLinks links={item.links} />
                    {item.whitelisted
                      ? <button type="button" className="ghost card-keep" onClick={() => unprotect(item)}>Unprotect</button>
                      : <button type="button" className="ghost card-keep" onClick={() => keep(item)}>Whitelist</button>}
                  </div>
                </td>
              </tr>
            ))}
            {!items.length && !loaded && <SkeletonRows columns={9} />}
            {!items.length && loaded && (
              <tr>
                <td colSpan={9} className="empty">
                    <>
                      <span>
                        {shownQ
                          ? `No titles match “${shownQ}”${filterCount || filters.requester ? " with these filters" : ""}.`
                          : filters.watched === "protected"
                            ? "Nothing protected."
                            : filters.watched === "requested"
                              ? "No pending requests."
                              : !filterCount && !filters.requester && !sync.finished_at
                                ? "Nothing synced yet."
                                : "No titles match these filters."}
                      </span>
                      {filters.q ? (
                        <button type="button" className="ghost small-btn empty-action" onClick={clearSearch}>Clear search</button>
                      ) : null}
                      {filterCount || filters.requester ? (
                        <button type="button" className="ghost small-btn empty-action" onClick={() => { resetFilters(); patch({ requester: "" }); }}>Reset filters</button>
                      ) : null}
                      {/* Matches the default view leaves out: offer the filter that lists them. */}
                      {filters.q && filters.watched !== "protected" && stats.whitelisted > 0 ? (
                        <button type="button" className="ghost small-btn empty-action" onClick={() => patch({ watched: "protected", maxRating: "" })}>Show {num(stats.whitelisted)} protected</button>
                      ) : null}
                      {filters.q && filters.hideUnprocessed && filters.watched !== "requested" && stats.requested > 0 ? (
                        <button type="button" className="ghost small-btn empty-action" onClick={() => patch({ watched: "requested", maxRating: "" })}>Show {num(stats.requested)} requested</button>
                      ) : null}
                    </>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="pager">
        <span className="muted">{num(stats.count)} title{stats.count === 1 ? "" : "s"}{stats.size_bytes ? ` · ${bytes(stats.size_bytes)}` : ""}</span>
        <div className="spacer" />
        <select aria-label="Titles per page" value={filters.pageSize} onChange={(e) => patch({ pageSize: e.target.value })}>
          <option value="25">25 / page</option>
          <option value="50">50 / page</option>
          <option value="100">100 / page</option>
        </select>
        <span className="muted">Page {stats.page || 1} of {pages}</span>
        <button className="ghost" disabled={(stats.page || 1) <= 1} onClick={() => { setFilters((current) => ({ ...current, page: current.page - 1 })); scrollResultsTop(); }}>Previous</button>
        <button className="ghost" disabled={(stats.page || 1) >= pages} onClick={() => { setFilters((current) => ({ ...current, page: current.page + 1 })); scrollResultsTop(); }}>Next</button>
      </div>
      {selected.size > 0 && (
        <BulkBar>
          <strong>{selected.size} selected</strong>
          <span className="muted">{bytes(selectedSize)}</span>
          <div className="spacer" />
          <button className="ghost" onClick={() => setPending({ blacklist: true })}>Ban in Seerr + delete</button>
          <button className="danger" onClick={() => setPending({ blacklist: false })}>Delete from disk</button>
        </BulkBar>
      )}
      {pending && (
        <ConfirmDialog
          title={pending.blacklist ? "Ban and delete" : "Delete from disk"}
          action={`${pending.blacklist ? "Ban and delete" : "Delete"} ${selectedItems.length} title${selectedItems.length === 1 ? "" : "s"}`}
          busyLabel="Deleting…"
          busy={busy}
          onCancel={() => setPending(null)}
          onConfirm={confirm}
        >
          <p>
            This removes {selectedItems.length} title{selectedItems.length === 1 ? "" : "s"} from Radarr/Sonarr
            {pending.blacklist ? ", blacklists them in Seerr," : ""} and deletes the files. Whitelisted titles are skipped.
          </p>
          <ul>
            {selectedItems.slice(0, 8).map((item) => <li key={item.id}>{item.title}</li>)}
            {selectedItems.length > 8 && <li>…and {selectedItems.length - 8} more</li>}
          </ul>
        </ConfirmDialog>
      )}
    </div>
  );
}

// Why a search hit is listed when its title does not say.
function MatchNote({ requester, watchers = [] }: { requester?: string; watchers?: string[] }) {
  const parts = [
    requester ? `requester ${requester}` : "",
    watchers.length
      ? `watcher${watchers.length === 1 ? "" : "s"} ${watchers.slice(0, 3).join(", ")}${watchers.length > 3 ? ` +${watchers.length - 3}` : ""}`
      : "",
  ].filter(Boolean);
  return parts.length ? <div className="match-note muted">Matched {parts.join(" · ")}</div> : null;
}

const MATCH_REVIEW_CHIP: Record<string, string> = {
  title: "Title match",
  title_alt: "Alt title match",
};

const MATCH_REVIEW_WHY: Record<string, string> = {
  title: "Name only",
  title_alt: "Alternate title, same year",
};

function MatchReview({
  items,
  busy,
  error,
  rows,
  onDecide,
}: {
  items: ReviewMatch[];
  busy: boolean;
  error: string;
  rows: RefObject<HTMLTableSectionElement | null>;
  onDecide: (item: ReviewMatch, action: "unlink" | "keep") => void;
}) {
  return (
    <>
      <p className="review-intro">
        Matched by name, not ID. Keep or unlink each one.
      </p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>In your library</th>
              <th>Seerr request</th>
              <th>Requested by</th>
              <th className="col-why">Why it is here</th>
              <th></th>
            </tr>
          </thead>
          <tbody ref={rows}>
            {items.map((item) => (
              <tr key={item.id} data-id={item.id} className="review-row">
                <td data-label="Title">
                  <strong>{item.title}</strong>
                  {item.year ? <span className="muted title-year">({item.year})</span> : null}
                  <div className="title-meta">
                    <span className="type-chip">{item.media_type === "tv" ? "TV" : "Movie"}</span>
                    <span className="chip partial">{MATCH_REVIEW_CHIP[item.via] || "Name match"}</span>
                  </div>
                </td>
                <td className="col-seerr" data-label="Seerr request">
                  <span className="cell-value">{item.seerr_title || (item.seerr_tmdb_id ? `TMDB ${item.seerr_tmdb_id}` : "Untitled request")}</span>
                </td>
                <td className={`col-requested${item.requested_by ? "" : " cell-empty"}`} data-label="Requested by">
                  <span className="cell-value"><Requester name={item.requested_by} at={item.requested_at} /></span>
                </td>
                <td className="muted col-why" data-label="Why"><span className="cell-value">{MATCH_REVIEW_WHY[item.via] || ""}</span></td>
                <td className="col-links" data-label="Actions">
                  <div className="row-actions">
                    <button className="ghost" type="button" disabled={busy} onClick={() => onDecide(item, "keep")}>Looks right</button>
                    <button className="danger-ghost" type="button" disabled={busy} onClick={() => onDecide(item, "unlink")}>Unlink</button>
                  </div>
                </td>
              </tr>
            ))}
            {!items.length && (
              <tr>
                <td colSpan={5} className="empty">
                  <strong>Nothing to check</strong>
                                  </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Unmatched({
  sync,
  setSync,
  onUnmatchedCount,
}: {
  sync: SyncStatus;
  setSync: (value: SyncStatus) => void;
  onUnmatchedCount: (count: number) => void;
}) {
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [kind, setKind] = useState("seerr_missing");
  const [mediaType, setMediaType] = useState("");
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<UnmatchedItem[]>([]);
  const [stats, setStats] = useState<Record<string, number>>({});
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const { loaded, markLoaded } = useFirstLoad();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<null | { mode: "clear" | "add"; all: boolean; ids: number[] }>(null);
  const [ignored, setIgnored] = useState<IgnoredItem[]>([]);
  const [showIgnored, setShowIgnored] = useState(false);
  const [reviews, setReviews] = useState<ReviewMatch[]>([]);
  const [decisions, setDecisions] = useState<MatchDecision[]>([]);
  const [showDecisions, setShowDecisions] = useState(false);
  const firstLoad = useRef(true);
  const prevSync = useRef(sync.status);
  const begin = useLatest();
  // Reloads after an action must use the search as it is then, not as it was at the click.
  const query = useRef({ q, kind, mediaType, page });
  query.current = { q, kind, mediaType, page };
  const rows = useRef<HTMLTableSectionElement>(null);
  const reviewRows = useRef<HTMLTableSectionElement>(null);
  const statsMark = useSlidingMark<HTMLDivElement>(kind);
  const [shownQ, setShownQ] = useState("");

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQ(qInput);
      setPage(1);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [qInput]);

  async function load(motion?: "move" | "remove") {
    const next = query.current;
    const isCurrent = begin();
    setLoading(true);
    try {
      const data = await api.unmatched({
        q: next.q,
        kind: next.kind,
        media_type: next.mediaType,
        page: String(next.page),
        page_size: "50",
      });
      if (!isCurrent()) return;
      const update = () => {
        setItems(data.items);
        setStats(data.stats);
        setTotal(data.total);
        setPages(data.pages || 1);
        setShownQ(next.q);
      };
      if (motion) await swapRows(rows.current, update, motion === "remove" ? new Set(data.items.map((item) => item.id)) : undefined, isCurrent);
      else update();
      if (!isCurrent()) return;
      setSync(data.sync);
      onUnmatchedCount(data.stats.actionable ?? data.stats.count ?? 0);
      if (firstLoad.current) {
        firstLoad.current = false;
        if (next.kind === "seerr_missing" && !data.stats.seerr_missing && data.stats.review) setKind("review");
      }
      const [ignoredData, reviewData, decisionData] = await Promise.all([
        data.stats.ignored ? api.ignoredUnmatched() : Promise.resolve({ items: [] as IgnoredItem[] }),
        data.stats.review ? api.reviewMatches() : Promise.resolve({ items: [] as ReviewMatch[] }),
        data.stats.decided ? api.matchDecisions() : Promise.resolve({ items: [] as MatchDecision[] }),
      ]);
      if (!isCurrent()) return;
      setIgnored(ignoredData.items);
      const updateReviews = () => {
        setReviews(reviewData.items);
        setDecisions(decisionData.items);
        markLoaded();
      };
      if (motion) await swapRows(reviewRows.current, updateReviews, new Set(reviewData.items.map((item) => item.id)), isCurrent);
      else updateReviews();
    } catch (err) {
      if (isCurrent()) throw err;
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }

  async function ignore(ids: number[]) {
    setBusy(true);
    setError("");
    try {
      const result = await api.ignoreUnmatched(ids);
      setSelected(new Set());
      onUnmatchedCount(result.remaining);
      await load("remove");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not ignore those titles");
    } finally {
      setBusy(false);
    }
  }

  async function decide(item: ReviewMatch, action: "unlink" | "keep") {
    if (action === "unlink" && !window.confirm(
      `Detach the Seerr request${item.seerr_title ? ` for “${item.seerr_title}”` : ""} from “${item.title}”? It stays unlinked on later syncs.`,
    )) return;
    setBusy(true);
    setError("");
    try {
      const result = await api.decideMatch(item.id, action);
      onUnmatchedCount(result.remaining);
      await load("remove");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save that decision");
    } finally {
      setBusy(false);
    }
  }

  async function undoDecision(id: number) {
    setBusy(true);
    setError("");
    try {
      await api.undoMatchDecision(id);
      await load("remove");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not undo that decision");
    } finally {
      setBusy(false);
    }
  }

  async function unignore(id: number) {
    setBusy(true);
    setError("");
    try {
      await api.unignoreUnmatched(id);
      setIgnored((current) => current.filter((item) => item.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not restore that title");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    load(q === shownQ ? "move" : undefined).catch(() => undefined);
  }, [q, kind, mediaType, page]);

  useEffect(() => {
    setSelected(new Set());
  }, [q, kind, mediaType, page]);

  useEffect(() => {
    if (prevSync.current === "running" && sync.status !== "running") {
      load().catch(() => undefined);
    }
    prevSync.current = sync.status;
  }, [sync.status]);

  const staleItems = items.filter((item) => item.kind === "seerr_missing");
  const staleCount = stats.seerr_missing ?? 0;
  const missingItems = items.filter((item) => item.kind === "no_seerr" && item.tmdb_id > 0);
  const missingCount = stats.no_seerr ?? 0;
  const actionable = items.filter((item) => item.kind === "seerr_missing" || (item.kind === "no_seerr" && item.tmdb_id > 0));
  const selectedStale = staleItems.filter((item) => selected.has(item.id)).map((item) => item.id);
  const selectedMissing = missingItems.filter((item) => selected.has(item.id)).map((item) => item.id);

  function toggle(id: number) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function confirm() {
    if (!pending) return;
    setBusy(true);
    setError("");
    try {
      const result =
        pending.mode === "add"
          ? await api.addSeerr(pending.all ? { all_missing: true } : { ids: pending.ids })
          : await api.clearSeerr(pending.all ? { all_stale: true } : { ids: pending.ids });
      const failed = result.results.filter((row) => !row.ok);
      if (failed.length) setError(failed.map((row) => `${row.title}: ${row.error}`).join(" · "));
      setSelected(new Set());
      setPending(null);
      onUnmatchedCount(result.remaining);
      if (result.remaining) await load("remove");
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : pending.mode === "add"
            ? "Could not add these titles to Seerr"
            : "Could not clear Seerr records",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`page${loaded ? "" : " is-loading"}`}>
      <h2>Unmatched</h2>
      <p className="page-intro">
        Where Radarr/Sonarr and Seerr disagree.
      </p>
      <div ref={statsMark} className="stats">
        <button className={`stat ${!kind ? "active" : ""}`} onClick={() => { setKind(""); setPage(1); }}>
          <span>All gaps</span><b>{num(stats.count ?? total)}</b>
        </button>
        <button className={`stat warn ${kind === "seerr_missing" ? "active" : ""}`} onClick={() => { setKind(kind === "seerr_missing" ? "" : "seerr_missing"); setPage(1); }}>
          <span>Stale in Seerr</span><b>{num(staleCount)}</b>
        </button>
        <button className={`stat ${kind === "no_seerr" ? "active" : ""}`} onClick={() => { setKind(kind === "no_seerr" ? "" : "no_seerr"); setPage(1); }}>
          <span>Not in Seerr</span><b>{num(stats.no_seerr)}</b>
        </button>
        <button className={`stat ${kind === "seerr_deleted" ? "active" : ""}`} onClick={() => { setKind(kind === "seerr_deleted" ? "" : "seerr_deleted"); setPage(1); }}>
          <span>Deleted in Seerr</span><b>{num(stats.seerr_deleted)}</b>
        </button>
        {(stats.review ?? 0) > 0 || kind === "review" ? (
          <button className={`stat ${kind === "review" ? "active" : ""}`} onClick={() => { setKind(kind === "review" ? "seerr_missing" : "review"); setPage(1); }}>
            <span>Check matches</span><b>{num(stats.review)}</b>
          </button>
        ) : null}
      </div>
      {kind === "review" ? (
        <MatchReview items={reviews} busy={busy} error={error} rows={reviewRows} onDecide={decide} />
      ) : (<>
      <div className="filters">
        <ClearableField type="search" placeholder="Search unmatched titles" value={qInput} onValue={setQInput} enterKeyHint="search" />
        <select aria-label="Gap" value={kind} onChange={(e) => { setKind(e.target.value); setPage(1); }}>
          <option value="">All gaps</option>
          <option value="seerr_missing">Stale in Seerr</option>
          <option value="no_seerr">Library not in Seerr</option>
          <option value="seerr_deleted">Deleted in Seerr</option>
        </select>
        <select aria-label="Type" value={mediaType} onChange={(e) => { setMediaType(e.target.value); setPage(1); }}>
          <option value="">Movies & TV</option>
          <option value="movie">Movies</option>
          <option value="tv">TV</option>
        </select>
        <div className="spacer" />
        {missingCount > 0 && (
          <button className="ghost" type="button" onClick={() => setPending({ mode: "add", all: true, ids: [] })}>Add all to Seerr</button>
        )}
        {staleCount > 0 && (
          <button className="danger" type="button" onClick={() => setPending({ mode: "clear", all: true, ids: [] })}>Clear all stale Seerr</button>
        )}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <div className={`table-wrap${loading && loaded ? " refreshing" : ""}`} aria-busy={loading}>
        <table>
          <thead>
            <tr>
              <th className="tick-cell">
                <input
                  className="tick"
                  type="checkbox"
                  aria-label="Select every title on this page"
                  checked={actionable.length > 0 && actionable.every((item) => selected.has(item.id))}
                  disabled={!actionable.length}
                  onChange={(e) => setSelected(e.target.checked ? new Set(actionable.map((item) => item.id)) : new Set())}
                />
              </th>
              <th>Title</th>
              <th className="col-where">Where</th>
              <th>Requested by</th>
              <th className="col-why">Why</th>
              <th></th>
            </tr>
          </thead>
          <tbody ref={rows}>
            {items.map((item) => {
              const stale = item.kind === "seerr_missing";
              const missing = item.kind === "no_seerr";
              const pickable = stale || (missing && item.tmdb_id > 0);
              return (
                <tr
                  key={item.id}
                  data-id={item.id}
                  className={`${pickable ? "clickable" : ""} ${selected.has(item.id) ? "selected" : ""}`}
                  onClick={(event) => {
                    if (!pickable || isInteractive(event)) return;
                    toggle(item.id);
                  }}
                >
                  <td className="tick-cell" data-label="">
                    <input className="tick" type="checkbox" aria-label={`Select ${item.title}`} disabled={!pickable} checked={selected.has(item.id)} onChange={() => toggle(item.id)} />
                  </td>
                  <td data-label="Title">
                    <strong>{item.title}</strong> {item.year ? <span className="muted">({item.year})</span> : null}
                    <div className="title-meta">
                      <span className="type-chip">{item.media_type === "tv" ? "TV" : "Movie"}</span>
                      <span className={`chip ${stateChip(item).tone}`}>{stateChip(item).label}</span>
                    </div>
                  </td>
                  <td className="capitalize col-where" data-label="Where"><span className="cell-value">{item.source}</span></td>
                  <td className="col-requested" data-label="Requested by"><span className="cell-value"><Requester name={item.requested_by} at={item.requested_at} /></span></td>
                  <td className="muted col-why" data-label="Why"><span className="cell-value">{item.reason}</span></td>
                  <td className="col-links" data-label="Actions">
                    <div className="row-actions">
                      {stale && <button className="danger-ghost" type="button" onClick={() => setPending({ mode: "clear", all: false, ids: [item.id] })}>Clear in Seerr</button>}
                      {missing && (
                        <button
                          className="ghost"
                          type="button"
                          disabled={!item.tmdb_id}
                          title={item.tmdb_id ? undefined : "Seerr is keyed on TMDB and this title has no TMDB id"}
                          onClick={() => setPending({ mode: "add", all: false, ids: [item.id] })}
                        >
                          Add to Seerr
                        </button>
                      )}
                      <button className="ghost" type="button" disabled={busy} onClick={() => ignore([item.id])}>Ignore</button>
                      <ServiceLinks links={item.links} />
                    </div>
                  </td>
                </tr>
              );
            })}
            {!items.length && !loaded && <SkeletonRows columns={6} count={4} />}
            {!items.length && loaded && (
              <tr>
                <td colSpan={6} className="empty">
                    <>
                      {q || mediaType ? (
                        <>
                          <strong>No matches</strong>
                          <span>{shownQ ? `Nothing ${kind ? "in this tab " : ""}matches “${shownQ}”.` : "Nothing of this type here."}</span>
                          {q ? (
                            <button type="button" className="ghost small-btn empty-action" onClick={() => { setQInput(""); setQ(""); setPage(1); }}>Clear search</button>
                          ) : null}
                          {kind || mediaType ? (
                            <button type="button" className="ghost small-btn empty-action" onClick={() => { setKind(""); setMediaType(""); setPage(1); }}>Show all gaps</button>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <strong>Nothing to reconcile</strong>
                          <span>Radarr, Sonarr, and Seerr agree on the current library.</span>
                        </>
                      )}
                    </>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      </>)}
      {ignored.length > 0 && kind !== "review" && (
        <div className="ignored">
          <button className="ghost" type="button" onClick={() => setShowIgnored((current) => !current)}>
            {showIgnored ? "Hide" : "Show"} {ignored.length} ignored
          </button>
          {showIgnored && (
            <Fold><ul className="ignored-list">
              {ignored.map((item) => (
                <li key={item.id}>
                  <span>{item.title}</span>
                  <span className="muted">{item.reason}</span>
                  <button className="ghost" type="button" disabled={busy} onClick={() => unignore(item.id)}>Stop ignoring</button>
                </li>
              ))}
            </ul></Fold>
          )}
        </div>
      )}
      {decisions.length > 0 && kind === "review" && (
        <div className="ignored">
          <button className="ghost" type="button" onClick={() => setShowDecisions((current) => !current)}>
            {showDecisions ? "Hide" : "Show"} {decisions.length} checked match{decisions.length === 1 ? "" : "es"}
          </button>
          {showDecisions && (
            <Fold><ul className="ignored-list">
              {decisions.map((item) => (
                <li key={item.id}>
                  <span>
                    {item.library_title || `TMDB ${item.library_tmdb_id}`}
                    {item.seerr_title ? <span className="muted"> · Seerr: {item.seerr_title}</span> : null}
                  </span>
                  <span className={`chip ${item.action === "keep" ? "ok" : "warn"}`}>{item.action === "keep" ? "Kept" : "Unlinked"}</span>
                  <button className="ghost" type="button" disabled={busy} onClick={() => undoDecision(item.id)}>Undo</button>
                </li>
              ))}
            </ul></Fold>
          )}
        </div>
      )}
      {kind !== "review" && (
      <div className="pager">
        <span className="muted">{num(total)} listed</span>
        <div className="spacer" />
        <span className="muted">Page {page} of {pages}</span>
        <button className="ghost" disabled={page <= 1} onClick={() => { setPage((current) => current - 1); scrollResultsTop(); }}>Previous</button>
        <button className="ghost" disabled={page >= pages} onClick={() => { setPage((current) => current + 1); scrollResultsTop(); }}>Next</button>
      </div>
      )}
      {selected.size > 0 && kind !== "review" && (
        <BulkBar>
          <strong>{selected.size} selected</strong>
          <div className="spacer" />
          {selectedMissing.length > 0 && (
            <button className="ghost" onClick={() => setPending({ mode: "add", all: false, ids: selectedMissing })}>
              Add {selectedMissing.length} to Seerr
            </button>
          )}
          <button className="ghost" disabled={busy} onClick={() => ignore([...selected])}>Ignore {selected.size}</button>
          {selectedStale.length > 0 && (
            <button className="danger" onClick={() => setPending({ mode: "clear", all: false, ids: selectedStale })}>
              Clear {selectedStale.length} in Seerr
            </button>
          )}
        </BulkBar>
      )}
      {pending && (
        <ConfirmDialog
          title={pending.mode === "add"
            ? pending.all ? "Add all missing titles to Seerr" : "Add to Seerr"
            : pending.all ? "Clear all stale Seerr records" : "Clear in Seerr"}
          action={pending.mode === "add" ? "Add to Seerr" : "Clear in Seerr"}
          busyLabel={pending.mode === "add" ? "Adding…" : "Clearing…"}
          busy={busy}
          tone={pending.mode === "add" ? "primary" : "danger"}
          onCancel={() => setPending(null)}
          onConfirm={confirm}
        >
            <p>
              {pending.mode === "add"
                ? "Requests each title in Seerr. Nothing is downloaded again."
                : "Removes the records from Seerr so the titles can be requested again."}
            </p>
            {/* "All" acts on every row, so a searched or filtered table is no preview of it. */}
            {pending.all && (q || mediaType || (kind && kind !== (pending.mode === "add" ? "no_seerr" : "seerr_missing"))) ? (
              <p>
                <strong>Your search and filters do not narrow this.</strong>{" "}
                {pending.mode === "add"
                  ? `It adds every title that is not in Seerr (${num(missingCount)}), except any without a TMDB ID.`
                  : `It clears every stale Seerr record (${num(staleCount)}).`}
              </p>
            ) : (
              <ul>
                {(pending.all
                  ? pending.mode === "add" ? missingItems : staleItems
                  : items.filter((item) => pending.ids.includes(item.id))
                ).slice(0, 8).map((item) => <li key={item.id}>{item.title}</li>)}
                {pending.all && pending.mode === "add" && missingCount > missingItems.length && (
                  <li>…and {missingCount - missingItems.length} more</li>
                )}
                {pending.all && pending.mode === "clear" && staleCount > staleItems.length && (
                  <li>…and {staleCount - staleItems.length} more</li>
                )}
                {!pending.all && pending.ids.length > 8 && <li>…and {pending.ids.length - 8} more</li>}
              </ul>
            )}
        </ConfirmDialog>
      )}
    </div>
  );
}

const BYTE_KEYS = new Set(["bytes", "freed_bytes", "cache_bytes", "size_bytes", "library_size"]);

function humanKey(key: string) {
  const words = key.replace(/[-_]/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function humanValue(key: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "–";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") {
    if (BYTE_KEYS.has(key)) return bytes(value);
    if (key === "seconds") return value < 60 ? `${value}s` : `${Math.floor(value / 60)}m ${String(value % 60).padStart(2, "0")}s`;
    return num(value);
  }
  return String(value);
}

// Detail is free-form JSON from add_log, so render scalars as a fact grid and
// lists underneath rather than dumping raw JSON at the reader.
function LogDetail({ detail }: { detail: unknown }) {
  if (detail === null || detail === undefined || detail === "") return null;
  if (typeof detail === "string") return <p className="log-detail-text">{detail}</p>;
  if (Array.isArray(detail)) return <LogList items={detail} />;
  if (typeof detail !== "object") return <p className="log-detail-text">{String(detail)}</p>;

  const entries = Object.entries(detail as Record<string, unknown>);
  const facts = entries.filter(([, value]) => value === null || typeof value !== "object");
  const lists = entries.filter(([, value]) => Array.isArray(value) && (value as unknown[]).length > 0);
  if (!facts.length && !lists.length) return null;
  return (
    <div className="log-detail">
      {facts.length > 0 && (
        <dl className="log-facts">
          {facts.map(([key, value]) => (
            <div key={key}>
              <dt>{humanKey(key)}</dt>
              <dd>{humanValue(key, value)}</dd>
            </div>
          ))}
        </dl>
      )}
      {lists.map(([key, value]) => (
        <div className="log-sublist" key={key}>
          <span className="log-sublist-title">{humanKey(key)}</span>
          <LogList items={value as unknown[]} />
        </div>
      ))}
    </div>
  );
}

function LogList({ items }: { items: unknown[] }) {
  const shown = items.slice(0, 25);
  return (
    <ul className="log-titles">
      {shown.map((entry, index) => (
        <li key={index}>{describeEntry(entry)}</li>
      ))}
      {items.length > shown.length ? <li className="muted">…and {num(items.length - shown.length)} more</li> : null}
    </ul>
  );
}

function describeEntry(entry: unknown): string {
  if (entry === null || entry === undefined) return "–";
  if (typeof entry !== "object") return String(entry);
  const row = entry as Record<string, unknown>;
  const name = row.service ?? row.title ?? row.name ?? "";
  const outcome = row.ok === false ? row.error || row.detail || "failed" : row.message ?? row.detail ?? (row.ok === true ? "ok" : "");
  return [name, outcome].filter(Boolean).map(String).join(": ") || JSON.stringify(entry);
}

function dayHeading(ts: number) {
  const date = new Date(ts * 1000);
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86400000);
  const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  if (sameDay(date, today)) return "Today";
  if (sameDay(date, yesterday)) return "Yesterday";
  return date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: date.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

function clockTime(ts: number) {
  return new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

const LOG_LEVEL_LABEL: Record<string, string> = { info: "Info", warn: "Warning", error: "Error" };

function Logs({ sync }: { sync: SyncStatus }) {
  const [items, setItems] = useState<LogItem[]>([]);
  const [category, setCategory] = useState("");
  const [level, setLevel] = useState("");
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [levels, setLevels] = useState({ info: 0, warn: 0, error: 0 });
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(true);
  const begin = useLatest();
  const statsMark = useSlidingMark<HTMLDivElement>(level);

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(qInput), 250);
    return () => window.clearTimeout(timer);
  }, [qInput]);

  const load = useCallback(
    async (nextPage: number) => {
      const isCurrent = begin();
      let data;
      try {
        data = await api.logs({
          q,
          category,
          level,
          page: String(nextPage),
          page_size: "80",
        });
      } catch (err) {
        if (!isCurrent()) return;
        throw err;
      }
      if (!isCurrent()) return;
      setItems(data.items);
      setPages(data.pages || 1);
      setTotal(data.total || 0);
      setPage(data.page || nextPage);
      if (data.levels) setLevels(data.levels);
      setLoading(false);
    },
    [q, category, level, begin],
  );

  useEffect(() => {
    setLoading(true);
    load(1).catch(() => setLoading(false));
  }, [load]);

  // Follow a running sync live; the log is the only place its steps are recorded.
  useEffect(() => {
    if (sync.status !== "running" || page !== 1) return;
    // One poll at a time: a server slower than the interval would otherwise have every answer superseded.
    let polling = false;
    const timer = setInterval(() => {
      if (polling) return;
      polling = true;
      load(1).catch(() => undefined).finally(() => { polling = false; });
    }, 1500);
    return () => clearInterval(timer);
  }, [sync.status, page, load]);

  function toggle(id: number) {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function pickLevel(next: string) {
    setLevel((current) => (current === next ? "" : next));
    setPage(1);
  }

  let lastDay = "";

  return (
    <div className={`page${loading && !items.length ? " is-loading" : ""}`}>
      <h2>Logs</h2>
      <div ref={statsMark} className="stats">
        <button className={`stat ${!level ? "active" : ""}`} onClick={() => pickLevel("")}>
          <span>All entries</span><b>{num(levels.info + levels.warn + levels.error)}</b>
        </button>
        <button className={`stat ${level === "warn" ? "active" : ""}`} onClick={() => pickLevel("warn")}>
          <span>Warnings</span><b>{num(levels.warn)}</b>
        </button>
        <button className={`stat warn ${level === "error" ? "active" : ""}`} onClick={() => pickLevel("error")}>
          <span>Errors</span><b>{num(levels.error)}</b>
        </button>
      </div>
      <div className="filters">
        <ClearableField type="search" placeholder="Search logs" value={qInput} onValue={setQInput} enterKeyHint="search" />
        <select value={category} onChange={(e) => { setCategory(e.target.value); setPage(1); }} aria-label="Category">
          <option value="">All categories</option>
          <option value="sync">Sync</option>
          <option value="match">Matching</option>
          <option value="audit">Audit</option>
          <option value="system">System</option>
        </select>
        <select value={level} onChange={(e) => { setLevel(e.target.value); setPage(1); }} aria-label="Level">
          <option value="">Any level</option>
          <option value="info">Info</option>
          <option value="warn">Warnings</option>
          <option value="error">Errors</option>
        </select>
        <div className="spacer" />
        <button className="ghost" type="button" onClick={() => load(page).catch(() => undefined)}>Refresh</button>
        <span className="muted">{num(total)} shown</span>
      </div>
      <div className={`log-list${loading && items.length ? " refreshing" : ""}`} aria-busy={loading}>
        {items.map((item) => {
          const heading = dayHeading(item.created_at);
          const showHeading = heading !== lastDay;
          lastDay = heading;
          const hasDetail = Boolean(item.detail) && (typeof item.detail !== "object" || Object.keys(item.detail as object).length > 0);
          const expanded = open.has(item.id);
          return (
            <div key={item.id}>
              {showHeading && <div className="log-day">{heading}</div>}
              <div className={`log-row ${item.level || "info"} ${expanded ? "open" : ""}`}>
                <div className="log-when">
                  <time className="log-time" dateTime={new Date(item.created_at * 1000).toISOString()} title={new Date(item.created_at * 1000).toLocaleString()}>
                    {clockTime(item.created_at)}
                  </time>
                  <span className="log-ago">{when(item.created_at)}</span>
                  <span className={`log-level ${item.level || "info"}`}>
                    {LOG_LEVEL_LABEL[item.level] || item.level || "Info"}
                  </span>
                </div>
                {hasDetail ? (
                  <button
                    className="log-toggle"
                    type="button"
                    aria-expanded={expanded}
                    aria-label={expanded ? "Hide details" : "Show details"}
                    onClick={() => toggle(item.id)}
                  >
                    {expanded ? "Less" : "Details"}
                  </button>
                ) : null}
                <div className="log-message">{item.message || "Untitled entry"}</div>
                {(item.category || item.action || item.actor) ? (
                  <div className="log-meta">
                    {item.category ? <span>{item.category}</span> : null}
                    {item.action ? <span>{item.action.replace(/[-_]/g, " ")}</span> : null}
                    {item.actor ? <span>by {item.actor}</span> : null}
                  </div>
                ) : null}
                {hasDetail && expanded ? <Fold className="log-fold"><LogDetail detail={item.detail} /></Fold> : null}
              </div>
            </div>
          );
        })}
        {!items.length && (
          <div className="empty log-empty">
            <strong>{loading ? "Loading logs…" : "Nothing logged yet"}</strong>
            {!loading && <span>{q || category || level ? "No entries match these filters." : "Run a sync to fill this."}</span>}
            {!loading && (q || category || level) ? (
              <button type="button" className="ghost small-btn empty-action" onClick={() => { setQInput(""); setQ(""); setCategory(""); setLevel(""); setPage(1); }}>
                Clear search and filters
              </button>
            ) : null}
          </div>
        )}
      </div>
      <div className="pager">
        <span className="muted">Page {page} of {pages}</span>
        <div className="spacer" />
        <button className="ghost" disabled={page <= 1} onClick={() => { load(page - 1); scrollResultsTop(); }}>Previous</button>
        <button className="ghost" disabled={page >= pages} onClick={() => { load(page + 1); scrollResultsTop(); }}>Next</button>
      </div>
    </div>
  );
}

function Users({
  onOpenLibrary,
  onOpenRequests,
}: {
  onOpenLibrary: (q: string) => void;
  onOpenRequests: (name: string) => void;
}) {
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [sort, setSort] = useState("requests");
  const [onlyUnmatched, setOnlyUnmatched] = useState(false);
  const [items, setItems] = useState<Person[]>([]);
  const [stats, setStats] = useState<Record<string, number>>({});
  const { loaded, markLoaded } = useFirstLoad();

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(qInput), 200);
    return () => window.clearTimeout(timer);
  }, [qInput]);

  const begin = useLatest();
  useEffect(() => {
    const isCurrent = begin();
    api.users({ q, sort }).then((data) => {
      if (!isCurrent()) return;
      setItems(data.items);
      setStats(data.stats);
    }).catch(() => undefined).finally(markLoaded);
  }, [q, sort, begin, markLoaded]);

  const visible = onlyUnmatched ? items.filter((person) => !person.matched) : items;

  return (
    <div className={`page${loaded ? "" : " is-loading"}`}>
      <h2>Users</h2>
      <div className="stats">
        <div className="stat static"><span>People</span><b>{num(stats.users)}</b></div>
        <div className="stat static"><span>Requests in library</span><b>{num(stats.requests)}</b></div>
        <div className="stat static"><span>Plays</span><b>{num(stats.plays)}</b></div>
        <button className={`stat warn ${onlyUnmatched ? "active" : ""}`} onClick={() => setOnlyUnmatched((current) => !current)}>
          <span>Unmatched</span><b>{num(stats.unmatched)}</b>
        </button>
      </div>
      <div className="filters">
        <ClearableField type="search" placeholder="Search name, username, email" value={qInput} onValue={setQInput} enterKeyHint="search" />
        <select aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value)}>
          <option value="requests">Most requests</option>
          <option value="library">Most library items</option>
          <option value="plays">Most plays</option>
          <option value="size">Largest requested</option>
          <option value="name">Name</option>
        </select>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>User</th>
              <th className="col-requests">Requests</th>
              <th className="col-library">In library</th>
              <th className="col-plays">Plays</th>
              <th className="col-size">Requested size</th>
              <th className="col-watched">Last watched</th>
              <th className="col-links">Links</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((person) => (
              <tr key={person.canonical}>
                <td data-label="User">
                  <strong>{person.display_name}</strong>
                  <div className="muted">
                    {[person.account_username !== person.display_name ? person.account_username : "", person.email].filter(Boolean).join(" · ")}
                  </div>
                  {!person.matched && <span className="chip warn">Unmatched</span>}
                </td>
                <td className="col-requests" data-label="Requests"><span className="cell-value">{person.request_count}</span></td>
                <td className="col-library" data-label="In library"><span className="cell-value">{person.library_count}</span></td>
                <td className="col-plays" data-label="Plays"><span className="cell-value">{person.play_count}</span></td>
                <td className="col-size" data-label="Requested size"><span className="cell-value">{bytes(person.library_size)}</span></td>
                <td className="col-watched" data-label="Last watched" title={whenFull(person.last_watched_at)}><span className="cell-value">{when(person.last_watched_at)}</span></td>
                <td className="col-links" data-label="Links">
                  <div className="row-actions">
                    <button className="ghost" onClick={() => onOpenRequests(person.display_name)}>Requests</button>
                    <button className="ghost" onClick={() => onOpenLibrary(person.display_name)}>Library</button>
                    <ServiceLinks links={person.links} />
                  </div>
                </td>
              </tr>
            ))}
            {!loaded && <SkeletonRows columns={7} count={4} plain />}
            {loaded && !visible.length && (
              <tr>
                <td colSpan={7} className="empty">
                  <strong>{q ? "No matches" : onlyUnmatched ? "Everyone is matched" : "No users yet"}</strong>
                  <span>
                    {q
                      ? `No ${onlyUnmatched ? "unmatched " : ""}user matches “${q}”.`
                      : onlyUnmatched
                        ? "Everyone is matched."
                        : "Run a sync to load users."}
                  </span>
                  {q ? (
                    <button type="button" className="ghost small-btn empty-action" onClick={() => { setQInput(""); setQ(""); }}>Clear search</button>
                  ) : null}
                  {onlyUnmatched && items.length > 0 ? (
                    <button type="button" className="ghost small-btn empty-action" onClick={() => setOnlyUnmatched(false)}>Show everyone</button>
                  ) : null}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Whitelist({ onOpenLibrary }: { onOpenLibrary: (q: string) => void }) {
  const [items, setItems] = useState<WhitelistItem[]>([]);
  const [pattern, setPattern] = useState("");
  const [note, setNote] = useState("");
  const [matchType, setMatchType] = useState("title");
  const [mediaType, setMediaType] = useState("any");
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { loaded, markLoaded } = useFirstLoad();
  const list = useRef<HTMLDivElement>(null);

  async function load() {
    const next = (await api.whitelist()).items;
    await swapRows(list.current, () => { setItems(next); markLoaded(); }, new Set(next.map((item) => item.id)));
  }
  useEffect(() => {
    load().catch((err) => {
      setError(err instanceof Error ? err.message : "Could not load the whitelist");
      markLoaded();
    });
  }, []);

  async function change(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      await load();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change the whitelist");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    if (!await change(() => api.addWhitelist({ pattern, note, match_type: matchType, media_type: mediaType, tmdb_id: matchType === "id" ? Number(pattern) : 0 }))) return;
    setPattern("");
    setNote("");
  }

  function toggle(id: number) {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function ruleLabel(item: WhitelistItem) {
    if (item.match_type === "id") return `TMDB ${item.tmdb_id || item.pattern}`;
    return item.pattern;
  }

  function ruleHint(item: WhitelistItem) {
    const parts = [
      item.match_type === "id" ? "TMDB id" : "Title contains",
      item.media_type === "any" ? "any type" : item.media_type,
    ];
    if (item.note) parts.push(item.note);
    return parts.join(" · ");
  }

  return (
    <div className="page">
      <h2>Whitelist</h2>
      <p className="page-intro">
        A title rule protects every title containing it.
      </p>
      <form className="filters whitelist-form" onSubmit={add}>
        <select aria-label="Match by" value={matchType} onChange={(e) => setMatchType(e.target.value)}>
          <option value="title">Title contains</option>
          <option value="id">TMDB id</option>
        </select>
        <select aria-label="Type" value={mediaType} onChange={(e) => setMediaType(e.target.value)}>
          <option value="any">Any type</option>
          <option value="movie">Movie</option>
          <option value="tv">TV</option>
        </select>
        <ClearableField
          value={pattern}
          onValue={setPattern}
          placeholder={matchType === "id" ? "157336" : "Stargate"}
          required
          aria-label="Pattern"
        />
        <ClearableField value={note} onValue={setNote} placeholder="Why keep it?" aria-label="Note" />
        <button className="primary" type="submit" disabled={busy}>Protect</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="list" ref={list} aria-busy={!loaded}>
        {items.map((item) => {
          const matches = item.matches || [];
          const count = item.match_count ?? matches.length;
          const expanded = open.has(item.id);
          const preview = matches.slice(0, expanded ? matches.length : 4);
          return (
            <div className="list-item whitelist-item" key={item.id} data-id={item.id}>
              <div className="whitelist-main">
                <div className="whitelist-head">
                  <strong>{ruleLabel(item)}</strong>
                  <span className={`chip ${count ? "ok" : ""}`}>{count} match{count === 1 ? "" : "es"}</span>
                </div>
                <div className="muted">{ruleHint(item)}</div>
                {count > 0 ? (
                  <div className="whitelist-matches">
                    {preview.map((match) => (
                      <button
                        key={match.id}
                        type="button"
                        className="whitelist-match"
                        onClick={() => onOpenLibrary(match.title)}
                        title={`Open ${match.title} in the library`}
                      >
                        <span>{match.title}{match.year ? ` (${match.year})` : ""}</span>
                        <span className="muted">{match.media_type === "tv" ? "TV" : "Movie"}</span>
                      </button>
                    ))}
                    {count > preview.length ? (
                      <button type="button" className="linkish" onClick={() => toggle(item.id)}>
                        Show {count - preview.length} more
                      </button>
                    ) : null}
                    {expanded && count > 4 ? (
                      <button type="button" className="linkish" onClick={() => toggle(item.id)}>Show less</button>
                    ) : null}
                    <button
                      type="button"
                      className="linkish"
                      onClick={() => onOpenLibrary(item.match_type === "id" ? (matches[0]?.title || item.pattern) : item.pattern)}
                    >
                      Open in library
                    </button>
                  </div>
                ) : (
                  <div className="muted whitelist-empty">No library titles match this rule yet.</div>
                )}
              </div>
              <button className="ghost" type="button" disabled={busy} aria-label={`Remove rule ${ruleLabel(item)}`} onClick={() => change(() => api.removeWhitelist(item.id))}>Remove</button>
            </div>
          );
        })}
        {!loaded && <div className="list-item"><span className="sk sk-line" /></div>}
        {loaded && !error && !items.length && <p className="muted">Nothing protected yet.</p>}
      </div>
    </div>
  );
}

function GithubIcon() {
  return (
    <svg className="inline-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8a8 8 0 0 0 5.47 7.59c.4.07.55-.17.55-.38l-.01-1.49c-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.4 7.4 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48l-.01 2.2c0 .21.15.46.55.38A8 8 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

const GITHUB_REPO = "https://github.com/michaelmurfy/cleanarr";

function SettingsBlock({ title, copy, children }: { title: string; copy?: ReactNode; children: ReactNode }) {
  return (
    <section className="settings-block">
      <div className="settings-block-head">
        <h3>{title}</h3>
        {copy ? <p className="muted">{copy}</p> : null}
      </div>
      <div className="settings-card">{children}</div>
    </section>
  );
}

function SettingSwitch({
  checked,
  onChange,
  title,
  copy,
  disabled = false,
  children,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  title: string;
  copy?: ReactNode;
  disabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className={`option${checked ? " on" : ""}${disabled ? " disabled" : ""}`}>
      <label className="option-head">
        <span className="toggle">
          <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
          <span className="toggle-track" />
        </span>
        <span className="option-copy">
          <strong>{title}</strong>
          {copy ? <span className="muted">{copy}</span> : null}
        </span>
      </label>
      {checked && children ? <Fold><div className="option-body">{children}</div></Fold> : null}
    </div>
  );
}

function isSecretKey(key: string) {
  return key.endsWith("_api_key") || key === "oidc_client_secret";
}

function Settings() {
  const [values, setValues] = useState<Record<string, string>>({});
  const [flags, setFlags] = useState<Record<string, boolean>>({});
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [usernameLocked, setUsernameLocked] = useState(false);
  const [hideSettings, setHideSettings] = useState(false);
  const [envFile, setEnvFile] = useState(false);
  const [lockedKeys, setLockedKeys] = useState<string[]>([]);
  const [defaultPassword, setDefaultPassword] = useState(false);
  const [sso, setSso] = useState({ enabled: false, callback_url: "", password_login: true });
  const [copied, setCopied] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [autoDelete, setAutoDelete] = useState(false);
  const [autoDeleteCap, setAutoDeleteCap] = useState("10");
  const [autoDeleteDays, setAutoDeleteDays] = useState("365");
  const [interval, setIntervalHours] = useState("24");
  const [tests, setTests] = useState<Record<string, ServiceTest | { status: string }>>({});
  const [testing, setTesting] = useState(false);
  const [maintenance, setMaintenance] = useState({ cache_files: 0, cache_bytes: 0, library_count: 0, people_count: 0, unmatched_count: 0 });
  const [busy, setBusy] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const savedFlashTimer = useRef<number | null>(null);
  const restoreInput = useRef<HTMLInputElement>(null);
  const [baseline, setBaseline] = useState("");
  const services = [
    { id: "tautulli", label: "Tautulli", urlKey: "tautulli_url" },
    { id: "tracearr", label: "Tracearr", urlKey: "tracearr_url" },
    { id: "jellystat", label: "Jellystat", urlKey: "jellystat_url" },
    { id: "seerr", label: "Seerr", urlKey: "seerr_url" },
    { id: "radarr", label: "Radarr", urlKey: "radarr_url" },
    { id: "radarr_4k", label: "Radarr 4K", urlKey: "radarr_4k_url" },
    { id: "sonarr", label: "Sonarr", urlKey: "sonarr_url" },
  ] as const;
  const groups = [
    {
      title: "Watch history",
      fields: [
        ["tautulli_url", "Tautulli URL"],
        ["tautulli_api_key", "Tautulli API key"],
        ["tracearr_url", "Tracearr URL"],
        ["tracearr_api_key", "Tracearr API key"],
        ["jellystat_url", "Jellystat URL"],
        ["jellystat_api_key", "Jellystat API key"],
      ],
    },
    {
      title: "Library",
      fields: [
        ["radarr_url", "Radarr URL"],
        ["radarr_api_key", "Radarr API key"],
        ["radarr_4k_url", "Radarr 4K URL"],
        ["radarr_4k_api_key", "Radarr 4K API key"],
        ["sonarr_url", "Sonarr URL"],
        ["sonarr_api_key", "Sonarr API key"],
      ],
    },
    {
      title: "Requests",
      fields: [
        ["seerr_url", "Seerr URL"],
        ["seerr_api_key", "Seerr API key"],
      ],
    },
    {
      title: "Public links",
      copy: "For when your browser uses a different address.",
      fields: [
        ["seerr_external_url", "Seerr public URL"],
        ["radarr_external_url", "Radarr public URL"],
        ["radarr_4k_external_url", "Radarr 4K public URL"],
        ["sonarr_external_url", "Sonarr public URL"],
        ["tautulli_external_url", "Tautulli public URL"],
        ["tracearr_external_url", "Tracearr public URL"],
        ["jellystat_external_url", "Jellystat public URL"],
      ],
    },
  ] as const;

  async function loadSettings() {
    const data = await api.settings();
    const next: Record<string, string> = {};
    const nextFlags: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(data.values)) {
      if (typeof value === "boolean") nextFlags[key] = value;
      else next[key] = value;
    }
    setValues(next);
    setFlags(nextFlags);
    setUsername(data.username);
    setUsernameLocked(data.username_locked);
    setHideSettings(Boolean(data.hide_settings));
    setEnvFile(Boolean(data.env_file));
    setLockedKeys(Array.isArray(data.locked) ? data.locked : []);
    setDefaultPassword(Boolean(data.using_default_password));
    if (data.sso) setSso(data.sso);
    setScheduleEnabled((next.sync_schedule_enabled || "0") === "1");
    setIntervalHours(next.sync_interval_hours || "24");
    setAutoDelete((next.auto_delete_enabled || "0") === "1");
    setAutoDeleteCap(next.auto_delete_max_per_run || "10");
    setAutoDeleteDays(next.auto_delete_stale_days || "365");
    if (data.maintenance) setMaintenance(data.maintenance);
    setBaseline(snapshot({
      values: next,
      username: data.username,
      password: "",
      scheduleEnabled: (next.sync_schedule_enabled || "0") === "1",
      interval: next.sync_interval_hours || "24",
      autoDelete: (next.auto_delete_enabled || "0") === "1",
      autoDeleteCap: next.auto_delete_max_per_run || "10",
      autoDeleteDays: next.auto_delete_stale_days || "365",
    }));
  }

  function snapshot(state: {
    values: Record<string, string>;
    username: string;
    password: string;
    scheduleEnabled: boolean;
    interval: string;
    autoDelete: boolean;
    autoDeleteCap: string;
    autoDeleteDays: string;
  }) {
    const editable = Object.fromEntries(
      Object.entries(state.values).filter(([key]) => !APP_SETTING_KEYS.includes(key)).sort(([a], [b]) => a.localeCompare(b)),
    );
    return JSON.stringify({ ...state, values: editable });
  }

  const dirty = Boolean(baseline) && snapshot({
    values, username, password, scheduleEnabled, interval, autoDelete, autoDeleteCap, autoDeleteDays,
  }) !== baseline;

  useEffect(() => {
    loadSettings().catch((err) => setError(err instanceof Error ? err.message : "Could not load settings"));
    return () => {
      if (savedFlashTimer.current) window.clearTimeout(savedFlashTimer.current);
    };
  }, []);

  function flashSaved(note: string) {
    setMessage(note);
    setSavedFlash(true);
    if (savedFlashTimer.current) window.clearTimeout(savedFlashTimer.current);
    savedFlashTimer.current = window.setTimeout(() => setSavedFlash(false), 2500);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setError("");
    setMessage("");
    setSaving(true);
    const outgoing: Record<string, string> = {
      sync_schedule_enabled: scheduleEnabled ? "1" : "0",
      sync_interval_hours: interval,
      auto_delete_enabled: autoDelete ? "1" : "0",
      auto_delete_max_per_run: autoDeleteCap,
      auto_delete_stale_days: autoDeleteDays,
    };
    if (!hideSettings) {
      for (const [key, value] of Object.entries(values)) {
        if (APP_SETTING_KEYS.includes(key)) continue;
        if (flags[`${key}_hidden`] || flags[`${key}_locked`]) continue;
        if (isSecretKey(key) && !value) continue;
        outgoing[key] = value;
      }
    }
    try {
      await api.saveSettings({
        values: outgoing,
        username: hideSettings || usernameLocked ? null : username,
        password: hideSettings || usernameLocked ? null : password || null,
        // The server only checks it for login and single sign-on changes.
        current_password: currentPassword || null,
      });
      setPassword("");
      setCurrentPassword("");
      await loadSettings();
      flashSaved(hideSettings ? "Schedule saved." : "Settings saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save settings");
      setSavedFlash(false);
    } finally {
      setSaving(false);
    }
  }

  function applyTest(result: ServiceTest) {
    setTests((current) => ({ ...current, [result.service]: result }));
  }

  async function test(service: string) {
    setTests((current) => ({ ...current, [service]: { status: "running" } }));
    try {
      applyTest(await api.test(service));
    } catch (err) {
      applyTest({
        service,
        ok: false,
        configured: true,
        message: "Failed",
        detail: err instanceof Error ? err.message : "failed",
      });
    }
  }

  async function testAll() {
    setTesting(true);
    setError("");
    for (const service of visibleServices) {
      setTests((current) => ({ ...current, [service.id]: { status: "running" } }));
    }
    try {
      const data = await api.testAll();
      for (const result of data.results) applyTest(result);
      if (!data.results.length) setMessage("No services are configured to test.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Tests failed");
    } finally {
      setTesting(false);
    }
  }

  async function clearCache() {
    if (!window.confirm("Clear cached posters? They download again when needed.")) return;
    setBusy("cache");
    setError("");
    try {
      const result = await api.clearCache();
      setMaintenance((current) => ({ ...current, cache_files: result.cache_files, cache_bytes: result.cache_bytes }));
      setMessage(`Cleared ${result.removed} cached posters.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not clear cache");
    } finally {
      setBusy("");
    }
  }

  async function clearLibrary() {
    if (!window.confirm("Clear the synced library, users, unmatched titles and posters? Whitelist, login and settings are kept.")) return;
    setBusy("library");
    setError("");
    try {
      const result = await api.clearLibrary();
      await loadSettings();
      setMessage(`Cleared ${result.media} titles, ${result.people} users, and ${result.posters} posters.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not clear library");
    } finally {
      setBusy("");
    }
  }

  async function downloadBackup() {
    setBusy("backup");
    setError("");
    setMessage("");
    try {
      const { blob, filename } = await api.downloadBackup();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setMessage("Configuration backup downloaded. Keep the file private — it can include API keys.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not download backup");
    } finally {
      setBusy("");
    }
  }

  async function restoreBackup(file: File | null) {
    if (!file) return;
    if (!window.confirm("Restore this backup? It replaces your connections, schedule, whitelist and match decisions. Login is unchanged.")) return;
    setBusy("restore");
    setError("");
    setMessage("");
    try {
      const text = await file.text();
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error("That file is not valid JSON");
      }
      const result = await api.restoreBackup(payload);
      await loadSettings();
      setMessage(
        `Restored ${result.settings_applied} settings, ${result.whitelist} whitelist rules, ${result.unmatched_ignored} ignored unmatched, ${result.match_decisions} match decisions`
        + (result.settings_skipped ? ` (${result.settings_skipped} skipped).` : "."),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not restore backup");
    } finally {
      setBusy("");
      if (restoreInput.current) restoreInput.current.value = "";
    }
  }

  function hiddenKey(key: string) {
    return hideSettings || Boolean(flags[`${key}_hidden`]);
  }

  const visibleServices = services.filter((service) => flags[`${service.urlKey}_set`]);
  const visibleGroups = hideSettings
    ? []
    : groups
        .map((group) => ({ ...group, fields: group.fields.filter(([key]) => !hiddenKey(key)) }))
        .filter((group) => group.fields.length > 0);

  function field(key: string, label: string, options: { type?: "text" | "url"; placeholder?: string } = {}) {
    const locked = Boolean(flags[`${key}_locked`]);
    const configured = Boolean(flags[`${key}_set`]);
    const secret = isSecretKey(key);
    return (
      <label key={key}>
        {label} {locked && <span className="lock">env</span>}
        <input
          type={secret ? "password" : options.type || "url"}
          name={key}
          value={secret ? (locked ? "" : values[key] || "") : values[key] || ""}
          disabled={locked}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={secret
            ? (configured ? "Configured, leave blank" : options.placeholder || "API key")
            : options.placeholder || "https://"}
          onChange={(e) => setValues((current) => ({ ...current, [key]: e.target.value }))}
        />
      </label>
    );
  }

  function testResult(service: string) {
    const result = tests[service];
    if (!result) {
      return { kind: "idle" as const, label: "Not tested yet", detail: "" };
    }
    if ("status" in result && result.status === "running") {
      return { kind: "running" as const, label: "Testing…", detail: "" };
    }
    if ("ok" in result) {
      if (result.ok) {
        return { kind: "ok" as const, label: result.message || "Passed", detail: result.detail || "" };
      }
      return {
        kind: "fail" as const,
        label: result.message || "Failed",
        detail: result.detail || "",
      };
    }
    return { kind: "idle" as const, label: "Not tested yet", detail: "" };
  }

  const connectionLabel: Record<string, string> = { ok: "Connected", fail: "Failed", running: "Testing…", idle: "Not tested" };
  const connectionResults = visibleServices.map((service) => testResult(service.id).kind);
  const passedCount = connectionResults.filter((kind) => kind === "ok").length;
  const failedCount = connectionResults.filter((kind) => kind === "fail").length;
  const publicLinks = visibleGroups.find((group) => group.title === "Public links");
  const serviceGroups = visibleGroups.filter((group) => group.title !== "Public links");

  return (
    <div className="page settings-page">
      <div className="page-head">
        <div>
          <h2>Settings</h2>
        </div>
        <a className="ghost link-button repo-link" href={GITHUB_REPO} target="_blank" rel="noreferrer" title="Cleanarr on GitHub">
          <GithubIcon /> <span>GitHub</span>
        </a>
      </div>
      {hideSettings && (
        <p className="warn-banner" role="status">
          Connections and login are hidden by <code>CLEANARR_HIDE_SETTINGS=1</code>.
          Edit <code>.env</code> and restart to change them.
        </p>
      )}
      {defaultPassword && (
        <p className="warn-banner" role="alert">
          Cleanarr is still using the default password. Set a real one
          {hideSettings ? " in your .env file (CLEANARR_PASSWORD) and restart." : " under Account below."}
        </p>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {message && !savedFlash && <p className="ok-message settings-message">{message}</p>}

      {visibleServices.length > 0 && (
        <SettingsBlock title="Connections">
          <div className="card-head">
            <div className="conn-summary">
              <span className="conn-count">{visibleServices.length} service{visibleServices.length === 1 ? "" : "s"}</span>
              {passedCount ? <span className="chip ok">{passedCount} connected</span> : null}
              {failedCount ? <span className="chip warn">{failedCount} failed</span> : null}
              {!passedCount && !failedCount ? <span className="muted">Not tested yet</span> : null}
            </div>
            <button className="ghost small-btn conn-btn" type="button" disabled={testing} onClick={testAll}>
              {testing ? <><span className="spinner" aria-hidden="true" /> Testing</> : "Test all"}
            </button>
          </div>
          <ul className="conn-list">
            {visibleServices.map((service) => {
              const result = testResult(service.id);
              const detail = result.kind === "ok" ? result.detail : result.kind === "fail" ? (result.detail || result.label) : "";
              return (
                <li className={`conn-row ${result.kind}`} key={service.id}>
                  <span key={result.kind} className={`conn-dot ${result.kind}`} aria-hidden="true" />
                  <strong className="conn-name">{service.label}</strong>
                  <span className="conn-status" title={detail || undefined}>
                    <span key={result.kind} className="conn-state">{connectionLabel[result.kind]}</span>
                    {detail ? <span className="conn-detail">{detail}</span> : null}
                  </span>
                  <button className="ghost small-btn conn-btn" type="button" disabled={testing || result.kind === "running"} onClick={() => test(service.id)}>Test</button>
                </li>
              );
            })}
          </ul>
        </SettingsBlock>
      )}

      <form onSubmit={save} className="settings-form">
        <SettingsBlock title="Schedule">
          <SettingSwitch
            checked={scheduleEnabled}
            onChange={setScheduleEnabled}
            title="Automatic sync"
          >
            <label className="inline-field">
              <span>Every</span>
              <select className="control-select" value={interval} onChange={(e) => setIntervalHours(e.target.value)}>
                <option value="1">hour</option>
                <option value="3">3 hours</option>
                <option value="6">6 hours</option>
                <option value="12">12 hours</option>
                <option value="24">day</option>
                <option value="48">2 days</option>
                <option value="168">week</option>
              </select>
            </label>
          </SettingSwitch>
          <SettingSwitch
            checked={autoDelete && scheduleEnabled}
            onChange={setAutoDelete}
            disabled={!scheduleEnabled}
            title="Automatic delete"
            copy={scheduleEnabled
              ? "Deletes stale files after each scheduled sync. Whitelisted titles are kept."
              : "Needs automatic sync."}
          >
            <label className="inline-field">
              <span>Unwatched for</span>
              <select className="control-select" value={autoDeleteDays} onChange={(e) => setAutoDeleteDays(e.target.value)}>
                <option value="90">90 days</option>
                <option value="180">6 months</option>
                <option value="365">1 year</option>
                <option value="730">2 years</option>
              </select>
            </label>
            <label className="inline-field">
              <span>At most</span>
              <select className="control-select" value={autoDeleteCap} onChange={(e) => setAutoDeleteCap(e.target.value)}>
                <option value="5">5 per run</option>
                <option value="10">10 per run</option>
                <option value="25">25 per run</option>
                <option value="50">50 per run</option>
              </select>
            </label>
            <p className="option-note">
              Skipped if watch history is missing or incomplete.
            </p>
          </SettingSwitch>
        </SettingsBlock>

        {serviceGroups.map((group) => (
          <SettingsBlock title={group.title} key={group.title}>
            <div className="form-grid">{group.fields.map(([key, label]) => field(key, label))}</div>
          </SettingsBlock>
        ))}
        {publicLinks && (
          <SettingsBlock title="Public links" copy={publicLinks.copy}>
            <details className="settings-more" open={publicLinks.fields.some(([key]) => values[key])}>
              <summary>{publicLinks.fields.some(([key]) => values[key]) ? "Edit public links" : "Set public links"}</summary>
              <div className="form-grid">{publicLinks.fields.map(([key, label]) => field(key, label))}</div>
            </details>
          </SettingsBlock>
        )}
        {!hideSettings && (
          <SettingsBlock title="Account">
            <div className="form-grid">
              <label>
                Username {usernameLocked && <span className="lock">env</span>}
                <input value={username} disabled={usernameLocked} autoComplete="off" onChange={(e) => setUsername(e.target.value)} />
              </label>
              <label>
                New password
                <input type="password" value={password} disabled={usernameLocked} autoComplete="new-password" onChange={(e) => setPassword(e.target.value)} placeholder="Leave blank to keep" />
              </label>
              <label>
                Current password
                <input type="password" value={currentPassword} autoComplete="current-password" onChange={(e) => setCurrentPassword(e.target.value)} placeholder="Needed for login or SSO changes" />
              </label>
            </div>
          </SettingsBlock>
        )}
        {!hideSettings && (
          <SettingsBlock
            title="Single sign-on"
            copy="Any OpenID Connect provider. Changes need your current password and end SSO sessions."
          >
            <div className="form-grid">
              {field("oidc_issuer", "Issuer URL", { placeholder: "https://id.example.com" })}
              {field("oidc_client_id", "Client ID", { type: "text", placeholder: "From the OIDC client" })}
              {field("oidc_client_secret", "Client secret", { placeholder: "Leave blank for a public client" })}
              {field("oidc_button_label", "Button label", { type: "text", placeholder: "Pocket ID" })}
              {field("oidc_allowed_groups", "Allowed groups", { type: "text", placeholder: "Anyone the provider lets in" })}
              {field("oidc_allowed_users", "Allowed users", { type: "text", placeholder: "Usernames or emails, comma separated" })}
            </div>
            <div className="callback-field">
              <span>Callback URL</span>
              <div className="copy-row">
                <code className="callback-url">{sso.callback_url}</code>
                <button
                  type="button"
                  className="ghost small-btn"
                  onClick={() => {
                    navigator.clipboard?.writeText(sso.callback_url).then(() => {
                      setCopied(true);
                      window.setTimeout(() => setCopied(false), 1800);
                    }).catch(() => undefined);
                  }}
                >
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
            {sso.enabled && !flags.oidc_allowed_groups_set && !flags.oidc_allowed_users_set && (
              <p className="warn-banner sso-open" role="status">
                Everyone your provider lets in gets full access. Set allowed groups or users to limit it.
              </p>
            )}
            <p className="option-note">
              {sso.enabled ? <span className="chip ok">On</span> : <span className="chip">Off</span>}{" "}
              {sso.enabled
                ? sso.password_login
                  ? "Password sign-in still works."
                  : "Password sign-in is off."
                : "Needs an issuer URL and a client ID."}
            </p>
          </SettingsBlock>
        )}

        <div className={`save-bar${dirty || saving || savedFlash ? " show" : ""}`} aria-live="polite">
          <span className={savedFlash && !dirty ? "ok-message" : "muted"}>
            {saving ? "Saving…" : savedFlash && !dirty ? (message || "Saved.") : "You have unsaved changes"}
          </span>
          {dirty ? (
            <div className="save-bar-actions">
              <button className="ghost" type="button" disabled={saving} onClick={() => { setPassword(""); setCurrentPassword(""); loadSettings().catch(() => undefined); }}>Discard</button>
              <button className="primary" type="submit" disabled={saving}>{saving ? "Saving…" : "Save changes"}</button>
            </div>
          ) : null}
        </div>
      </form>

      <SettingsBlock
        title="Backup & restore"
        copy="Connections, schedule, whitelist and match decisions. The file holds API keys, so keep it private."
      >
        {(hideSettings || envFile || lockedKeys.length > 0) && (
          <p className="warn-banner" role="status">
            {hideSettings ? (
              <>
                Service URLs and API keys are not in the backup. Keep your <code>.env</code> too.
              </>
            ) : (
              <>
                Values set in <code>.env</code> are not in the backup. Keep that file too.
              </>
            )}
          </p>
        )}
        <input
          ref={restoreInput}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(e) => restoreBackup(e.target.files?.[0] || null)}
        />
        <div className="settings-actions">
          <button className="ghost" type="button" disabled={Boolean(busy)} onClick={downloadBackup}>
            {busy === "backup" ? "Preparing…" : "Download backup"}
          </button>
          <button className="ghost" type="button" disabled={Boolean(busy)} onClick={() => restoreInput.current?.click()}>
            {busy === "restore" ? "Restoring…" : "Restore from file…"}
          </button>
        </div>
      </SettingsBlock>

      <SettingsBlock title="Maintenance">
        <dl className="maintenance-list">
          <div><dt>Synced titles</dt><dd>{num(maintenance.library_count)}</dd></div>
          <div><dt>Users</dt><dd>{num(maintenance.people_count)}</dd></div>
          <div><dt>Unmatched</dt><dd>{num(maintenance.unmatched_count)}</dd></div>
          <div><dt>Poster cache</dt><dd>{maintenance.cache_files ? `${num(maintenance.cache_files)} · ${bytes(maintenance.cache_bytes)}` : "Empty"}</dd></div>
        </dl>
        <div className="settings-actions">
          <button className="ghost" type="button" disabled={Boolean(busy)} onClick={clearCache}>
            {busy === "cache" ? "Clearing…" : "Clear poster cache"}
          </button>
          <button className="danger-ghost" type="button" disabled={Boolean(busy)} onClick={clearLibrary}>
            {busy === "library" ? "Clearing…" : "Clear synced library"}
          </button>
        </div>
      </SettingsBlock>
    </div>
  );
}
