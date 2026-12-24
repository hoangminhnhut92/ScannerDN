"use strict";

// Mọi dữ liệu chỉ nằm trong RAM, không ghi vào bộ nhớ lâu dài.
const OPENCV_URL = "https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js";
const MAX_SIDE = 4096; // giới hạn để điện thoại không hết bộ nhớ
const pages = []; // { url, thumbUrl, resultUrl, corners, detected }
let selected = null;
let showOriginal = false;
let queue = Promise.resolve();
let session = 0; // tăng lên khi "Xóa tất cả" để dừng việc đang chạy
let cvReady = null;

const $ = (id) => document.getElementById(id);
const list = $("pages");
const preview = $("preview");
const NOTE = `${$("note").textContent} Phiên bản 9.`;
$("note").textContent = NOTE;

/* ===== Tải OpenCV khi cần ===== */
function loadOpenCV() {
  cvReady = cvReady || new Promise((resolve, reject) => {
    const script = document.createElement("script");
    const started = Date.now();
    const fail = () => { script.remove(); cvReady = null; reject(new Error("opencv")); };
    const wait = () => {
      if (window.cv instanceof Promise) window.cv.then((module) => { window.cv = module; });
      // Không resolve kèm cv: đối tượng này có "then" và sẽ gây treo.
      if (window.cv && window.cv.Mat) resolve();
      else if (Date.now() - started > 90000) fail();
      else setTimeout(wait, 100);
    };
    script.src = OPENCV_URL;
    script.onload = wait;
    script.onerror = fail;
    document.head.append(script);
  });
  return cvReady;
}

/* ===== Ảnh và canvas ===== */
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

