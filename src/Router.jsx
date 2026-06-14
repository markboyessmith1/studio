import React from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import AuthGate from "./AuthGate.jsx";
import TheStudio from "../the-studio.jsx";

export default function AppRouter() {
  return (
    <BrowserRouter>
      <AuthGate>
        <Routes>
          <Route path="/" element={<Navigate to="/episodes" replace />} />
          <Route path="/episodes" element={<TheStudio />} />
          <Route path="/episodes/history/:idx" element={<TheStudio />} />
          <Route path="/episodes/:view" element={<TheStudio />} />
          <Route path="/library" element={<TheStudio />} />
          <Route path="/world" element={<TheStudio />} />
          <Route path="/cast" element={<TheStudio />} />
          <Route path="/cast/:idx/:view" element={<TheStudio />} />
          <Route path="/cast/:idx" element={<TheStudio />} />
          <Route path="/locations" element={<TheStudio />} />
          <Route path="/locations/:idx/:view" element={<TheStudio />} />
          <Route path="/locations/:idx" element={<TheStudio />} />
          <Route path="/settings" element={<TheStudio />} />
          <Route path="*" element={<Navigate to="/episodes" replace />} />
        </Routes>
      </AuthGate>
    </BrowserRouter>
  );
}
