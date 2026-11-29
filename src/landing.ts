// The airlock lens: a window into the "inside" view of the email that follows
// the cursor with a little inertia. Idle or touch: it drifts over the hidden
// instruction. Reduced motion: it stays parked there.

const fig = document.getElementById("specimen") as HTMLElement | null;
const ring = fig?.querySelector(".ring") as HTMLElement | null;
const threat = fig?.querySelector(".reveal .threat") as HTMLElement | null;
const hint = document.getElementById("lensHint");

if (fig && ring && threat) {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const fine = window.matchMedia("(pointer: fine)").matches;
  if (!fine && hint) hint.textContent = "Drag across the email. The lens shows what Airlock reads.";

  const R = () => Math.max(84, Math.min(140, fig.clientWidth * 0.2));
  const home = () => {
    const f = fig.getBoundingClientRect(), t = threat.getBoundingClientRect();
    return { x: t.left - f.left + t.width * 0.42, y: t.top - f.top + t.height * 0.5 };
  };

  let pos = home(), target = { ...pos }, r = reduce ? R() : 0, rTarget = R();
  let hovering = false, t0 = performance.now();

  const paint = () => {
    fig.style.setProperty("--x", `${pos.x}px`);
    fig.style.setProperty("--y", `${pos.y}px`);
    fig.style.setProperty("--r", `${r}px`);
    ring.style.setProperty("--px", `${pos.x}px`);
    ring.style.setProperty("--py", `${pos.y}px`);
  };

  if (reduce) {
    paint();
    window.addEventListener("resize", () => { pos = home(); r = R(); paint(); });
  } else {
    fig.classList.add("live");
    const toLocal = (e: PointerEvent) => { const b = fig.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
    fig.addEventListener("pointerenter", () => { hovering = true; });
    fig.addEventListener("pointermove", (e) => { hovering = true; target = toLocal(e); });
    fig.addEventListener("pointerleave", () => { hovering = false; t0 = performance.now(); });

    const tick = (now: number) => {
      if (!hovering) {
        // idle drift: a slow figure-eight around the hidden instruction
        const h = home(), s = (now - t0) / 1000;
        target = { x: h.x + Math.sin(s * 0.55) * fig.clientWidth * 0.22, y: h.y + Math.sin(s * 1.1) * 34 };
      }
      const k = hovering ? 0.2 : 0.06;
      pos.x += (target.x - pos.x) * k;
      pos.y += (target.y - pos.y) * k;
      rTarget = R();
      r += (rTarget - r) * 0.08;
      paint();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
}
