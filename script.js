"use strict";

// Mọi dữ liệu chỉ nằm trong RAM, không ghi vào bộ nhớ lâu dài.
const pages = []; // { file, url, thumbUrl, resultUrl, corners, done }; corners theo tỷ lệ 0..1
let selected = null;
let queue = Promise.resolve();
let editing = false;
let cvReady = null;
const scanner = new jscanify();
const MAX_SIDE = 2400; // giới hạn kích thước khi xử lý để không tràn RAM trên điện thoại
const OPENCV_SOURCES = [
  "opencv.js",
  "https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.7.0-release.1/dist/opencv.js",
  "https://docs.opencv.org/4.7.0/opencv.js",
];
const KEYS = ["topLeftCorner", "topRightCorner", "bottomRightCorner", "bottomLeftCorner"];
const FULL = [[0, 0], [1, 0], [1, 1], [0, 1]];

const $ = (id) => document.getElementById(id);
const list = $("pages");
const preview = $("preview");
const NOTE = $("note").textContent;

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

function drawScaled(source, maxSide) {
  const w = source.naturalWidth || source.width;
  const h = source.naturalHeight || source.height;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function free(canvas) {
  canvas.width = canvas.height = 0;
}

async function toUrl(canvas, quality) {
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
  if (!blob) throw new Error("toBlob");
  return URL.createObjectURL(blob);
}

// Ảnh thu nhỏ giúp danh sách nhiều trang không tốn RAM.
async function makeThumb(source) {
  const canvas = drawScaled(source, 240);
  try {
    return await toUrl(canvas, 0.8);
  } finally {
    free(canvas);
  }
}

async function createPage(file) {
  const url = URL.createObjectURL(file);
  try {
    const thumbUrl = await makeThumb(await loadImage(url));
    return { file, url, thumbUrl, resultUrl: null, corners: FULL.map(([x, y]) => ({ x, y })), done: false };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

// Chỉ tải OpenCV khi cần: ưu tiên file trong dự án, hỏng thì thử CDN.
function loadScript(src) {
  return new Promise((resolve) => {
    const script = document.createElement("script");
    let timer = null;
    const done = (ok) => {
      clearTimeout(timer);
      if (!ok) { script.remove(); console.warn("Không tải được", src); }
      resolve(ok);
    };
    script.src = src;
    script.onerror = () => done(false);
    script.onload = () => {
      const start = Date.now(); // chỉ tính giờ khởi tạo sau khi đã tải xong
      const check = () => {
        if (window.cv && window.cv.Mat) done(true);
        else if (Date.now() - start > 60000) done(false);
        else timer = setTimeout(check, 100);
      };
      check();
    };
    document.head.append(script);
  });
}

function loadCV() {
  cvReady = cvReady || (async () => {
    for (const src of OPENCV_SOURCES) {
      if (window.cv && window.cv.Mat) return true;
      if (await loadScript(src)) return true;
    }
    cvReady = null; // lần sau thử lại
    return false;
  })();
  return cvReady;
}

// Tự tính kích thước đầu ra từ 4 góc; gần tỷ lệ A4 thì lấy đúng A4.
function outputSize(c) {
  const len = (a, b) => Math.hypot(c[a].x - c[b].x, c[a].y - c[b].y);
  let w = Math.max(len(KEYS[0], KEYS[1]), len(KEYS[3], KEYS[2]));
  let h = Math.max(len(KEYS[0], KEYS[3]), len(KEYS[1], KEYS[2]));
  const ratio = Math.max(w, h) / Math.min(w, h);
  if (Math.abs(ratio / Math.SQRT2 - 1) < 0.06) {
    if (h >= w) h = w * Math.SQRT2;
    else w = h * Math.SQRT2;
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
}

// detect = true: tự tìm góc; false: dùng góc người dùng đã kéo.
async function processPage(page, detect) {
  const ready = await loadCV();
  if (!pages.includes(page)) return;
  if (!ready) {
    $("note").textContent = "Không tải được bộ xử lý ảnh, đang giữ ảnh gốc. Hãy kiểm tra file opencv.js nằm cạnh index.html, rồi tải lại trang.";
    return;
  }
  const canvas = drawScaled(await loadImage(page.url), MAX_SIDE);
  let result = null;
  try {
    const { width, height } = canvas;
    if (detect) {
      const small = drawScaled(canvas, 800);
      const mat = cv.imread(small);
      try {
        const found = scanner.findCorners(mat);
        if (found) page.corners = KEYS.map((k) => ({ x: found[k].x / small.width, y: found[k].y / small.height }));
        else $("note").textContent = `Trang ${pages.indexOf(page) + 1}: chưa nhận được góc, bấm "Sửa góc" để chỉnh tay.`;
      } finally {
        mat.delete();
        free(small);
      }
    }
    const isFull = page.corners.every((p, i) => p.x === FULL[i][0] && p.y === FULL[i][1]);
    let resultUrl = null;
    let thumbUrl;
    if (isFull) {
      thumbUrl = await makeThumb(canvas);
    } else {
      const corners = Object.fromEntries(KEYS.map((k, i) => [k, { x: page.corners[i].x * width, y: page.corners[i].y * height }]));
      result = scanner.extractPaper(canvas, ...outputSize(corners), corners);
      thumbUrl = await makeThumb(result);
      resultUrl = await toUrl(result, 0.92);
    }
    // Trang có thể đã bị xóa trong lúc xử lý.
    if (!pages.includes(page)) {
      URL.revokeObjectURL(thumbUrl);
      if (resultUrl) URL.revokeObjectURL(resultUrl);
      return;
    }
    URL.revokeObjectURL(page.thumbUrl);
    if (page.resultUrl) URL.revokeObjectURL(page.resultUrl);
    Object.assign(page, { thumbUrl, resultUrl });
  } finally {
    free(canvas);
    if (result) free(result);
  }
}

async function runProcess(page, detect) {
  if (!pages.includes(page)) return;
  try {
    await processPage(page, detect);
  } catch (error) {
    console.warn(error);
    $("note").textContent = "Chưa xử lý được ảnh này. Bạn vẫn có thể sửa góc bằng tay.";
  }
  page.done = true;
  render();
}

async function addFiles(files) {
  const failed = [];
  $("note").textContent = NOTE;
  for (const [i, file] of files.entries()) {
    $("status").textContent = `Đang xử lý ảnh ${i + 1}/${files.length}…`;
    try {
      const page = await createPage(file);
      pages.push(page);
      selected = selected || page;
      render();
      await new Promise((resolve) => setTimeout(resolve, 30)); // cho giao diện kịp vẽ
      await runProcess(page, true);
    } catch {
      failed.push(file.name);
    }
  }
  $("status").textContent = "Sẵn sàng";
  if (failed.length) {
    $("note").textContent = `Không mở được: ${failed.join(", ")}. Hãy dùng ảnh JPG hoặc PNG.`;
  }
}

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
  URL.revokeObjectURL(page.url);
  URL.revokeObjectURL(page.thumbUrl);
  if (page.resultUrl) URL.revokeObjectURL(page.resultUrl);
}

function move(index, step) {
  [pages[index], pages[index + step]] = [pages[index + step], pages[index]];
  render();
}

function remove(index) {
  const [page] = pages.splice(index, 1);
  release(page);
  if (selected === page) selected = pages[index] || pages[index - 1] || null;
  render();
}

function render() {
  list.replaceChildren(...pages.map((page, i) => {
    const thumb = button("", `Xem trang ${i + 1}`, () => { selected = page; render(); });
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
  $("count").textContent = pages.length
    ? `Trang ${pages.indexOf(selected) + 1}/${pages.length}`
    : "Chưa có trang nào";
  preview.hidden = !selected;
  if (selected) preview.src = selected.resultUrl || selected.url;
  else preview.removeAttribute("src");
  renderEditor();
}

const handles = ["trên trái", "trên phải", "dưới phải", "dưới trái"].map((name, i) => {
  const el = button("", `Góc ${name}`, () => {});
  el.className = "handle";
  let dragging = null;
  let moved = false;
  el.addEventListener("pointerdown", (event) => {
    dragging = selected;
    moved = false;
    el.setPointerCapture(event.pointerId);
  });
  el.addEventListener("pointermove", (event) => {
    if (!dragging || dragging !== selected) return;
    const box = $("editor").getBoundingClientRect();
    const clamp = (v) => Math.min(1, Math.max(0, v));
    dragging.corners[i] = { x: clamp((event.clientX - box.left) / box.width), y: clamp((event.clientY - box.top) / box.height) };
    moved = true;
    drawCorners();
  });
  const end = () => {
    const page = dragging;
    dragging = null;
    if (!page || !moved) return;
    if (!isConvex(page.corners)) {
      $("note").textContent = "4 góc đang bị chéo nhau, hãy kéo lại cho thành hình tứ giác.";
      return;
    }
    $("note").textContent = NOTE;
    queue = queue.then(() => runProcess(page, false));
  };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
  $("editor").append(el);
  return el;
});

function isConvex(c) {
  const turns = c.map((a, i) => {
    const b = c[(i + 1) % 4];
    const d = c[(i + 2) % 4];
    return (b.x - a.x) * (d.y - b.y) - (b.y - a.y) * (d.x - b.x);
  });
  return turns.every((t) => t > 0) || turns.every((t) => t < 0);
}

function drawCorners() {
  $("outline").setAttribute("points", selected.corners.map((p) => `${p.x},${p.y}`).join(" "));
  selected.corners.forEach((p, i) => {
    handles[i].style.left = `${p.x * 100}%`;
    handles[i].style.top = `${p.y * 100}%`;
  });
}

async function renderEditor() {
  if (!selected) editing = false;
  const show = editing && selected.done;
  $("edit").disabled = !selected || !selected.done;
  $("edit").textContent = editing ? "Xem kết quả" : "Sửa góc";
  $("editor").hidden = !show;
  preview.hidden = !selected || show;
  if (!show) return;
  const page = selected;
  const source = $("source");
  if (source.getAttribute("src") !== page.url) source.src = page.url;
  try {
    await source.decode();
  } catch {
    return;
  }
  if (page !== selected) return;
  // Khung chỉnh góc khớp đúng tỷ lệ ảnh để tọa độ không bị lệch.
  const stage = $("stage");
  const scale = Math.min((stage.clientWidth - 32) / source.naturalWidth, (stage.clientHeight - 32) / source.naturalHeight);
  $("editor").style.width = `${source.naturalWidth * scale}px`;
  $("editor").style.height = `${source.naturalHeight * scale}px`;
  drawCorners();
}

$("edit").addEventListener("click", () => {
  editing = !editing;
  render();
});
window.addEventListener("resize", renderEditor);

$("file-input").addEventListener("change", (event) => {
  const files = [...event.target.files];
  event.target.value = ""; // cho phép chọn lại cùng một ảnh
  queue = queue.then(() => addFiles(files));
});

$("clear").addEventListener("click", () => {
  if (!confirm("Xóa tất cả các trang?")) return;
  pages.splice(0).forEach(release);
  selected = null;
  $("note").textContent = NOTE;
  render();
});

// Không lưu lựa chọn giao diện: tải lại trang sẽ về giao diện Sáng.
$("theme").addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme !== "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  $("theme").textContent = `Giao diện: ${dark ? "Tối" : "Sáng"}`;
});
