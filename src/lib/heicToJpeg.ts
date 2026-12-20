/**
 * heicToJpeg.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Helper client-side untuk mendeteksi file HEIC/HEIF (termasuk iOS 17/18+)
 * dan mengkonversinya ke JPEG sebelum ditampilkan sebagai preview atau
 * diunggah ke Supabase Storage.
 *
 * Menggunakan `heic-to` (berbasis libheif terbaru dalam Web Worker) yang
 * di-lazy-load hanya saat dibutuhkan agar tidak menambah bundle size untuk
 * pengguna yang mengunggah JPG/PNG/WebP biasa.
 */

const HEIC_MIMES = new Set([
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
])

const HEIC_EXTS = new Set(['heic', 'heif', 'hif'])

const HEIC_BRANDS = new Set([
  'mif1',
  'msf1',
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
])

/**
 * Cek cepat (sinkron) apakah file tampak seperti HEIC/HEIF berdasarkan
 * MIME type atau ekstensi nama file.
 */
export function isHeicFile(file: File): boolean {
  if (HEIC_MIMES.has(file.type.toLowerCase())) return true
  const ext = file.name.split('.').pop()?.toLowerCase()
  return ext !== undefined && HEIC_EXTS.has(ext)
}

/**
 * Cek apakah file adalah HEIC/HEIF berdasarkan MIME/ekstensi ATAU magic bytes
 * ISO BMFF `ftyp` di awal file (tanpa mengunduh bundle `heic-to`).
 */
export async function isHeicBlob(file: File): Promise<boolean> {
  if (isHeicFile(file)) return true

  try {
    const header = await file.slice(0, 16).arrayBuffer()
    const bytes = new Uint8Array(header)
    if (bytes.length >= 12) {
      const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7])
      if (boxType === 'ftyp') {
        const majorBrand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11])
          .replace(/\0/g, '')
          .trim()
          .toLowerCase()
        if (HEIC_BRANDS.has(majorBrand)) return true
      }
    }
  } catch {
    // Abaikan error saat membaca header file
  }

  return false
}

function toJpegFileName(name: string): string {
  if (/\.(heic|heif|hif)$/i.test(name)) {
    return name.replace(/\.(heic|heif|hif)$/i, '.jpg')
  }
  const dotIdx = name.lastIndexOf('.')
  if (dotIdx > 0) {
    return `${name.slice(0, dotIdx)}.jpg`
  }
  return `${name || 'photo'}.jpg`
}

/**
 * Fallback decoder menggunakan browser API (untuk browser yang mendukung HEIC
 * secara native seperti Safari, atau file non-HEIC yang keliru diberi ekstensi .heic).
 */
async function tryNativeDecodeToJpeg(file: File, quality: number): Promise<File | null> {
  const objectUrl = URL.createObjectURL(file)
  const canvas = document.createElement('canvas')
  try {
    let width = 0
    let height = 0
    let drawSource: CanvasImageSource

    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(file)
      width = bitmap.width
      height = bitmap.height
      drawSource = bitmap
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        bitmap.close()
        return null
      }
      ctx.drawImage(drawSource, 0, 0)
      bitmap.close()
    } else {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = () => reject(new Error('Browser gagal memuat gambar.'))
        el.src = objectUrl
      })
      width = img.naturalWidth
      height = img.naturalHeight
      drawSource = img
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      ctx.drawImage(drawSource, 0, 0)
    }

    if (width === 0 || height === 0) return null

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', quality)
    )
    if (!blob) return null

    return new File([blob], toJpegFileName(file.name), {
      type: 'image/jpeg',
      lastModified: file.lastModified || Date.now(),
    })
  } catch {
    return null
  } finally {
    canvas.width = 1
    canvas.height = 1
    URL.revokeObjectURL(objectUrl)
  }
}

/**
 * Konversi file HEIC/HEIF ke File JPEG.
 * - Jika file bukan HEIC, dikembalikan apa adanya tanpa konversi.
 * - Jika konversi gagal di `heic-to`, mencoba decoder native browser sebagai fallback.
 * - Jika tetap gagal, melempar Error agar UI menampilkan pesan yang jelas
 *   (tidak diam-diam memakai file HEIC mentah yang menghasilkan broken preview).
 */
export async function convertHeicToJpeg(file: File, quality = 0.92): Promise<File> {
  const detected = await isHeicBlob(file)
  if (!detected) return file

  let heicToError: unknown = null
  try {
    // Lazy-load heic-to — hanya diunduh saat file HEIC/HEIF dipilih
    const { heicTo } = await import('heic-to')

    const resultBlob = await heicTo({
      blob: file,
      type: 'image/jpeg',
      quality,
    })

    return new File([resultBlob], toJpegFileName(file.name), {
      type: 'image/jpeg',
      lastModified: file.lastModified || Date.now(),
    })
  } catch (err) {
    heicToError = err
    console.warn('[heicToJpeg] heic-to gagal, mencoba decoder native browser:', err)
  }

  // Fallback untuk Safari atau file yang salah ekstensi (mis. JPEG bernama .heic)
  const nativeConverted = await tryNativeDecodeToJpeg(file, quality)
  if (nativeConverted) return nativeConverted

  console.error('[heicToJpeg] Konversi HEIC gagal sepenuhnya:', heicToError)
  throw new Error(
    `Gagal mengonversi foto "${file.name}" dari format HEIC ke JPEG. Pastikan file tidak rusak atau gunakan format JPG/PNG/WebP.`
  )
}
