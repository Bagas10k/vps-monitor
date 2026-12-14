# VPS Monitor

Dashboard ringan untuk memantau CPU per core, RAM dan swap, aktivitas disk, trafik jaringan, serta proses dan aplikasi yang paling banyak memakai sumber daya. Grafik menampilkan 60 detik terakhir.

![Dashboard VPS Monitor dengan data sintetis](docs/dashboard.png)

*Tangkapan layar memakai UI asli dengan data SSE sintetis; bukan data dari VPS nyata.*

## Menjalankan di Linux

- Gunakan Linux dengan `/proc` yang dapat dibaca dan Node.js 18.15.0 atau lebih baru pada seri LTS (minimum ini diperlukan oleh `fs.statfsSync`; pilih versi LTS yang masih didukung).
- Server memakai modul bawaan Node.js. Tidak perlu `npm install` untuk menjalankan perintah berikut. Suite `npm test` memakai `python3` untuk menguji integrasi Hermes Resend Login.

```sh
node server.js
```

Buka <http://127.0.0.1:3091/monitor/>. Port dapat diganti, misalnya `PORT=3092 node server.js`; alamat tetap `127.0.0.1`. Jalankan `npm test` untuk memeriksa sintaks JavaScript dan menguji kolektor trafik.

## Aliran data

UI membuka **Server-Sent Events (SSE)** di `/monitor/stream`. Event `hello` membawa metadata host dan riwayat awal. Setelah itu server mengirim sampel sekitar setiap 100 ms; daftar proses dan diagnosis diperbarui sekitar setiap satu detik. Riwayat disimpan di memori, bukan di disk. `/monitor/healthz` menyediakan pemeriksaan kesehatan lokal.

### Trafik masuk dan keluar

- **Jaringan Linux:** grafik masuk/keluar memakai interface rute default (IPv4, fallback IPv6). Tabel menampilkan byte/detik, paket, error, drop dan total byte sejak counter interface dibuat. Loopback, bridge, dan tunnel ditampilkan terpisah; menjumlahkannya bisa menghitung paket yang sama lebih dari sekali.
- **TCP/UDP:** dashboard menampilkan pembukaan TCP pasif (masuk) dan aktif (keluar), koneksi tersambung termasuk CLOSE-WAIT, gagal buka, reset, retransmisi, serta datagram dan error UDP IPv4/IPv6. Ini counter namespace jaringan monitor, termasuk loopback. Satu koneksi bisa membawa banyak request, terutama HTTP/2 atau tunnel; angka TCP bukan jumlah request HTTP.
- **HTTP di Caddy:** jumlah respons selesai per detik selama 60 detik, metode, status, body masuk/keluar, latensi rata-rata/p95/maksimum, dan ringkasan per layanan. Ukuran body tidak mencakup header/TLS, p95 diestimasi dengan histogram, dan durasi dihitung dari sisi Caddy. Collector mulai dari ujung file saat startup; dashboard menandai pemanasan, log yang belum ada, dan pembacaan yang tertinggal. Agregat ini tidak mencakup HTTP keluar dari aplikasi VPS, layanan yang melewati proxy lain, maupun respons yang selesai di cache Cloudflare. Stream SSE monitor tidak dihitung.

Untuk mengaktifkan HTTP di produksi, buat direktori log privat yang dapat ditulis Caddy dan dibaca monitor (misalnya `~/.local/state/vps-monitor/http`, mode `700` jika keduanya berjalan sebagai pengguna yang sama). Tambahkan import berikut **di dalam blok site** pada Caddyfile, memakai path absolut:

```caddyfile
import /path/ke/vps-monitor/deploy/caddy-traffic.caddy /path/privat/http.jsonl
```

