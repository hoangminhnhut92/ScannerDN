/*! Rút gọn và sửa từ jscanify v1.4.0 | (c) ColonelParrot and other contributors | MIT License
 *  Thay đổi: giải phóng mọi cv.Mat, nhận diện 4 góc bằng approxPolyDP, bỏ highlightPaper. */
"use strict";

(function () {
  const KEYS = ["topLeftCorner", "topRightCorner", "bottomRightCorner", "bottomLeftCorner"];

  // Xếp 4 điểm theo chiều kim đồng hồ, bắt đầu từ góc trên trái.
  function order(points) {
    const cx = points.reduce((s, p) => s + p.x, 0) / 4;
    const cy = points.reduce((s, p) => s + p.y, 0) / 4;
    const sorted = [...points].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    const sums = sorted.map((p) => p.x + p.y);
    const first = sums.indexOf(Math.min(...sums));
    return Object.fromEntries(KEYS.map((key, i) => [key, sorted[(first + i) % 4]]));
  }

  class jscanify {
    /** Trả về 4 góc (tọa độ của img) hoặc null nếu không thấy tờ giấy. */
    findCorners(img) {
      const mats = [];
      const keep = (m) => (mats.push(m), m);
      try {
        const gray = keep(new cv.Mat());
        cv.cvtColor(img, gray, cv.COLOR_RGBA2GRAY);
        cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0);

        // Hai cách tách biên: Canny (cạnh rõ) và Otsu (giấy sáng trên nền tối).
        const edges = keep(new cv.Mat());
        cv.Canny(gray, edges, 40, 120);
        const kernel = keep(cv.Mat.ones(3, 3, cv.CV_8U));
        cv.dilate(edges, edges, kernel);
        const binary = keep(new cv.Mat());
        cv.threshold(gray, binary, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);

        const total = img.cols * img.rows;
        let best = null;
        let bestArea = total * 0.15;
        for (const mask of [edges, binary]) {
          const contours = keep(new cv.MatVector());
          const hierarchy = keep(new cv.Mat());
          cv.findContours(mask, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
          for (let i = 0; i < contours.size(); i++) {
            const contour = contours.get(i);
            const hull = new cv.Mat();
            const approx = new cv.Mat();
            cv.convexHull(contour, hull);
            const length = cv.arcLength(hull, true);
            for (const eps of [0.02, 0.03, 0.05]) {
              cv.approxPolyDP(hull, approx, eps * length, true);
              if (approx.rows !== 4) continue;
              const area = cv.contourArea(approx);
              // Bỏ khung trùng với viền ảnh.
              if (area > bestArea && area < total * 0.97) {
                bestArea = area;
                const d = approx.data32S;
                best = [0, 2, 4, 6].map((j) => ({ x: d[j], y: d[j + 1] }));
              }
              break;
            }
            contour.delete();
            hull.delete();
            approx.delete();
          }
        }
        return best && order(best);
      } finally {
        mats.forEach((m) => m.delete());
      }
    }

    /** Nắn phẳng vùng 4 góc, trả về canvas. */
    extractPaper(image, width, height, corners) {
      const mats = [];
      const keep = (m) => (mats.push(m), m);
      try {
        const img = keep(cv.imread(image));
        const from = KEYS.flatMap((k) => [corners[k].x, corners[k].y]);
        const src = keep(cv.matFromArray(4, 1, cv.CV_32FC2, from));
        const dst = keep(cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, width, 0, width, height, 0, height]));
        const matrix = keep(cv.getPerspectiveTransform(src, dst));
        const out = keep(new cv.Mat());
        cv.warpPerspective(img, out, matrix, new cv.Size(width, height), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
        const canvas = document.createElement("canvas");
        cv.imshow(canvas, out);
        return canvas;
      } finally {
        mats.forEach((m) => m.delete());
      }
    }
  }

  window.jscanify = jscanify;
})();
