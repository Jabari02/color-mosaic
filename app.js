"use strict";

const byId = id => document.getElementById(id);
const input = byId("files");
const preview = byId("preview");
let matte = [25, 20, 17];
let background = "#191411";
const featherMasks = new Map();
const referenceWidth = 1600;
const standardMaxPixels = 26_000_000;
const highQualityMaxPixels = 64_000_000;
let photos = [];
let selected = null;
let featured = null;
let swapSource = null;
let busy = false;
let nextId = 1;
let outputRatio = null;
let validRatio = true;
let previewLayout = null;
let previewRaster;
let drag = null;
const sourceOutline = byId("drag-source");
const targetOutline = byId("drag-target");
const ghost = byId("drag-ghost");
const viewer = byId("photo-viewer");
const viewerImage = byId("viewer-image");
const viewerConfirm = byId("viewer-confirm");
const viewerToolbar = viewer.querySelector(".viewer-toolbar");
let viewerIndex = -1;
let viewerUrl;
let viewerChoice = null;

const themeButton = byId("theme");
const themePreference = "color-mosaic-theme";

function applyTheme(dark) {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  themeButton.setAttribute("aria-pressed", String(dark));
  themeButton.firstElementChild.textContent = dark ? "浅色" : "深色";
}

try {
  applyTheme(localStorage.getItem(themePreference) === "dark");
} catch {
  applyTheme(false);
}

themeButton.onclick = () => {
  const dark = document.documentElement.dataset.theme !== "dark";
  applyTheme(dark);
  try {
    localStorage.setItem(themePreference, dark ? "dark" : "light");
  } catch {
    // The theme still works for the current page when storage is unavailable.
  }
};

function status(message) {
  byId("status").textContent = message;
}

function setBusy(value) {
  if (value) cancelDrag();
  busy = value;
  input.disabled = value;
  for (const id of ["gap", "edge", "radius", "trim", "size", "format", "ratio", "ratio-width", "ratio-height", "layout-mode", "sort", "seam", "seam-color"]) byId(id).disabled = value;
  updateButtons();
}

async function identical(first, second) {
  if (first.size !== second.size) return false;
  const chunk = 1024 * 1024;
  for (let offset = 0; offset < first.size; offset += chunk) {
    const range = file => file.slice(offset, offset + chunk).arrayBuffer();
    const [a, b] = await Promise.all([range(first), range(second)]);
    const bytes = new Uint8Array(b);
    if (new Uint8Array(a).some((value, index) => value !== bytes[index])) return false;
  }
  return true;
}

function colorFeatures(image) {
  const sample = document.createElement("canvas");
  sample.width = sample.height = 24;
  const ctx = sample.getContext("2d", {willReadFrequently: true});
  ctx.drawImage(image, 0, 0, 24, 24);
  const {data} = ctx.getImageData(0, 0, 24, 24);
  let weighted = 0;
  let weightedWarmth = 0;
  let light = 0;
  let opacity = 0;
  let total = 0;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b, a] = data.subarray(i, i + 4);
    const value = Math.max(r, g, b);
    const saturation = value ? (value - Math.min(r, g, b)) / value : 0;
    const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const weight = a / 255 * (0.15 + saturation) * (0.22 + value / 255);
    const temperature = (r - b + 0.13 * (g - b)) / Math.max(50, value);
    weightedWarmth += weight * temperature * saturation;
    weighted += weight * (temperature * saturation + 0.12 * (luminance - 0.5));
    light += a * luminance;
    opacity += a;
    total += weight;
  }
  return {score: total ? weighted / total : 0, warm: total ? weightedWarmth / total : 0, light: opacity ? light / opacity : 0};
}

function readExifTime(tiff) {
  if (tiff.byteLength < 8) return null;
  const order = tiff.getUint16(0);
  if (order !== 0x4949 && order !== 0x4d4d) return null;
  const little = order === 0x4949;
  const u16 = offset => tiff.getUint16(offset, little);
  const u32 = offset => tiff.getUint32(offset, little);
  if (u16(2) !== 42) return null;

  function entry(directory, tag) {
    if (directory < 8 || directory + 2 > tiff.byteLength) return null;
    const count = u16(directory);
    if (directory + 2 + count * 12 > tiff.byteLength) return null;
    for (let i = 0; i < count; i++) {
      const offset = directory + 2 + i * 12;
      if (u16(offset) === tag) return offset;
    }
    return null;
  }
  function ascii(directory, tag) {
    const offset = entry(directory, tag);
    if (offset === null || u16(offset + 2) !== 2) return "";
    const count = u32(offset + 4);
    if (count < 1 || count > 32) return "";
    const start = count <= 4 ? offset + 8 : u32(offset + 8);
    if (start + count > tiff.byteLength) return "";
    return String.fromCharCode(...new Uint8Array(tiff.buffer, tiff.byteOffset + start, count)).split("\0")[0].trim();
  }

  const root = u32(4);
  const exif = entry(root, 0x8769);
  const directory = exif !== null && u16(exif + 2) === 4 && u32(exif + 4) === 1 ? u32(exif + 8) : root;
  const date = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(ascii(directory, 0x9003));
  if (!date) return null;
  const [year, month, day, hour, minute, second] = date.slice(1).map(Number);
  if (year < 1900 || hour > 23 || minute > 59 || second > 59) return null;
  const utc = Date.UTC(year, month - 1, day, hour, minute, second);
  const parsed = new Date(utc);
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) return null;
  const zone = /^([+-])(\d{2}):(\d{2})$/.exec(ascii(directory, 0x9011));
  if (zone && Number(zone[2]) <= 14 && Number(zone[3]) < 60) {
    return utc - (zone[1] === "+" ? 1 : -1) * (Number(zone[2]) * 60 + Number(zone[3])) * 60000;
  }
  return new Date(year, month - 1, day, hour, minute, second).getTime();
}

