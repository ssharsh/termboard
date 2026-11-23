import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas } from "@napi-rs/canvas";

const ROOT_DIR = fileURLToPath(new URL("../", import.meta.url));
const ICON_DIR = join(ROOT_DIR, "assets");

function drawIcon(size) {
  const canvas = createCanvas(size, size);
  const context = canvas.getContext("2d");
  const gradient = context.createLinearGradient(0, 0, size, size);
  gradient.addColorStop(0, "#8a7df3");
  gradient.addColorStop(1, "#5547c8");
  context.fillStyle = gradient;
  context.fillRect(0, 0, size, size);

  context.fillStyle = "rgba(255,255,255,.13)";
  context.beginPath();
  context.arc(size * 0.78, size * 0.2, size * 0.28, 0, Math.PI * 2);
  context.fill();

  const baseline = size * 0.73;
  const barWidth = size * 0.12;
  const bars = [
    { x: 0.25, height: 0.2, opacity: 0.72 },
    { x: 0.44, height: 0.34, opacity: 0.86 },
    { x: 0.63, height: 0.5, opacity: 1 }
  ];
  for (const bar of bars) {
    const top = baseline - size * bar.height;
    const left = size * bar.x;
    const right = left + barWidth;
    const radius = size * 0.035;
    context.globalAlpha = bar.opacity;
    context.fillStyle = "#ffffff";
    context.beginPath();
    context.moveTo(left + radius, top);
    context.arcTo(right, top, right, top + radius, radius);
    context.lineTo(right, baseline - radius);
    context.arcTo(right, baseline, right - radius, baseline, radius);
    context.lineTo(left + radius, baseline);
    context.arcTo(left, baseline, left, baseline - radius, radius);
    context.lineTo(left, top + radius);
    context.arcTo(left, top, left + radius, top, radius);
    context.closePath();
    context.fill();
  }
  context.globalAlpha = 1;
  return canvas.toBuffer("image/png");
}

await mkdir(ICON_DIR, { recursive: true });
for (const size of [180, 192, 512]) {
  await writeFile(join(ICON_DIR, `termboard-${size}.png`), drawIcon(size));
}
console.log("Generated Termboard PWA icons in assets/.");
