import React from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import AuthGate from "./AuthGate.jsx";
import TheStudio from "../the-studio.jsx";
import { PodcastsProvider, PodcastBootstrap, usePodcasts } from "./PodcastsContext.jsx";

// Remount the studio whenever the active podcast changes so all per-podcast
// state (script, episode buffers, asset cache, library) resets cleanly.
function StudioWithKey() {
  const { activeId } = usePodcasts();
  return <TheStudio key={activeId || "no-podcast"} />;
}

export default function AppRouter() {
  return (
    <BrowserRouter>
      <AuthGate>
        <PodcastsProvider>
          <PodcastBootstrap>
            <Routes>
              <Route path="/" element={<Navigate to="/episodes" replace />} />
              <Route path="/episodes" element={<StudioWithKey />} />
              <Route path="/episodes/history/:idx" element={<StudioWithKey />} />
              <Route path="/episodes/:view" element={<StudioWithKey />} />
              <Route path="/library" element={<StudioWithKey />} />
              <Route path="/world" element={<StudioWithKey />} />
              <Route path="/cast" element={<StudioWithKey />} />
              <Route path="/cast/:idx/:view" element={<StudioWithKey />} />
              <Route path="/cast/:idx" element={<StudioWithKey />} />
              <Route path="/locations" element={<StudioWithKey />} />
              <Route path="/locations/:idx/:view" element={<StudioWithKey />} />
              <Route path="/locations/:idx" element={<StudioWithKey />} />
              <Route path="/settings" element={<StudioWithKey />} />
              <Route path="*" element={<Navigate to="/episodes" replace />} />
            </Routes>
          </PodcastBootstrap>
        </PodcastsProvider>
      </AuthGate>
    </BrowserRouter>
  );
}
