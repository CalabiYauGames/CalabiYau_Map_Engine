import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { installKeyboardGuards } from "./ui/keyboardGuards";
import { installPointerGuards } from "./ui/pointerGuards";
import "./styles/app.css";

// Never uninstalled: the guards belong to the page, and outlive every
// component that relies on them.
installPointerGuards();
installKeyboardGuards();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