async function captureTime(file) {
  if (file.type && !["image/jpeg", "image/jpg", "image/pjpeg"].includes(file.type)) return null;
  try {
    const data = new DataView(await file.slice(0, 262144).arrayBuffer());
    if (data.byteLength < 4 || data.getUint16(0) !== 0xffd8) return null;
    for (let offset = 2; offset + 4 <= data.byteLength;) {
      if (data.getUint8(offset++) !== 0xff) break;
      while (offset < data.byteLength && data.getUint8(offset) === 0xff) offset++;
      if (offset + 3 > data.byteLength) break;
      const marker = data.getUint8(offset++);
      if (marker === 0xda || marker === 0xd9) break;
      const length = data.getUint16(offset);
      if (length < 2 || offset + length > data.byteLength) break;
      if (marker === 0xe1 && length >= 16 && data.getUint32(offset + 2) === 0x45786966 && data.getUint16(offset + 6) === 0) {
        const time = readExifTime(new DataView(data.buffer, offset + 8, length - 8));
        if (time !== null) return time;
      }
      offset += length;
    }
  } catch {
    // Unavailable or malformed metadata is handled by the file modification time.
  }
  return null;
}

async function loadPhoto(file) {
  const url = URL.createObjectURL(file);
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
    const ratio = image.naturalWidth / image.naturalHeight;
    if (!Number.isFinite(ratio) || ratio <= 0) throw new Error("Invalid image dimensions");
    const thumbnail = document.createElement("canvas");
    const scale = Math.min(1, 640 / Math.max(image.naturalWidth, image.naturalHeight));
    thumbnail.width = Math.max(1, Math.round(image.naturalWidth * scale));
    thumbnail.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const ctx = thumbnail.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, 0, 0, thumbnail.width, thumbnail.height);
    const taken = await captureTime(file);
    return {id: nextId++, file, ratio, thumbnail, taken, ...colorFeatures(thumbnail), cropX: 0.5, cropY: 0.5};
  } finally {
    image.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}

function preferredRowHeight(count, gap) {
  return Math.min(720, Math.max(160, (referenceWidth - 2 * gap) / Math.sqrt(count * 1.9)));
}

function rowsFor(items, gap, target = preferredRowHeight(items.length, gap)) {
  const innerWidth = referenceWidth - 2 * gap;
  const costs = Array(items.length + 1).fill(Infinity);
  const breaks = [];
  costs[items.length] = 0;
  for (let start = items.length - 1; start >= 0; start--) {
    let sum = 0;
    let hasHero = false;
    for (let end = start; end < Math.min(start + 32, items.length); end++) {
      sum += items[end].ratio;
      hasHero ||= items[end] === featured;
      const availableWidth = innerWidth - gap * (end - start);
      if (availableWidth <= 0) break;
      const height = availableWidth / sum;
      const preferred = target * (hasHero && items.length > 2 ? 1.45 : 1);
      const cost = Math.log(height / preferred) ** 2 + costs[end + 1];
      if (cost < costs[start]) {
        costs[start] = cost;
        breaks[start] = end + 1;
      }
    }
  }
  const rows = [];
  for (let i = 0; i < items.length; i = breaks[i]) rows.push(items.slice(i, breaks[i]));
  return rows;
}

function measure(rows, gap, innerWidth = referenceWidth - 2 * gap, frameHeight = null) {
  const tiles = [];
  let top = gap;
  const leftMargin = (referenceWidth - innerWidth) / 2;
  for (const row of rows) {
    const ratioSum = row.reduce((sum, photo) => sum + photo.ratio, 0);
    const height = (innerWidth - gap * (row.length - 1)) / ratioSum;
    let left = leftMargin;
    for (const photo of row) {
      const width = height * photo.ratio;
      tiles.push({photo, left, top, width, height});
      left += width + gap;
    }
    top += height + gap;
  }
  const height = frameHeight ?? top;
  const offset = Math.max(0, (height - top) / 2);
  if (offset) for (const tile of tiles) tile.top += offset;
  return {tiles, width: referenceWidth, height, gap, spare: Math.max(leftMargin - gap, offset)};
}

function compactFrame(rows, ideal, gap, frameHeight, factor) {
  const tiles = [];
  let top = gap;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const height = ideal[i] * factor;
    let left = gap;
    for (const photo of row) {
      const width = ideal[i] * photo.ratio;
      tiles.push({photo, left, top, width, height, cover: true});
      left += width + gap;
    }
    top += height + gap;
  }
  return {tiles, width: referenceWidth, height: frameHeight, gap, spare: 0, compact: true,
    kept: Math.min(factor, 1 / factor)};
}

function compactMode() {
  return Boolean(outputRatio && byId("layout-mode").value === "fill");
}

function fitFrame(items, gap, frameHeight) {
  const maxWidth = referenceWidth - 2 * gap;
  const target = preferredRowHeight(items.length, gap);
  let best = null;
  let bestScore = -Infinity;
  const compact = compactMode();
  // Try both shorter and taller rows while preserving the existing photo order.
  for (let step = -18; step <= 23; step++) {
    const rows = rowsFor(items, gap, target * 1.13 ** step);
    let heightPerWidth = 0;
    let internalGapHeight = 0;
    let widestGap = 0;
    const verticalGaps = (rows.length + 1) * gap;
    if (verticalGaps >= frameHeight) continue;
    if (compact) {
      const ideal = rows.map(row => (maxWidth - gap * (row.length - 1)) / row.reduce((sum, photo) => sum + photo.ratio, 0));
      const factor = (frameHeight - verticalGaps) / ideal.reduce((sum, height) => sum + height, 0);
      const kept = Math.min(factor, 1 / factor);
      const heroRow = rows.findIndex(row => row.includes(featured));
      const heroBoost = heroRow === -1 ? 0 : 0.008 * ideal[heroRow] / Math.max(...ideal);
      if (kept + heroBoost > bestScore) {
        best = compactFrame(rows, ideal, gap, frameHeight, factor);
        bestScore = kept + heroBoost;
      }
      continue;
    }
    for (const row of rows) {
      const rowGaps = gap * (row.length - 1);
      const ratioSum = row.reduce((sum, photo) => sum + photo.ratio, 0);
      heightPerWidth += 1 / ratioSum;
      internalGapHeight += rowGaps / ratioSum;
      widestGap = Math.max(widestGap, rowGaps);
    }
    // Each row height is linear in its width, so all rows can fit at one shared width.
    const width = Math.min(maxWidth, (frameHeight - verticalGaps + internalGapHeight) / heightPerWidth);
    if (width <= widestGap) continue;
    const layout = measure(rows, gap, width, frameHeight);
    const area = layout.tiles.reduce((sum, tile) => sum + tile.width * tile.height, 0);
    const hero = layout.tiles.find(tile => tile.photo === featured);
    const heroBonus = hero ? Math.min(0.025, hero.width * hero.height / area * 0.06) : 0;
    const score = area / (maxWidth * frameHeight) + heroBonus;
    if (score > bestScore) {
      best = layout;
      bestScore = score;
    }
  }
  return best;
}

