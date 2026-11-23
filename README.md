# ApexGet Portable Download Manager

Aplikasi pengelola unduhan desktop (*Download Manager*) portable berkecepatan tinggi dengan fitur multi-segment paralel, pause/resume cerdas, antarmuka desktop modern, penangkap streaming video (*Media Grabber* via yt-dlp + FFmpeg), dan integrasi ekstensi browser (*Chrome/Edge Manifest V3*).

---

## 🌟 Keunggulan & Fitur Utama

1. **100% Portable:**
   - Tidak memerlukan instalasi ke registry Windows.
   - Semua database SQLite (`downloads.db`), pengaturan, dan file tersimpan dalam folder `data/` dan `downloads/`.
   - Dapat dipindahkan ke Flashdisk / USB drive dan langsung dijalankan di PC manapun.

2. **Dapat Diperbarui Sewaktu-waktu (*Updatable Anytime*):**
   - **Melalui GUI:** Klik ikon **"Pembaruan"** di toolbar atas aplikasi untuk memeriksa dan menerapkan update langsung dari aplikasi.
   - **Melalui Script:** Jalankan `Update.bat` kapan saja. Folder `data/` dan unduhan Anda dijamin **100% aman** dan tidak akan tertimpa saat update.

3. **Multi-Segment Engine (Seperti IDM):**
   - Memecah 1 file menjadi **8 hingga 32 koneksi paralel** secara bersamaan.
   - Pengecekan kapabilitas server (`Accept-Ranges`, `Content-Length`, `ETag`).
   - Fitur **Pause & Resume** yang aman dengan penyimpanan offset per segmen secara real-time.
   - Fallback otomatis ke *single-connection* jika server tidak mendukung Range byte.

4. **Media Grabber (Streaming Video & Audio):**
   - Didukung oleh **yt-dlp** dan **FFmpeg**.
   - Mendukung YouTube, TikTok, Twitter/X, Instagram, Facebook, serta streaming `.m3u8` (HLS) dan `.mpd` (DASH).
   - Pilihan resolusi otomatis (1080p, 720p, 480p, atau Ekstrak Audio MP3).

5. **Visualisasi Segmen IDM & Grafik Kecepatan:**
   - Tampilan visual kotak segmen per koneksi yang berjalan real-time.
   - Grafik canvas kecepatan transfer real-time (KB/s, MB/s) dan estimasi sisa waktu (ETA).

6. **Ekstensi Browser (Manifest V3):**
   - Kompatibel dengan Google Chrome, Microsoft Edge, Brave, dan Opera.
   - Menangkap unduhan file secara otomatis dan meneruskannya ke port `9614`.
   - Tombol melayang *"Unduh Video Ini (ApexGet)"* di setiap pemutar video web.

---

## 🚀 Cara Menjalankan Aplikasi

1. **Jalankan Aplikasi:**
   - Cukup klik ganda file `Run.bat`, atau jalankan:
   ```bash
   python main.py
   ```
   - Aplikasi akan otomatis membuka jendela desktop modern mandiri (menggunakan Edge/Chrome App Mode tanpa tab/address bar).

2. **Pasang Ekstensi Browser:**
   - Buka Google Chrome atau Microsoft Edge.
   - Kunjungi `chrome://extensions` atau `edge://extensions`.
   - Aktifkan **"Developer mode"** (Mode pengembang) di pojok kanan atas.
   - Klik tombol **"Load unpacked"** (Muat ekstensi yang belum dibongkar).
   - Pilih folder `browser-extension` yang ada di dalam direktori aplikasi ini.

---

## 🔄 Cara Memperbarui Aplikasi

* **Cara 1 (Dalam Aplikasi):** Buka aplikasi -> Klik tombol **Pembaruan** di toolbar -> Klik **Periksa Pembaruan** -> Klik **Perbarui Sekarang**.
* **Cara 2 (Script):** Klik ganda `Update.bat`. Script akan menarik update terbaru dari repository tanpa menghapus database unduhan Anda.

---

## 📁 Struktur Direktori

```text
download-manager-portable/
├── Run.bat                  # Launcher 1-klik portable
├── Update.bat               # Updater portable aman
├── main.py                  # Entry point Python
├── version.json             # Informasi versi & update metadata
├── core/
│   ├── database.py          # Database SQLite (WAL mode, async aiosqlite)
│   ├── downloader.py        # Multi-Segment Download Engine & Speed Limiter
│   ├── grabber.py           # Video/Audio Stream Sniffer (yt-dlp + FFmpeg)
│   ├── queue_manager.py     # Pengatur antrean & scheduler
│   └── updater.py           # Logika auto-update aman data/
├── server/
│   └── app.py               # Local FastAPI Server & WebSocket (Port 9614)
├── ui/
│   ├── index.html           # Dashboard antarmuka modern IDM
│   ├── style.css            # Desain Fluent dark theme
│   └── app.js               # Visualisasi segmen, grafik, & WebSocket
├── browser-extension/
│   ├── manifest.json        # Ekstensi Manifest V3
│   ├── background.js        # Interception unduhan & forwarding cookies
│   ├── content.js           # Floating button download video
│   ├── content.css
│   ├── popup.html
│   └── popup.js
├── data/                    # Database sqlite & pengaturan (PERSISTEN)
└── downloads/               # Direktori hasil unduhan bawaan
```
