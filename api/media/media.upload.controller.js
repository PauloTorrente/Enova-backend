import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import sharp from 'sharp';
import { isR2Configured, uploadToR2 } from '../../config/r2Storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOADS_ROOT = path.join(__dirname, '..', '..', 'uploads');
const IMAGES_DIR = path.join(UPLOADS_ROOT, 'images');

fs.mkdirSync(IMAGES_DIR, { recursive: true });

const buildPublicUrl = (req, relativePath) => {
  const base = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
  return `${base}/uploads/${relativePath}`;
};

// POST /api/media/upload (multipart, field name "file"). Images only —
// video for a question is always a YouTube link (question.video), never a
// file upload; the frontend's file input is accept="image/*" already.
// Any browser/phone-camera image format in — jfif, jpg, jpeg, png, gif,
// bmp, heic, avif — one format out. WebP replaces the old "paste an imgur
// link" flow: smaller files, transparency support, and no third-party
// dependency for something as basic as a question's image.
//
// Stored on Cloudflare R2 when configured (config/r2Storage.js) — Render's
// local disk is wiped on every deploy/restart, which silently broke every
// question's "imagem" each time. Falls back to local disk otherwise (e.g.
// local dev without a bucket set up).
export const uploadMedia = async (req, res) => {
  try {
    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, message: 'No file uploaded (expected multipart field "file").' });
    }

    if (!file.mimetype.startsWith('image/')) {
      return res.status(415).json({
        success: false,
        message: `Unsupported file type: ${file.mimetype}. Only images are accepted here — video is a YouTube link, not a file upload.`
      });
    }

    const filename = `${crypto.randomUUID()}.webp`;
    const webpBuffer = await sharp(file.buffer).webp({ quality: 82 }).toBuffer();

    const url = isR2Configured()
      ? await uploadToR2(`images/${filename}`, webpBuffer, 'image/webp')
      : await (async () => {
          await fs.promises.writeFile(path.join(IMAGES_DIR, filename), webpBuffer);
          return buildPublicUrl(req, `images/${filename}`);
        })();

    return res.status(201).json({ success: true, mediaType: 'image', url });
  } catch (error) {
    console.error('[media.upload] Upload failed:', error.message);
    res.status(500).json({ success: false, message: 'Failed to process upload', error: error.message });
  }
};