function layoutFor(items, gap) {
  if (!outputRatio) return measure(rowsFor(items, gap), gap);
  const height = referenceWidth / outputRatio;
  // Very short frames and large batches may need narrower gaps to fit.
  let effectiveGap = gap;
  let layout = fitFrame(items, effectiveGap, height);
  while (!layout && effectiveGap > 0) {
    effectiveGap = Math.floor(effectiveGap / 2);
    layout = fitFrame(items, effectiveGap, height);
  }
  return layout;
}

function autoOrder() {
  if (!photos.length) return;
  const method = byId("sort").value;
  const value = photo => method === "time" ? photo.taken ?? photo.file.lastModified
    : method === "gradient" ? photo.score : photo[method];
  const sorted = [...photos].sort((a, b) => value(a) - value(b) || a.id - b.id);
  if (method !== "gradient") {
    photos = sorted;
    return;
  }
  const gap = Number(byId("gap").value);
  const layout = layoutFor(sorted, gap);
  const diagonal = tile => (tile.left + tile.width / 2) / referenceWidth
    + (tile.top + tile.height / 2) / layout.height;
  const indices = layout.tiles.map((_, i) => i).sort((a, b) => diagonal(layout.tiles[a]) - diagonal(layout.tiles[b]));
  if (featured) {
    sorted.splice(sorted.indexOf(featured), 1);
    sorted.splice(Math.floor(sorted.length * 0.52), 0, featured);
  }
  indices.forEach((slot, rank) => { photos[slot] = sorted[rank]; });
}

function outputDimensions(layout, longEdge) {
  const maxPixels = longEdge === 8192 ? highQualityMaxPixels : standardMaxPixels;
  const longest = Math.max(layout.width, layout.height);
  const scale = Math.min(longEdge / longest, Math.sqrt(maxPixels / (layout.width * layout.height)));
  const landscape = layout.width >= layout.height;
  const shortRatio = Math.min(layout.width, layout.height) / longest;
  let longSide = Math.max(1, Math.floor(longest * scale));
  let shortSide = Math.max(1, Math.round(longSide * shortRatio));
  while (longSide * shortSide > maxPixels) {
    longSide--;
    shortSide = Math.max(1, Math.round(longSide * shortRatio));
  }
  return {
    width: landscape ? longSide : shortSide,
    height: landscape ? shortSide : longSide
  };
}

function prepare(canvas, layout, longEdge) {
  const {width, height} = outputDimensions(layout, longEdge);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", {alpha: false});
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = "high";
  const rasterScale = Math.max(width, height) / Math.max(layout.width, layout.height);
  ctx.setTransform(rasterScale, 0, 0, rasterScale,
    (canvas.width - layout.width * rasterScale) / 2,
    (canvas.height - layout.height * rasterScale) / 2);
  return ctx;
}

function featherMask(radius, feather) {
  const key = radius + ":" + feather;
  if (featherMasks.has(key)) return featherMasks.get(key);

  const mask = document.createElement("canvas");
  const side = Math.max(radius, feather) + 1;
  mask.width = mask.height = side;
  const ctx = mask.getContext("2d");
  const pixels = ctx.createImageData(side, side);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const dx = radius - x - 0.5;
      const dy = radius - y - 0.5;
      // Signed distance inside the same rounded shape along both edges and corners.
      const distance = radius - Math.hypot(Math.max(0, dx), Math.max(0, dy))
        - Math.min(0, Math.max(dx, dy));
      const t = Math.max(0, Math.min(1, distance / feather));
      const index = (y * side + x) * 4;
      pixels.data[index] = matte[0];
      pixels.data[index + 1] = matte[1];
      pixels.data[index + 2] = matte[2];
      pixels.data[index + 3] = Math.round(255 * (1 - t * t * (3 - 2 * t)));
    }
  }
  ctx.putImageData(pixels, 0, 0);
  if (featherMasks.size >= 12) featherMasks.delete(featherMasks.keys().next().value);
  featherMasks.set(key, mask);
  return mask;
}

function paintFeather(ctx, tile, radius, feather) {
  const raster = ctx.getTransform();
  const x = Math.round(tile.left * raster.a + raster.e);
  const y = Math.round(tile.top * raster.d + raster.f);
  const width = Math.round((tile.left + tile.width) * raster.a + raster.e) - x;
  const height = Math.round((tile.top + tile.height) * raster.d + raster.f) - y;
  const limit = Math.floor(Math.min(width, height) / 2) - 1;
  if (limit < 1) return;

  const mask = featherMask(Math.min(limit, Math.round(radius * raster.a)),
    Math.min(limit, Math.max(1, Math.round(feather * raster.a))));
  const side = mask.width;
  const horizontal = width - 2 * side;
  const vertical = height - 2 * side;

  // Eight disjoint patches meet on raster pixel boundaries, so feathering never stacks.
  for (const flipX of [1, -1]) {
    for (const flipY of [1, -1]) {
      ctx.save();
      ctx.setTransform(flipX, 0, 0, flipY, x + (flipX < 0 ? width : 0), y + (flipY < 0 ? height : 0));
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(mask, 0, 0);
      if (flipX === 1 && horizontal > 0) {
        ctx.drawImage(mask, side - 1, 0, 1, side, side, 0, horizontal, side);
      }
      if (flipY === 1 && vertical > 0) {
        ctx.drawImage(mask, 0, side - 1, side, 1, 0, side, side, vertical);
      }
      ctx.restore();
    }
  }
}

