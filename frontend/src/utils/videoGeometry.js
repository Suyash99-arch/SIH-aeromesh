/**
 * Video rendered geometry and letterboxing calculation.
 * Ensures bounding boxes align precisely with displayed video footage
 * under any aspect ratio, element size, or object-fit mode (contain, cover, fill).
 */

export function computeRenderedVideoRect({
  videoWidth = 1920,
  videoHeight = 1080,
  elementWidth = 1920,
  elementHeight = 1080,
  objectFit = "contain",
}) {
  const vw = Math.max(1, Number(videoWidth) || 1);
  const vh = Math.max(1, Number(videoHeight) || 1);
  const ew = Math.max(1, Number(elementWidth) || 1);
  const eh = Math.max(1, Number(elementHeight) || 1);

  const videoAspect = vw / vh;
  const elementAspect = ew / eh;

  let renderWidth = ew;
  let renderHeight = eh;
  let offsetX = 0;
  let offsetY = 0;

  if (objectFit === "contain") {
    if (elementAspect > videoAspect) {
      // Element is wider than video -> pillarboxed (black bars left/right)
      renderWidth = eh * videoAspect;
      renderHeight = eh;
      offsetX = (ew - renderWidth) / 2;
      offsetY = 0;
    } else {
      // Element is taller than video -> letterboxed (black bars top/bottom)
      renderWidth = ew;
      renderHeight = ew / videoAspect;
      offsetX = 0;
      offsetY = (eh - renderHeight) / 2;
    }
  } else if (objectFit === "cover") {
    if (elementAspect > videoAspect) {
      // Crop top/bottom
      renderWidth = ew;
      renderHeight = ew / videoAspect;
      offsetX = 0;
      offsetY = (eh - renderHeight) / 2;
    } else {
      // Crop left/right
      renderWidth = eh * videoAspect;
      renderHeight = eh;
      offsetX = (ew - renderWidth) / 2;
      offsetY = 0;
    }
  }

  const scaleX = renderWidth / vw;
  const scaleY = renderHeight / vh;

  return {
    left: offsetX,
    top: offsetY,
    width: renderWidth,
    height: renderHeight,
    scaleX,
    scaleY,
    videoWidth: vw,
    videoHeight: vh,
    elementWidth: ew,
    elementHeight: eh,
    objectFit,
  };
}

export function mapBboxToRenderedRect(bbox, renderedRect) {
  if (!bbox || !Array.isArray(bbox) || bbox.length < 4) return null;
  if (!renderedRect || typeof renderedRect !== "object") return null;
  const [b0, b1, b2, b3] = bbox.slice(0, 4).map(Number);
  if (![b0, b1, b2, b3].every(Number.isFinite)) return null;

  const left = Number(renderedRect.left ?? 0);
  const top = Number(renderedRect.top ?? 0);
  const width = Number(renderedRect.width);
  const height = Number(renderedRect.height);
  const scaleX = Number(renderedRect.scaleX);
  const scaleY = Number(renderedRect.scaleY);

  const isNormalized = b0 <= 1.0 && b1 <= 1.0 && b2 <= 1.0 && b3 <= 1.0;

  let x1, y1, x2, y2;
  if (isNormalized) {
    if (![left, top, width, height].every(Number.isFinite)) return null;
    x1 = left + b0 * width;
    y1 = top + b1 * height;
    x2 = left + b2 * width;
    y2 = top + b3 * height;
  } else {
    if (![left, top, scaleX, scaleY].every(Number.isFinite)) return null;
    x1 = left + b0 * scaleX;
    y1 = top + b1 * scaleY;
    x2 = left + b2 * scaleX;
    y2 = top + b3 * scaleY;
  }

  const x = Math.min(x1, x2);
  const y = Math.min(y1, y2);
  const w = Math.abs(x2 - x1);
  const h = Math.abs(y2 - y1);
  if (![x, y, w, h].every(Number.isFinite)) return null;

  return { x, y, w, h };
}