Atur `MONITOR_HTTP_LOG` ke path yang sama di unit systemd monitor (`Environment=MONITOR_HTTP_LOG=/path/privat/http.jsonl`). Validasi Caddyfile sebelum menerapkan, jalankan `systemctl --user daemon-reload` jika unit berubah, dan restart kedua layanan. Snippet merotasi file ukuran 10 MiB, dengan maksimal dua arsip dan batas umur 24 jam saat pembersihan rotasi. Log ini menyimpan kategori tetap dan metrik agregasi; URL/query, alamat IP, header/cookie, dan isi body tidak disimpan di log ini. Rute layanan disesuaikan di blok `map` jika konfigurasi routing berubah.

#### HTTP keluar dari aplikasi VPS

Monitor juga dapat menerima metrik dari Node.js 22/26 melalui socket Unix privat. Buat direktori runtime mode `700` milik pengguna yang menjalankan monitor dan aplikasi; atur `MONITOR_OUTBOUND_SOCKET` ke path absolut socket di direktori tersebut pada monitor dan aplikasi. Pada unit systemd monitor, `RuntimeDirectory=vps-monitor-traffic` dan `RuntimeDirectoryMode=0700` bisa membuat direktori `/run/user/<uid>/vps-monitor-traffic`. Gunakan path socket yang sama pada setiap layanan. Untuk setiap aplikasi, tetapkan `MONITOR_OUTBOUND_APP` (`vps-monitor`, `jajan-dashboard`, atau `9router`) dan tambahkan `--require=/path/ke/vps-monitor/outbound-http.js` ke `NODE_OPTIONS` yang sudah ada. Uji diagnostik pada versi Node yang digunakan sebelum mengaktifkan di produksi.

Dashboard menunjukkan 60 detik percobaan yang selesai, status HTTP, kegagalan jaringan/pembatalan, serta latensi. Pada Node, latensi diukur sampai body selesai atau koneksi gagal; jika body terputus setelah header diterima, status HTTP dan error jaringan dapat tercatat bersamaan. Preload mencakup `node:http`, `node:https`, serta `fetch`/Undici yang menerbitkan channel diagnostik; loopback dikecualikan berdasarkan hostname. Tidak ada perubahan rute, intersepsi TLS, atau pencatatan URL, header, isi body, maupun pesan error. Jika socket tidak tersedia, aplikasi tetap berjalan; metrik yang tidak terkirim dibuang. Klien Node melaporkan jumlah sampel yang hilang saat terhubung kembali. Data agregat keluar berada di memori.

Hermes Resend Login memakai Python dan memanggil Resend langsung. Pada `server.py` plugin, tambahkan `from hermes_http_telemetry import open_resend`, lalu ganti `opener.open(request, timeout=12)` di fungsi `send` dengan `open_resend(opener, request, timeout=12)`. Atur `PYTHONPATH` unit agar mencakup direktori `deploy/` dan `MONITOR_OUTBOUND_SOCKET` ke socket yang sama. Integrasi mencatat satu percobaan per POST, termasuk retry, dan mengukur latensi sampai header respons atau kegagalan koneksi karena Hermes tidak membaca body. Klien Python terhubung hanya saat mengirim metrik, jadi baris Hermes tampil ketika ada percobaan dalam jendela 60 detik. Proses Python lain dan browser terpisah tidak otomatis tercakup.

## Keamanan

Aplikasi **tidak menyediakan autentikasi**. Jangan mengeksposnya langsung ke internet. Stream memuat metadata host dan rincian proses, termasuk pengguna, argumen perintah, dan nama layanan. Penyaringan argumen berbasis pola tidak menjamin semua rahasia terhapus.

Untuk akses jarak jauh, gunakan SSH port forwarding atau reverse proxy privat dengan autentikasi yang melindungi seluruh rute monitor. Jangan menerbitkan alias tanpa prefix seperti `/stream`; nonaktifkan buffering respons SSE pada proxy. Docker tidak wajib: jika `docker ps` tersedia, monitor dapat menampilkan nama kontainer. Jangan berikan akses socket Docker hanya demi label tersebut.

Lisensi font JetBrains Mono disertakan di [public/fonts/OFL-jetbrains-mono.txt](public/fonts/OFL-jetbrains-mono.txt).