function cropFractions(tile) {
  if (!tile.cover) return {width: 1, height: 1};
  const ratio = tile.width / tile.height / tile.photo.ratio;
  return {width: Math.min(1, ratio), height: Math.min(1, 1 / ratio)};
}

function drawTileImage(ctx, tile, image) {
  if (!tile.cover) {
    ctx.drawImage(image, tile.left, tile.top, tile.width, tile.height);
    return;
  }
  const crop = cropFractions(tile);
  const w = image.naturalWidth || image.width;
  const h = image.naturalHeight || image.height;
  const x = (1 - crop.width) * tile.photo.cropX * w;
  const y = (1 - crop.height) * tile.photo.cropY * h;
  ctx.drawImage(image, x, y, crop.width * w, crop.height * h, tile.left, tile.top, tile.width, tile.height);
}

function paint(ctx, tile, image, edge, radius) {
  const {left, top, width, height} = tile;
  const cap = Math.min(width, height) * 0.42;
  const corner = Math.min(radius, cap);
  const fade = Math.min(edge, cap);
  if (corner && !fade) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(left, top, width, height, corner);
    ctx.clip();
    drawTileImage(ctx, tile, image);
    ctx.restore();
    return;
  }
  drawTileImage(ctx, tile, image);
  if (fade) paintFeather(ctx, tile, corner, fade);
}

function trimLayout(layout) {
  const {tiles, gap} = layout;
  let left = layout.width;
  let top = layout.height;
  let right = 0;
  let bottom = 0;
  for (const tile of tiles) {
    left = Math.min(left, tile.left);
    top = Math.min(top, tile.top);
    right = Math.max(right, tile.left + tile.width);
    bottom = Math.max(bottom, tile.top + tile.height);
  }
  // Keep exactly the same outer spacing as the internal gaps.
  const x = Math.max(0, left - gap);
  const y = Math.max(0, top - gap);
  const width = Math.min(layout.width, right + gap) - x;
  const height = Math.min(layout.height, bottom + gap) - y;
  if (layout.width - width < 1e-6 && layout.height - height < 1e-6) return layout;
  return {
    ...layout, width, height, trimmed: true,
    tiles: tiles.map(tile => ({...tile, left: tile.left - x, top: tile.top - y}))
  };
}

function currentLayout() {
  const gap = Number(byId("gap").value);
  const layout = layoutFor(photos, gap);
  return outputRatio && !layout.compact && byId("trim").checked ? trimLayout(layout) : layout;
}

function describeOutput(layout) {
  const {width, height} = outputDimensions(layout, Number(byId("size").value));
  let divisor = width;
  let remainder = height;
  while (remainder) [divisor, remainder] = [remainder, divisor % remainder];
  const ratio = Math.max(width, height) / divisor <= 32
    ? width / divisor + ":" + height / divisor
    : "约 " + (width / height).toFixed(2) + ":1";
  return width + " × " + height + " px · " + ratio;
}

function updateOutputInfo() {
  const info = byId("output-size");
  info.hidden = !previewLayout || !validRatio;
  if (!info.hidden) info.textContent = "实际输出 " + describeOutput(previewLayout);
}

function renderLayout(canvas, layout, longEdge) {
  const ctx = prepare(canvas, layout, longEdge);
  const edge = Number(byId("edge").value);
  const radius = Number(byId("radius").value);
  for (const tile of layout.tiles) paint(ctx, tile, tile.photo.thumbnail, edge, radius);
  return ctx;
}

function drawPreview() {
  cancelDrag();
  if (!busy) byId("export-state").hidden = true;
  previewLayout = null;
  const fitHint = byId("fit-hint");
  fitHint.hidden = true;
  preview.classList.toggle("can-drag", photos.length > 1);
  byId("drag-hint").hidden = photos.length < 2;
  byId("count").textContent = photos.length + " 张";
  byId("empty").hidden = photos.length > 0;
  preview.hidden = !photos.length;
  byId("edit").hidden = !photos.length;
  byId("open-mosaic").hidden = !photos.length;
  byId("open-crop").hidden = !compactMode();
  for (const id of ["gap", "edge", "radius"]) byId(id + "-value").value = byId(id).value;
  if (!photos.length) {
    preview.width = preview.height = 1;
    updateOutputInfo();
    return;
  }
  const layout = currentLayout();
  previewLayout = layout;
  preview.parentElement.style.setProperty("--preview-screen-width", (74 * layout.width / layout.height) + "vh");
  if (layout.trimmed || layout.gap < Number(byId("gap").value) || layout.spare >= 24) {
    fitHint.hidden = false;
    fitHint.textContent = layout.gap < Number(byId("gap").value)
      ? "为容纳当前照片，间距已缩小至 " + layout.gap + "。"
      : layout.trimmed ? "已去除多余黑边，保留照片之间的间距。"
        : "为保留完整画面，剩余空间以暖黑底居中留边。";
  }
  if (layout.compact && layout.kept < 0.7 && fitHint.hidden) {
    fitHint.hidden = false;
    fitHint.textContent = "当前画幅需要较多裁切，可调整取景或切回完整保留。";
  }
  const ctx = renderLayout(preview, layout, 1600);
  previewRaster = ctx.getTransform();
  updateOutputInfo();
}

function updateButtons() {
  const index = photos.indexOf(selected);
  const disabled = busy || index < 0;
  byId("inspect").disabled = disabled;
  byId("open-crop").disabled = disabled || !validRatio;
  byId("open-mosaic").disabled = busy || !photos.length;
  byId("prev").disabled = disabled || index === 0;
  byId("next").disabled = disabled || index === photos.length - 1;
  byId("hero").disabled = disabled;
  byId("hero").textContent = selected && selected === featured ? "取消主图" : "设为主图";
  byId("swap").disabled = disabled || photos.length < 2;
  byId("swap").textContent = swapSource ? "取消互换" : "互换位置";
  byId("remove").disabled = disabled;
  byId("auto").disabled = busy || photos.length < 2;
  byId("save").disabled = busy || !photos.length || !validRatio;
}

