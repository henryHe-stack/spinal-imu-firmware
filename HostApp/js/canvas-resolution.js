// Follow display scaling without allocating unbounded GPU backing stores.
export function renderScale(width, height, deviceScale, pixelBudget) {
  if (width <= 0 || height <= 0) return 1;
  const scale = Number.isFinite(deviceScale) && deviceScale > 0 ? deviceScale : 1;
  return Math.min(scale, 3, Math.sqrt(pixelBudget / (width * height)));
}

export function preparePlot(canvas, width, height) {
  const scale = renderScale(width, height, window.devicePixelRatio, 1_500_000);
  const pixelWidth = Math.max(1, Math.floor(width * scale));
  const pixelHeight = Math.max(1, Math.floor(height * scale));
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return ctx;
}
