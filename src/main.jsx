import React from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import TheStudio from "../the-studio.jsx";
import AuthGate from "./AuthGate.jsx";

createRoot(document.getElementById("root")).render(
  <AuthGate>
    <TheStudio />
  </AuthGate>
);
