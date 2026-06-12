import React, { useState, useEffect } from "react";
import { supabase } from "./supabase.js";

function getRedirectUri() {
  return `${window.location.origin}/oauth/consent`;
}

async function startOAuth() {
  const { error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: getRedirectUri() },
  });
  if (error) throw error;
}

function Loading({ message }) {
  return (
    <div className="min-h-screen bg-stone-50 flex items-center justify-center text-stone-400 text-sm">
      {message || "Loading…"}
    </div>
  );
}

function SignIn({ error }) {
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");

  async function handleSignIn() {
    setBusy(true);
    setLocalError("");
    try {
      await startOAuth();
    } catch (e) {
      setLocalError(e.message);
      setBusy(false);
    }
  }

  const displayError = error || localError;

  return (
    <div className="min-h-screen bg-stone-50 flex items-center justify-center px-6">
      <div className="w-full max-w-sm rounded-xl border border-stone-200 bg-white p-8 shadow-sm text-center">
        <div className="text-xs font-semibold uppercase tracking-widest text-amber-700">The Studio</div>
        <div className="font-serif text-2xl text-stone-900 mt-1 mb-6">Sign in</div>
        {displayError && (
          <div className="mb-4 text-sm text-red-600 text-left break-words">{displayError}</div>
        )}
        <button
          onClick={handleSignIn}
          disabled={busy}
          className="w-full px-4 py-2.5 rounded-lg bg-stone-900 text-amber-50 text-sm font-medium hover:bg-amber-700 transition-colors disabled:opacity-50"
        >
          {busy ? "Redirecting…" : "Continue with Google"}
        </button>
      </div>
    </div>
  );
}

export default function AuthGate({ children }) {
  const [session, setSession] = useState(undefined);
  const [error, setError] = useState("");
  const [exchanging, setExchanging] = useState(false);

  useEffect(() => {
    if (!supabase) return;

    const { data: sub } = supabase.auth.onAuthStateChange((_event, s) => setSession(s));

    const url = new URL(window.location.href);
    const code = url.searchParams.get("code");
    const oauthError = url.searchParams.get("error");
    const isCallback = window.location.pathname === "/oauth/consent";

    if (isCallback && oauthError) {
      const desc = url.searchParams.get("error_description") || oauthError;
      setError(`Sign-in failed: ${desc}`);
      setSession(null);
      window.history.replaceState({}, "", "/");
    } else if (isCallback && code) {
      setExchanging(true);
      supabase.auth
        .exchangeCodeForSession(window.location.search)
        .then(({ error: exchErr }) => {
          if (exchErr) { setError(exchErr.message); setSession(null); }
          // success: onAuthStateChange fires with the new session
          window.history.replaceState({}, "", "/");
        })
        .finally(() => setExchanging(false));
    } else {
      supabase.auth.getSession().then(({ data }) => setSession(data.session));
    }

    return () => sub.subscription.unsubscribe();
  }, []);

  if (!supabase) return children;
  if (exchanging || session === undefined) return <Loading message={exchanging ? "Signing in…" : "Loading…"} />;
  if (!session) return <SignIn error={error} />;
  return children;
}
