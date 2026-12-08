import "./styles/game.css";
import {
  DEFAULT_GAME_MAP_ID,
  GAME_MAPS,
  isGameMapId,
  startDrivingGame,
} from "./index";

const requestedMap = new URLSearchParams(window.location.search).get("map");
const initialMapId = isGameMapId(requestedMap) ? requestedMap : DEFAULT_GAME_MAP_ID;
const mapSelects = document.querySelectorAll<HTMLElement>(".map-select");
for (const mapSelect of mapSelects) {
  mapSelect.append(createMapCycleButton("previous"));
  for (const map of Object.values(GAME_MAPS)) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.mapOption = map.id;
    button.setAttribute("aria-pressed", String(map.id === initialMapId));
    button.hidden = map.id !== initialMapId;

    const title = document.createElement("strong");
    title.textContent = map.title;
    const description = document.createElement("span");
    description.textContent = map.description;
    button.append(title, description);
    mapSelect.append(button);
  }
  mapSelect.append(createMapCycleButton("next"));
}

function createMapCycleButton(direction: "previous" | "next") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `map-cycle map-cycle--${direction}`;
  button.dataset.mapCycle = direction;
  button.setAttribute("aria-label", `${direction === "previous" ? "Previous" : "Next"} map`);
  const arrow = document.createElement("span");
  arrow.setAttribute("aria-hidden", "true");
  arrow.textContent = direction === "previous" ? "←" : "→";
  button.append(arrow);
  return button;
}

const root = document.querySelector<HTMLElement>("#driving-game");
if (root) void startSelectedDrivingMode(root);

async function startSelectedDrivingMode(gameRoot: HTMLElement) {
  const directFragment = /^#(?:invite|response)=/u.test(window.location.hash)
    ? window.location.hash
    : null;
  if (directFragment) {
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
  }
  const searchParams = new URLSearchParams(window.location.search);
  const multiplayerMode = searchParams.get("multiplayer");
  if (multiplayerMode === "host" || directFragment) {
    const multiplayer = await import("./multiplayer/browser-runtime");
    if (multiplayerMode === "host") {
      await multiplayer.startHostedDrivingGame(gameRoot);
      return;
    }
    const decoded = multiplayer.decodeDrivingDirectFragment(directFragment as string);
    if (!decoded.ok) {
      showMultiplayerError(gameRoot, decoded.error.message);
      return;
    }
    if (decoded.value.message.type === "invite") {
      await multiplayer.startJoinedDrivingGame(gameRoot, decoded.value.message);
    } else {
      await multiplayer.handleDrivingResponseLanding(
        gameRoot,
        decoded.value.message,
        directFragment as string,
      );
    }
    return;
  }

  const selectedMode = searchParams.get("mode") === "chase" ? "chase" : "cruise";
  const requestedMap = searchParams.get("map");
  const selectedMap = isGameMapId(requestedMap) ? requestedMap : DEFAULT_GAME_MAP_ID;
  startDrivingGame(gameRoot, { mode: selectedMode, map: selectedMap });
}

function showMultiplayerError(gameRoot: HTMLElement, message: string) {
  const overlay = gameRoot.querySelector<HTMLElement>("#multiplayer-overlay");
  if (!overlay) return;
  // No solo game runs behind a broken invite, so the solo menu and driving actions would be dead ends.
  gameRoot.querySelector("#intro")?.classList.add("is-hidden");
  gameRoot.dataset.multiplayerError = "true";
  overlay.hidden = false;
  overlay.innerHTML = `<div class="multiplayer-card multiplayer-card--notice"><p class="eyebrow">Drive together</p><h1>This invite didn’t open</h1><p class="multiplayer-status">The link may be incomplete or expired. Ask your host to send a fresh invite.</p><p class="multiplayer-error-detail"></p><a class="multiplayer-solo-link" href="/drive/">Drive solo instead <span aria-hidden="true">→</span></a></div>`;
  const detail = overlay.querySelector(".multiplayer-error-detail");
  if (detail) detail.textContent = message;
}
