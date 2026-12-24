/**
 * 图片归一化：校验格式后使用 sharp 做 EXIF 方向纠正、等比缩放与重编码，控制最长边与目标体积。
 * 仅在此模块依赖 sharp，其余网关逻辑保持零额外依赖。
 */
import sharp from "sharp";
import { ImageError, sniffImage } from "../translate/media.js";

/**
 * @param {Buffer} input 原始图片字节
 * @param {{ maxEdge?: number, targetBytes?: number }} [opts]
 * @returns {Promise<{buffer: Buffer, width: number, height: number, format: "png"|"jpeg", resized: boolean}>}
 */
export async function normalizeImage(input, { maxEdge = 1568, targetBytes = 1258291 } = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  sniffImage(buffer);

  let meta;
  try {
    meta = await sharp(buffer, { failOn: "error" }).metadata();
  } catch {
    throw new ImageError("图片解码失败，文件可能已损坏", { code: "IMAGE_INVALID_DATA" });
  }
  if (!meta.width || !meta.height) {
    throw new ImageError("无法读取图片尺寸", { code: "IMAGE_INVALID_DATA" });
  }

  const hasAlpha = Boolean(meta.hasAlpha);
  const outputFormat = hasAlpha ? "png" : "jpeg";
  let edge = Math.max(16, Number(maxEdge) || 1568);
  const target = Math.max(1024, Number(targetBytes) || 1258291);

  for (let round = 0; round < 5; round++) {
    let pipeline;
    try {
      pipeline = sharp(buffer, { failOn: "error", animated: false })
        .rotate()
        .resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true });
      if (outputFormat === "png") {
        pipeline = pipeline.png(
          round === 0
            ? { compressionLevel: 9 }
            : { compressionLevel: 9, palette: true, quality: 80, effort: 7 },
        );
      } else {
        pipeline = pipeline.jpeg({ quality: Math.max(55, 85 - round * 8), mozjpeg: true });
      }
      const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
      if (data.length <= target) {
        return {
          buffer: data,
          width: info.width,
          height: info.height,
          format: outputFormat,
          resized:
            data.length !== buffer.length || info.width !== meta.width || info.height !== meta.height,
        };
      }
      if (round === 4) break;
    } catch (e) {
      if (e instanceof ImageError) throw e;
      throw new ImageError("图片处理失败，文件可能已损坏", {
        code: "IMAGE_INVALID_DATA",
      });
    }
    edge = Math.max(64, Math.floor(edge * 0.85));
  }

  throw new ImageError("图片压缩后仍超过目标体积上限", {
    code: "IMAGE_TOO_LARGE",
    httpStatus: 413,
  });
}