function refresh(focusPhoto = false) {
  drawPreview();
  const strip = byId("strip");
  strip.replaceChildren(...photos.map((photo, index) => {
    const button = document.createElement("button");
    button.className = "thumb";
    button.title = photo.file.name;
    button.setAttribute("aria-pressed", String(photo === selected));
    const image = document.createElement("img");
    photo.previewUrl ||= photo.thumbnail.toDataURL("image/webp", 0.72);
    image.src = photo.previewUrl;
    image.alt = photo.file.name;
    const label = document.createElement("span");
    label.textContent = photo === featured ? "主图 · " + (index + 1) : String(index + 1);
    button.append(image, label);
    button.onclick = () => {
      if (busy) return;
      if (swapSource && swapSource !== photo) {
        interchange(photos.indexOf(swapSource), index);
        selected = swapSource;
        swapSource = null;
        status("已互换位置");
      } else {
        selected = photo;
      }
      refresh(true);
    };
    return button;
  }));
  if (focusPhoto && selected) strip.children[photos.indexOf(selected)]?.focus();
  updateButtons();
}

function releaseViewerImage() {
  viewerImage.removeAttribute("src");
  if (viewerUrl) URL.revokeObjectURL(viewerUrl);
  viewerUrl = null;
}

function showViewerPhoto(index) {
  const photo = photos[index];
  if (!photo) return;
  releaseViewerImage();
  viewerIndex = index;
  viewerImage.hidden = false;
  byId("viewer-error").hidden = true;
  viewerUrl = URL.createObjectURL(photo.file);
  viewerImage.alt = "第 " + (index + 1) + " 张照片";
  viewerImage.src = viewerUrl;
  byId("viewer-count").textContent = (index + 1) + " / " + photos.length;
  byId("viewer-prev").disabled = index === 0;
  byId("viewer-next").disabled = index === photos.length - 1;
  byId("viewer-select").disabled = selected === photo;
  updateViewerHero();
  if (viewer.open && (!viewer.contains(document.activeElement) || document.activeElement.disabled)) {
    byId("viewer-close").focus();
  }
}

function updateViewerHero() {
  const isHero = featured === photos[viewerIndex];
  byId("viewer-hero").textContent = isHero ? "取消主图" : "设为主图";
  byId("viewer-badge").hidden = !isHero;
}

function confirmViewerRemoval(show) {
  viewerConfirm.hidden = !show;
  viewerToolbar.hidden = show;
  if (show) byId("viewer-cancel-remove").focus();
}

function removePhoto(index) {
  const [photo] = photos.splice(index, 1);
  if (photo === featured) featured = null;
  if (photo === selected) selected = photos[Math.min(index, photos.length - 1)] || null;
  swapSource = null;
  photo.thumbnail.width = photo.thumbnail.height = 1;
  status("已从拼图移除照片");
  refresh();
}

byId("inspect").onclick = () => {
  if (busy || !selected) return;
  byId("viewer-status").textContent = "";
  showViewerPhoto(photos.indexOf(selected));
  viewer.showModal();
};
byId("viewer-prev").onclick = () => showViewerPhoto(viewerIndex - 1);
byId("viewer-next").onclick = () => showViewerPhoto(viewerIndex + 1);
byId("viewer-close").onclick = () => viewer.close();
byId("viewer-select").onclick = () => {
  viewerChoice = photos[viewerIndex];
  swapSource = null;
  viewer.close();
};
byId("viewer-hero").onclick = () => {
  const photo = photos[viewerIndex];
  featured = featured === photo ? null : photo;
  refresh();
  updateViewerHero();
  byId("viewer-status").textContent = featured ? "已设为主图" : "已取消主图";
};
byId("viewer-remove").onclick = () => confirmViewerRemoval(true);
byId("viewer-cancel-remove").onclick = () => {
  confirmViewerRemoval(false);
  byId("viewer-remove").focus();
};
byId("viewer-apply-remove").onclick = () => {
  if (viewerConfirm.hidden) return;
  const index = viewerIndex;
  confirmViewerRemoval(false);
  removePhoto(index);
  if (!photos.length) {
    viewer.close();
    return;
  }
  showViewerPhoto(Math.min(index, photos.length - 1));
  byId("viewer-close").focus();
  byId("viewer-status").textContent = "已从拼图移除照片";
};
viewer.addEventListener("cancel", event => {
  if (viewerConfirm.hidden) return;
  event.preventDefault();
  byId("viewer-cancel-remove").click();
});
viewer.addEventListener("keydown", event => {
  if (!viewerConfirm.hidden) return;
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  showViewerPhoto(viewerIndex + (event.key === "ArrowLeft" ? -1 : 1));
});
viewer.addEventListener("close", () => {
  releaseViewerImage();
  confirmViewerRemoval(false);
  viewerIndex = -1;
  if (viewerChoice) {
    selected = viewerChoice;
    viewerChoice = null;
    refresh(true);
  } else if (!photos.length) {
    input.focus();
  }
});
viewerImage.addEventListener("error", () => {
  if (!viewer.open || !viewerUrl) return;
  viewerImage.hidden = true;
  byId("viewer-error").hidden = false;
});

const cropDialog = byId("crop-dialog");
const cropCanvas = byId("crop-preview");
let cropTile;
let cropContext;
let cropDrag;
const clampUnit = value => Math.max(0, Math.min(1, value));

function repaintCrop() {
  const {photo, width, height} = cropTile;
  cropContext.fillStyle = background;
  cropContext.fillRect(0, 0, width, height);
  paint(cropContext, cropTile, photo.thumbnail, Number(byId("edge").value), Number(byId("radius").value));
  byId("crop-x").value = photo.cropX;
  byId("crop-y").value = photo.cropY;
}