function toCanvas(source, maxSide) {
  const w = source.naturalWidth || source.width;
  const h = source.naturalHeight || source.height;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function freeCanvas(canvas) {
  canvas.width = canvas.height = 0;
}

async function toJpegUrl(canvas, quality) {
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
  if (!blob) throw new Error("jpeg");
  return URL.createObjectURL(blob);
}

/* ===== Nhận diện và nắn phối cảnh (phát triển từ jscanify, giấy phép MIT,
   (c) ColonelParrot and other contributors) ===== */

// Sắp 4 điểm theo thứ tự: trên trái, trên phải, dưới phải, dưới trái.
function orderCorners(points) {
  const cx = points.reduce((sum, p) => sum + p.x, 0) / 4;
  const cy = points.reduce((sum, p) => sum + p.y, 0) / 4;
  const sorted = [...points].sort(
    (a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let first = 0;
  sorted.forEach((p, i) => { if (p.x + p.y < sorted[first].x + sorted[first].y) first = i; });
  return sorted.map((_, i) => sorted[(first + i) % 4]);
}

// Xấp xỉ bao lồi thành tứ giác, nới dần sai số để chịu được mép giấy cong.
function toQuad(hull, keep) {
  const perimeter = cv.arcLength(hull, true);
  for (const e of [0.01, 0.015, 0.02, 0.03, 0.04, 0.05, 0.06, 0.08]) {
    const approx = keep(new cv.Mat());
    cv.approxPolyDP(hull, approx, e * perimeter, true);
    if (approx.rows === 4) return approx;
    if (approx.rows < 4) break;
  }
  return null;
}

// Tìm tứ giác theo đường viền (cách của phiên bản 5): tốt khi nền cũng sáng màu.
function edgeQuad(src, keep) {
  const gray = keep(new cv.Mat());
  cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
  cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0);
  const edges = keep(new cv.Mat());
  cv.Canny(gray, edges, 50, 150);
  cv.dilate(edges, edges, keep(cv.Mat.ones(3, 3, cv.CV_8U)));
  const contours = keep(new cv.MatVector());
  cv.findContours(edges, contours, keep(new cv.Mat()), cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
  const total = src.cols * src.rows;
  let best = null;
  let bestArea = total * 0.15;
  for (let i = 0; i < contours.size(); i++) {
    const hull = keep(new cv.Mat());
    cv.convexHull(keep(contours.get(i)), hull);
    const approx = keep(new cv.Mat());
    cv.approxPolyDP(hull, approx, 0.02 * cv.arcLength(hull, true), true);
    if (approx.rows !== 4) continue;
    const area = cv.contourArea(approx);
    if (area > bestArea && area < total * 0.98) {
      bestArea = area;
      best = orderCorners([0, 1, 2, 3].map((k) => ({
        x: approx.data32S[k * 2] / src.cols,
        y: approx.data32S[k * 2 + 1] / src.rows,
      })));
    }
  }
  return best;
}

function inside(quad, x, y) {
  return quad.every((a, i) => {
    const b = quad[(i + 1) % 4];
    return (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x) >= 0;
  });
}

// Đúng khi vùng sáng (mask) đã lấn ra ngoài tờ giấy: phần dư so với
// tứ giác đường viền có nhiều điểm tối (bàn phím, mặt bàn...).
function spills(white, mask, edge) {
  const inner = [];
  const ring = [];
  for (let y = 0; y < white.rows; y++) {
    for (let x = 0; x < white.cols; x++) {
      const u = x / white.cols;
      const v = y / white.rows;
      const value = white.data[y * white.cols + x];
      if (inside(edge, u, v)) inner.push(value);
      else if (inside(mask, u, v)) ring.push(value);
    }
  }
  if (!inner.length || !ring.length) return false;
  const limit = Uint8Array.from(inner).sort()[inner.length >> 1] * 0.7;
  const dark = (values) => values.filter((v) => v < limit).length / values.length;
  return dark(ring) > 0.25 && dark(inner) < 0.15;
}

// Trả về 4 góc theo tỷ lệ 0..1, hoặc null nếu không tìm được.
function detectCorners(canvas) {
  const mats = [];
  const keep = (mat) => { mats.push(mat); return mat; };
  try {
    const src = keep(cv.imread(canvas));
    const total = src.cols * src.rows;

    // Kênh "độ trắng" = kênh màu thấp nhất: giấy sáng, nền có màu thì tối.
    const white = keep(new cv.Mat(src.rows, src.cols, cv.CV_8UC1));
    const rgba = src.data;
    const out = white.data;
    for (let i = 0; i < total; i++) out[i] = Math.min(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
    cv.GaussianBlur(white, white, new cv.Size(5, 5), 0);

    const found = [];
    // Chấm điểm: tứ giác khít với vùng tìm được, vùng đặc và lớn.
    const search = (binary) => {
      const contours = keep(new cv.MatVector());
      const hierarchy = keep(new cv.Mat());
      cv.findContours(binary, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      for (let i = 0; i < contours.size(); i++) {
        const contour = keep(contours.get(i));
        if (cv.contourArea(contour) < total * 0.15) continue;
        const hull = keep(new cv.Mat());
        cv.convexHull(contour, hull);
        const quad = toQuad(hull, keep);
        if (!quad) continue;
        const area = cv.contourArea(quad);
        if (area > total * 0.98) continue;
        const hullArea = cv.contourArea(hull);
        const fit = Math.min(area, hullArea) / Math.max(area, hullArea);
        const solid = cv.contourArea(contour) / hullArea;
        const score = fit ** 4 * solid ** 3 * Math.sqrt(area / total);
        found.push({ score, area, solid, corners: [0, 1, 2, 3].map((k) => ({
          x: quad.data32S[k * 2] / src.cols,
          y: quad.data32S[k * 2 + 1] / src.rows,
        })) });
      }
    };

    const kernel = keep(cv.Mat.ones(13, 13, cv.CV_8U));
    const binary = keep(new cv.Mat());
    const otsu = cv.threshold(white, binary, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    for (const offset of [0, 15, 22, 30]) {
      cv.threshold(white, binary, otsu + offset, 255, cv.THRESH_BINARY);
      cv.morphologyEx(binary, binary, cv.MORPH_CLOSE, kernel);
      cv.morphologyEx(binary, binary, cv.MORPH_OPEN, kernel);
      search(binary);
    }

    const edge = edgeQuad(src, keep);
    if (!found.length) return edge;
    const top = found.reduce((a, b) => (b.score > a.score ? b : a));
    const best = found
      .filter((c) => c.score >= top.score * 0.85 && c.solid >= top.solid - 0.03)
      .sort((a, b) => b.area - a.area)[0];
    const mask = orderCorners(best.corners);
    return edge && spills(white, mask, edge) ? edge : mask;
  } finally {
    mats.forEach((mat) => mat.delete());
  }
}

// Tỷ lệ rộng/cao thật của tờ giấy, có bù phối cảnh (Zhang & He, "Whiteboard scanning").
// p: trên trái, trên phải, dưới phải, dưới trái. Giả định tâm ảnh là trục ống kính.
function aspectRatio(p, imageWidth, imageHeight) {
  const [m1, m2, m4, m3] = p.map((c) => [c.x - imageWidth / 2, c.y - imageHeight / 2, 1]);
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const k2 = dot(cross(m1, m4), m3) / dot(cross(m2, m4), m3);
  const k3 = dot(cross(m1, m4), m2) / dot(cross(m3, m4), m2);
  const n2 = m2.map((v, i) => k2 * v - m1[i]);
  const n3 = m3.map((v, i) => k3 * v - m1[i]);
  const long = Math.max(imageWidth, imageHeight);
  let f = Math.sqrt(-(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]));
  // Ảnh gần chính diện không ước lượng được tiêu cự: dùng mức thường gặp của điện thoại.
  if (!(f > long * 0.5 && f < long * 2)) f = long * 0.8;
  const size = (n) => Math.hypot(n[0] / f, n[1] / f, n[2]);
  return size(n2) / size(n3);
}

// Kích thước kết quả: đúng tỷ lệ và không thu nhỏ cạnh nào của tờ giấy.
function warp(canvas, corners) {
  const p = corners.map((c) => ({ x: c.x * canvas.width, y: c.y * canvas.height }));
  const length = (a, b) => Math.hypot(p[a].x - p[b].x, p[a].y - p[b].y);
  const ratio = aspectRatio(p, canvas.width, canvas.height);
  let h = Math.max(length(0, 3), length(1, 2), Math.max(length(0, 1), length(3, 2)) / ratio);
  const limit = Math.min(1, MAX_SIDE / Math.max(h, h * ratio));
  h *= limit;
  const width = Math.max(1, Math.round(h * ratio));
  const height = Math.max(1, Math.round(h));
  const mats = [];
  const keep = (mat) => { mats.push(mat); return mat; };
  try {
    const src = keep(cv.imread(canvas));
    const dst = keep(new cv.Mat());
    const from = keep(cv.matFromArray(4, 1, cv.CV_32FC2, p.flatMap((c) => [c.x, c.y])));
    const to = keep(cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, width, 0, width, height, 0, height]));
    const matrix = keep(cv.getPerspectiveTransform(from, to));
    cv.warpPerspective(src, dst, matrix, new cv.Size(width, height),
      cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
    const out = document.createElement("canvas");
    cv.imshow(out, dst);
    return out;
  } finally {
    mats.forEach((mat) => mat.delete());
  }
}

/* ===== Bộ lọc ===== */
function defaultLook() {
  return { filter: "original", level: 50, bright: 0, contrast: 0 };
}

const isPlain = (look) => look.filter === "original" && !look.bright && !look.contrast;

// Ước lượng màu nền giấy (ánh sáng không đều) từ bản thu nhỏ, bỏ qua nét chữ.
function paperBackground(canvas) {
  const small = toCanvas(canvas, 200);
  const { width, height } = small;
  const ctx = small.getContext("2d");
  const image = ctx.getImageData(0, 0, width, height);
  const source = image.data.slice();
  const floor = [0, 1, 2].map((c) => {
    const values = new Uint8Array(width * height);
    for (let i = 0; i < values.length; i++) values[i] = source[i * 4 + c];
    return values.sort()[values.length >> 1] * 0.6; // vùng tối lớn không bị coi là nền
  });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const max = [floor[0], floor[1], floor[2]];
      for (let v = Math.max(0, y - 4); v <= Math.min(height - 1, y + 4); v++) {
        for (let u = Math.max(0, x - 4); u <= Math.min(width - 1, x + 4); u++) {
          const i = (v * width + u) * 4;
          for (let c = 0; c < 3; c++) if (source[i + c] > max[c]) max[c] = source[i + c];
        }
      }
      for (let c = 0; c < 3; c++) image.data[(y * width + x) * 4 + c] = max[c];
    }
  }
  ctx.putImageData(image, 0, 0);
  const full = document.createElement("canvas");
  full.width = canvas.width;
  full.height = canvas.height;
  full.getContext("2d").drawImage(small, 0, 0, full.width, full.height);
  freeCanvas(small);
  return full;
}

function applyLook(base, look) {
  const out = document.createElement("canvas");
  out.width = base.width;
  out.height = base.height;
  const ctx = out.getContext("2d");
  ctx.drawImage(base, 0, 0);
  const image = ctx.getImageData(0, 0, out.width, out.height);
  const data = image.data;

  if (look.filter === "clean" || look.filter === "bw") {
    const background = paperBackground(base);
    const paper = background.getContext("2d").getImageData(0, 0, out.width, out.height).data;
    freeCanvas(background);
    // Mức càng cao: nền và bóng chữ mặt sau càng trắng, mực càng đậm.
    const low = look.level * 0.6;
    const range = 255 - look.level * 0.7 - low;
    for (let i = 0; i < data.length; i += 4) {
      for (let c = 0; c < 3; c++) {
        const flat = data[i + c] * 255 / (paper[i + c] || 1);
        data[i + c] = look.filter === "clean" ? (flat - low) * 255 / range : flat;
      }
    }
  }

  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) lut[v] = (v - 128) * (1 + look.contrast / 100) + 128 + look.bright;
  const threshold = 210 - look.level;
  const mono = look.filter === "gray" || look.filter === "bw";
  for (let i = 0; i < data.length; i += 4) {
    if (mono) {
      let value = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      if (look.filter === "bw") value = value < threshold ? 0 : 255;
      data[i] = data[i + 1] = data[i + 2] = value;
    }
    for (let c = 0; c < 3; c++) data[i + c] = lut[data[i + c]];
  }
  ctx.putImageData(image, 0, 0);
  return out;
}

/* ===== Nhập và xử lý ===== */
async function createPage(file) {
  const url = URL.createObjectURL(file);
  try {
    const thumb = toCanvas(await loadImage(url), 240);
    const thumbUrl = await toJpegUrl(thumb, 0.8);
    freeCanvas(thumb);
    return { url, thumbUrl, resultUrl: null, corners: null, auto: null, detected: false, rotation: 0, look: defaultLook() };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

const fullFrame = () => [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
const isFull = (corners) => fullFrame().every((c, i) => c.x === corners[i].x && c.y === corners[i].y);

function rotate(canvas, degrees) {
  const out = document.createElement("canvas");
  const side = degrees % 180 !== 0;
  out.width = side ? canvas.height : canvas.width;
  out.height = side ? canvas.width : canvas.height;
  const ctx = out.getContext("2d");
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate(degrees * Math.PI / 180);
  ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return out;
}

// Chỉ giữ ảnh đã nắn của trang đang xem, để đổi bộ lọc không phải nắn lại.
let cache = null; // { page, key, canvas }

function dropCache(page) {
  if (cache && (!page || cache.page === page)) {
    freeCanvas(cache.canvas);
    cache = null;
  }
}

async function geometry(page) {
  const key = JSON.stringify([page.corners, page.rotation]);
  if (cache && cache.page === page && cache.key === key) return cache.canvas;
  let result = toCanvas(await loadImage(page.url), MAX_SIDE);
  const step = (next) => { freeCanvas(result); result = next; };
  if (page.corners && !isFull(page.corners)) {
    await loadOpenCV();
    step(warp(result, page.corners));
  }
  if (page.rotation) step(rotate(result, page.rotation));
  return result;
}

// Dựng từ ảnh gốc + góc + xoay + bộ lọc, nên chỉnh nhiều lần không giảm chất lượng.
async function renderPage(page) {
  const key = JSON.stringify([page.corners, page.rotation]);
  const base = await geometry(page);
  const made = [];
  try {
    let result = base;
    if (!isPlain(page.look)) made.push(result = applyLook(base, page.look));
    const thumb = toCanvas(result, 240);
    made.push(thumb);
    const resultUrl = await toJpegUrl(result, 0.95);
    const thumbUrl = await toJpegUrl(thumb, 0.8);
    if (!pages.includes(page)) { // trang đã bị xóa trong lúc xử lý
      URL.revokeObjectURL(resultUrl);
      URL.revokeObjectURL(thumbUrl);
      return;
    }
    URL.revokeObjectURL(page.thumbUrl);
    if (page.resultUrl) URL.revokeObjectURL(page.resultUrl);
    Object.assign(page, { resultUrl, thumbUrl });
  } finally {
    made.forEach(freeCanvas);
    if (page === selected && pages.includes(page)) {
      if (!cache || cache.canvas !== base) dropCache();
      cache = { page, key, canvas: base };
    } else if (!cache || cache.canvas !== base) {
      freeCanvas(base);
    }
  }
}

async function processPage(page) {
  const small = toCanvas(await loadImage(page.url), 800);
  const corners = detectCorners(small);
  freeCanvas(small);
  page.auto = corners;
  // Người dùng đã tự chỉnh trong lúc chờ thì giữ nguyên lựa chọn của họ.
  if (!page.corners) {
    page.corners = corners || fullFrame();
    page.detected = !!corners;
  }
  await renderPage(page);
}

// Nhiều thay đổi liên tiếp trên một trang chỉ dựng lại một lần.
function update(page) {
  if (page.pending) return;
  page.pending = true;
  queue = queue.then(async () => {
    page.pending = false;
    if (!pages.includes(page)) return;
    $("status").textContent = "Đang xử lý…";
    await new Promise((resolve) => setTimeout(resolve, 30)); // cho giao diện kịp vẽ
    try {
      await renderPage(page);
      $("status").textContent = "Sẵn sàng";
    } catch (error) {
      console.error(error);
      $("status").textContent = "Chưa xử lý được, hãy thử lại";
    }
    render();
  });
}

/* ===== Chỉnh góc thủ công (CropShift) ===== */
let editor = null; // { page, url, width, height, points, drag }

async function openEditor() {
  const page = selected;
  const canvas = toCanvas(await loadImage(page.url), 2000);
  const { width, height } = canvas;
  const url = await toJpegUrl(canvas, 0.9);
  freeCanvas(canvas);
  if (selected !== page || editor) return URL.revokeObjectURL(url);
  editor = { page, url, width, height, drag: null };
  [$("crop"), $("lens")].forEach((svg) => {
    const image = svg.querySelector("image");
    image.setAttribute("href", url);
    image.setAttribute("width", width);
    image.setAttribute("height", height);
  });
  const margin = Math.max(width, height) * 0.04; // chừa chỗ cho nút góc ở sát mép
  $("crop").setAttribute("viewBox", `${-margin} ${-margin} ${width + 2 * margin} ${height + 2 * margin}`);
  setPoints(page.corners || fullFrame());
  render();
  drawCrop();
}

function closeEditor() {
  if (!editor) return;
  URL.revokeObjectURL(editor.url);
  [$("crop"), $("lens")].forEach((svg) => svg.querySelector("image").removeAttribute("href"));
  editor = null;
  $("lens").setAttribute("hidden", "");
}

function setPoints(corners) {
  editor.points = corners.map((c) => ({ x: c.x * editor.width, y: c.y * editor.height }));
  drawCrop();
}

// Hợp lệ khi tứ giác lồi và đúng thứ tự góc.
function isConvex(p) {
  return p.every((a, i) => {
    const b = p[(i + 1) % 4];
    const c = p[(i + 2) % 4];
    return (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x) > 0;
  });
}

function drawCrop() {
  const svg = $("crop");
  const matrix = svg.getScreenCTM();
  const unit = matrix && matrix.a ? 1 / matrix.a : 1; // số đơn vị ảnh cho 1px màn hình
  const list = editor.points.map((p) => `${p.x},${p.y}`).join(" ");
  const valid = isConvex(editor.points);
  svg.querySelector("polygon").setAttribute("points", list);
  $("lens").querySelector("polygon").setAttribute("points", list);
  svg.classList.toggle("invalid", !valid);
  $("apply").disabled = !valid;
  svg.querySelectorAll("circle").forEach((circle, i) => {
    circle.setAttribute("cx", editor.points[i].x);
    circle.setAttribute("cy", editor.points[i].y);
    circle.setAttribute("r", 11 * unit);
  });
}

function toImage(event) {
  const matrix = $("crop").getScreenCTM().inverse();
  return new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix);
}

function showLens(point) {
  const lens = $("lens");
  const size = Math.max(editor.width, editor.height) / 12;
  lens.setAttribute("viewBox", `${point.x - size / 2} ${point.y - size / 2} ${size} ${size}`);
  lens.querySelector("path").setAttribute("d",
    `M${point.x - size / 2} ${point.y}h${size}M${point.x} ${point.y - size / 2}v${size}`);
  lens.classList.toggle("right", point.x < editor.width / 2); // tránh che góc đang kéo
  lens.removeAttribute("hidden");
}

$("crop").addEventListener("pointerdown", (event) => {
  if (!editor) return;
  const at = toImage(event);
  const distance = (p) => Math.hypot(p.x - at.x, p.y - at.y);
  const index = editor.points.reduce((best, p, i) =>
    (distance(p) < distance(editor.points[best]) ? i : best), 0);
  const point = editor.points[index];
  if (distance(point) * $("crop").getScreenCTM().a > 60) return;
  // Giữ khoảng lệch để ngón tay không nhảy góc đi.
  editor.drag = { index, id: event.pointerId, dx: point.x - at.x, dy: point.y - at.y };
  $("crop").setPointerCapture(event.pointerId);
  showLens(point);
});

$("crop").addEventListener("pointermove", (event) => {
  const drag = editor && editor.drag;
  if (!drag || drag.id !== event.pointerId) return;
  const at = toImage(event);
  const point = {
    x: Math.min(editor.width, Math.max(0, at.x + drag.dx)),
    y: Math.min(editor.height, Math.max(0, at.y + drag.dy)),
  };
  editor.points[drag.index] = point;
  drawCrop();
  showLens(point);
});

["pointerup", "pointercancel"].forEach((type) => $("crop").addEventListener(type, () => {
  if (editor) editor.drag = null;
  $("lens").setAttribute("hidden", "");
}));

window.addEventListener("resize", () => editor && drawCrop());

function changeLook(changes) {
  if (!selected) return;
  Object.assign(selected.look, changes);
  showOriginal = false;
  render();
  update(selected);
}
$("filter").addEventListener("change", (e) => changeLook({ filter: e.target.value }));
["level", "bright", "contrast"].forEach((id) =>
  $(id).addEventListener("change", (e) => changeLook({ [id]: Number(e.target.value) })));
$("reset").addEventListener("click", () => changeLook(defaultLook()));
$("all").addEventListener("click", () => {
  pages.forEach((page) => {
    if (page === selected) return;
    page.look = { ...selected.look };
    update(page);
  });
});
render();

$("edit").addEventListener("click", openEditor);
$("cancel").addEventListener("click", () => { closeEditor(); render(); });
$("full").addEventListener("click", () => setPoints(fullFrame()));
$("auto").addEventListener("click", () => setPoints(editor.page.auto));
$("rotate").addEventListener("click", () => {
  const page = selected;
  page.rotation = (page.rotation + 90) % 360;
  showOriginal = false;
  update(page);
});
$("apply").addEventListener("click", () => {
  const { page, points, width, height } = editor;
  page.corners = points.map((p) => ({ x: p.x / width, y: p.y / height }));
  page.detected = true;
  showOriginal = false;
  closeEditor();
  render();
  update(page);
});

async function addFiles(files, mySession) {
  const failed = [];
  const unprocessed = [];
  $("note").textContent = NOTE;
  for (const [i, file] of files.entries()) {
    if (mySession !== session) return;
    const step = `${i + 1}/${files.length}`;
    let page;
    try {
      $("status").textContent = `Đang tải ảnh ${step}…`;
      page = await createPage(file);
    } catch {
      failed.push(file.name);
      continue;
    }
    if (mySession !== session) { release(page); return; }
    pages.push(page);
    selected = selected || page;
    render();
    try {
      $("status").textContent = `Đang chuẩn bị bộ xử lý…`;
      await loadOpenCV();
      $("status").textContent = `Đang xử lý ảnh ${step}…`;
      await new Promise((resolve) => setTimeout(resolve, 30)); // cho giao diện kịp vẽ
      if (pages.includes(page)) await processPage(page);
    } catch (error) {
      console.error(error);
      if (pages.includes(page)) unprocessed.push(file.name);
    }
    render();
  }
  $("status").textContent = "Sẵn sàng";
  const messages = [];
  if (failed.length) messages.push(`Không mở được: ${failed.join(", ")}. Hãy dùng ảnh JPG hoặc PNG.`);
  if (unprocessed.length) messages.push(`Chưa xử lý được: ${unprocessed.join(", ")}. Kiểm tra mạng rồi thêm lại.`);
  if (messages.length) $("note").textContent = messages.join(" ");
}

/* ===== Danh sách trang ===== */
function button(text, label, onClick, disabled = false) {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = text;
  el.title = label;
  el.setAttribute("aria-label", label);
  el.disabled = disabled;
  el.addEventListener("click", onClick);
  return el;
}

function release(page) {
  dropCache(page);
  [page.url, page.thumbUrl, page.resultUrl].forEach((u) => u && URL.revokeObjectURL(u));
}

function select(page) {
  if (selected !== page) dropCache();
  if (editor && editor.page !== page) closeEditor();
  selected = page;
  showOriginal = false;
  render();
}

function move(index, step) {
  [pages[index], pages[index + step]] = [pages[index + step], pages[index]];
  render();
}

function remove(index) {
  const [page] = pages.splice(index, 1);
  release(page);
  if (selected === page) select(pages[index] || pages[index - 1] || null);
  else render();
}

function render() {
  list.replaceChildren(...pages.map((page, i) => {
    const thumb = button("", `Xem trang ${i + 1}`, () => select(page));
    thumb.className = "thumb" + (page === selected ? " selected" : "");
    const img = document.createElement("img");
    img.src = page.thumbUrl;
    img.alt = "";
    thumb.append(img);

    const actions = document.createElement("div");
    actions.className = "actions";
    actions.append(
      button("←", "Đưa lên trước", () => move(i, -1), i === 0),
      button("✕", "Xóa trang", () => remove(i)),
      button("→", "Đưa ra sau", () => move(i, 1), i === pages.length - 1),
    );

    const item = document.createElement("li");
    item.append(thumb, actions);
    return item;
  }));

  list.hidden = !pages.length;
  $("empty").hidden = !!selected;
  $("clear").disabled = !pages.length;
  let info = "Chưa có trang nào";
  if (selected) {
    info = `Trang ${pages.indexOf(selected) + 1}/${pages.length}`;
    if (selected.resultUrl && !selected.detected) info += " · Không nhận được góc, giữ ảnh gốc";
  }
  $("count").textContent = info;
  $("view").hidden = !(selected && selected.resultUrl) || !!editor;
  $("edit").hidden = $("rotate").hidden = !selected || !!editor;
  $("editbar").hidden = !editor;
  $("crop").toggleAttribute("hidden", !editor);
  if (editor) $("auto").disabled = !editor.page.auto;
  $("view").textContent = showOriginal ? "Xem kết quả" : "Xem ảnh gốc";
  const look = selected ? selected.look : defaultLook();
  for (const key of ["filter", "level", "bright", "contrast"]) $(key).value = look[key];
  $("level").disabled = !selected || (look.filter !== "clean" && look.filter !== "bw");
  ["filter", "bright", "contrast", "reset"].forEach((id) => { $(id).disabled = !selected; });
  $("all").disabled = pages.length < 2;
  preview.hidden = !selected || !!editor;
  if (selected) preview.src = (!showOriginal && selected.resultUrl) || selected.url;
  else preview.removeAttribute("src");
}

$("file-input").addEventListener("change", (event) => {
  const files = [...event.target.files];
  const mySession = session;
  event.target.value = ""; // cho phép chọn lại cùng một ảnh
  queue = queue.then(() => addFiles(files, mySession));
});

$("view").addEventListener("click", () => {
  showOriginal = !showOriginal;
  render();
});

$("clear").addEventListener("click", () => {
  if (!confirm("Xóa tất cả các trang?")) return;
  session++;
  pages.splice(0).forEach(release);
  $("status").textContent = "Sẵn sàng";
  $("note").textContent = NOTE;
  select(null);
});

// Không lưu lựa chọn giao diện: tải lại trang sẽ về giao diện Sáng.
$("theme").addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme !== "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  $("theme").textContent = `Giao diện: ${dark ? "Tối" : "Sáng"}`;
});
