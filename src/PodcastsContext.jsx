import React, { createContext, useContext, useEffect, useState, useCallback } from "react";
import {
  remoteEnabled,
  listPodcasts,
  createPodcast,
  renamePodcast,
  deletePodcast,
} from "./supabase.js";

/* ----------------------------- Podcasts context ----------------------------
   Owns the list of podcasts (shows) and the currently-active selection.
   The active id is persisted to localStorage so the same show reloads on
   refresh. When no Supabase is configured (local-only mode) we expose a
   single synthetic podcast so the rest of the app sees a uniform shape. */

const STORAGE_KEY = "the-studio:active-podcast-id";

const LOCAL_FALLBACK = {
  id: "local",
  name: "Local",
  storagePrefix: "",
  sortOrder: 0,
};

const PodcastsContext = createContext(null);

export function PodcastsProvider({ children }) {
  const [podcasts, setPodcasts] = useState(remoteEnabled ? [] : [LOCAL_FALLBACK]);
  const [activeId, setActiveId] = useState(() => {
    if (!remoteEnabled) return LOCAL_FALLBACK.id;
    try { return localStorage.getItem(STORAGE_KEY) || null; } catch { return null; }
  });
  const [loading, setLoading] = useState(remoteEnabled);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    if (!remoteEnabled) return;
    try {
      const list = await listPodcasts();
      setPodcasts(list);
      // If we don't yet have an active selection, or the stored one was
      // deleted, fall back to the first podcast in the list.
      setActiveId((current) => {
        if (current && list.some((p) => p.id === current)) return current;
        return list[0]?.id || null;
      });
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    if (!remoteEnabled) { setLoading(false); return; }
    (async () => {
      await refresh();
      setLoading(false);
    })();
  }, [refresh]);

  useEffect(() => {
    if (!remoteEnabled || !activeId) return;
    try { localStorage.setItem(STORAGE_KEY, activeId); } catch { /* private mode */ }
  }, [activeId]);

  const active = podcasts.find((p) => p.id === activeId) || null;

  const create = useCallback(async (name) => {
    const p = await createPodcast(name);
    setPodcasts((prev) => [...prev, p]);
    setActiveId(p.id);
    return p;
  }, []);

  const rename = useCallback(async (id, name) => {
    await renamePodcast(id, name);
    setPodcasts((prev) => prev.map((p) => (p.id === id ? { ...p, name } : p)));
  }, []);

  const remove = useCallback(async (id) => {
    await deletePodcast(id);
    setPodcasts((prev) => {
      const next = prev.filter((p) => p.id !== id);
      // If we deleted the active one, switch to the first remaining show.
      setActiveId((current) => (current === id ? (next[0]?.id || null) : current));
      return next;
    });
  }, []);

  const value = {
    podcasts,
    active,
    activeId,
    loading,
    error,
    setActiveId,
    create,
    rename,
    remove,
    refresh,
  };

  return <PodcastsContext.Provider value={value}>{children}</PodcastsContext.Provider>;
}

export function usePodcasts() {
  const ctx = useContext(PodcastsContext);
  if (!ctx) throw new Error("usePodcasts must be used within a PodcastsProvider");
  return ctx;
}

/* --------------------------- First-run bootstrap ---------------------------
   When hosted mode is on and there are zero podcasts (fresh install with no
   default seeded by the schema migration), prompt the user to create one
   before rendering the studio. The schema seeds a Default Podcast on first
   run, so this only fires if the user has deleted every show. */

export function PodcastBootstrap({ onReady, children }) {
  const { loading, podcasts, active, create, error } = usePodcasts();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");

  if (loading) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-stone-50 text-stone-400 text-sm">
        Loading podcasts…
      </div>
    );
  }

  if (error) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-stone-50 text-red-500 text-sm">
        Failed to load podcasts: {error}
      </div>
    );
  }

  if (!active && podcasts.length === 0) {
    const submit = async (e) => {
      e.preventDefault();
      const trimmed = name.trim();
      if (!trimmed) return;
      setBusy(true);
      setLocalError("");
      try {
        await create(trimmed);
        onReady?.();
      } catch (err) {
        setLocalError(err.message);
      } finally {
        setBusy(false);
      }
    };
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-stone-50">
        <form onSubmit={submit} className="w-80 bg-white border border-stone-200 rounded-xl p-6 shadow-sm">
          <div className="font-serif text-lg text-stone-900 mb-1">Create your first podcast</div>
          <div className="text-xs text-stone-500 mb-4">Each podcast has its own world, cast, locations and episodes.</div>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Podcast name"
            className="w-full px-3 py-2 border border-stone-300 rounded-lg text-sm focus:outline-none focus:border-amber-600"
          />
          {localError && <div className="text-xs text-red-500 mt-2">{localError}</div>}
          <button
            type="submit"
            disabled={busy || !name.trim()}
            className="mt-4 w-full px-3 py-2 bg-amber-700 text-white rounded-lg text-sm hover:bg-amber-800 disabled:opacity-50"
          >
            {busy ? "Creating…" : "Create podcast"}
          </button>
        </form>
      </div>
    );
  }

  return children;
}