byId("open-crop").onclick = () => {
  if (busy || !validRatio || !previewLayout?.compact) return;
  const tile = previewLayout.tiles.find(item => item.photo === selected);
  if (!tile) return;
  cancelDrag();
  cropTile = {...tile, left: 0, top: 0};
  cropContext = prepare(cropCanvas, cropTile, 720);
  cropCanvas.style.setProperty("--crop-width", (47 * tile.width / tile.height) + "dvh");
  const fraction = cropFractions(tile);
  byId("crop-x").disabled = fraction.width >= 0.999;
  byId("crop-y").disabled = fraction.height >= 0.999;
  byId("crop-reset").disabled = fraction.width >= 0.999 && fraction.height >= 0.999;
  byId("crop-note").textContent = byId("crop-reset").disabled
    ? "这张照片在当前版面无需裁切。"
    : "拖动照片或使用滑块调整取景。";
  repaintCrop();
  cropDialog.showModal();
};

byId("crop-close").onclick = () => cropDialog.close();
byId("crop-reset").onclick = () => {
  cropTile.photo.cropX = cropTile.photo.cropY = 0.5;
  repaintCrop();
};
byId("crop-x").oninput = event => {
  cropTile.photo.cropX = event.target.valueAsNumber;
  repaintCrop();
};
byId("crop-y").oninput = event => {
  cropTile.photo.cropY = event.target.valueAsNumber;
  repaintCrop();
};
cropDialog.addEventListener("close", () => {
  cropDrag = cropTile = cropContext = null;
  cropCanvas.width = cropCanvas.height = 1;
  drawPreview();
});
cropCanvas.addEventListener("pointerdown", event => {
  if (!cropTile || !event.isPrimary || event.button !== 0 || byId("crop-reset").disabled) return;
  cropDrag = {id: event.pointerId, x: event.clientX, y: event.clientY,
    startX: cropTile.photo.cropX, startY: cropTile.photo.cropY};
  cropCanvas.setPointerCapture(event.pointerId);
});
cropCanvas.addEventListener("pointermove", event => {
  if (event.pointerId !== cropDrag?.id) return;
  const rect = cropCanvas.getBoundingClientRect();
  const fraction = cropFractions(cropTile);
  if (fraction.width < 0.999) {
    cropTile.photo.cropX = clampUnit(cropDrag.startX - (event.clientX - cropDrag.x) * fraction.width / (rect.width * (1 - fraction.width)));
  }
  if (fraction.height < 0.999) {
    cropTile.photo.cropY = clampUnit(cropDrag.startY - (event.clientY - cropDrag.y) * fraction.height / (rect.height * (1 - fraction.height)));
  }
  repaintCrop();
});
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
  cropCanvas.addEventListener(type, event => {
    if (event.pointerId === cropDrag?.id) cropDrag = null;
  });
}

const mosaicDialog = byId("mosaic-viewer");
const mosaicCanvas = byId("mosaic-canvas");
const mosaicViewport = byId("mosaic-viewport");
const mosaicScene = byId("mosaic-scene");
const zoomLevels = [1, 1.5, 2, 3, 4];
let zoomStep = 0;
let pan = null;

function resizeMosaic(keepCenter = false) {
  if (!mosaicDialog.open) return;
  const viewportWidth = mosaicViewport.clientWidth;
  const viewportHeight = mosaicViewport.clientHeight;
  const centerX = (mosaicViewport.scrollLeft + viewportWidth / 2) / mosaicScene.offsetWidth;
  const centerY = (mosaicViewport.scrollTop + viewportHeight / 2) / mosaicScene.offsetHeight;
  const fit = Math.min((viewportWidth - 16) / mosaicCanvas.width, (viewportHeight - 16) / mosaicCanvas.height);
  const scale = Math.max(0.01, fit) * zoomLevels[zoomStep];
  mosaicCanvas.style.width = mosaicCanvas.width * scale + "px";
  mosaicCanvas.style.height = mosaicCanvas.height * scale + "px";
  if (keepCenter) {
    mosaicViewport.scrollLeft = mosaicScene.offsetWidth * centerX - mosaicViewport.clientWidth / 2;
    mosaicViewport.scrollTop = mosaicScene.offsetHeight * centerY - mosaicViewport.clientHeight / 2;
  } else {
    mosaicViewport.scrollTo(0, 0);
  }
  mosaicViewport.classList.toggle("can-pan", zoomStep > 0);
  byId("zoom-out").disabled = zoomStep === 0;
  byId("zoom-in").disabled = zoomStep === zoomLevels.length - 1;
}

function changeZoom(step) {
  const next = Math.max(0, Math.min(zoomLevels.length - 1, step));
  if (next === zoomStep) return;
  zoomStep = next;
  resizeMosaic(zoomStep !== 0);
}

byId("open-mosaic").onclick = () => {
  if (!previewLayout || busy) return;
  cancelDrag();
  try {
    renderLayout(mosaicCanvas, previewLayout, 3200);
  } catch {
    mosaicCanvas.width = preview.width;
    mosaicCanvas.height = preview.height;
    mosaicCanvas.getContext("2d").drawImage(preview, 0, 0);
  }
  zoomStep = 0;
  byId("mosaic-size").textContent = describeOutput(previewLayout);
  mosaicDialog.showModal();
  resizeMosaic();
};
byId("mosaic-close").onclick = () => mosaicDialog.close();
byId("zoom-out").onclick = () => changeZoom(zoomStep - 1);
byId("zoom-in").onclick = () => changeZoom(zoomStep + 1);
byId("zoom-fit").onclick = () => changeZoom(0);
mosaicDialog.addEventListener("keydown", event => {
  if (!["+", "=", "-", "0"].includes(event.key)) return;
  event.preventDefault();
  changeZoom(event.key === "0" ? 0 : zoomStep + (event.key === "-" ? -1 : 1));
});
mosaicDialog.addEventListener("close", () => {
  mosaicCanvas.width = mosaicCanvas.height = 1;
  pan = null;
  mosaicViewport.classList.remove("panning");
});
new ResizeObserver(() => resizeMosaic(zoomStep !== 0)).observe(mosaicViewport);

