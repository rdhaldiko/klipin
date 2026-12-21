# Klipin — YouTube Clipper

Tempel URL video YouTube. Aplikasi ini mengambil transcript beserta
timeline-nya, mencari beberapa hook sesuai panjang video, memberi tiap hook
skor interest (0–100) beserta rinciannya, lalu menjadikan tiap hook satu klip.

Contoh bawaan: podcast Huberman Lab — "Controlling Your Dopamine For Motivation,
Focus & Satisfaction" (video `XeN6eGO6FVQ`). Transcript-nya ikut dibundel
(`src/worker/sampleTranscript.ts`), jadi tombol **Coba contoh podcast** selalu
bisa dipakai.

## Cara install dari GitHub

Repo hanya berisi kode. Video, klip, dan model di `.klipin-data/` tidak ikut,
semuanya dibuat ulang saat kamu memakai aplikasi.

1. Clone repo lalu masuk ke foldernya:

   ```sh
   git clone https://github.com/rdhaldiko/klipin.git
   cd klipin
   ```

2. Pasang alat yang dibutuhkan (cukup sekali):
   - [Bun](https://bun.sh) — perintah `bun` harus ada di PATH.
   - Git, Python 3, dan `ffmpeg` + `ffprobe` (versi 7 atau lebih baru) di PATH.
   - Pustaka Python untuk unduh video dan deteksi wajah:

     ```sh
     python -m pip install --user yt-dlp opencv-python-headless
     ```

3. Pasang dependensi JavaScript:

   ```sh
   bun install
   ```

4. Jalankan aplikasi:

   ```sh
   bun run dev
   ```

   Buka alamat yang muncul (biasanya `http://localhost:5173`). Database D1
   lokal dibuat otomatis oleh Wrangler. Di localhost kamu langsung memakai
   identitas "Local preview" tanpa login. Model deteksi wajah diunduh otomatis
   saat render pertama.

5. Buka terminal kedua untuk layanan render (wajib untuk membuat klip MP4
   9:16):

   ```sh
   bun run render
   ```

   Kalau port 8788 sudah dipakai, lihat bagian render di bawah.

6. Cek bila perlu:

   ```sh
   bun test
   bun run typecheck
   bun run build
   ```

Untuk deploy ke Cloudflare, siapkan env `FREEBUFF_CLIENT_ID`,
`FREEBUFF_ISSUER`, `APP_ORIGIN`, dan `RENDER_SERVICE_URL`. Untuk lokal tidak
perlu env apa pun.

## How it works

- `src/worker/youtube.ts` — ambil metadata + caption dari YouTube (halaman
  watch → caption track → `timedtext`; cadangan: player API Android/iOS
  lewat InnerTube, lalu endpoint transcript panel). Jika YouTube tetap
  menolak, pengguna bisa menempel transcript manual (SRT, WebVTT, baris
  `[00:12] teks`, atau teks
  polos).
- `src/worker/transcript.ts` — parser WebVTT/SRT/timedtext JSON/XML, penggabung
  cue menjadi segmen, dan parser transcript tempelan.
- `src/worker/hooks.ts` — mesin skor hook (pertanyaan pembuka, frasa pemicu,
  angka, kata emosional, kelengkapan kalimat, durasi, posisi di video; kamus
  Inggris + Indonesia). Jumlah hook: 1 untuk video < 3 menit, 3 untuk < 8
  menit, lalu `bulat(durasi / 7 menit)`, minimal 3 dan maksimal 12. Hook tidak
  saling tumpang tindih.
- `src/worker/app.ts` — API: `POST /api/analyze`, `GET /api/analyses`,
  `GET/DELETE /api/analyses/:id`. Semua data diisolasi per pemilik (`sub`).
- `src/worker/render.ts` — jembatan Worker ke layanan render lokal untuk
  memulai render, membaca status, dan mengalirkan berkas MP4 (termasuk Range).
- `render/server.ts` — layanan render lokal (Bun): unduh video sumber dengan
  yt-dlp, panggil `render/track.py`, lalu potong dan bingkai tiap hook dengan
  ffmpeg menjadi 1080×1920.
- `render/track.py` — pelacak wajah utama (YuNet, cadangan Haar cascade) dan
  objek bergerak (selisih frame), menghasilkan jalur kamera yang dihaluskan.
- `render/captions.ts` — pembuat berkas subtitle ASS dari transcript hook,
  dengan pembungkusan baris dan ukuran huruf yang dijamin muat di frame.
- `src/client/main.tsx` — UI React: hasil, kartu klip (putar segmen YouTube,
  rincian skor, salin naskah, unduh `.srt`), tombol render 9:16 beserta
  progresnya, pemutar dan unduhan `.mp4`, timeline transcript, riwayat.

Klip bisa diputar langsung dari YouTube pada rentang `start`–`end` hook, atau
dirender menjadi berkas MP4 portrait 9:16 (lihat di bawah).

## Render klip 9:16 (MP4) di komputer ini

Tombol **Buat semua klip 9:16** mengunduh video sumber dengan
[yt-dlp](https://github.com/yt-dlp/yt-dlp), memotong tiap hook dengan ffmpeg,
lalu membingkai ulang ke 1080×1920 sambil mengikuti wajah utama (atau objek
bergerak bila wajah tidak terdeteksi). Transcript tiap hook ikut dibakar
sebagai caption di bagian bawah video (`render/captions.ts`): teks dibungkus
otomatis ke beberapa baris, ukuran huruf mengecil untuk kalimat panjang, dan
caption selalu berada di dalam area aman frame 1080×1920. Pekerjaan ini
berjalan di layanan render lokal karena Cloudflare Worker tidak bisa
menjalankan yt-dlp/ffmpeg.

Kebutuhan di komputer ini:

- Python 3 dengan `yt-dlp` dan `opencv-python-headless`:
  `python -m pip install --user yt-dlp opencv-python-headless`
- `ffmpeg` dan `ffprobe` (versi 7 atau lebih baru) di PATH.
- Model deteksi wajah YuNet diunduh otomatis ke `.klipin-data/models/` saat
  pertama dipakai (cadangan: Haar cascade bawaan OpenCV).

Jalankan dua proses di terminal terpisah:

```sh
bun run render   # layanan render lokal di http://127.0.0.1:8788
bun run dev      # aplikasi
```

Setelah itu buka analisis, tekan **Buat semua klip 9:16**, tunggu tiap kartu
selesai, lalu putar atau unduh `.mp4` hasilnya. Berkas tersimpan di
`.klipin-data/` (video sumber di `source/`, klip di `jobs/`).

Variabel lingkungan yang dipakai layanan render:

- `RENDER_PORT` (bawaan `8788`), `KLIPIN_DATA_DIR` (bawaan `.klipin-data`).
  Kalau muncul error `EADDRINUSE` saat `bun run render`, port 8788 sedang
  dipakai layanan render lain. Hentikan layanan itu, atau pakai port lain:
  `RENDER_PORT=8790 bun run render`, lalu set
  `RENDER_SERVICE_URL=http://127.0.0.1:8790` untuk aplikasi.
- `RENDER_MAX_HEIGHT` (bawaan `1080`), `YTDLP_COOKIES` (berkas cookies Netscape
  bila YouTube meminta login), `YTDLP_CMD` (bawaan `python -m yt_dlp`).
- Worker memanggil layanan ini lewat `RENDER_SERVICE_URL` (bawaan
  `http://127.0.0.1:8788`).

Catatan: setelah dipublikasikan ke Cloudflare, tombol render hanya bekerja
bila layanan render lokal ini berjalan dan bisa dijangkau oleh Worker. Tanpa
itu, analisis dan pemutar segmen YouTube tetap berfungsi.
