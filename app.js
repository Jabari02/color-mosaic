"use strict";

const byId = id => document.getElementById(id);
const input = byId("files");
const preview = byId("preview");
const background = "#191411";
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
  for (const id of ["gap", "edge", "size", "format", "ratio", "ratio-width", "ratio-height"]) byId(id).disabled = value;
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

function warmth(image) {
  const sample = document.createElement("canvas");
  sample.width = sample.height = 24;
  const ctx = sample.getContext("2d", {willReadFrequently: true});
  ctx.drawImage(image, 0, 0, 24, 24);
  const {data} = ctx.getImageData(0, 0, 24, 24);
  let weighted = 0;
  let total = 0;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b, a] = data.subarray(i, i + 4);
    const value = Math.max(r, g, b);
    const saturation = value ? (value - Math.min(r, g, b)) / value : 0;
    const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const weight = a / 255 * (0.15 + saturation) * (0.22 + value / 255);
    const temperature = (r - b + 0.13 * (g - b)) / Math.max(50, value);
    weighted += weight * (temperature * saturation + 0.12 * (luminance - 0.5));
    total += weight;
  }
  return total ? weighted / total : 0;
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
    return {id: nextId++, file, ratio, thumbnail, score: warmth(thumbnail)};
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
      const height = (innerWidth - gap * (end - start)) / sum;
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
  return {tiles, height, spare: Math.max(leftMargin - gap, offset)};
}

function fitFrame(items, gap, frameHeight) {
  const maxWidth = referenceWidth - 2 * gap;
  const target = preferredRowHeight(items.length, gap);
  let best = null;
  let bestScore = -Infinity;
  // Try both shorter and taller rows while preserving the existing photo order.
  for (let step = -18; step <= 23; step++) {
    const rows = rowsFor(items, gap, target * 1.13 ** step);
    let heightPerWidth = 0;
    let internalGapHeight = 0;
    let widestGap = 0;
    const verticalGaps = (rows.length + 1) * gap;
    if (verticalGaps >= frameHeight) continue;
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
  const layout = fitFrame(items, gap, height);
  if (layout) return layout;
  // A very large batch in a short frame can leave no room for the requested gaps.
  return {...fitFrame(items, 0, height), reducedGap: true};
}

function autoOrder() {
  if (!photos.length) return;
  const sorted = [...photos].sort((a, b) => a.score - b.score || a.id - b.id);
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

function prepare(canvas, layout, longEdge, maxPixels = standardMaxPixels) {
  const longest = Math.max(referenceWidth, layout.height);
  const scale = Math.min(longEdge / longest, Math.sqrt(maxPixels / (referenceWidth * layout.height)));
  const landscape = referenceWidth >= layout.height;
  const shortRatio = Math.min(referenceWidth, layout.height) / longest;
  let longSide = Math.max(1, Math.floor(longest * scale));
  let shortSide = Math.max(1, Math.round(longSide * shortRatio));
  while (longSide * shortSide > maxPixels) {
    longSide--;
    shortSide = Math.max(1, Math.round(longSide * shortRatio));
  }
  canvas.width = landscape ? longSide : shortSide;
  canvas.height = landscape ? shortSide : longSide;
  const ctx = canvas.getContext("2d", {alpha: false});
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = "high";
  const rasterScale = longSide / longest;
  ctx.setTransform(rasterScale, 0, 0, rasterScale,
    (canvas.width - referenceWidth * rasterScale) / 2,
    (canvas.height - layout.height * rasterScale) / 2);
  return ctx;
}

function paint(ctx, tile, image, edge) {
  const {left, top, width, height} = tile;
  ctx.drawImage(image, left, top, width, height);
  const fade = Math.min(edge, width / 5, height / 5);
  if (!fade) return;
  for (const [x, y, w, h, dx, dy] of [
    [left, top, width, fade, 0, fade],
    [left, top + height, width, -fade, 0, -fade],
    [left, top, fade, height, fade, 0],
    [left + width, top, -fade, height, -fade, 0]
  ]) {
    const gradient = ctx.createLinearGradient(x, y, x + dx, y + dy);
    gradient.addColorStop(0, "rgba(25,20,17,.48)");
    gradient.addColorStop(1, "rgba(25,20,17,0)");
    ctx.fillStyle = gradient;
    ctx.fillRect(x, y, w, h);
  }
}

function currentLayout() {
  const gap = Number(byId("gap").value);
  return layoutFor(photos, gap);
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
  for (const id of ["gap", "edge"]) byId(id + "-value").value = byId(id).value;
  if (!photos.length) {
    preview.width = preview.height = 1;
    return;
  }
  const layout = currentLayout();
  previewLayout = layout;
  preview.parentElement.style.setProperty("--preview-screen-width", (74 * referenceWidth / layout.height) + "vh");
  if (layout.reducedGap || layout.spare >= 24) {
    fitHint.hidden = false;
    fitHint.textContent = layout.reducedGap
      ? "照片较多，已取消间距以适应当前比例。"
      : "为保留完整画面，剩余空间以暖黑底居中留边。";
  }
  const ctx = prepare(preview, layout, 1600);
  for (const tile of layout.tiles) paint(ctx, tile, tile.photo.thumbnail, Number(byId("edge").value));
}

function updateButtons() {
  const index = photos.indexOf(selected);
  const disabled = busy || index < 0;
  byId("inspect").disabled = disabled;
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

function interchange(a, b) {
  [photos[a], photos[b]] = [photos[b], photos[a]];
}

function tileAt(clientX, clientY) {
  if (!previewLayout) return null;
  const rect = preview.getBoundingClientRect();
  const x = (clientX - rect.left) / rect.width * referenceWidth;
  const y = (clientY - rect.top) / rect.height * previewLayout.height;
  return previewLayout.tiles.find(tile =>
    x >= tile.left && x < tile.left + tile.width &&
    y >= tile.top && y < tile.top + tile.height
  ) || null;
}

function outlineTile(element, tile) {
  element.hidden = !tile;
  if (!tile) return;
  element.style.left = tile.left / referenceWidth * 100 + "%";
  element.style.top = tile.top / previewLayout.height * 100 + "%";
  element.style.width = tile.width / referenceWidth * 100 + "%";
  element.style.height = tile.height / previewLayout.height * 100 + "%";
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
    drawPreview();
  }
  updateButtons();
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
    const format = byId("format").value.toLowerCase();
    const maxPixels = longEdge === 8192 ? highQualityMaxPixels : standardMaxPixels;
    await yieldToPage();
    const ctx = prepare(canvas, layout, longEdge, maxPixels);
    let lastYield = performance.now();
    for (const [index, tile] of layout.tiles.entries()) {
      const url = URL.createObjectURL(tile.photo.file);
      const image = new Image();
      try {
        image.src = url;
        await image.decode();
        paint(ctx, tile, image, edge);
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
for (const id of ["gap", "edge"]) byId(id).oninput = drawPreview;
byId("ratio").onchange = updateRatio;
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
byId("auto").onclick = () => { autoOrder(); swapSource = null; status("已按颜色排列"); refresh(); };
byId("save").onclick = save;
