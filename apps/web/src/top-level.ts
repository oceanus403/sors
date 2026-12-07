if (window.self !== window.top) {
  throw new Error("Sors cannot run inside a frame.");
}
