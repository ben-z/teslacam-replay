import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { recordings } from "./startup";
import "./index.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App library={recordings} />
  </StrictMode>
);
