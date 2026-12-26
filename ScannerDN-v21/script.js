"use strict";

// Mọi dữ liệu chỉ nằm trong RAM, không ghi vào bộ nhớ lâu dài.
const OPENCV_URL = "https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js";
const MAX_SIDE = 4096; // giới hạn để điện thoại không hết bộ nhớ
const pages = []; // { url, thumbUrl, resultUrl, corners, detected }
let selected = null;
let queue = Promise.resolve();
let session = 0; // tăng lên khi "Xóa tất cả" để dừng việc đang chạy
let cvReady = null;

const $ = (id) => document.getElementById(id);
const list = $("pages");
const preview = $("preview");
const NOTE = ""; // dòng này chỉ dùng để báo lỗi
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
  let bestArea = total * 0.04;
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

// Số góc nằm sát mép ảnh.
const borderCorners = (quad) => quad.filter((p) => p.x < 0.01 || p.x > 0.99 || p.y < 0.01 || p.y > 0.99).length;

// Đúng khi tứ giác bên trong là một vật khác hẳn xung quanh (thẻ màu trên nền xám),
// không phải bảng hay khung in trên chính tờ giấy.
function standsOut(src, quad) {
  const inner = [[], []];
  const outer = [[], []];
  const data = src.data;
  for (let y = 0; y < src.rows; y += 4) {
    for (let x = 0; x < src.cols; x += 4) {
      const i = (y * src.cols + x) * 4;
      const high = Math.max(data[i], data[i + 1], data[i + 2]);
      const low = Math.min(data[i], data[i + 1], data[i + 2]);
      const side = inside(quad, x / src.cols, y / src.rows) ? inner : outer;
      side[0].push(high - low); // độ rực màu
      side[1].push(high); // độ sáng
    }
  }
  if (!inner[0].length || !outer[0].length) return false;
  const at = (values, q) => values.sort((a, b) => a - b)[Math.floor(values.length * q)];
  return at(inner[0], 0.75) - at(outer[0], 0.75) > 20 || Math.abs(at(inner[1], 0.5) - at(outer[1], 0.5)) > 60;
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
        if (cv.contourArea(contour) < total * 0.04) continue;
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
    // Vùng tìm được bám mép ảnh thường là mặt nền, không phải tài liệu.
    if (edge && borderCorners(mask) >= 3 && !borderCorners(edge) && standsOut(src, edge)) return edge;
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

/* ===== Nhập và xử lý ===== */
async function createPage(file) {
  const url = URL.createObjectURL(file);
  try {
    const thumb = toCanvas(await loadImage(url), 240);
    const thumbUrl = await toJpegUrl(thumb, 0.8);
    const sourceThumb = await toJpegUrl(thumb, 0.8);
    freeCanvas(thumb);
    return { url, sourceThumb, thumbUrl, resultUrl: null, corners: null, auto: null, detected: false, rotation: 0, cache: new Map(),
      color: { type: "original", strength: 0.8, texture: false, mode: "auto" } };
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

// Lưu sẵn ảnh đã nắn của vài trang gần nhất, để đổi màu/xoay không phải giải mã và nắn lại.
const OUTPUT_SIDE = 2200; // khoảng 190 DPI với giấy A4
const bases = new Map(); // page -> { key, canvas }

function dropBase(page) {
  const entry = bases.get(page);
  if (entry) freeCanvas(entry.canvas);
  bases.delete(page);
}

async function getBase(page) {
  const key = JSON.stringify(page.corners);
  let entry = bases.get(page);
  if (entry && entry.key === key) {
    bases.delete(page); // đưa về cuối hàng
  } else {
    dropBase(page);
    let canvas = toCanvas(await loadImage(page.url), 2800);
    if (page.corners && !isFull(page.corners)) {
      await loadOpenCV();
      const flat = warp(canvas, page.corners);
      freeCanvas(canvas);
      canvas = flat;
    }
    entry = { key, canvas: toCanvas(canvas, OUTPUT_SIDE) };
    freeCanvas(canvas);
  }
  bases.set(page, entry);
  if (bases.size > 3) dropBase(bases.keys().next().value);
  return entry.canvas;
}

// Kết quả đã dựng được giữ lại theo từng tổ hợp góc + xoay + màu.
const MAX_VARIANTS = 4;
const variantKey = ({ corners, rotation, color }) => JSON.stringify([corners, rotation,
  color.type === "document" ? [color.strength, color.texture, color.mode] : "original"]);

function showVariant(page, key, entry) {
  const cached = [...page.cache.values()].some((v) => v.thumbUrl === page.thumbUrl);
  if (!cached) URL.revokeObjectURL(page.thumbUrl); // ảnh nhỏ tạo lúc nhập
  page.cache.delete(key); // đưa về cuối hàng
  page.cache.set(key, entry);
  Object.assign(page, entry);
  if (page.cache.size > MAX_VARIANTS) {
    const [oldKey, old] = page.cache.entries().next().value;
    URL.revokeObjectURL(old.resultUrl);
    URL.revokeObjectURL(old.thumbUrl);
    page.cache.delete(oldKey);
  }
}

// Luôn dựng từ ảnh đã nắn, nên chỉnh nhiều lần không giảm chất lượng.
async function renderPage(page) {
  const key = variantKey(page);
  const hit = page.cache.get(key);
  if (hit) return showVariant(page, key, hit);
  const color = { ...page.color };
  const { rotation } = page;
  const made = [];
  try {
    let result = await getBase(page);
    if (color.type === "document") {
      await loadOpenCV();
      made.push(result = enhanceDocument(result, color));
    }
    if (rotation) made.push(result = rotate(result, rotation));
    const thumb = toCanvas(result, 240);
    made.push(thumb);
    const resultUrl = await toJpegUrl(result, 0.9);
    const thumbUrl = await toJpegUrl(thumb, 0.8);
    if (!pages.includes(page)) { // trang đã bị xóa trong lúc xử lý
      dropBase(page);
      URL.revokeObjectURL(resultUrl);
      URL.revokeObjectURL(thumbUrl);
      return;
    }
    showVariant(page, key, { resultUrl, thumbUrl });
  } finally {
    made.forEach(freeCanvas);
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

function update(page) {
  queue = queue.then(async () => {
    if (!pages.includes(page)) return;
    if (!page.cache.has(variantKey(page))) {
      $("status").textContent = "Đang xử lý…";
      await new Promise((resolve) => setTimeout(resolve, 20)); // cho chữ "Đang xử lý" kịp hiện
    }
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
  svg.querySelectorAll("circle").forEach((circle, i) => {
    circle.setAttribute("cx", editor.points[i].x);
    circle.setAttribute("cy", editor.points[i].y);
    circle.setAttribute("r", 11 * unit);
  });
}

const MOUSE_SPEED = 0.3; // góc đi bằng 30% quãng rê chuột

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
  // Di chuyển góc theo quãng rê (không nhảy tới con trỏ).
  editor.drag = { index, id: event.pointerId, last: at };
  $("crop").setPointerCapture(event.pointerId);
  showLens(point);
});

$("crop").addEventListener("pointermove", (event) => {
  const drag = editor && editor.drag;
  if (!drag || drag.id !== event.pointerId) return;
  const at = toImage(event);
  // Chuột đi chậm lại để chỉnh chi tiết; giữ Shift để đi nhanh như bình thường.
  const speed = event.pointerType === "mouse" && !event.shiftKey ? MOUSE_SPEED : 1;
  const from = editor.points[drag.index];
  const point = {
    x: Math.min(editor.width, Math.max(0, from.x + (at.x - drag.last.x) * speed)),
    y: Math.min(editor.height, Math.max(0, from.y + (at.y - drag.last.y) * speed)),
  };
  drag.last = at;
  editor.points[drag.index] = point;
  drawCrop();
  showLens(point);
});

["pointerup", "pointercancel"].forEach((type) => $("crop").addEventListener(type, () => {
  if (editor) editor.drag = null;
  $("lens").setAttribute("hidden", "");
}));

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

window.addEventListener("resize", () => editor && drawCrop());

/* ===== Thanh công cụ ===== */
let colorMenu = false; // danh sách chọn màu đang mở

// Đang chỉnh góc mà làm thao tác khác thì tự áp dụng (góc không hợp lệ thì giữ góc cũ).
function commit() {
  if (!editor) return;
  const { page, points, width, height } = editor;
  const corners = points.map((p) => ({ x: p.x / width, y: p.y / height }));
  const changed = isConvex(points) && JSON.stringify(corners) !== JSON.stringify(page.corners);
  closeEditor();
  if (changed) {
    page.corners = corners;
    page.detected = true;
    update(page);
  }
  render();
}

$("edit").addEventListener("click", () => {
  if (editor) return commit();
  colorMenu = false;
  openEditor();
});
$("auto").addEventListener("click", () => setPoints(editor.page.auto));
$("rotate").addEventListener("click", () => {
  commit();
  selected.rotation = (selected.rotation + 90) % 360;
  update(selected);
});
// Màu: nút trên là lựa chọn hiện tại, nút thả xuống là lựa chọn còn lại.
const COLOR_NAMES = { original: "Màu gốc", document: "Tài liệu" };
const otherColor = () => (selected.color.type === "original" ? "document" : "original");

$("color").addEventListener("click", () => {
  const wasEditing = !!editor;
  commit();
  colorMenu = wasEditing || !colorMenu;
  render();
});
$("color-other").addEventListener("click", () => {
  selected.color.type = otherColor();
  colorMenu = false;
  render();
  update(selected);
});
$("color-all").addEventListener("click", () => {
  commit();
  colorMenu = false;
  pages.forEach((page) => {
    page.color = { ...selected.color };
    update(page);
  });
  render();
});
// Nạp trước export.js nên góc được áp dụng trước khi xuất file.
["rotate", "export-png", "export-pdf"].forEach((id) => $(id).addEventListener("click", () => {
  colorMenu = false;
  commit();
  render();
}));

// Chưa có ảnh: nhấn bất kỳ đâu trong khu vực xem để chọn ảnh.
$("stage").addEventListener("click", () => { if (!pages.length) $("file-input").click(); });

function addPicked(files) {
  if (!files.length) return;
  commit();
  const mySession = session;
  queue = queue.then(() => addFiles(files, mySession));
}
$("file-input").addEventListener("change", (event) => {
  addPicked([...event.target.files]);
  event.target.value = "";
});

// Kéo thả ảnh từ máy vào khu vực xem (chặn trình duyệt tự mở file khi thả lệch).
["dragover", "drop"].forEach((type) => window.addEventListener(type, (event) => event.preventDefault()));
$("stage").addEventListener("drop", (event) =>
  addPicked([...event.dataTransfer.files].filter((file) => file.type.startsWith("image/"))));

/* ===== Chuyển ảnh: phím mũi tên, vuốt ===== */
function select(page) {
  colorMenu = false;
  commit();
  selected = page;
  render();
  list.children[pages.indexOf(page)]?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function step(direction) {
  const next = pages[pages.indexOf(selected) + direction];
  if (next) select(next);
}

document.addEventListener("keydown", (event) => {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "Escape" && editor) { closeEditor(); render(); }
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  step(event.key === "ArrowLeft" ? -1 : 1);
});

let swipe = null;
$("stage").addEventListener("pointerdown", (event) => {
  swipe = event.pointerType === "touch" && event.isPrimary && !editor ? { x: event.clientX, y: event.clientY } : null;
});
$("stage").addEventListener("pointerup", (event) => {
  if (!swipe || editor) return;
  const dx = event.clientX - swipe.x;
  if (Math.abs(dx) > 50 && Math.abs(dx) > 1.5 * Math.abs(event.clientY - swipe.y)) step(dx < 0 ? 1 : -1);
  swipe = null;
});

/* ===== Danh sách ảnh gốc: chọn, xóa, giữ và kéo để đổi chỗ ===== */
let drag = null; // { item, page, x, y, touch, active, timer }
let justDragged = false;

function startDrag() {
  drag.active = true;
  drag.item.classList.add("dragging");
  navigator.vibrate?.(30);
}

window.addEventListener("pointermove", (event) => {
  if (!drag) return;
  if (!drag.active) {
    const moved = Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 8;
    if (!moved) return;
    // Trên điện thoại, vuốt trước khi đủ thời gian giữ là trượt danh sách.
    if (drag.touch) { clearTimeout(drag.timer); drag = null; return; }
    startDrag();
  }
  // Chỉ dời các ô khác quanh ô đang kéo.
  const { item } = drag;
  const center = (el) => { const box = el.getBoundingClientRect(); return box.left + box.width / 2; };
  while (item.previousSibling && event.clientX < center(item.previousSibling)) item.after(item.previousSibling);
  while (item.nextSibling?.page && event.clientX > center(item.nextSibling)) item.before(item.nextSibling);
  const box = list.getBoundingClientRect();
  if (event.clientX < box.left + 30) list.scrollLeft -= 10;
  if (event.clientX > box.right - 30) list.scrollLeft += 10;
});

["pointerup", "pointercancel"].forEach((type) => window.addEventListener(type, () => {
  if (!drag) return;
  clearTimeout(drag.timer);
  const { active } = drag;
  drag = null;
  if (!active) return;
  pages.splice(0, pages.length, ...[...list.children].map((li) => li.page).filter(Boolean));
  justDragged = true;
  setTimeout(() => { justDragged = false; });
  render();
}));
list.addEventListener("touchmove", (event) => drag?.active && event.preventDefault(), { passive: false });
list.addEventListener("contextmenu", (event) => event.preventDefault());

function release(page) {
  dropBase(page);
  [page.url, page.sourceThumb, page.thumbUrl, ...[...page.cache.values()].flatMap((v) => [v.resultUrl, v.thumbUrl])]
    .forEach((u) => u && URL.revokeObjectURL(u));
}

function remove(page) {
  if (editor?.page === page) closeEditor();
  const index = pages.indexOf(page);
  pages.splice(index, 1);
  release(page);
  if (selected === page) selected = pages[index] || pages[index - 1] || null;
  render();
}

function makeItem(page, i) {
  const item = document.createElement("li");
  item.page = page;
  const make = (className, label, text, onClick) => {
    const el = document.createElement("button");
    el.type = "button";
    el.className = className;
    el.textContent = text;
    el.setAttribute("aria-label", label);
    el.addEventListener("click", () => { if (!justDragged) onClick(); });
    return el;
  };
  const thumb = make("thumb" + (page === selected ? " selected" : ""), `Ảnh ${i + 1}`, "", () => select(page));
  const img = document.createElement("img");
  img.src = page.sourceThumb;
  img.alt = "";
  img.draggable = false;
  thumb.append(img);
  thumb.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    drag = { item, x: event.clientX, y: event.clientY, touch: event.pointerType === "touch", active: false };
    if (drag.touch) drag.timer = setTimeout(startDrag, 400);
  });
  const number = document.createElement("span");
  number.textContent = i + 1;
  item.append(thumb, number, make("remove", `Xóa ảnh ${i + 1}`, "✕", () => remove(page)));
  return item;
}

function makeAddItem() {
  const item = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "add";
  button.textContent = "+";
  button.setAttribute("aria-label", "Thêm ảnh");
  button.addEventListener("click", () => $("file-input").click());
  item.append(button);
  return item;
}

function render() {
  if (!drag?.active) {
    const scroll = list.scrollLeft;
    list.replaceChildren(...pages.map(makeItem), makeAddItem());
    list.scrollLeft = scroll;
  }
  list.hidden = !pages.length;
  $("empty").hidden = !!selected;
  ["edit", "color", "color-all", "rotate", "export-png", "export-pdf"].forEach((id) => { $(id).disabled = !selected; });
  $("stage").classList.toggle("blank", !pages.length);
  $("edit").classList.toggle("active", !!editor);
  $("auto").hidden = !editor;
  if (editor) $("auto").disabled = !editor.page.auto;
  const menu = colorMenu && !!selected && !editor;
  $("color-other").hidden = !menu;
  $("color").setAttribute("aria-expanded", menu);
  $("color").textContent = `${COLOR_NAMES[selected?.color.type || "original"]} ▾`;
  if (selected) $("color-other").textContent = COLOR_NAMES[otherColor()];
  $("tools").classList.toggle("open", menu || !!editor);
  $("crop").toggleAttribute("hidden", !editor);
  preview.hidden = !selected || !!editor;
  if (selected) preview.src = selected.resultUrl || selected.url;
  else preview.removeAttribute("src");
}

// Lưu lựa chọn giao diện để tải lại trang vẫn giữ.
function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  $("theme").textContent = `Giao diện: ${dark ? "Tối" : "Sáng"}`;
}
setTheme(document.documentElement.dataset.theme === "dark");
$("theme").addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme !== "dark";
  setTheme(dark);
  try { localStorage.setItem("scannerdn-theme", dark ? "dark" : "light"); } catch {}
});

render();
