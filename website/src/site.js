// Copy buttons. The page works without this script.
const timers = new WeakMap();
let last = "";

function report(button, ok) {
  const tip = button.nextElementSibling;
  clearTimeout(timers.get(button));
  button.dataset.state = ok ? "copied" : "failed";
  let message = ok ? "Copied" : "Copy failed";
  // Some screen readers skip a message that repeats the previous one.
  if (message === last) message += "\u00a0";
  last = message;
  tip.textContent = message;
  timers.set(
    button,
    setTimeout(() => {
      delete button.dataset.state;
      tip.textContent = "";
    }, 2000),
  );
}

document.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-copy]");
  if (!button) return;
  const target = document.getElementById(button.dataset.copy);
  try {
    await navigator.clipboard.writeText(target.innerText.trim());
    report(button, true);
  } catch {
    report(button, false);
  }
});
document.documentElement.classList.add("js");