/* ------------------------------ Switcher UI -------------------------------
   Dropdown rendered at the top of the studio sidebar. Shows the active
   podcast's name, lists all podcasts, and exposes create / rename / delete. */

export function PodcastSwitcher() {
  const { podcasts, active, setActiveId, create, rename, remove } = usePodcasts();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState("list"); // 'list' | 'create' | 'rename'
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const closeMenu = () => {
    setOpen(false);
    setMode("list");
    setDraft("");
  };

  // Click-away handler for the dropdown. Touches anywhere outside the menu
  // root close it; submitting a form inside calls closeMenu() directly.
  const rootRef = React.useRef(null);
  useEffect(() => {
    if (!open) return;
    const onClick = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) closeMenu();
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  const handleCreate = async (e) => {
    e.preventDefault();
    const name = draft.trim();
    if (!name) return;
    setBusy(true);
    try { await create(name); closeMenu(); } finally { setBusy(false); }
  };

  const handleRename = async (e) => {
    e.preventDefault();
    const name = draft.trim();
    if (!name || !active) return;
    setBusy(true);
    try { await rename(active.id, name); closeMenu(); } finally { setBusy(false); }
  };

  const handleDelete = async () => {
    if (!active) return;
    const ok = window.confirm(
      `Delete "${active.name}"?\n\nThis removes the podcast's world, cast, locations, episodes and history. Audio files remain in storage but become unreferenced.`
    );
    if (!ok) return;
    setBusy(true);
    try { await remove(active.id); closeMenu(); } finally { setBusy(false); }
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 text-left hover:bg-stone-50 -mx-2 px-2 py-1 rounded-md"
      >
        <span className="font-serif text-lg text-stone-900 leading-tight truncate">
          {active?.name || "Untitled Podcast"}
        </span>
        <span className="text-stone-400 text-xs shrink-0">▾</span>
      </button>

      {open && (
        <div className="absolute left-0 right-0 top-full mt-1 z-40 bg-white border border-stone-200 rounded-lg shadow-lg overflow-hidden">
          {mode === "list" && (
            <>
              <div className="max-h-72 overflow-y-auto py-1">
                {podcasts.map((p) => (
                  <button
                    key={p.id}
                    onClick={() => { setActiveId(p.id); closeMenu(); }}
                    className={
                      "w-full text-left px-3 py-1.5 text-sm hover:bg-stone-50 flex items-center gap-2 " +
                      (p.id === active?.id ? "text-stone-900 font-medium" : "text-stone-700")
                    }
                  >
                    <span className={"w-1.5 h-1.5 rounded-full " + (p.id === active?.id ? "bg-amber-600" : "bg-transparent")} />
                    <span className="truncate">{p.name}</span>
                  </button>
                ))}
              </div>
              <div className="border-t border-stone-100 py-1 text-sm">
                <button
                  onClick={() => { setMode("create"); setDraft(""); }}
                  className="w-full text-left px-3 py-1.5 text-stone-700 hover:bg-stone-50"
                >
                  + New podcast
                </button>
                {active && (
                  <button
                    onClick={() => { setMode("rename"); setDraft(active.name); }}
                    className="w-full text-left px-3 py-1.5 text-stone-700 hover:bg-stone-50"
                  >
                    Rename "{active.name}"
                  </button>
                )}
                {active && podcasts.length > 1 && (
                  <button
                    onClick={handleDelete}
                    disabled={busy}
                    className="w-full text-left px-3 py-1.5 text-red-600 hover:bg-red-50 disabled:opacity-50"
                  >
                    Delete "{active.name}"
                  </button>
                )}
              </div>
            </>
          )}

          {mode === "create" && (
            <form onSubmit={handleCreate} className="p-3">
              <div className="text-xs text-stone-500 mb-1.5">New podcast name</div>
              <input
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="e.g. The Spire"
                className="w-full px-2 py-1.5 border border-stone-300 rounded-md text-sm focus:outline-none focus:border-amber-600"
              />
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  onClick={() => setMode("list")}
                  className="flex-1 px-2 py-1.5 text-sm text-stone-600 hover:bg-stone-50 rounded-md"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy || !draft.trim()}
                  className="flex-1 px-2 py-1.5 bg-amber-700 text-white text-sm rounded-md hover:bg-amber-800 disabled:opacity-50"
                >
                  {busy ? "Creating…" : "Create"}
                </button>
              </div>
            </form>
          )}

          {mode === "rename" && (
            <form onSubmit={handleRename} className="p-3">
              <div className="text-xs text-stone-500 mb-1.5">Rename podcast</div>
              <input
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                className="w-full px-2 py-1.5 border border-stone-300 rounded-md text-sm focus:outline-none focus:border-amber-600"
              />
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  onClick={() => setMode("list")}
                  className="flex-1 px-2 py-1.5 text-sm text-stone-600 hover:bg-stone-50 rounded-md"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy || !draft.trim()}
                  className="flex-1 px-2 py-1.5 bg-amber-700 text-white text-sm rounded-md hover:bg-amber-800 disabled:opacity-50"
                >
                  {busy ? "Saving…" : "Save"}
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