mosaicViewport.addEventListener("pointerdown", event => {
  if (event.pointerType !== "mouse" || event.button !== 0 || zoomStep === 0) return;
  pan = {id: event.pointerId, x: event.clientX, y: event.clientY,
    left: mosaicViewport.scrollLeft, top: mosaicViewport.scrollTop};
  mosaicViewport.setPointerCapture(event.pointerId);
  mosaicViewport.classList.add("panning");
});
mosaicViewport.addEventListener("pointermove", event => {
  if (event.pointerId !== pan?.id) return;
  mosaicViewport.scrollLeft = pan.left + pan.x - event.clientX;
  mosaicViewport.scrollTop = pan.top + pan.y - event.clientY;
});
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
  mosaicViewport.addEventListener(type, event => {
    if (event.pointerId !== pan?.id) return;
    pan = null;
    mosaicViewport.classList.remove("panning");
  });
}

function interchange(a, b) {
  [photos[a], photos[b]] = [photos[b], photos[a]];
}

function tileAt(clientX, clientY) {
  if (!previewLayout) return null;
  const rect = preview.getBoundingClientRect();
  if (clientX < rect.left || clientX >= rect.right || clientY < rect.top || clientY >= rect.bottom) return null;
  const x = ((clientX - rect.left) / rect.width * preview.width - previewRaster.e) / previewRaster.a;
  const y = ((clientY - rect.top) / rect.height * preview.height - previewRaster.f) / previewRaster.d;
  return previewLayout.tiles.find(tile =>
    x >= tile.left && x < tile.left + tile.width &&
    y >= tile.top && y < tile.top + tile.height
  ) || null;
}

function outlineTile(element, tile) {
  element.hidden = !tile;
  if (!tile) return;
  element.style.left = (tile.left * previewRaster.a + previewRaster.e) / preview.width * 100 + "%";
  element.style.top = (tile.top * previewRaster.d + previewRaster.f) / preview.height * 100 + "%";
  element.style.width = tile.width * previewRaster.a / preview.width * 100 + "%";
  element.style.height = tile.height * previewRaster.d / preview.height * 100 + "%";
}

function moveGhost(x, y) {
  const offset = 14;
  const left = Math.max(0, Math.min(x + offset, window.innerWidth - ghost.width));
  const top = Math.max(0, Math.min(y - ghost.height - offset, window.innerHeight - ghost.height));
  ghost.style.transform = "translate(" + left + "px," + top + "px)";
}

function beginDrag() {
  drag.active = true;
  preview.setPointerCapture(drag.id);
  preview.classList.add("dragging");
  outlineTile(sourceOutline, drag.source);
  const image = drag.source.photo.thumbnail;
  const scale = Math.min(110 / image.width, 110 / image.height);
  ghost.width = Math.max(1, Math.round(image.width * scale));
  ghost.height = Math.max(1, Math.round(image.height * scale));
  ghost.getContext("2d").drawImage(image, 0, 0, ghost.width, ghost.height);
  ghost.hidden = false;
  moveGhost(drag.x, drag.y);
}

function cancelDrag() {
  if (!drag) return;
  const {id, timer} = drag;
  drag = null;
  clearTimeout(timer);
  if (preview.hasPointerCapture(id)) preview.releasePointerCapture(id);
  preview.classList.remove("dragging");
  sourceOutline.hidden = targetOutline.hidden = ghost.hidden = true;
}

preview.addEventListener("pointerdown", event => {
  if (!event.isPrimary) {
    cancelDrag();
    return;
  }
  if (busy || drag || event.button !== 0 || photos.length < 2) return;
  const source = tileAt(event.clientX, event.clientY);
  if (!source) return;
  const touch = event.pointerType === "touch";
  drag = {id: event.pointerId, source, x: event.clientX, y: event.clientY, touch, active: false};
  if (touch) drag.timer = setTimeout(beginDrag, 300);
  else {
    event.preventDefault();
    beginDrag();
  }
});

preview.addEventListener("pointermove", event => {
  if (event.pointerId !== drag?.id) return;
  if (!drag.active) {
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 8) cancelDrag();
    return;
  }
  const tile = tileAt(event.clientX, event.clientY);
  outlineTile(targetOutline, tile !== drag.source ? tile : null);
  moveGhost(event.clientX, event.clientY);
});

preview.addEventListener("pointerup", event => {
  if (event.pointerId !== drag?.id) return;
  const source = drag.source.photo;
  const destination = drag.active && tileAt(event.clientX, event.clientY)?.photo;
  cancelDrag();
  if (!destination || source === destination) return;
  interchange(photos.indexOf(source), photos.indexOf(destination));
  selected = source;
  swapSource = null;
  status("已互换位置");
  refresh();
});

for (const type of ["pointercancel", "lostpointercapture"]) {
  preview.addEventListener(type, event => {
    if (event.pointerId === drag?.id) cancelDrag();
  });
}
preview.addEventListener("touchmove", event => {
  // Let the browser scroll until a stationary press has started a drag.
  if (drag?.touch && drag.active && event.cancelable) event.preventDefault();
}, {passive: false});
preview.addEventListener("contextmenu", event => {
  if (photos.length > 1) event.preventDefault();
});
window.addEventListener("blur", cancelDrag);
window.addEventListener("resize", cancelDrag);
window.addEventListener("scroll", cancelDrag, {passive: true});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") cancelDrag();
});

async function addFiles(files) {
  if (busy || !files.length) return;
  setBusy(true);
  let added = 0;
  let duplicates = 0;
  let failed = 0;
  try {
    for (const [index, file] of files.entries()) {
      status("读取照片 " + (index + 1) + " / " + files.length);
      await new Promise(resolve => setTimeout(resolve, 0));
      try {
        let duplicate = false;
        for (const photo of photos) {
          if (await identical(photo.file, file)) {
            duplicate = true;
            break;
          }
        }
        if (duplicate) duplicates++;
        else {
          photos.push(await loadPhoto(file));
          added++;
        }
      } catch {
        failed++;
      }
    }
    if (added) autoOrder();
    selected ||= photos[0] || null;
    swapSource = null;
    const messages = ["已加入 " + added + " 张"];
    if (duplicates) messages.push("跳过 " + duplicates + " 张重复照片");
    if (failed) messages.push("有 " + failed + " 张无法读取");
    if (byId("sort").value === "time") {
      const fallback = photos.filter(photo => photo.taken === null).length;
      if (fallback) messages.push(fallback + " 张使用文件修改时间");
    }
    status(messages.join("，"));
  } finally {
    setBusy(false);
    refresh();
  }
}

