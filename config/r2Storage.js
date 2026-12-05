// Cloudflare R2 (S3-compatible) object storage for media uploads.
//
// Why this exists: Render's filesystem is ephemeral — anything written to
// local disk (the old api/media/media.upload.controller.js behavior) is
// wiped on every deploy/restart, silently breaking every "imagem" a
// question had ever referenced. R2 is the fix: files live outside the app
// server entirely, so they survive deploys.
//
// Falls back to local disk automatically when R2 env vars aren't set
// (e.g. local dev without a bucket configured), so this is safe to import
// even before the bucket/token exist.
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

const {
  CLOUDFLARE_R2_ACCOUNT_ID,
  CLOUDFLARE_R2_ACCESS_KEY_ID,
  CLOUDFLARE_R2_SECRET_ACCESS_KEY,
  CLOUDFLARE_R2_BUCKET,
  CLOUDFLARE_R2_PUBLIC_URL, // e.g. https://pub-xxxxxxxx.r2.dev or a custom domain
} = process.env;

export const isR2Configured = () => Boolean(
  CLOUDFLARE_R2_ACCOUNT_ID && CLOUDFLARE_R2_ACCESS_KEY_ID &&
  CLOUDFLARE_R2_SECRET_ACCESS_KEY && CLOUDFLARE_R2_BUCKET && CLOUDFLARE_R2_PUBLIC_URL
);

let client = null;
const getClient = () => {
  if (!client) {
    client = new S3Client({
      region: 'auto',
      endpoint: `https://${CLOUDFLARE_R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: CLOUDFLARE_R2_ACCESS_KEY_ID,
        secretAccessKey: CLOUDFLARE_R2_SECRET_ACCESS_KEY,
      },
    });
  }
  return client;
};

// key: e.g. "images/<uuid>.webp" — uploads the buffer and returns the
// public URL it will be served from (CLOUDFLARE_R2_PUBLIC_URL/<key>).
export const uploadToR2 = async (key, buffer, contentType) => {
  await getClient().send(new PutObjectCommand({
    Bucket: CLOUDFLARE_R2_BUCKET,
    Key: key,
    Body: buffer,
    ContentType: contentType,
  }));
  return `${CLOUDFLARE_R2_PUBLIC_URL.replace(/\/+$/, '')}/${key}`;
};
