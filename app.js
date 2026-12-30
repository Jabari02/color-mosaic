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
let previewLayout = null;
let drag = null;
const sourceOutline = byId("drag-source");
const targetOutline = byId("drag-target");
const ghost = byId("drag-ghost");

function status(message) {
  byId("status").textContent = message;
}

function setBusy(value) {
  if (value) cancelDrag();
  busy = value;
  input.disabled = value;
  for (const id of ["gap", "edge", "size", "format"]) byId(id).disabled = value;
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

function rowsFor(items, gap) {
  const innerWidth = referenceWidth - 2 * gap;
  const target = Math.min(720, Math.max(160, innerWidth / Math.sqrt(items.length * 1.9)));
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

function measure(rows, gap) {
  const innerWidth = referenceWidth - 2 * gap;
  const tiles = [];
  let top = gap;
  for (const row of rows) {
    const ratioSum = row.reduce((sum, photo) => sum + photo.ratio, 0);
    const height = (innerWidth - gap * (row.length - 1)) / ratioSum;
    let left = gap;
    for (const photo of row) {
      const width = height * photo.ratio;
      tiles.push({photo, left, top, width, height});
      left += width + gap;
    }
    top += height + gap;
  }
  return {tiles, height: top};
}

function autoOrder() {
  if (!photos.length) return;
  const sorted = [...photos].sort((a, b) => a.score - b.score || a.id - b.id);
  const gap = Number(byId("gap").value);
  const layout = measure(rowsFor(sorted, gap), gap);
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
  canvas.width = Math.max(1, Math.floor(referenceWidth * scale));
  canvas.height = Math.max(1, Math.floor(layout.height * scale));
  const ctx = canvas.getContext("2d", {alpha: false});
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = "high";
  ctx.setTransform(canvas.width / referenceWidth, 0, 0, canvas.height / layout.height, 0, 0);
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
  return measure(rowsFor(photos, gap), gap);
}

function drawPreview() {
  cancelDrag();
  previewLayout = null;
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
  const ctx = prepare(preview, layout, 1600);
  for (const tile of layout.tiles) paint(ctx, tile, tile.photo.thumbnail, Number(byId("edge").value));
}

function updateButtons() {
  const index = photos.indexOf(selected);
  const disabled = busy || index < 0;
  byId("prev").disabled = disabled || index === 0;
  byId("next").disabled = disabled || index === photos.length - 1;
  byId("hero").disabled = disabled;
  byId("hero").textContent = selected && selected === featured ? "取消主图" : "设为主图";
  byId("swap").disabled = disabled || photos.length < 2;
  byId("swap").textContent = swapSource ? "取消互换" : "互换位置";
  byId("remove").disabled = disabled;
  byId("auto").disabled = busy || photos.length < 2;
  byId("save").disabled = busy || !photos.length;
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

async function save() {
  setBusy(true);
  const canvas = document.createElement("canvas");
  let exportUrl;
  try {
    const layout = currentLayout();
    const longEdge = Number(byId("size").value);
    const maxPixels = longEdge === 8192 ? highQualityMaxPixels : standardMaxPixels;
    const ctx = prepare(canvas, layout, longEdge, maxPixels);
    const edge = Number(byId("edge").value);
    for (const [index, tile] of layout.tiles.entries()) {
      status("绘制导出图 " + (index + 1) + " / " + layout.tiles.length);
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
    }
    const format = byId("format").value.toLowerCase();
    status("正在编码 " + format.toUpperCase());
    const blob = await new Promise(resolve => canvas.toBlob(resolve, format === "png" ? "image/png" : "image/jpeg", 0.94));
    if (!blob) throw new Error("Encoding failed");
    const link = document.createElement("a");
    exportUrl = URL.createObjectURL(blob);
    link.href = exportUrl;
    link.download = "color-mosaic." + format;
    link.click();
    status("已生成 " + canvas.width + " × " + canvas.height + " px");
  } catch {
    status("设备无法完成此尺寸的导出。照片和排版已保留，请选择较低分辨率重试。");
  } finally {
    if (exportUrl) setTimeout(() => URL.revokeObjectURL(exportUrl), 30000);
    canvas.width = canvas.height = 1;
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
byId("prev").onclick = () => { const i = photos.indexOf(selected); interchange(i, i - 1); refresh(); };
byId("next").onclick = () => { const i = photos.indexOf(selected); interchange(i, i + 1); refresh(); };
byId("hero").onclick = () => { featured = featured === selected ? null : selected; refresh(); };
byId("swap").onclick = () => {
  swapSource = swapSource ? null : selected;
  status(swapSource ? "请选择要互换的另一张照片" : "已取消互换");
  updateButtons();
};
byId("remove").onclick = () => {
  const index = photos.indexOf(selected);
  photos.splice(index, 1);
  if (selected === featured) featured = null;
  selected = photos[Math.min(index, photos.length - 1)] || null;
  swapSource = null;
  status("已移除照片");
  refresh();
};
byId("auto").onclick = () => { autoOrder(); swapSource = null; status("已按颜色排列"); refresh(); };
byId("save").onclick = save;
