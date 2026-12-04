import React from "react";
import ReactDOM from "react-dom/client";
// First, so the theme is on <html> before anything paints.
import "./state/theme";
import "./state/flavor";
import "./state/motion";
import "./util/noBrowserMenu";
import "./util/tooltip";
// Early, so an error while the rest loads already reaches the log file.
import "./state/problems";
import { useLang } from "./i18n";
import App from "./App";
import { MiniPlayer } from "./components/MiniPlayer";
import { Setup } from "./components/Setup";
import { Crash } from "./components/Crash";
import { TrayMenu } from "./components/TrayMenu";
import { WindowEdges, WindowLayer } from "./components/WindowControls";
import { PlayerProvider } from "./state/player";
import { isMini, isSetup, isTray } from "./state/windows";
import { startUpdateChecks } from "./state/update";
import "./styles/index.css";

if (isMini) document.documentElement.classList.add("mini-window");
else if (isTray) document.documentElement.classList.add("tray-window");
// The main window asks for updates; the other windows leave it to it.
else if (!isSetup) startUpdateChecks();

/** The mini player's window: the same player, which leaves the history to the main window; it
 * starts over when the language changes, like the main window's shell. */
function Mini() {
  const language = useLang();
  return (
    <PlayerProvider record={false}>
      <MiniPlayer key={language} />
    </PlayerProvider>
  );
}

const isMain = !isSetup && !isTray && !isMini;

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Crash>{isSetup ? <Setup /> : isTray ? <TrayMenu /> : isMini ? <Mini /> : <App />}</Crash>
    {/* The main window has no frame: its top edge resizes it on every screen, the crash one too,
        and its buttons and drag area stay usable over the dialogs, the palette and the peek. */}
    {isMain && (
      <>
        <WindowEdges />
        <WindowLayer />
      </>
    )}
  </React.StrictMode>,
);
