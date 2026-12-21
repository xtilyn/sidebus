// Loaded in <head> before the page is drawn, so a saved choice never flashes the other theme.
// Dark is the default; only "daylight" is stored.

const root = document.documentElement;
if (localStorage.getItem("theme") === "daylight") root.dataset.theme = "daylight";

document.addEventListener("click", ({ target }) => {
  if (!(target instanceof Element) || !target.closest("#lights")) return;
  if (root.dataset.theme) {
    delete root.dataset.theme;
    localStorage.removeItem("theme");
  } else {
    root.dataset.theme = "daylight";
    localStorage.setItem("theme", "daylight");
  }
});
