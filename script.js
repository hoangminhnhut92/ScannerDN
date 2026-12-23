"use strict";

// Mọi dữ liệu chỉ nằm trong RAM, không ghi vào bộ nhớ lâu dài.
const OPENCV_URL = "https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js";
const pages = []; // { url, thumbUrl, resultUrl, corners, detected }
let selected = null;
let showOriginal = false;
let queue = Promise.resolve();
let session = 0; // tăng lên khi "Xóa tất cả" để dừng việc đang chạy
let cvReady = null;

const $ = (id) => document.getElementById(id);
const list = $("pages");
const preview = $("preview");
const NOTE = `${$("note").textContent} Phiên bản 4.`;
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

// Trả về 4 góc theo tỷ lệ 0..1, hoặc null nếu không tìm được.
function detectCorners(canvas) {
  const mats = [];
  const keep = (mat) => { mats.push(mat); return mat; };
  try {
    const src = keep(cv.imread(canvas));
    const gray = keep(new cv.Mat());
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0);
    const total = src.cols * src.rows;
    const kernel = keep(cv.Mat.ones(3, 3, cv.CV_8U));
    const passes = [
      (out) => { cv.Canny(gray, out, 50, 150); cv.dilate(out, out, kernel); },
      (out) => { cv.threshold(gray, out, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU); },
    ];

    for (const pass of passes) {
      const binary = keep(new cv.Mat());
      pass(binary);
      const contours = keep(new cv.MatVector());
      const hierarchy = keep(new cv.Mat());
      cv.findContours(binary, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);

      let best = null;
      let bestArea = total * 0.15;
      for (let i = 0; i < contours.size(); i++) {
        const contour = keep(contours.get(i));
        const hull = keep(new cv.Mat());
        cv.convexHull(contour, hull);
        const approx = keep(new cv.Mat());
        cv.approxPolyDP(hull, approx, 0.02 * cv.arcLength(hull, true), true);
        if (approx.rows !== 4) continue;
        const area = cv.contourArea(approx);
        if (area > bestArea && area < total * 0.98) {
          bestArea = area;
          best = [0, 1, 2, 3].map((k) => ({
            x: approx.data32S[k * 2] / src.cols,
            y: approx.data32S[k * 2 + 1] / src.rows,
          }));
        }
      }
      if (best) return orderCorners(best);
    }
    return null;
  } finally {
    mats.forEach((mat) => mat.delete());
  }
}

// Kích thước kết quả suy ra từ độ dài các cạnh.
function warp(canvas, corners) {
  const p = corners.map((c) => ({ x: c.x * canvas.width, y: c.y * canvas.height }));
  const length = (a, b) => Math.hypot(p[a].x - p[b].x, p[a].y - p[b].y);
  const width = Math.max(1, Math.round(Math.max(length(0, 1), length(3, 2))));
  const height = Math.max(1, Math.round(Math.max(length(0, 3), length(1, 2))));
  const mats = [];
  const keep = (mat) => { mats.push(mat); return mat; };
  try {
    const src = keep(cv.imread(canvas));
    const dst = keep(new cv.Mat());
    const from = keep(cv.matFromArray(4, 1, cv.CV_32FC2, p.flatMap((c) => [c.x, c.y])));
    const to = keep(cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, width, 0, width, height, 0, height]));
    const matrix = keep(cv.getPerspectiveTransform(from, to));
    cv.warpPerspective(src, dst, matrix, new cv.Size(width, height),
      cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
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
    freeCanvas(thumb);
    return { url, thumbUrl, resultUrl: null, corners: null, detected: false };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

async function processPage(page) {
  const source = toCanvas(await loadImage(page.url), 2000);
  const small = toCanvas(source, 800);
  let result = null;
  let thumb = null;
  try {
    const corners = detectCorners(small);
    page.detected = !!corners;
    // Không tìm được: lấy 4 mép ảnh, sẽ kéo chỉnh tay ở giai đoạn 4.
    page.corners = corners || [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
    result = corners ? warp(source, page.corners) : source;
    thumb = toCanvas(result, 240);
    const resultUrl = await toJpegUrl(result, 0.9);
    const thumbUrl = await toJpegUrl(thumb, 0.8);
    if (!pages.includes(page)) { // trang đã bị xóa trong lúc xử lý
      URL.revokeObjectURL(resultUrl);
      URL.revokeObjectURL(thumbUrl);
      return;
    }
    URL.revokeObjectURL(page.thumbUrl);
    Object.assign(page, { resultUrl, thumbUrl });
  } finally {
    [source, small, result, thumb].forEach((c) => c && freeCanvas(c));
  }
}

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
  [page.url, page.thumbUrl, page.resultUrl].forEach((u) => u && URL.revokeObjectURL(u));
}

function select(page) {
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
  $("view").hidden = !(selected && selected.resultUrl && selected.detected);
  $("view").textContent = showOriginal ? "Xem kết quả" : "Xem ảnh gốc";
  preview.hidden = !selected;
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