function updateRatio() {
  const preset = byId("ratio").value;
  const custom = preset === "custom";
  byId("custom-ratio").hidden = !custom;

  const w = byId("ratio-width");
  const h = byId("ratio-height");
  const [width, height] = custom ? [w.valueAsNumber, h.valueAsNumber] : preset.split(":").map(Number);
  const ratio = width / height;
  validRatio = !custom || (width > 0 && height > 0 && width <= 10000 && height <= 10000 && ratio >= 1 / 8 && ratio <= 8);
  byId("ratio-error").hidden = validRatio;
  for (const field of [w, h]) field.setAttribute("aria-invalid", String(!validRatio));
  if (validRatio) {
    outputRatio = preset === "auto" ? null : ratio;
    updateLayoutControls();
  } else {
    updateOutputInfo();
  }
  updateButtons();
}

function updateLayoutControls() {
  const fixed = outputRatio !== null;
  const compact = compactMode();
  byId("layout-controls").hidden = !fixed;
  byId("trim-controls").hidden = !fixed || compact;
  byId("fill-note").hidden = !compact;
  drawPreview();
}

function applyOrder() {
  const select = byId("sort");
  const byTime = select.value === "time";
  byId("time-note").hidden = !byTime;
  if (!photos.length) return;
  autoOrder();
  swapSource = null;
  const fallback = byTime ? photos.filter(photo => photo.taken === null).length : 0;
  status("已按" + select.selectedOptions[0].textContent + "排列" +
    (fallback ? "，" + fallback + " 张使用文件修改时间" : ""));
  refresh();
}

function updateSeam() {
  const preset = byId("seam").value;
  byId("custom-seam").hidden = preset !== "custom";
  background = preset === "custom" ? byId("seam-color").value : preset;
  matte = [1, 3, 5].map(offset => parseInt(background.slice(offset, offset + 2), 16));
  featherMasks.clear();
  drawPreview();
}

const yieldToPage = () => new Promise(resolve => setTimeout(resolve, 30));

async function save() {
  if (busy || !photos.length || !validRatio) return;
  setBusy(true);
  const canvas = document.createElement("canvas");
  const progress = byId("export-progress");
  const message = byId("export-message");
  const button = byId("save");
  const total = photos.length;
  byId("export-state").hidden = false;
  progress.hidden = false;
  progress.max = total;
  progress.value = 0;
  button.textContent = "正在导出…";
  message.textContent = "正在绘制 0 / " + total + " 张";
  let exportUrl;
  try {
    const layout = previewLayout;
    const longEdge = Number(byId("size").value);
    const edge = Number(byId("edge").value);
    const radius = Number(byId("radius").value);
    const format = byId("format").value.toLowerCase();
    await yieldToPage();
    const ctx = prepare(canvas, layout, longEdge);
    let lastYield = performance.now();
    for (const [index, tile] of layout.tiles.entries()) {
      const url = URL.createObjectURL(tile.photo.file);
      const image = new Image();
      try {
        image.src = url;
        await image.decode();
        paint(ctx, tile, image, edge, radius);
      } finally {
        image.removeAttribute("src");
        URL.revokeObjectURL(url);
      }
      progress.value = index + 1;
      message.textContent = "正在绘制 " + (index + 1) + " / " + total + " 张";
      if (index === 0 || index + 1 === total || performance.now() - lastYield >= 50) {
        await yieldToPage();
        lastYield = performance.now();
      }
    }
    progress.removeAttribute("value");
    message.textContent = "正在生成 " + format.toUpperCase() + " 文件…";
    await yieldToPage();
    const blob = await new Promise(resolve => canvas.toBlob(resolve, format === "png" ? "image/png" : "image/jpeg", 0.94));
    if (!blob) throw new Error("Encoding failed");
    const link = document.createElement("a");
    exportUrl = URL.createObjectURL(blob);
    link.href = exportUrl;
    link.download = "color-mosaic." + format;
    link.click();
    message.textContent = "已生成 " + canvas.width + " × " + canvas.height + " px";
  } catch {
    message.textContent = "导出未完成，照片和排版已保留。可降低分辨率后重试。";
  } finally {
    if (exportUrl) setTimeout(() => URL.revokeObjectURL(exportUrl), 30000);
    canvas.width = canvas.height = 1;
    progress.hidden = true;
    button.textContent = "下载拼图";
    setBusy(false);
  }
}

input.onchange = () => {
  const files = [...input.files];
  input.value = "";
  void addFiles(files);
};
const drop = byId("drop");
drop.ondragover = event => {
  event.preventDefault();
  if (!busy) drop.classList.add("drag");
};
drop.ondragleave = () => drop.classList.remove("drag");
drop.ondrop = event => {
  event.preventDefault();
  drop.classList.remove("drag");
  void addFiles([...event.dataTransfer.files]);
};
document.addEventListener("dragover", event => event.preventDefault());
document.addEventListener("drop", event => event.preventDefault());
for (const id of ["gap", "edge", "radius"]) byId(id).oninput = drawPreview;
byId("ratio").onchange = updateRatio;
byId("trim").onchange = drawPreview;
byId("layout-mode").onchange = updateLayoutControls;
byId("sort").onchange = applyOrder;
byId("seam").onchange = updateSeam;
byId("seam-color").oninput = updateSeam;
byId("size").onchange = updateOutputInfo;
for (const id of ["ratio-width", "ratio-height"]) byId(id).oninput = updateRatio;
byId("prev").onclick = () => { const i = photos.indexOf(selected); interchange(i, i - 1); refresh(); };
byId("next").onclick = () => { const i = photos.indexOf(selected); interchange(i, i + 1); refresh(); };
byId("hero").onclick = () => { featured = featured === selected ? null : selected; refresh(); };
byId("swap").onclick = () => {
  swapSource = swapSource ? null : selected;
  status(swapSource ? "请选择要互换的另一张照片" : "已取消互换");
  updateButtons();
};
byId("remove").onclick = () => removePhoto(photos.indexOf(selected));
byId("auto").onclick = applyOrder;
byId("save").onclick = save;
